// lib/threads.mjs
//
// Reads T3 Code and OpenCode conversations and threads, for the UI's
// «Conversaciones» tab and to correlate an OpenCode session (`ses_…`)
// with its T3 thread.
//
// Sources (read-only, opened and closed on every query):
//   ~/.t3/userdata/statev2.sqlite                 (T3 Code: threads, subagents, messages)
//   ~/.local/share/opencode/opencode.db           (OpenCode: sessions, cost and tokens)
//
// Paths overridable for tests:
//   ABLITERATED_OPTIMIZER_T3_DB  statev2.sqlite file (by default, inside ABLITERATED_OPTIMIZER_T3_DIR)
//   ABLITERATED_OPTIMIZER_OPENCODE_DB    opencode.db file
//
// Guarantees:
//   * Never leaves a handle open (it is closed in `finally`).
//   * If a file does not exist or cannot be opened, returns the empty shape ([], null)
//     instead of throwing: the UI must keep working without T3 or OpenCode.
//   * Retries once if SQLite answers SQLITE_BUSY (T3 writes while we read).
//   * Tolerates cycles and orphans when building the tree (visited + loose nodes).
//
// Timings measured on the real database (511 threads, 512 provider-threads, 604 MB):
//   listarProyectos ~11 ms · listConversations(50) ~8 ms · arbolDe ~10 ms
//   hiloParaSesion ~4 ms · detalleSesion ~4 ms. Open and close: 2-9 ms per query.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveT3Dir } from "./delegations-core.mjs";

// `node:sqlite` is loaded lazily and without a static `import` on purpose:
//   * the executable's CommonJS bundle cannot use `import.meta`;
//   * if the runtime does not ship `node:sqlite` (some bun versions), the module still
//     loads and the functions return empty instead of bringing the server down.
let DatabaseSync = null;
let sqliteTried = false;
function dbSync() {
  if (sqliteTried) return DatabaseSync;
  sqliteTried = true;
  try {
    const mod = typeof process.getBuiltinModule === "function" ? process.getBuiltinModule("node:sqlite") : null;
    DatabaseSync = mod && typeof mod.DatabaseSync === "function" ? mod.DatabaseSync : null;
  } catch {
    DatabaseSync = null;
  }
  return DatabaseSync;
}

/** T3 Code state file. */
export function t3DbPath() {
  const forced = process.env.ABLITERATED_OPTIMIZER_T3_DB || process.env.DELEGAR_T3_DB;
  if (forced && String(forced).trim()) return path.resolve(String(forced).trim());
  return path.join(resolveT3Dir(), "statev2.sqlite");
}

/** OpenCode sessions file. */
export function opencodeDbPath() {
  const forced = process.env.ABLITERATED_OPTIMIZER_OPENCODE_DB;
  if (forced && String(forced).trim()) return path.resolve(String(forced).trim());
  return path.join(os.homedir(), ".local", "share", "opencode", "opencode.db");
}

// ------------------------------------------------------------------ tolerant sqlite

const sleep = (ms) => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // Without SharedArrayBuffer (rare): retry without waiting.
  }
};

function isBusy(err) {
  const text = `${err?.code ?? ""} ${err?.message ?? err}`.toLowerCase();
  return text.includes("busy") || text.includes("locked");
}

/**
 * Opens a database read-only and runs `fn(db)`. Returns `fallback` if the file does not
 * exist or cannot be opened. Retries once on SQLITE_BUSY. Never leaves the handle open.
 */
function query(file, fn, fallback) {
  const DB = dbSync();
  if (!DB) return fallback;
  if (!file || !fs.existsSync(file)) return fallback;
  let db = null;
  try {
    db = new DB(file, { readOnly: true });
    for (let attempt = 0; ; attempt++) {
      try {
        return fn(db);
      } catch (e) {
        if (attempt === 0 && isBusy(e)) {
          sleep(40);
          continue;
        }
        throw e;
      }
    }
  } catch {
    return fallback;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Already closed or closed by SQLite: nothing to do.
      }
    }
  }
}

const text = (v) => (v === null || v === undefined ? "" : String(v));
const iso = (v) => (v ? text(v) : null);

