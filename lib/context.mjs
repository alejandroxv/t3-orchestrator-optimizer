// lib/context.mjs
//
// Per-conversation state (OpenCode session): fixed destination and task plan.
// File: <configuration folder>/session-context.json
//
//   { "version": 1, "sessions": {
//       "ses_xxx": { "destination": "external:claudeAgent/claude-opus-5-5", "updatedAt": "ISO", "note": "",
//                    "plan": [ { "id":"t1", "task":"…", "destination":"auto", "status":"pending" } ] } } }
//
// Files written by older versions with Spanish keys (`sesiones`, `destino`, `tarea`…) are read through
// migrateLegacyKeys.
//
// `destination` accepts (legacy `agente:`/`modelo:`/`externo:` prefixes too):
//   auto                        the usual rules and pairs
//   agent:<name>                an OpenCode subagent
//   model:<provider>/<model>    a subagent with that model forced
//   external:<providerInstanceId>/<model>   a child thread on another T3 Code provider
//
// Written by the UI (and the plugin marks the plan state) and read by the plugin on every
// delegation: a change applies from the NEXT delegation, without restarting OpenCode.
//
// Atomic write (temp file + rename) with a `.bak-<timestamp>` copy before overwriting,
// same as the rest of the package's files. A corrupt JSON is not overwritten when read.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  loadT3AliasIndex,
  withLock,
  copyBackup,
  writeAtomic,
  normalizePlanB,
  normalizeExternalReference,
  L,
  migrateLegacyKeys,
} from "./delegations-core.mjs";

export const CONTEXT_VERSION = 1;
export const TASK_STATES = new Set(["draft", "pending", "running", "done", "error", "cancelled"]);

// Legacy Spanish values -> canonical English ones.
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

export function normalizeTaskStatus(value) {
  const v = String(value ?? "").trim().toLowerCase();
  return LEGACY_TASK_STATES[v] ?? v;
}

const RE_AGENT_CTX = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const RE_PROVIDER_MODEL_CTX = /^[^/\s]+\/[^/\s]+$/;
const RE_EXTERNAL_CTX = /^[^/\s]+\/[^/\s]*$/;

export function contextPath(dir) {
  return path.join(dir, "session-context.json");
}

export function emptyContext() {
  return { version: CONTEXT_VERSION, sessions: {} };
}

/** Validates a session destination. Returns the list of problems (empty if valid). */
export function reviewDestination(value) {
  const d = String(value ?? "").trim();
  if (!d) return [L("the destination cannot be empty (use “auto” for the rules)", "el destino no puede estar vacío (usa «auto» para las reglas)")];
  if (d.toLowerCase() === "auto") return [];
  const i = d.indexOf(":");
  if (i <= 0) {
    return [
      L(
        `invalid destination "${d}" (use auto | agent:<name> | model:<provider/model> | external:<providerInstanceId>/<model>)`,
        `destino inválido "${d}" (usa auto | agent:<nombre> | model:<proveedor/modelo> | external:<providerInstanceId>/<modelo>)`,
      ),
    ];
  }
  const rawType = d.slice(0, i).toLowerCase();
  const type = rawType === "agente" ? "agent" : rawType === "modelo" ? "model" : rawType === "externo" ? "external" : rawType;
  const rest = d.slice(i + 1).trim();
  if (!rest) {
    return [L(`invalid destination "${d}": what goes after “${rawType}:” is missing`, `destino inválido "${d}": falta lo que va después de «${rawType}:»`)];
  }
  if (type === "agent" && !RE_AGENT_CTX.test(rest)) {
    return [
      L(
        `invalid destination "${d}": for “agent” write only the subagent name, without slashes`,
        `destino inválido "${d}": para «agent» escribe solo el nombre del subagente, sin barras`,
      ),
    ];
  }
  if (type === "model" && !RE_PROVIDER_MODEL_CTX.test(rest)) {
    return [L(`invalid destination "${d}": for “model” write provider/model`, `destino inválido "${d}": para «model» escribe proveedor/modelo`)];
  }
  if (type === "external" && !RE_EXTERNAL_CTX.test(rest)) {
    return [
      L(
        `invalid destination "${d}": for “external” write providerInstanceId/model (or providerInstanceId/)`,
        `destino inválido "${d}": para «external» escribe providerInstanceId/modelo (o providerInstanceId/)`,
      ),
    ];
  }
  if (!["agent", "model", "external"].includes(type)) {
    return [
      L(
        `invalid destination "${d}": the type must be auto, agent, model or external`,
        `destino inválido "${d}": el tipo debe ser auto, agent, model o external`,
      ),
    ];
  }
  return [];
}

