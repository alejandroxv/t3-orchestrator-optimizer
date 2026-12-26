// lib/plans.mjs — task plan stored as markdown files (one task = one .md).
//
// The orchestrator proposes a plan; each task is saved as a real file:
//
//   <config>/plans/<shortSessionId>/plan.json          manifest (paths, order and state)
//   <config>/plans/<shortSessionId>/t01-<slug>.md      one task: frontmatter + full prompt
//
// The **body of the .md** is the source of truth for the prompt: if the user edits it by hand,
// the UI and the plugin read the file (not a cached copy). `session-context.json` acts as
// an index so the plugin does not have to walk the folder on every hook.
//
// Documented decisions:
//   * The number in the name (t01…) is the **creation** number and does not change on reorder; the real order
//     lives in `order` (frontmatter and manifest). That way reordering does not rename files or break
//     links the user has open.
//   * Marking `done` does NOT move the file: `status` is updated in the frontmatter and in the
//     manifest. Moving would complicate paths and gains nothing; content is never deleted.
//   * Deleting a task does delete its .md (that is what the user asked for by removing it).
//
// This module depends on nothing outside Node and the core (backup + atomic write).
// Files written by older versions with Spanish keys are read through migrateLegacyKeys.

import fs from "node:fs";
import path from "node:path";
import { CoreError, withLock, copyBackup, writeAtomic, normalizePlanB, L, migrateLegacyKeys } from "./delegations-core.mjs";

export const PLANS_VERSION = 1;
export const TASK_STATES = new Set(["draft", "pending", "running", "done", "error", "cancelled"]);
export const PLAN_STATES = new Set(["draft", "confirmed", "running", "finished", "cancelled"]);

// Legacy Spanish values (old plans and tasks) -> canonical English.
const LEGACY_TASK_STATES = {
  borrador: "draft",
  pendiente: "pending",
  en_curso: "running",
  hecha: "done",
  terminado: "finished",
  cancelada: "cancelled",
  cancelado: "cancelled",
  error: "error",
};
const LEGACY_PLAN_STATES = {
  borrador: "draft",
  confirmado: "confirmed",
  ejecutando: "running",
  terminado: "finished",
  cancelado: "cancelled",
};

/** Canonical task status (accepts the legacy Spanish value). */
export function normalizeTaskStatus(value) {
  const v = String(value ?? "").trim().toLowerCase();
  return LEGACY_TASK_STATES[v] ?? v;
}

/** Canonical plan status (accepts the legacy Spanish value). */
export function normalizePlanStatus(value) {
  const v = String(value ?? "").trim().toLowerCase();
  return LEGACY_PLAN_STATES[v] ?? v;
}

// Plan watchdog: a `running` task with no signal for this long is considered abandoned
// (the orchestrator/child did not respond or did not mark `done`). Configurable in the settings
// (`planIdleMs`, `planMaxRetries`). Same values as the plugin.
export const PLAN_IDLE_MS = 10 * 60 * 1000;
export const PLAN_MAX_RETRIES = 2;

/**
 * Is a `running` task abandoned? Returns null if it is not (or if it has no
 * `runningSince` yet, in which case the watchdog stamps it) or `{ action, retries, elapsedMs }`
 * with `action: "reintentar"` (launch it again) or `"error"` (retries exhausted). The value
 * "reintentar" is a shared marker: the plugin (`abandonedTask`) returns the same one and the suites compare both.
 */
export function abandonedTask(task, now = Date.now(), { timeoutMs = PLAN_IDLE_MS, maxRetries: maxRetries = PLAN_MAX_RETRIES } = {}) {
  if (!task || task.status !== "running") return null;
  const sinceMs = Date.parse(String(task.runningSince ?? ""));
  if (!Number.isFinite(sinceMs)) return null;
  const limit = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : PLAN_IDLE_MS;
  const elapsedMs = Number(now) - sinceMs;
  if (!(elapsedMs >= limit)) return null;
  const retries = Number.isFinite(Number(task.retries)) && Number(task.retries) > 0 ? Math.floor(Number(task.retries)) : 0;
  const max = Number.isFinite(Number(maxRetries)) && Number(maxRetries) >= 0 ? Math.floor(Number(maxRetries)) : PLAN_MAX_RETRIES;
  return { action: retries < max ? "reintentar" : "error", retries, elapsedMs: elapsedMs };
}

/** Root folder of the plans of a configuration. */
export function plansPath(dir) {
  return path.join(dir, "plans");
}

/** Folder of a plan: `<config>/plans/<shortSessionId>`. */
export function planFolder(dir, sessionId) {
  return path.join(plansPath(dir), shortSessionId(sessionId));
}

/**
 * Plans of T3 threads that are not OpenCode threads (Claude, Antigravity, Pi…): they have no
 * `ses_…`, so their key is `t3:<threadId>`. They are driven by the T3 watchdog (lib/plan-t3.mjs,
 * inside the UI server), not by the OpenCode plugin.
 */
export const THREAD_PREFIX = "t3:";

/** Plan key of a T3 thread (`t3:<threadId>`). */
export function threadKey(threadId) {
  const id = String(threadId ?? "").trim();
  return id ? `${THREAD_PREFIX}${id}` : "";
}

/** Is the key a T3 thread key (not an OpenCode `ses_…` session)? */
export function isThreadKey(key) {
  const c = String(key ?? "");
  return c.startsWith(THREAD_PREFIX) && c.length > THREAD_PREFIX.length;
}

/** `t3:<threadId>` -> `<threadId>` ("" if it is not a thread key). */
export function threadFromKey(key) {
  return isThreadKey(key) ? String(key).slice(THREAD_PREFIX.length) : "";
}

/** Is it a valid plan key (OpenCode `ses_…` or T3 `t3:<thread>`)? */
export function validKey(key) {
  const c = String(key ?? "");
  return /^ses_[A-Za-z0-9]+$/.test(c) || (isThreadKey(c) && /^t3:[A-Za-z0-9:%._-]{1,300}$/.test(c));
}

/**
 * `ses_abc123def` -> `abc123def` (short, safe folder name).
 * `t3:<threadId>` -> `t3-<last 32 alphanumerics>`: a UUID fits whole and child threads
 * (`thread:delegated-task:…:<uuid>`) are told apart by their final uuid. Same rule as the
 * native panel. The "sin-sesion" fallback folder name is shared with the plugin (do not rename alone).
 */
export function shortSessionId(sessionId) {
  if (isThreadKey(sessionId)) {
    const clean = threadFromKey(sessionId).replace(/[^A-Za-z0-9]/g, "");
    return clean ? `t3-${clean.slice(-32)}` : "sin-sesion";
  }
  return String(sessionId ?? "")
    .replace(/^ses_/, "")
    .replace(/[^A-Za-z0-9_-]/g, "")
    .slice(0, 24) || "sin-sesion";
}