function json(value) {
  if (!value || typeof value !== "string") return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ ses_ <-> thread bridge

const RE_SESSION = /ses_[A-Za-z0-9]+/;

/** Extracts the `ses_…` from a provider-thread id (already decoded or with %3A). */
export function sessionFromValue(value) {
  const rawValue = text(value);
  if (!rawValue) return null;
  let decoded = rawValue;
  try {
    decoded = decodeURIComponent(rawValue);
  } catch {
    // The raw value is kept.
  }
  const m = decoded.match(RE_SESSION) ?? rawValue.match(RE_SESSION);
  return m ? m[0] : null;
}

/**
 * `thread_id` -> `ses_…` of all provider-threads (a single query).
 * The first occurrence per thread is kept (the list comes from most recent to oldest).
 * Needed because in root threads the active provider-thread may be `pending:run:…`
 * and the real `ses_` is only in the provider_threads payload.
 */
function sessionMap(db) {
  const mapping = new Map();
  try {
    for (const f of db
      .prepare(
        "select thread_id, provider_thread_id, payload_json from orchestration_v2_projection_provider_threads " +
          "order by updated_at desc",
      )
      .all()) {
      if (!f.thread_id || mapping.has(f.thread_id)) continue;
      const session =
        sessionFromValue(f.provider_thread_id) ?? sessionFromValue(json(f.payload_json)?.nativeThreadRef?.nativeId);
      if (session) mapping.set(f.thread_id, session);
    }
  } catch {
    // No provider-threads table: only the bridge via active_provider_thread_id remains.
  }
  return mapping;
}

// ------------------------------------------------------------------ projects and conversations

/** T3 Code projects with their number of root conversations. */
export function listProjects() {
  return query(
    t3DbPath(),
    (db) => {
      const projects = db
        .prepare(
          "select project_id, title, workspace_root, updated_at from projection_projects " +
            "where deleted_at is null order by title collate nocase",
        )
        .all();
      const count = new Map();
      for (const f of db
        .prepare(
          "select project_id, count(*) n from orchestration_v2_projection_threads " +
            "where deleted_at is null and json_extract(payload_json,'$.lineage.parentThreadId') is null " +
            "group by project_id",
        )
        .all()) {
        count.set(f.project_id, Number(f.n));
      }
      return projects.map((p) => ({
        id: text(p.project_id),
        title: text(p.title),
        ruta: text(p.workspace_root),
        conversaciones: count.get(p.project_id) ?? 0,
        actualizada: iso(p.updated_at),
      }));
    },
    [],
  );
}

/** Readable state of a thread: archived, deleted or active. */
function threadState(row) {
  if (row.deleted_at) return "borrado";
  if (row.archived_at) return "archivado";
  return "activo";
}

/**
 * Root conversations (those not hanging from another), with their model, provider and session.
 * Sorted by recent activity. `proyecto` filters by project_id.
 */
export function listConversations({ proyecto: project, limite: limit = 50, incluirArchivados: includeArchived = false } = {}) {
  const cap = Math.max(1, Math.min(1000, Number(limit) || 50));
  return query(
    t3DbPath(),
    (db) => {
      const conditions = [
        "json_extract(t.payload_json,'$.lineage.parentThreadId') is null",
        "t.deleted_at is null",
      ];
      const args = [];
      if (!includeArchived) conditions.push("t.archived_at is null");
      if (project) {
        conditions.push("t.project_id = ?");
        args.push(String(project));
      }
      args.push(cap);
      const rows = db
        .prepare(
          "select t.thread_id, t.project_id, t.title, t.provider_instance_id, t.default_provider, " +
            "t.active_provider_thread_id, t.created_at, t.updated_at, t.archived_at, t.deleted_at, " +
            "json_extract(t.payload_json,'$.modelSelection.model') AS model, " +
            "json_extract(t.payload_json,'$.interactionMode') interaction_mode, p.title proyecto " +
            "from orchestration_v2_projection_threads t " +
            "left join projection_projects p on p.project_id = t.project_id " +
            `where ${conditions.join(" and ")} ` +
            "order by t.updated_at desc limit ?",
        )
        .all(...args);

      const sessions = sessionMap(db);

      // Direct children at once (a single query for all of them).
      const children = new Map();
      for (const h of db
        .prepare(
          "select json_extract(payload_json,'$.lineage.parentThreadId') padre, count(*) n " +
            "from orchestration_v2_projection_threads where deleted_at is null " +
            "and json_extract(payload_json,'$.lineage.parentThreadId') is not null group by 1",
        )
        .all()) {
        children.set(h.padre, Number(h.n));
      }

      return rows.map((f) => ({
        threadId: text(f.thread_id),
        title: text(f.title),
        proyecto: text(f.proyecto) || text(f.project_id),
        proyectoId: text(f.project_id),
        proveedor: text(f.provider_instance_id || f.default_provider),
        provider: text(f.provider_instance_id || f.default_provider),
        model: text(f.model),
        // "default" or "plan": T3's interaction mode (in `plan` the thread is read-only
        // and children cannot escalate: `interaction_mode_escalation_denied`).
        modo: text(f.interaction_mode) || "default",
        ...keys(f, sessions),
        creada: iso(f.created_at),
        actualizada: iso(f.updated_at),
        hijos: children.get(f.thread_id) ?? 0,
        status: threadState(f),
      }));
    },
    [],
  );
}

// ------------------------------------------------------------------ tree

/**
 * Key of a thread's plan and target:
 *   * OpenCode thread with a session → its `ses_…` (driven by the OpenCode plugin);
 *   * any other provider (Claude, Antigravity, Pi…) → `t3:<threadId>` (driven by the
 *     T3 watchdog, lib/plan-t3.mjs).
 * `sessionId` is that key (used by the UI and the /api/sesion/:id routes) and `openCodeSessionId` is the
 * real OpenCode session, if any (cost, tokens, messages).
 */
export function planKeyForThread({ threadId, proveedor: providerName, provider, sesOpenCode: openCodeSessionId }) {
  const providerValue = providerName ?? provider;
  const session = openCodeSessionId ? text(openCodeSessionId) : "";
  if (session && (!providerValue || /^opencode/i.test(text(providerValue)))) return session;
  const id = text(threadId).trim();
  return id ? `t3:${id}` : session || null;
}

function keys(f, sessions) {
  const openCodeSessionId = sessionFromValue(f.active_provider_thread_id) ?? sessions.get(f.thread_id) ?? null;
  const providerName = text(f.provider_instance_id || f.default_provider);
  return { sesId: planKeyForThread({ threadId: f.thread_id, proveedor: providerName, sesOpenCode: openCodeSessionId }), sesOpenCode: openCodeSessionId };
}

/** All minimal threads, indexed by id (one query). */
function allThreads(db, sessions) {
  const rows = db
    .prepare(
      "select t.thread_id, t.title, t.provider_instance_id, t.default_provider, t.active_provider_thread_id, " +
        "t.created_at, t.updated_at, t.archived_at, t.deleted_at, " +
        "json_extract(t.payload_json,'$.lineage.parentThreadId') padre, " +
        "json_extract(t.payload_json,'$.modelSelection.model') AS model " +
        "from orchestration_v2_projection_threads t where t.deleted_at is null",
    )
    .all();
  const mapping = new Map();
  for (const f of rows) {
    mapping.set(f.thread_id, {
      threadId: text(f.thread_id),
      title: text(f.title),
      model: text(f.model),
      proveedor: text(f.provider_instance_id || f.default_provider),
      ...keys(f, sessions),
      padre: f.padre ? text(f.padre) : null,
      creada: iso(f.created_at),
      actualizada: iso(f.updated_at),
      status: threadState(f),
      hijos: [],
    });
  }
  return mapping;
}

/** State of the subagents per child thread (running, completed, failed…). */
function subagentStates(db) {
  const mapping = new Map();
  try {
    for (const f of db
      .prepare(
        "select child_thread_id, status, started_at, completed_at from orchestration_v2_projection_subagents " +
          "where child_thread_id is not null",
      )
      .all()) {
      const previous = mapping.get(f.child_thread_id);
      // The most recent state is kept; "running" wins over any closed state.
      const newest =
        !previous ||
        f.status === "running" ||
        (f.completed_at && previous.terminado && f.completed_at > previous.terminado);
      if (newest) {
        mapping.set(f.child_thread_id, {
          status: text(f.status),
          iniciado: iso(f.started_at),
          terminado: iso(f.completed_at),
        });
      }
    }
  } catch {
    // No subagents table: the tree comes out from lineage only.
  }
  return mapping;
}

/**
 * Tree of a conversation: the requested node and all its descendants.
 * Returns `null` if the thread does not exist. Tolerates cycles (does not repeat nodes) and orphans
 * (a child whose parent is missing hangs from nobody, but the rest is not lost either).
 */
export function treeOf(threadId) {
  const rootId = text(threadId);
  if (!rootId) return null;
  return query(
    t3DbPath(),
    (db) => {
      const sessions = sessionMap(db);
      const threadRows = allThreads(db, sessions);
      if (!threadRows.has(rootId)) return null;
      const subagents = subagentStates(db);

      // Parent -> children index.
      const byParent = new Map();
      for (const h of threadRows.values()) {
        if (!h.padre) continue;
        if (!byParent.has(h.padre)) byParent.set(h.padre, []);
        byParent.get(h.padre).push(h);
      }

      const visited = new Set();
      const build = (id) => {
        const h = threadRows.get(id);
        if (!h || visited.has(id)) return null;
        visited.add(id);
        const sub = subagents.get(id);
        return {
          threadId: h.threadId,
          title: h.title,
          model: h.model,
          proveedor: h.proveedor,
          sesId: h.sesId,
          sesOpenCode: h.sesOpenCode,
          status: sub?.status ? sub.status : h.status,
          creada: h.creada,
          actualizada: h.actualizada,
          hijos: (byParent.get(id) ?? []).map((c) => build(c.threadId)).filter(Boolean),
        };
      };

      return build(rootId);
    },
    null,
  );
}

// ------------------------------------------------------------------ OpenCode session

/** OpenCode session by id (`ses_…`): cost, tokens and times. */
function openCodeSession(sessionId) {
  if (!sessionId) return null;
  return query(
    opencodeDbPath(),
    (db) => {
      let row = null;
      try {
        row = db
          .prepare(
            "select id, parent_id, title, directory, agent, model, cost, tokens_input, tokens_output, " +
              "tokens_reasoning, tokens_cache_read, tokens_cache_write, time_created, time_updated " +
              "from session_v2 where id = ?",
          )
          .get(sessionId);
      } catch {
        return null;
      }
      if (!row) return null;
      let model = text(row.model);
      try {
        const m = JSON.parse(row.model);
        if (m && m.id) model = m.providerID ? `${m.providerID}/${m.id}` : m.id;
      } catch {
        // The text is kept as is.
      }
      const tokens = {
        input: Number(row.tokens_input) || 0,
        output: Number(row.tokens_output) || 0,
        reasoning: Number(row.tokens_reasoning) || 0,
        cacheRead: Number(row.tokens_cache_read) || 0,
        cacheWrite: Number(row.tokens_cache_write) || 0,
      };
      tokens.total = tokens.input + tokens.output + tokens.reasoning;
      return {
        sesId: text(row.id),
        padre: row.parent_id ? text(row.parent_id) : null,
        title: text(row.title),
        carpeta: text(row.directory),
        agent: text(row.agent),
        model,
        coste: Number(row.cost) || 0,
        tokens,
        creada: row.time_created ? new Date(Number(row.time_created)).toISOString() : null,
        actualizada: row.time_updated ? new Date(Number(row.time_updated)).toISOString() : null,
        duracionMs:
          row.time_created && row.time_updated
            ? Math.max(0, Number(row.time_updated) - Number(row.time_created))
            : null,
      };
    },
    null,
  );
}

/** Last messages of a T3 thread (real text from payload_json; search_text is NULL). */
function threadMessages(threadId, limit) {
  if (!threadId) return [];
  return query(
    t3DbPath(),
    (db) => {
      try {
        return db
          .prepare(
            "select role, created_at, json_extract(payload_json,'$.text') as texto " +
              "from orchestration_v2_projection_messages where thread_id = ? " +
              "order by created_at desc limit ?",
          )
          .all(threadId, limit)
          .map((m) => ({ rol: text(m.role), fecha: iso(m.created_at), texto: text(m.texto) }))
          .reverse(); // from oldest to most recent
      } catch {
        return [];
      }
    },
    [],
  );
}

/**
 * Detail of an OpenCode session: cost and tokens (opencode.db) and the last messages of
 * its T3 thread. If the session is not in opencode.db, returns whatever there is of the T3 thread.
 */
export function sessionDetail(sessionId, { mensajes: messageLimit = 20 } = {}) {
  const id = text(sessionId).trim();
  if (!id) return null;
  const limit = Math.max(1, Math.min(200, Number(messageLimit) || 20));
  const thread = threadForSession(id);
  const session = openCodeSession(id);
  if (!session && !thread) return null;
  return {
    sesId: id,
    threadId: thread,
    title: session?.title || "",
    model: session?.model || "",
    coste: session?.coste ?? 0,
    tokens: session?.tokens ?? { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    duracionMs: session?.duracionMs ?? null,
    creada: session?.creada ?? null,
    actualizada: session?.actualizada ?? null,
    mensajes: threadMessages(thread, limit),
    encontradaEnOpenCode: !!session,
  };
}

// ------------------------------------------------------------------ correlation

/**
 * T3 thread of an OpenCode session (`ses_…`). Looks first in the active provider-thread
 * of the threads (the bridge the plugin can read) and, failing that, in the provider-threads table
 * (`pending:run:…` cases, where the `ses_` is only in the payload).
 * Returns the thread_id or null.
 */
export function threadForSession(sessionId) {
  const id = text(sessionId).trim();
  if (!id) return null;
  const pattern = `%native-thread:${id}%`;
  const encodedPattern = `%${encodeURIComponent(`native-thread:${id}`)}%`;
  return query(
    t3DbPath(),
    (db) => {
      const direct = db
        .prepare(
          "select thread_id from orchestration_v2_projection_threads " +
            "where active_provider_thread_id like ? or active_provider_thread_id like ? limit 1",
        )
        .get(pattern, encodedPattern);
      if (direct?.thread_id) return text(direct.thread_id);

      const providerValue = db
        .prepare(
          "select thread_id from orchestration_v2_projection_provider_threads " +
            "where provider_thread_id like ? or provider_thread_id like ? or payload_json like ? limit 1",
        )
        .get(pattern, encodedPattern, `%${id}%`);
      return providerValue?.thread_id ? text(providerValue.thread_id) : null;
    },
    null,
  );
}

// ------------------------------------------------------------------ a thread's subagents

/**
 * Subagents launched by a T3 thread (subagent projection table): those from
 * `delegate_task` (`app_owned`, with a child thread) and the provider's native ones
 * (`provider_native`, e.g. Claude's Agent tool). Each with its title, the text it
 * received, its state (`running`, `completed`, `failed`, `cancelled`, `interrupted`…) and the
 * result if any. It is what the T3 watchdog (lib/plan-t3.mjs) uses to follow the plan's tasks
 * without depending on the model marking them. Read-only; [] if there is no database.
 */
export function threadSubagents(threadId) {
  const id = text(threadId).trim();
  if (!id) return [];
  return query(
    t3DbPath(),
    (db) =>
      db
        .prepare(
          "select s.subagent_id, s.child_thread_id, s.origin, s.status, s.started_at, s.completed_at, " +
            "s.updated_at, s.provider_instance_id, s.payload_json, t.title titulo_hijo " +
            "from orchestration_v2_projection_subagents s " +
            "left join orchestration_v2_projection_threads t on t.thread_id = s.child_thread_id " +
            "where s.thread_id = ? order by s.started_at",
        )
        .all(id)
        .map((f) => {
          let p = {};
          try {
            p = JSON.parse(text(f.payload_json)) ?? {};
          } catch {}
          return {
            id: text(f.subagent_id),
            hilo: f.child_thread_id ? text(f.child_thread_id) : null,
            origin: text(f.origin),
            status: text(f.status),
            title: text(p.title || f.titulo_hijo),
            prompt: text(p.prompt),
            resultado: typeof p.result === "string" ? p.result : "",
            error: typeof p.error === "string" ? p.error : p.error ? JSON.stringify(p.error) : "",
            proveedor: text(f.provider_instance_id || p.providerInstanceId),
            model: text(p.model),
            iniciado: iso(f.started_at),
            terminado: iso(f.completed_at),
            updatedAt: iso(f.updated_at),
          };
        }),
    [],
  );
}

/** Minimal data of a T3 thread (title, provider, model, parent), or null. */
export function getThreadInfo(threadId) {
  const id = text(threadId).trim();
  if (!id) return null;
  return query(
    t3DbPath(),
    (db) => {
      const f = db
        .prepare(
          "select thread_id, title, project_id, provider_instance_id, default_provider, active_provider_thread_id, " +
            "archived_at, deleted_at, json_extract(payload_json,'$.modelSelection.model') modelo, " +
            "json_extract(payload_json,'$.interactionMode') interaction_mode, " +
            "json_extract(payload_json,'$.lineage.parentThreadId') padre " +
            "from orchestration_v2_projection_threads where thread_id = ?",
        )
        .get(id);
      if (!f) return null;
      return {
        threadId: text(f.thread_id),
        title: text(f.title),
        proyectoId: text(f.project_id),
        proveedor: text(f.provider_instance_id || f.default_provider),
        provider: text(f.provider_instance_id || f.default_provider),
        model: text(f.model),
        modo: text(f.interaction_mode) || "default",
        padre: f.padre ? text(f.padre) : null,
        sesOpenCode: sessionFromValue(f.active_provider_thread_id) ?? null,
        sesId: planKeyForThread({
          threadId: f.thread_id,
          proveedor: f.provider_instance_id || f.default_provider,
          sesOpenCode: sessionFromValue(f.active_provider_thread_id),
        }),
        status: threadState(f),
      };
    },
    null,
  );
}