/** Normalizes a plan task; returns null if invalid. */
function normalizeTask(t, index, aliasIndexes) {
  if (!t || typeof t !== "object" || Array.isArray(t)) return null;
  const task = String(t.task ?? "").trim();
  if (!task) return null;
  const id = String(t.id ?? "").trim() || `t${index + 1}`;
  const inputDestination = String(t.destination ?? "auto").trim() || "auto";
  // An old plan may pin `external:claudeAgent/opus`: it is resolved to the manifest's slug.
  const destination = normalizeExternalReference(inputDestination, aliasIndexes);
  const status = String(t.status ?? "pending").trim().toLowerCase();
  const rawFallback = String(t.fallback ?? "").trim();
  // Link fields with the .md files (written by lib/plans.mjs and read by readPlan and the plugin):
  // if they were lost here, any destination/note save from the UI would leave the index
  // without the .md path, the order, the watcher's stamp (runningSince) or the retries.
  const order = Number(t.order);
  const retries = Number(t.retries);
  return {
    id,
    task: task,
    destination,
    // The task's Plan B: where to retry if the destination refuses. Empty = automatic.
    fallback: rawFallback ? normalizePlanB(rawFallback) ?? "" : "",
    status: TASK_STATES.has(normalizeTaskStatus(status)) ? normalizeTaskStatus(status) : "pending",
    ...(typeof t.title === "string" && t.title.trim() ? { title: t.title } : {}),
    ...(typeof t.file === "string" && t.file.trim() ? { file: t.file } : {}),
    ...(Number.isFinite(order) && order > 0 ? { order: Math.floor(order) } : {}),
    ...(typeof t.runningSince === "string" && t.runningSince.trim() ? { runningSince: t.runningSince } : {}),
    ...(Number.isFinite(retries) && retries > 0 ? { retries: Math.floor(retries) } : {}),
    ...(t.suggested === true ? { suggested: true } : {}),
  };
}

/**
 * Normalizes and validates a plan. Returns {plan, problems}. Problems don't empty the plan:
 * invalid tasks are discarded and a warning is given.
 */
export function reviewPlan(plan, aliasIndexes = loadT3AliasIndex()) {
  const problems = [];
  if (plan === undefined || plan === null) return { plan: [], problems };
  if (!Array.isArray(plan)) return { plan: [], problems: [L("the plan must be a list of tasks", "el plan debe ser una lista de tareas")] };
  const cleaned = [];
  const ids = new Set();
  plan.forEach((t, i) => {
    const task = normalizeTask(t, i, aliasIndexes);
    if (!task) {
      problems.push(L(`task #${i + 1}: the task text is missing`, `tarea #${i + 1}: falta el texto de la tarea`));
      return;
    }
    if (ids.has(task.id)) {
      task.id = `${task.id}-${i + 1}`;
    }
    ids.add(task.id);
    for (const p of reviewDestination(task.destination)) problems.push(L(`task ${task.id}: ${p}`, `tarea ${task.id}: ${p}`));
    if (t.fallback !== undefined && t.fallback !== null && String(t.fallback).trim() && !task.fallback) {
      problems.push(
        L(
          `task ${task.id}: invalid "fallback" (${JSON.stringify(t.fallback)}); use agent:NAME, ` +
            `model:provider/model or external:provider/model`,
          `tarea ${task.id}: "respaldo" inválido (${JSON.stringify(t.fallback)}); usa agent:NOMBRE, ` +
            `modelo:proveedor/modelo o externo:proveedor/modelo`,
        ),
      );
    }
    cleaned.push(task);
  });
  return { plan: cleaned, problems };
}