/** Slug of a title for the file name (no accents, hyphens, max 40). */
export function slug(text) {
  const base = String(text ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return base || "tarea"; // same fallback as the plugin and the native panel (shared file names)
}

/** File name of a task: `t01-slug.md` (the number is the creation number). */
export function fileName(order, title) {
  const n = String(Math.max(1, Number(order) || 1)).padStart(2, "0");
  return `t${n}-${slug(title)}.md`;
}

// ------------------------------------------------------------------ frontmatter

/** Serializes a scalar value for the frontmatter (always quoted if it has oddities). */
function yamlValue(v) {
  const s = String(v ?? "");
  if (!s) return '""';
  if (/^[A-Za-z0-9_./:-]+$/.test(s) && !s.includes(": ")) return s;
  return JSON.stringify(s);
}

function yamlRead(v) {
  const s = String(v ?? "").trim();
  if (!s) return "";
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

/** Writes frontmatter + body. `extra` keeps unknown fields when rewriting. */
export function composeMd(task, body, extra = {}) {
  const fields = {
    id: task.id,
    title: task.title,
    session: task.session,
    destination: task.destination || "auto",
    fallback: task.fallback || "",
    status: task.status || "draft",
    order: task.order,
    createdAt: task.createdAt,
    runningSince: task.runningSince || "",
    retries: Number(task.retries) > 0 ? Number(task.retries) : "",
    // Who runs the task when the watchdog launches it in a child session (parallel path):
    // `childSession` is the child's sessionID and `viaChild` says it came from that path. The state
    // «running + childSession» is the signal that a child is working (and that the
    // parent orchestrator must not delegate the same thing by hand).
    childSession: task.childSession || "",
    viaChild: task.viaChild === true ? "true" : "",
    ...extra,
  };
  const lines = ["---"];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null || v === "") continue;
    lines.push(`${k}: ${yamlValue(v)}`);
  }
  lines.push("---", "", String(body ?? "").trim(), "");
  return lines.join("\n");
}

/** Splits frontmatter and body. Tolerant: if there is no frontmatter, everything is body. */
export function readMd(text) {
  const rawText = String(text ?? "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const m = rawText.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { fields: {}, body: rawText.trim() };
  const fields = {};
  for (const line of m[1].split("\n")) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    fields[line.slice(0, i).trim()] = yamlRead(line.slice(i + 1));
  }
  // Older task files may carry Spanish field names (`titulo`, `estado`, `sesionHija`…).
  return { fields: migrateLegacyKeys(fields), body: rawText.slice(m[0].length).trim() };
}

// ------------------------------------------------------------------ shared document

/** Path of session-context.json (plan index, target and note). */
export function contextPath(dir) {
  return path.join(dir, "session-context.json");
}

/** Reads session-context.json without throwing. */
export function loadDoc(dir) {
  const file = contextPath(dir);
  if (!fs.existsSync(file)) return { doc: { version: 1, sessions: {} }, exists: false, file };
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("not an object");
    const doc = migrateLegacyKeys(raw);
    // `sesiones` (older versions) is not in the shared key table: it is read here.
    if (!doc.sessions && doc["sesiones"] && typeof doc["sesiones"] === "object") doc.sessions = doc["sesiones"];
    delete doc["sesiones"];
    if (!doc.sessions || typeof doc.sessions !== "object") doc.sessions = {};
    return { doc, exists: true, file };
  } catch {
    return {
      doc: { version: 1, sessions: {} },
      exists: true,
      file,
      error: L("session-context.json is not valid", "session-context.json no es válido"),
    };
  }
}

/** Saves session-context.json (backup + atomic). A corrupt JSON is NEVER overwritten. */
export function saveDoc(dir, doc, { dryRun = false } = {}) {
  return withLock(dir, () => {
    const file = contextPath(dir);
    const content = JSON.stringify(doc, null, 2) + "\n";
    if (fs.existsSync(file)) {
      const previous = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
      if (previous.trim()) {
        let valid = false;
        try {
          const raw = JSON.parse(previous);
          valid = !!raw && typeof raw === "object" && !Array.isArray(raw);
        } catch {}
        if (!valid) {
          throw new CoreError(
            L(
              `${file} is not valid JSON; it is not overwritten (fix it or delete it before saving the plan).`,
              `${file} no es JSON válido; no se pisa (corrígelo o bórralo antes de guardar el plan).`,
            ),
          );
        }
      }
      if (previous.replace(/\r\n/g, "\n") === content) {
        return { changed: false, backup: null, file };
      }
    }
    const backup = copyBackup(file, dryRun);
    writeAtomic(file, content, { dryRun });
    return { changed: true, backup, file };
  });
}

// ------------------------------------------------------------------ plan: reading

function readManifest(folder) {
  const file = path.join(folder, "plan.json");
  if (!fs.existsSync(file)) return null;
  try {
    const raw = migrateLegacyKeys(JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")));
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.tasks)) return null;
    return raw;
  } catch {
    return null;
  }
}

/**
 * Effective plan of a session. The .md files win over the manifest: if the user edited the
 * file by hand, the file is read. Returns:
 *   { exists, sessionId, folder, status, confirmedAt, summary,
 *     tasks: [{id,title,prompt,file,order,status,destination,fallback,childSession,viaChild}] }
 */
export function readPlan(dir, sessionId) {
  const folder = planFolder(dir, sessionId);
  const manifest = readManifest(folder);
  const { doc } = loadDoc(dir);
  const session = doc.sessions?.[sessionId] ?? null;
  const index = Array.isArray(session?.plan) ? session.plan : [];

  if (!manifest && !index.length) {
    return { exists: false, sessionId: sessionId, folder: folder, status: "draft", confirmedAt: null, summary: "", tasks: [] };
  }

  // Union: manifest (with file path) + index from session-context.json (old plans).
  const byId = new Map();
  for (const t of manifest?.tasks ?? []) {
    if (!t || !t.id) continue;
    byId.set(String(t.id), {
      id: String(t.id),
      title: String(t.title ?? ""),
      prompt: "",
      file: t.file ? String(t.file) : "",
      order: Number(t.order) || byId.size + 1,
      status: TASK_STATES.has(normalizeTaskStatus(t.status)) ? normalizeTaskStatus(t.status) : "pending",
      destination: String(t.destination ?? t["destino"] ?? "auto"),
      fallback: String(t.fallback ?? t["respaldo"] ?? ""),
      suggested: t.suggested === true,
      createdAt: t.createdAt ?? null,
      runningSince: t.runningSince ? String(t.runningSince) : null,
      retries: Number(t.retries) > 0 ? Math.floor(Number(t.retries)) : 0,
      childSession: t.childSession ? String(t.childSession) : null,
      viaChild: t.viaChild === true,
    });
  }
  for (const t of index) {
    if (!t || !t.id) continue;
    const id = String(t.id);
    const previous = byId.get(id);
    const indexFile = t.file ? String(t.file) : "";
    const indexFileValid = !!indexFile && fs.existsSync(path.join(dir, indexFile));
    if (previous && previous.file) {
      // The index may point to a newer .md (e.g. the plan was regenerated and the
      // manifest lagged behind): if that file exists, the index's one wins.
      if (indexFileValid && indexFile !== previous.file) {
        previous.file = indexFile;
        if (t.title) previous.title = String(t.title);
        if (t.status && TASK_STATES.has(normalizeTaskStatus(t.status))) previous.status = normalizeTaskStatus(t.status);
        if (t.destination) previous.destination = String(t.destination);
        if (t.fallback !== undefined) previous.fallback = String(t.fallback || "");
        if (t.order) previous.order = Number(t.order) || previous.order;
        if (t.runningSince) previous.runningSince = String(t.runningSince);
        if (Number(t.retries) > 0) previous.retries = Math.floor(Number(t.retries));
        if (t.childSession !== undefined) previous.childSession = String(t.childSession || "") || null;
        if (t.viaChild !== undefined) previous.viaChild = t.viaChild === true;
      } else {
        // The manifest already has a path: fill in the missing fields.
        if (!previous.destination || previous.destination === "auto") previous.destination = String(t.destination ?? previous.destination);
        if (!previous.fallback) previous.fallback = String(t.fallback ?? "");
        if (!previous.runningSince && t.runningSince) previous.runningSince = String(t.runningSince);
        if (!(previous.retries > 0) && Number(t.retries) > 0) previous.retries = Math.floor(Number(t.retries));
        if (!previous.childSession && t.childSession) previous.childSession = String(t.childSession);
        if (!previous.viaChild && t.viaChild === true) previous.viaChild = true;
      }
      continue;
    }
    // Old plan (no files) or a task the manifest does not carry: the prompt lived in the index.
    byId.set(id, {
      id,
      title: String(t.title ?? t.task ?? ""),
      prompt: String(t.prompt ?? t.task ?? ""),
      file: indexFileValid ? indexFile : "",
      order: Number(t.order) || byId.size + 1,
      status: TASK_STATES.has(String(t.status)) ? String(t.status) : "pending",
      destination: String(t.destination ?? t["destino"] ?? "auto"),
      fallback: String(t.fallback ?? t["respaldo"] ?? ""),
      suggested: t.suggested === true,
      createdAt: t.createdAt ?? null,
      runningSince: t.runningSince ? String(t.runningSince) : null,
      retries: Number(t.retries) > 0 ? Math.floor(Number(t.retries)) : 0,
      childSession: t.childSession ? String(t.childSession) : null,
      viaChild: t.viaChild === true,
    });
  }

  // The .md files are the source of truth: frontmatter and body override the manifest.
  for (const t of byId.values()) {
    if (!t.file) continue;
    const filePath = path.join(dir, t.file);
    if (!fs.existsSync(filePath)) continue;
    try {
      const { fields, body } = readMd(fs.readFileSync(filePath, "utf8"));
      if (fields.title) t.title = String(fields.title);
      if (fields.destination) t.destination = String(fields.destination);
      if (fields.fallback !== undefined) t.fallback = String(fields.fallback || "");
      if (fields.status && TASK_STATES.has(normalizeTaskStatus(fields.status))) t.status = normalizeTaskStatus(fields.status);
      if (fields.order) t.order = Number(fields.order) || t.order;
      if (fields.runningSince !== undefined) t.runningSince = String(fields.runningSince || "") || null;
      if (fields.retries !== undefined) t.retries = Math.max(0, Math.floor(Number(fields.retries) || 0));
      // `viaChild` is stored as text (`true`) in the frontmatter; in memory it is a boolean.
      if (fields.childSession !== undefined || fields["sesionHija"] !== undefined) {
        t.childSession = String(fields.childSession ?? fields["sesionHija"] ?? "") || null;
      }
      if (fields.viaChild !== undefined || fields["viaHija"] !== undefined) {
        const v = fields.viaChild ?? fields["viaHija"];
        t.viaChild = v === "true" || v === true;
      }
      t.prompt = body;
    } catch {}
  }

  const tasks = [...byId.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  return {
    exists: true,
    sessionId: sessionId,
    folder: folder,
    summary: String(manifest?.summary ?? session?.planSummary ?? ""),
    // The state lives in the index (session-context.json). If it is missing (old file or index
    // overwritten by hand), it is taken from the plan.json manifest; with neither, confirmed
    // (behavior of old plans, which had no states).
    status: PLAN_STATES.has(normalizePlanStatus(session?.planStatus))
      ? String(session.planStatus)
      : PLAN_STATES.has(normalizePlanStatus(manifest?.status))
        ? String(manifest.status)
        : "confirmed",
    confirmedAt: session?.confirmedAt ?? null,
    lastPromptAt: session?.lastPromptAt ?? null,
    planError: typeof session?.planError === "string" ? session.planError : "",
    tasks,
  };
}

// ------------------------------------------------------------------ automatic cleanup

/** Last moment a plan changed: its files' dates and the index's marks (0 if unknown). */
function planLastChange(folder, session) {
  const times = [session?.confirmedAt, session?.lastPromptAt].map((v) => Date.parse(v ?? "") || 0);
  try {
    for (const name of fs.readdirSync(folder)) {
      if (/\.(md|json)$/i.test(name)) times.push(fs.statSync(path.join(folder, name)).mtimeMs);
    }
  } catch {}
  return Math.max(0, ...times);
}

/**
 * Deletes the plans that finished or were cancelled more than `limitMs` ago (setting
 * `cleanupAfter`): their folder and their entry in the index. The conversation's own data
 * (chosen destination, note) is kept. Plans that are open, or whose date is unknown, stay.
 * Returns the keys of the deleted plans.
 */
export function cleanOldPlans(dir, limitMs, { now = Date.now() } = {}) {
  if (!(limitMs > 0)) return [];
  return withLock(dir, () => {
    const { doc, error } = loadDoc(dir);
    if (error) return []; // unreadable index: without it, it is not known which plans are open
    const keys = new Set(Object.keys(doc.sessions));
    try {
      for (const name of fs.readdirSync(plansPath(dir))) {
        const manifest = readManifest(path.join(plansPath(dir), name));
        if (manifest?.session) keys.add(String(manifest.session));
      }
    } catch {}
    const deleted = [];
    for (const key of keys) {
      if (!validKey(key)) continue;
      const plan = readPlan(dir, key);
      if (!plan.exists || !["finished", "cancelled"].includes(normalizePlanStatus(plan.status))) continue;
      if (plan.tasks.some((t) => t.status === "running")) continue;
      const last = planLastChange(plan.folder, doc.sessions[key]);
      if (!last || now - last < limitMs) continue;
      fs.rmSync(plan.folder, { recursive: true, force: true });
      deleted.push(key);
      const session = doc.sessions[key];
      if (!session) continue;
      // `planEstado` and `actualizado` are left in the index by the versions in Spanish.
      for (const field of ["plan", "planStatus", "planEstado", "planSummary", "planDestination", "planError", "confirmedAt", "lastPromptAt"]) {
        delete session[field];
      }
      const empty = Object.entries(session).every(([k, v]) => !v || ["updated", "actualizado"].includes(k) || (k === "destination" && v === "auto"));
      if (empty) delete doc.sessions[key];
    }
    if (deleted.length) saveDoc(dir, doc);
    return deleted;
  });
}

/** Is any task running? (the watcher must not resend the prompt meanwhile). */
export function hasRunningTask(plan) {
  return (plan?.tasks ?? []).some((t) => t.status === "running");
}

/**
 * Is the plan being executed by child sessions in parallel? true if any task is
 * `running` **with `childSession`**: the parallel watchdog already created a child session per task and the
 * parent orchestrator must NOT delegate the same thing by hand (the work would be duplicated).
 *
 * In the sequential path the running task has no `childSession` (the orchestrator itself runs it
 * when the watchdog asks): there the parent should delegate. The plugin repeats this
 * function on purpose (it is copied standalone) and the suites compare both.
 */
export function planByChildren(plan) {
  return tasksByChildren(plan).length > 0;
}

/** Tasks of the plan that a child session is running right now (for messages and the UI). */
export function tasksByChildren(plan) {
  // Accepts the plan ({ tasks }) or the task list: the plugin works with the list.
  const tasks = Array.isArray(plan) ? plan : (plan?.tasks ?? []);
  return tasks.filter((t) => t?.status === "running" && !!String(t?.childSession ?? "").trim());
}

/** First pending task of the plan (or null). */
export function firstPending(plan) {
  return (plan?.tasks ?? []).find((t) => t.status === "pending") ?? null;
}

// ------------------------------------------------------------------ plan conflicts
//
// Conflict heuristic for PARALLEL execution of a plan (setting `parallelPlan`).
// Simple and conservative on purpose — better to serialize too much than to clobber work:
//
//   * From each task we extract «path tokens»: words of the prompt (and title) that
//     contain `/` or `\` (paths with at least one separator, not purely numeric like
//     dates or ratios) or that end in `.ext` (a bare file with an alphabetic extension).
//   * They are normalized: `\` → `/`, no leading `./`, lowercase, no trailing slashes/globs
//     (same as `coordination.mjs`: `src/**` and `src/` are `src`). For each token we keep
//     the full path and its BASE (file name or last segment).
//   * Two tasks CONFLICT if they share a path (or one path is a directory prefix of
//     the other) or if they share the BASE. That is why `src/a/index.ts` and `src/b/index.ts` are
//     clash even if they are different files.
//
// Known limit: shared resources that are not mentioned as a path are not detected
// (e.g. two tasks using the same database without naming a file). With
// `parallelPlan: false` the whole plan runs serially and the heuristic is not used.
//
// The plugin (`opencode/plugins/abliterated-optimizer.js`) duplicates these two functions on
// purpose (it is copied standalone and cannot import the core); the tests compare both.

const RE_TOKEN_NUMERIC_ONLY = /^[\d./:_-]+$/; // dates, ratios, «14/12/2026»: not paths
const RE_TOKEN_FILE = /^[^.\s/\\]+(\.[A-Za-z]{1,10})+$/; // «README.md», «app.js», «a.tar.gz»

/** Path/file tokens mentioned in a text (see the note above). */
export function routeTokens(text) {
  const rawTokens = String(text ?? "").split(/[\s"'`(),;<>[\]{}|]+/);
  const out = [];
  for (let tok of rawTokens) {
    tok = tok.replace(/^[.,;:!?]+/, "").replace(/[.,;:!?]+$/, "");
    if (!tok) continue;
    const hasSeparator = tok.includes("/") || tok.includes("\\");
    const norm = tok
      .replace(/\\/g, "/")
      .replace(/^(\.\.\/)+/, "") // «../src/x.ts» and «src/x.ts» are the same path
      .replace(/^\.\//, "")
      .toLowerCase();
    if (hasSeparator) {
      if (RE_TOKEN_NUMERIC_ONLY.test(norm)) continue;
      const clean = norm.replace(/\/\*+$/g, "").replace(/\/+$/g, "");
      if (!clean || clean === "/") continue;
      out.push({ path: clean, base: clean.slice(clean.lastIndexOf("/") + 1) });
    } else if (RE_TOKEN_FILE.test(norm)) {
      out.push({ path: norm, base: norm });
    }
  }
  return out;
}

/** Do two paths overlap (equal, or one is a directory prefix of the other)? */
function pathsOverlap(a, b) {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Do two plan tasks clash? true if they share any mentioned path/file
 * (full path, directory prefix or base). `a` and `b` are plan tasks
 * ({title, prompt}); the title and prompt of both are examined.
 */
export function tasksConflict(a, b) {
  const textA = `${a?.title ?? ""}\n${a?.prompt ?? ""}`;
  const textB = `${b?.title ?? ""}\n${b?.prompt ?? ""}`;
  const ta = routeTokens(textA);
  const tb = routeTokens(textB);
  if (!ta.length || !tb.length) return false;
  for (const x of ta) {
    for (const y of tb) {
      if (x.base === y.base || pathsOverlap(x.path, y.path)) return true;
    }
  }
  return false;
}

// ------------------------------------------------------------------ plan: writing

function writeManifest(folder, manifest, { dryRun = false } = {}) {
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, "plan.json");
  const content = JSON.stringify(manifest, null, 2) + "\n";
  const backup = copyBackup(file, dryRun);
  writeAtomic(file, content, { dryRun });
  return { file, backup };
}

/** Syncs the session-context.json index with the tasks (paths, not text). */
function syncIndex(dir, sessionId, plan, sessionChanges = {}, { dryRun = false } = {}) {
  const { doc } = loadDoc(dir);
  const prior = doc.sessions?.[sessionId] ?? { destination: "auto", note: "" };
  doc.sessions = doc.sessions || {};
  doc.sessions[sessionId] = {
    ...prior,
    ...sessionChanges,
    plan: plan.tasks.map((t) => ({
      id: t.id,
      title: t.title,
      // `task` is the historical field of the index: without it, context.mjs discards the task.
      task: t.title || t.prompt || "",
      file: t.file,
      order: t.order,
      status: t.status,
      destination: t.destination,
      fallback: t.fallback,
      ...(t.runningSince ? { runningSince: t.runningSince } : {}),
      ...(Number(t.retries) > 0 ? { retries: Number(t.retries) } : {}),
      ...(t.childSession ? { childSession: t.childSession } : {}),
      ...(t.viaChild === true ? { viaChild: true } : {}),
      ...(t.suggested ? { suggested: true } : {}),
    })),
    planStatus: plan.status,
    planSummary: plan.summary || undefined,
    confirmedAt: plan.confirmedAt ?? undefined,
    lastPromptAt: plan.lastPromptAt ?? undefined,
    planError: plan.planError || undefined,
  };
  return saveDoc(dir, doc, { dryRun });
}

/**
 * Creates (or replaces) the plan of a session with the proposed tasks.
 * Writes one .md per task and the manifest; the index stores paths.
 */
export function createPlan(dir, sessionId, opts = {}, opts2 = {}) {
  return withLock(dir, () => createPlanInternal(dir, sessionId, opts, opts2));
}

function createPlanInternal(dir, sessionId, { summary = "", tasks = [], status = "draft" } = {}, { dryRun = false } = {}) {
  const folder = planFolder(dir, sessionId);
  if (!dryRun) fs.mkdirSync(folder, { recursive: true });
  const now = new Date().toISOString();
  const cleanTasks = [];
  tasks.forEach((t) => {
    const title = String(t?.title ?? "").trim();
    const prompt = String(t?.prompt ?? "").trim();
    if (!title || !prompt) return;
    // Sequential ids and order over the VALID tasks: if the raw index is used and an
    // empty task is discarded, gaps remain (e.g. t2 as the first) and a later addition
    // would reuse that id.
    const order = cleanTasks.length + 1;
    const id = `t${order}`;
    const file = path.join(path.relative(dir, folder), fileName(order, title)).replace(/\\/g, "/");
    cleanTasks.push({
      id,
      title,
      prompt,
      file,
      order,
      status: status === "draft" ? "draft" : "pending",
      destination: String(t?.destination ?? t?.["destino"] ?? "auto") || "auto",
      fallback: (t?.fallback ?? t?.["respaldo"]) ? normalizePlanB(t.fallback ?? t["respaldo"]) ?? "" : "",
      suggested: t?.suggested === true,
      createdAt: now,
      session: sessionId,
    });
  });

  if (!cleanTasks.length) {
    return { ok: false, error: L("the plan needs at least one task with a title and a prompt", "el plan necesita al menos una tarea con título y prompt") };
  }

  for (const t of cleanTasks) writeTask(dir, t, t.prompt, { dryRun });

  const plan = { status, summary, confirmedAt: status === "confirmed" ? now : null, tasks: cleanTasks };
  if (!dryRun) {
    writeManifest(
      folder,
      { version: PLANS_VERSION, session: sessionId, summary, status, confirmedAt: plan.confirmedAt, createdAt: now, tasks: cleanTasks },
      { dryRun },
    );
  }
  const idx = syncIndex(dir, sessionId, plan, {}, { dryRun });
  return { ok: true, plan, folder: folder, file: path.join(folder, "plan.json"), backup: idx.backup };
}

/** Rewrites a .md keeping the unknown frontmatter fields. */
function writeTask(dir, t, body, { dryRun = false } = {}) {
  if (!t.file) return null;
  const filePath = path.join(dir, t.file);
  let extra = {};
  if (fs.existsSync(filePath)) {
    try {
      extra = readMd(fs.readFileSync(filePath, "utf8")).fields;
      // `childSession`/`viaChild` are also removed from `extra`: if they were kept, clearing the
      // in-memory child would not be reflected in the file (the old one would stay forever).
      for (const k of [
    "id", "title", "titulo", "session", "sesion", "destination", "destino", "fallback", "respaldo",
    "status", "estado", "order", "orden", "created", "createdAt", "creada", "runningSince", "enCursoDesde", "retries", "reintentos",
    "childSession", "sesionHija", "viaChild", "viaHija",
  ]) {
    delete extra[k];
  }
    } catch {}
  }
  if (dryRun) return null;
  const content = composeMd({ ...t, session: t.session }, body, extra);
  if (writeAtomic(filePath, content, { dryRun: true })) {
    copyBackup(filePath, dryRun);
    writeAtomic(filePath, content, { dryRun });
  }
  return filePath;
}

/** Rebuilds the plan from the manifest + .md (avoids losing manual edits). */
function reloadPlan(dir, sessionId) {
  return readPlan(dir, sessionId);
}

/**
 * Updates a task (title, prompt, target, plan B or status). If the plan was
 * confirmed, it goes back to `draft` and `confirmedAt` is cleared (user's rule).
 */
export function updateTask(dir, sessionId, id, changes = {}, opts = {}) {
  return withLock(dir, () => updateTaskInternal(dir, sessionId, id, changes, opts));
}

function updateTaskInternal(dir, sessionId, id, changes = {}, { dryRun = false } = {}) {
  const plan = reloadPlan(dir, sessionId);
  if (!plan.exists) return { ok: false, error: noPlanError() };
  const t = plan.tasks.find((x) => x.id === String(id));
  if (!t) return { ok: false, error: noTaskError(id) };

  if (changes.title !== undefined) {
    const title = String(changes.title).trim();
    if (!title) return { ok: false, error: L("the title cannot be empty", "el título no puede quedar vacío") };
    t.title = title;
  }
  if (changes.destination !== undefined) t.destination = String(changes.destination).trim() || "auto";
  if (changes.fallback !== undefined) {
    const r = String(changes.fallback).trim();
    const n = r ? normalizePlanB(r) : "";
    if (r && !n) return { ok: false, error: L(`invalid plan B "${r}"`, `plan B inválido "${r}"`) };
    t.fallback = n || "";
  }
  if (changes.status !== undefined) {
    const e = String(changes.status).trim();
    const canonStatus = normalizeTaskStatus(e);
    if (!TASK_STATES.has(canonStatus)) return { ok: false, error: invalidStatusError(e) };
    if (e === "running" && (t.status !== "running" || !t.runningSince)) {
      t.runningSince = new Date().toISOString();
    } else if (e !== "running") {
      t.runningSince = null;
      if (e !== "error") t.retries = 0;
      // Going back to the queue from the UI = the child that had it no longer exists.
      if (e === "pending" || e === "draft") {
        t.childSession = null;
        t.viaChild = false;
      }
    }
    t.status = e;
  }
  const body = changes.prompt !== undefined ? String(changes.prompt) : t.prompt;
  if (!String(body).trim()) return { ok: false, error: L("the prompt cannot be empty", "el prompt no puede quedar vacío") };

  writeTask(dir, { ...t, session: sessionId }, body, { dryRun });
  t.prompt = String(body);

  plan.tasks = plan.tasks.map((x) => (x.id === t.id ? t : x));
  if (plan.status !== "draft") {
    plan.status = "draft";
    plan.confirmedAt = null;
  }
  if (!dryRun) {
    writeManifest(planFolder(dir, sessionId), {
      version: PLANS_VERSION,
      session: sessionId,
      summary: plan.summary,
      status: plan.status,
      confirmedAt: null,
      tasks: plan.tasks,
    });
  }
  const idx = syncIndex(dir, sessionId, plan, { confirmedAt: undefined }, { dryRun });
  return { ok: true, task: t, plan, backup: idx.backup };
}

/** Appends a task to the end of the plan (goes back to draft if it was confirmed). */
export function addTask(dir, sessionId, data = {}, opts = {}) {
  return withLock(dir, () => addTaskInternal(dir, sessionId, data, opts));
}

function addTaskInternal(dir, sessionId, { title, prompt = "", destination = "auto", fallback = "" } = {}, { dryRun = false } = {}) {
  const plan = reloadPlan(dir, sessionId);
  const cleanTitle = String(title ?? "").trim();
  if (!cleanTitle) return { ok: false, error: L("the task title is missing", "falta el título de la tarea") };
  // Free creation number: neither in ids (`tNN`) nor in file names (`tNN-…`). With the
  // last `order` alone, a reordered plan or one with gaps in ids collided (two tasks with
  // the same id or the same .md).
  const usedIds = new Set(plan.tasks.map((x) => String(x.id)));
  const usedFiles = new Set(plan.tasks.map((x) => String(x.file || "")));
  const folder = planFolder(dir, sessionId);
  let order = Math.max(1, (plan.tasks.at(-1)?.order ?? 0) + 1);
  let file = "";
  for (;;) {
    file = path.join(path.relative(dir, folder), fileName(order, cleanTitle)).replace(/\\/g, "/");
    if (!usedIds.has(`t${order}`) && !usedFiles.has(file)) break;
    order++;
  }
  const id = `t${order}`;
  const t = {
    id,
    title: cleanTitle,
    prompt: String(prompt || "").trim() || cleanTitle,
    file,
    order,
    status: "draft",
    destination: String(destination || "auto"),
    fallback: fallback ? normalizePlanB(fallback) ?? "" : "",
    createdAt: new Date().toISOString(),
    session: sessionId,
  };
  if (!dryRun) {
    fs.mkdirSync(planFolder(dir, sessionId), { recursive: true });
    writeTask(dir, t, t.prompt, { dryRun });
  }
  plan.tasks = [...plan.tasks, t];
  plan.status = "draft";
  plan.confirmedAt = null;
  if (!dryRun) {
    writeManifest(planFolder(dir, sessionId), {
      version: PLANS_VERSION,
      session: sessionId,
      summary: plan.summary,
      status: plan.status,
      confirmedAt: null,
      tasks: plan.tasks,
    });
  }
  const idx = syncIndex(dir, sessionId, plan, { confirmedAt: undefined }, { dryRun });
  return { ok: true, task: t, plan, backup: idx.backup };
}

/** Deletes a task and its .md (never leaves the index pointing to a nonexistent file). */
export function deleteTask(dir, sessionId, id, opts = {}) {
  return withLock(dir, () => deleteTaskInternal(dir, sessionId, id, opts));
}

function deleteTaskInternal(dir, sessionId, id, { dryRun = false } = {}) {
  const plan = reloadPlan(dir, sessionId);
  const t = plan.tasks.find((x) => x.id === String(id));
  if (!t) return { ok: false, error: noTaskError(id) };
  if (t.file && !dryRun) {
    try {
      fs.rmSync(path.join(dir, t.file), { force: true });
    } catch {}
  }
  plan.tasks = plan.tasks.filter((x) => x.id !== t.id);
  plan.status = plan.tasks.length ? "draft" : "draft";
  plan.confirmedAt = null;
  if (!dryRun) {
    writeManifest(planFolder(dir, sessionId), {
      version: PLANS_VERSION,
      session: sessionId,
      summary: plan.summary,
      status: plan.status,
      confirmedAt: null,
      tasks: plan.tasks,
    });
  }
  const idx = syncIndex(dir, sessionId, plan, { confirmedAt: undefined }, { dryRun });
  return { ok: true, plan, backup: idx.backup };
}

/** Reorders: takes the ids in the desired order; updates `order` in frontmatter and manifest. */
export function reorderTasks(dir, sessionId, ids = [], opts = {}) {
  return withLock(dir, () => reorderTasksInternal(dir, sessionId, ids, opts));
}

function reorderTasksInternal(dir, sessionId, ids = [], { dryRun = false } = {}) {
  const plan = reloadPlan(dir, sessionId);
  const byId = new Map(plan.tasks.map((t) => [t.id, t]));
  const fresh = [];
  for (const id of ids) {
    const t = byId.get(String(id));
    if (t && !fresh.includes(t)) fresh.push(t);
  }
  for (const t of plan.tasks) if (!fresh.includes(t)) fresh.push(t);
  fresh.forEach((t, i) => {
    t.order = i + 1;
    writeTask(dir, { ...t, session: sessionId }, t.prompt, { dryRun });
  });
  plan.tasks = fresh;
  plan.status = "draft";
  plan.confirmedAt = null;
  if (!dryRun) {
    writeManifest(planFolder(dir, sessionId), {
      version: PLANS_VERSION,
      session: sessionId,
      summary: plan.summary,
      status: plan.status,
      confirmedAt: null,
      tasks: plan.tasks,
    });
  }
  const idx = syncIndex(dir, sessionId, plan, { confirmedAt: undefined }, { dryRun });
  return { ok: true, plan, backup: idx.backup };
}

/**
 * Saves the full plan sent by the UI: updates tasks with a known `id`,
 * adds the new ones (no `id`) and, ONLY if `deleteMissing: true` is passed, deletes those that
 * no longer come (conservative by default: a partial payload does not lose tasks or .md). It does not touch
 * the plan state unless `status` asks for it (confirmed/cancelled/draft).
 *
 * Returns {ok, plan, problems}.
 */
export function saveFullPlan(dir, sessionId, data = {}, opts = {}) {
  return withLock(dir, () => saveFullPlanInternal(dir, sessionId, data, opts));
}

function saveFullPlanInternal(dir, sessionId, { summary, tasks = [], status, removeMissing: deleteMissing = false } = {}, { dryRun = false } = {}) {
  const problems = [];
  const incoming = (Array.isArray(tasks) ? tasks : [])
    .map((t) => {
      const text = String(t?.prompt ?? t?.task ?? "").trim();
      const title = String(t?.title ?? "").trim() || text.slice(0, 60);
      return {
        id: t?.id ? String(t.id) : "",
        title,
        prompt: text || title,
        destination: String(t?.destination ?? "auto").trim() || "auto",
        fallback: t?.fallback ? String(t.fallback).trim() : "",
        status: t?.status ? String(t.status).trim() : "",
      };
    })
    .filter((t) => t.title || t.prompt);
  if (!incoming.length) return { ok: false, problems: [L("the plan needs at least one task", "el plan necesita al menos una tarea")] };

  const plan = reloadPlan(dir, sessionId);
  const existing = new Map(plan.tasks.map((t) => [t.id, t]));
  const seen = new Set();

  // Without `id` the task occupying that position is reused (the editor sends the whole plan),
  // unless its id is expressly claimed by another entry (e.g. a new task reordered
  // above: otherwise two entries would end up pointing to the same task and one would be lost).
  const explicitIds = new Set(incoming.filter((t) => t.id).map((t) => t.id));
  incoming.forEach((t, i) => {
    if (!t.id) {
      const candidate = plan.tasks[i];
      if (candidate && !explicitIds.has(candidate.id) && !seen.has(candidate.id)) {
        t.id = candidate.id;
        seen.add(t.id);
      }
    }
  });

  for (const t of incoming) {
    if (t.id && existing.has(t.id)) {
      seen.add(t.id);
      const current = existing.get(t.id);
      const changes = {};
      if (t.title && t.title !== current.title) changes.title = t.title;
      if (t.prompt && t.prompt !== current.prompt) changes.prompt = t.prompt;
      if (t.destination !== current.destination) changes.destination = t.destination;
      if ((t.fallback || "") !== (current.fallback || "")) changes.fallback = t.fallback;
      if (t.status && TASK_STATES.has(normalizeTaskStatus(t.status)) && normalizeTaskStatus(t.status) !== current.status) {
        changes.status = normalizeTaskStatus(t.status);
      }
      if (!Object.keys(changes).length) continue;
      const r = updateTask(dir, sessionId, t.id, changes, { dryRun });
      if (!r.ok) problems.push(r.error);
    } else {
      const r = addTask(
        dir,
        sessionId,
        { title: t.title || t.prompt.slice(0, 60), prompt: t.prompt || t.title, destination: t.destination, fallback: t.fallback },
        { dryRun },
      );
      if (!r.ok) problems.push(r.error);
      else seen.add(r.task.id);
    }
  }

  // Tasks that no longer come: they are deleted ONLY if the client expressly asks for it
  // (`deleteMissing: true`). By default they are kept: a partial save (or a client
  // that only sends the tasks it touches) must not take with it tasks and .md files that
  // were not in the payload.
  if (deleteMissing === true) {
    for (const t of plan.tasks) {
      if (!seen.has(t.id)) {
        const r = deleteTask(dir, sessionId, t.id, { dryRun });
        if (!r.ok) problems.push(r.error);
      }
    }
  }

  const final = reloadPlan(dir, sessionId);
  if (summary !== undefined) {
    const folder = planFolder(dir, sessionId);
    final.summary = String(summary);
    if (!dryRun) {
      writeManifest(folder, {
        version: PLANS_VERSION,
        session: sessionId,
        summary: final.summary,
        status: final.status,
        confirmedAt: final.confirmedAt,
        tasks: final.tasks,
      });
    }
  }
  if (status && PLAN_STATES.has(normalizePlanStatus(status)) && normalizePlanStatus(status) !== final.status) {
    const r = changePlanStatus(dir, sessionId, status, { dryRun });
    if (!r.ok) problems.push(r.error);
  }
  return { ok: problems.length === 0, plan: reloadPlan(dir, sessionId), problems };
}

/** Changes the plan state (confirmed / cancelled / reopened). */
export function changePlanStatus(dir, sessionId, status, opts = {}) {
  return withLock(dir, () => changePlanStatusInternal(dir, sessionId, status, opts));
}

function changePlanStatusInternal(dir, sessionId, status, { dryRun = false } = {}) {
  status = normalizePlanStatus(status);
  if (!PLAN_STATES.has(status)) return { ok: false, error: L(`invalid plan status "${status}"`, `estado de plan inválido "${status}"`) };
  const plan = reloadPlan(dir, sessionId);
  if (!plan.exists) return { ok: false, error: noPlanError() };

  if (status === "confirmed") {
    if (!plan.tasks.length) return { ok: false, error: L("the plan is empty: add at least one task", "el plan está vacío: añade al menos una tarea") };
    plan.tasks = plan.tasks.map((t) => ({ ...t, status: t.status === "draft" ? "pending" : t.status }));
  }
  if (status === "draft") {
    // Reopen: tasks go back to draft (done and cancelled ones are kept).
    plan.tasks = plan.tasks.map((t) =>
      t.status === "pending" || t.status === "running" || t.status === "error"
        ? { ...t, status: "draft", runningSince: null, retries: 0, childSession: null, viaChild: false }
        : t,
    );
  }
  plan.status = status;
  plan.confirmedAt = status === "confirmed" ? new Date().toISOString() : null;
  if (status === "draft") {
    plan.lastPromptAt = null;
    plan.planError = "";
  }

  for (const t of plan.tasks) writeTask(dir, { ...t, session: sessionId }, t.prompt, { dryRun });
  if (!dryRun) {
    writeManifest(planFolder(dir, sessionId), {
      version: PLANS_VERSION,
      session: sessionId,
      summary: plan.summary,
      status: plan.status,
      confirmedAt: plan.confirmedAt,
      tasks: plan.tasks,
    });
  }
  const idx = syncIndex(
    dir,
    sessionId,
    plan,
    { confirmedAt: plan.confirmedAt ?? undefined, lastPromptAt: plan.lastPromptAt ?? undefined },
    { dryRun },
  );
  return { ok: true, plan, backup: idx.backup };
}

/** Marks a task (`running`, `done`, `cancelled`, `error`…) and syncs the index. */
export function markTask(dir, sessionId, id, status, opts = {}) {
  return withLock(dir, () => markTaskInternal(dir, sessionId, id, status, opts));
}

function markTaskInternal(dir, sessionId, id, status, { dryRun = false, now: now = new Date().toISOString(), retries, childSession } = {}) {
  const plan = reloadPlan(dir, sessionId);
  const t = plan.tasks.find((x) => x.id === String(id));
  if (!t) return { ok: false, error: noTaskError(id) };
  status = normalizeTaskStatus(status);
  if (!TASK_STATES.has(status)) return { ok: false, error: invalidStatusError(status) };
  if (status === "running") {
    // Stamps the start of the work in progress (basis of the watchdog timeout); if it was already
    // running and has a stamp, it is kept.
    if (t.status !== "running" || !t.runningSince) t.runningSince = String(now);
    // Who runs it: the child session that launched it (parallel path) or nobody (it is launched in the
    // plan's session, sequential path). Without this cleanup, a task relaunched serially
    // would keep the previous child and the parent would be blocked by a duplicate that no longer
    // exists (`planByChildren` looks exactly at «running + childSession»).
    const child = typeof childSession === "string" ? childSession.trim() : "";
    t.childSession = child || null;
    t.viaChild = !!child;
  } else {
    t.runningSince = null;
    // When going back to the queue (pending/draft) the child no longer exists: it is forgotten. In the
    // final states the child that did it is kept (trace of who ran it).
    if (status === "pending" || status === "draft") {
      t.childSession = null;
      t.viaChild = false;
    }
    if (status !== "error") t.retries = 0;
  }
  if (retries !== undefined && Number.isFinite(Number(retries))) {
    t.retries = Math.max(0, Math.floor(Number(retries)));
  }
  t.status = status;
  writeTask(dir, { ...t, session: sessionId }, t.prompt, { dryRun });

  plan.tasks = plan.tasks.map((x) => (x.id === t.id ? t : x));
  // All finished (done or cancelled) -> plan finished. A task in `error` keeps
  // the plan `running` (with `planError`) so it is not silently taken as good.
  const openTasks = plan.tasks.filter(
    (x) => x.status === "pending" || x.status === "running" || x.status === "error",
  );
  if (plan.status === "confirmed" || plan.status === "running") {
    plan.status = openTasks.length ? "running" : "finished";
  }
  if (!dryRun) {
    writeManifest(planFolder(dir, sessionId), {
      version: PLANS_VERSION,
      session: sessionId,
      summary: plan.summary,
      status: plan.status,
      confirmedAt: plan.confirmedAt,
      tasks: plan.tasks,
    });
  }
  const idx = syncIndex(dir, sessionId, plan, {}, { dryRun });
  return { ok: true, task: t, plan, backup: idx.backup };
}

/**
 * Applies to the plan the recovery of an abandoned `running` task (decision of
 * `abandonedTask`): `reintentar` sends it back to `pending` with `retries+1` (the watchdog
 * will relaunch it), `error` marks it `error` and leaves the reason in `planError`. This way a plan does not
 * freeze forever with a running task.
 */
export function recoverAbandonedTask(dir, sessionId, id, decision, opts = {}) {
  return withLock(dir, () => recoverAbandonedTaskInternal(dir, sessionId, id, decision, opts));
}

function recoverAbandonedTaskInternal(dir, sessionId, id, decision, { dryRun = false, now: now = new Date().toISOString() } = {}) {
  const plan = reloadPlan(dir, sessionId);
  if (!plan.exists) return { ok: false, error: noPlanError() };
  const t = plan.tasks.find((x) => x.id === String(id));
  if (!t) return { ok: false, error: noTaskError(id) };
  if (t.status !== "running") return { ok: false, error: L("the task is not running", "la tarea no está en_curso") };
  const d = decision ?? abandonedTask(t, Date.parse(String(now)));
  if (!d || !d.action) return { ok: false, error: L("the task is not abandoned", "la tarea no está abandonada") };
  // "retry" is also accepted (the canonical value if the shared marker is renamed).
  if (d.action === "reintentar" || d.action === "retry") {
    t.status = "pending";
    t.runningSince = null;
    // The child that had it is considered lost: the relaunch will decide again who
    // runs it (if not cleared, the parent would be blocked by a child that no longer runs).
    t.childSession = null;
    t.viaChild = false;
    t.retries = (Number(t.retries) || 0) + 1;
    plan.planError = L(
      `The task "${t.id}" did not respond in time; retry ${t.retries}.`,
      `La tarea "${t.id}" no respondió a tiempo; reintento ${t.retries}.`,
    );
  } else {
    t.status = "error";
    t.runningSince = null;
    const retries = Number(t.retries) || 0;
    plan.planError = L(
      `The task "${t.id}" did not respond after ${retries} retry(ies); marked as error.`,
      `La tarea "${t.id}" no respondió tras ${retries} reintento(s); marcada como error.`,
    );
  }
  writeTask(dir, { ...t, session: sessionId }, t.prompt, { dryRun });
  plan.tasks = plan.tasks.map((x) => (x.id === t.id ? t : x));
  const openTasks = plan.tasks.filter(
    (x) => x.status === "pending" || x.status === "running" || x.status === "error",
  );
  if (plan.status === "confirmed" || plan.status === "running") {
    plan.status = openTasks.length ? "running" : "finished";
  }
  if (!dryRun) {
    writeManifest(planFolder(dir, sessionId), {
      version: PLANS_VERSION,
      session: sessionId,
      summary: plan.summary,
      status: plan.status,
      confirmedAt: plan.confirmedAt,
      tasks: plan.tasks,
    });
  }
  const idx = syncIndex(dir, sessionId, plan, {}, { dryRun });
  return { ok: true, task: t, plan, action: d.action, backup: idx.backup };
}

/**
 * Records plan data in the index without touching the tasks: `planError` ("" clears it) and
 * `lastPromptAt`. Used by the T3 watchdog (lib/plan-t3.mjs).
 */
export function notePlan(dir, sessionId, { planError, lastPromptAt } = {}, opts = {}) {
  return withLock(dir, () => {
    const plan = reloadPlan(dir, sessionId);
    if (!plan.exists) return { ok: false, error: noPlanError() };
    if (planError !== undefined) plan.planError = String(planError ?? "");
    if (lastPromptAt !== undefined) plan.lastPromptAt = lastPromptAt ? String(lastPromptAt) : null;
    const idx = syncIndex(dir, sessionId, plan, {}, opts);
    return { ok: true, plan, backup: idx.backup };
  });
}

/** Text sent to the model to execute a task (uses the .md body). Model-facing: English only. */
export function taskPrompt(plan, task, dir) {
  const t = task ?? firstPending(plan);
  if (!t) return "";
  const n = plan.tasks.findIndex((x) => x.id === t.id) + 1;
  const filePath = t.file ? path.join(dir, t.file) : "";
  const lines = [
    `Plan confirmed by the user. Run task ${n} ("${t.title}") NOW.`,
    filePath ? `Full instructions in the file: ${filePath}` : "",
    `Destination: ${t.destination || "auto"}`,
    t.fallback ? `Plan B: ${t.fallback}` : "",
    `When you finish, mark the task with mark_task({ id: "${t.id}", status: "done" }) before moving on to the next one.`,
    "",
    t.prompt || "",
  ];
  return lines.filter((l) => l !== "").join("\n");
}

// ------------------------------------------------------------------ shared error texts (shown in the UI)

function noPlanError() {
  return L("there is no plan for that session", "no hay plan para esa sesión");
}

function noTaskError(id) {
  return L(`the task "${id}" does not exist`, `no existe la tarea "${id}"`);
}

function invalidStatusError(status) {
  return L(`invalid status "${status}"`, `estado inválido "${status}"`);
}