/** Reads session-context.json without throwing: if corrupt, empty document + error. */
export function loadContext(dir) {
  const file = contextPath(dir);
  if (!fs.existsSync(file)) return { doc: emptyContext(), exists: false, file, error: null };
  let rawText;
  try {
    rawText = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  } catch (e) {
    return { doc: emptyContext(), exists: true, file, error: L(`cannot be read: ${e.message}`, `no se puede leer: ${e.message}`) };
  }
  if (!rawText.trim()) return { doc: emptyContext(), exists: true, file, error: null };
  let raw;
  try {
    raw = JSON.parse(rawText);
  } catch (e) {
    return {
      doc: emptyContext(),
      exists: true,
      file,
      error: L(`${file} is not valid JSON (${e.message}); the rules are used`, `${file} no es JSON válido (${e.message}); se usan las reglas`),
    };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { doc: emptyContext(), exists: true, file, error: L(`${file} does not contain a JSON object`, `${file} no contiene un objeto JSON`) };
  }
  raw = migrateLegacyKeys(raw);
  // `sesiones` (older versions) is not in the shared key table: it is read here.
  const rawSessions = raw.sessions ?? raw["sesiones"];
  const doc = emptyContext();
  const aliasIndexes = loadT3AliasIndex();
  const sessions = rawSessions && typeof rawSessions === "object" && !Array.isArray(rawSessions) ? rawSessions : {};
  for (const [sessionId, value] of Object.entries(sessions)) {
    if (!sessionId || !value || typeof value !== "object" || Array.isArray(value)) continue;
    const inputDestination = String(value.destination ?? value["destino"] ?? "auto").trim() || "auto";
    const destination = normalizeExternalReference(inputDestination, aliasIndexes);
    const { plan } = reviewPlan(value.plan, aliasIndexes);
    doc.sessions[sessionId] = {
      // ALL the session's fields are kept (e.g. `fallback`, which the plugin reads):
      // saving destination/note from the UI must not erase what it doesn't touch.
      ...value,
      destination,
      // Planner destination (Plans tab): only for the “auto” tasks of a plan in
      // progress. Outside the plan it doesn't count (`destination` wins and, if auto, the rules).
      ...(value.planDestination !== undefined
        ? { planDestination: normalizeExternalReference(String(value.planDestination ?? "auto").trim() || "auto", aliasIndexes) }
        : {}),
      updatedAt: value.updatedAt ? String(value.updatedAt) : null,
      note: String(value.note ?? ""),
      plan,
      // The plan state (draft/confirmed/…) and its companions are kept as they are:
      // if they were lost here, any save from the UI would erase the “draft” from the index
      // and the web/panel wouldn't see the plan pending confirmation (reported bug).
      ...(typeof value.planStatus === "string" ? { planStatus: value.planStatus } : {}),
      ...(typeof value.planSummary === "string" ? { planSummary: value.planSummary } : {}),
      ...(value.confirmedAt !== undefined && value.confirmedAt !== null ? { confirmedAt: value.confirmedAt } : {}),
      ...(typeof value.planError === "string" ? { planError: value.planError } : {}),
      ...(typeof value.lastPromptAt === "string" ? { lastPromptAt: value.lastPromptAt } : {}),
    };
  }
  return { doc, exists: true, file, error: null };
}

/** Saves session-context.json (backup + atomic write). */
export function saveContext(dir, doc) {
  return withLock(dir, () => {
    const file = contextPath(dir);
    const content = JSON.stringify(doc, null, 2) + "\n";
    const wouldChange = writeAtomic(file, content, { dryRun: true });
    if (!wouldChange) return { changed: false, backup: null, file };
    const backup = copyBackup(file);
    writeAtomic(file, content);
    return { changed: true, backup, file };
  });
}

/** State of a session (empty shape if absent). Also exposes the plan state. */
export function sessionOf(doc, sessionId) {
  const s = doc?.sessions?.[sessionId];
  if (!s) {
    return {
      destination: "auto",
      planDestination: "auto",
      updatedAt: null,
      note: "",
      plan: [],
      planStatus: "",
      planSummary: "",
      confirmedAt: null,
      planError: "",
    };
  }
  const destination = s.destination ?? s["destino"] ?? "auto";
  return {
    destination,
    planDestination: s.planDestination || "auto",
    updatedAt: s.updatedAt || null,
    note: s.note || "",
    plan: Array.isArray(s.plan) ? s.plan : [],
    // Plan state in the index (draft/confirmed/running/finished/cancelled).
    // "" if the index doesn't carry it (old plan or no plan).
    planStatus: typeof s.planStatus === "string" ? s.planStatus : "",
    planSummary: typeof s.planSummary === "string" ? s.planSummary : "",
    confirmedAt: s.confirmedAt ?? null,
    planError: typeof s.planError === "string" ? s.planError : "",
  };
}

/**
 * Updates a session's destination/note/plan and saves. `changes` is partial.
 * Returns {ok, session, file, changed, backup, problems}.
 */
export function updateSession(dir, sessionId, changes = {}) {
  const id = String(sessionId ?? "").trim();
  if (!id) return { ok: false, problems: [L("the session id is missing", "falta el id de la sesión")] };
  return withLock(dir, () => {
    const problems = [];
    const { doc, error } = loadContext(dir);
    if (error) {
      return { ok: false, problems: [error + L(". Fix or delete the file before saving.", ". Corrige o borra el fichero antes de guardar.")] };
    }

    const previous = sessionOf(doc, id);
    const aliasIndexes = loadT3AliasIndex();
    const inputDestination =
      changes.destination === undefined
        ? previous.destination ?? previous["destino"]
        : String(changes.destination).trim() || "auto";
    const destination = normalizeExternalReference(inputDestination, aliasIndexes);
    problems.push(...reviewDestination(destination));

    let plan = previous.plan;
    if (changes.plan !== undefined) {
      const r = reviewPlan(changes.plan, aliasIndexes);
      plan = r.plan;
      problems.push(...r.problems);
    }
    const note = changes.note === undefined ? previous.note : String(changes.note);
    if (problems.length) return { ok: false, problems };

    // Unique, stable task ids.
    plan = plan.map((t, i) => ({ ...t, id: t.id || `t${i + 1}` }));
    // EVERYTHING that the session already had is kept (planStatus, confirmedAt, planError…):
    // a partial save of destination/note must not erase the plan state from the index.
    const previousRaw = doc.sessions[id] && typeof doc.sessions[id] === "object" ? doc.sessions[id] : {};
    doc.sessions[id] = {
      ...previousRaw,
      destination,
      updatedAt: new Date().toISOString(),
      note,
      plan,
    };
    const res = saveContext(dir, doc);
    return { ok: true, session: doc.sessions[id], file: res.file, changed: res.changed, backup: res.backup };
  });
}

/** Removes a session from the file (in case the user wants to go back to “auto” without a trace). */
export function forgetSession(dir, sessionId) {
  return withLock(dir, () => {
    const { doc, error } = loadContext(dir);
    if (error) return { ok: false, problems: [error] };
    if (!doc.sessions[sessionId]) return { ok: true, changed: false };
    delete doc.sessions[sessionId];
    const res = saveContext(dir, doc);
    return { ok: true, changed: res.changed, file: res.file, backup: res.backup };
  });
}

/** New free task id ("t1", "t2"…). */
export function newTaskId(plan) {
  const used = new Set((plan ?? []).map((t) => String(t?.id ?? "")));
  for (let i = 1; i < 1000; i++) {
    if (!used.has(`t${i}`)) return `t${i}`;
  }
  return `t-${crypto.randomBytes(3).toString("hex")}`;
}
