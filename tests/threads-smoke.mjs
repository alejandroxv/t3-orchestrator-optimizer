#!/usr/bin/env node
// Existing assertions check the Spanish interface texts; checks for English set it themselves.
process.env.ABLITERATED_OPTIMIZER_LANG ??= "es";
// tests/threads-smoke.mjs — smoke tests of lib/threads.mjs, WITHOUT touching the real databases.
//
// Creates two synthetic SQLite databases in a temporary folder with the minimal schema the UI uses
// (threads + subagents + provider_threads + messages + projects, and session_v2) and checks:
// list of roots, 3-level tree, orphans, cycles, thread status (active/archived), getThreadInfo,
// threadForSession with normal `active_provider_thread_id` and with `pending:run`, missing files
// and SQLITE_BUSY.
//
// Usage:  node tests/threads-smoke.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const THREADS_PATH = path.join(ROOT, "lib", "threads.mjs");

let testCount = 0;
let failures = 0;

function check(title, condition, detail) {
  testCount++;
  if (condition) console.log(`  ok    ${title}`);
  else {
    failures++;
    console.log(`  FAIL ${title}${detail ? `\n        -> ${detail}` : ""}`);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "delegar-hilos-"));
const t3db = path.join(tmp, "statev2.sqlite");
const ocdb = path.join(tmp, "opencode.db");

const T = (threadId, { parent = null, root, title = threadId, provider = "opencode", model = "refuseless/x", archived = null, deleted = null, active = null } = {}) => ({
  thread_id: threadId,
  project_id: "p1",
  title,
  default_provider: provider,
  active_provider_thread_id: active,
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-02T00:00:00.000Z",
  archived_at: archived,
  deleted_at: deleted,
  provider_instance_id: provider,
  payload_json: JSON.stringify({
    modelSelection: { model },
    lineage: { parentThreadId: parent, rootThreadId: root ?? parent ?? threadId, relationshipToParent: parent ? "subagent" : null },
  }),
});

// ------------------------------------------------------------------ synthetic T3
{
  const db = new DatabaseSync(t3db);
  db.exec(`
    create table projection_projects (project_id text primary key, title text, workspace_root text, updated_at text, deleted_at text);
    create table orchestration_v2_projection_threads (
      thread_id text primary key, project_id text not null, title text not null, default_provider text not null,
      active_provider_thread_id text, created_at text not null, updated_at text not null, archived_at text,
      deleted_at text, payload_json text not null, provider_instance_id text
    );
    create table orchestration_v2_projection_subagents (
      subagent_id text primary key, thread_id text not null, child_thread_id text, status text not null,
      started_at text, completed_at text, updated_at text not null, payload_json text
    );
    create table orchestration_v2_projection_provider_threads (
      provider_thread_id text primary key, thread_id text, provider_session_id text, status text not null,
      updated_at text not null, payload_json text
    );
    create table orchestration_v2_projection_messages (
      message_id text primary key, thread_id text not null, role text not null, created_at text not null,
      updated_at text not null, payload_json text not null
    );
  `);

  const proj = db.prepare("insert into projection_projects values (?,?,?,?,?)");
  proj.run("p1", "Proyecto Uno", "C:/p1", "2026-01-02T00:00:00.000Z", null);
  proj.run("p2", "Proyecto Dos", "C:/p2", "2026-01-02T00:00:00.000Z", null);

  const th = db.prepare(
    "insert into orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json, provider_instance_id) values (?,?,?,?,?,?,?,?,?,?,?)",
  );
  const put = (row, project = "p1") =>
    th.run(
      row.thread_id,
      project,
      row.title,
      row.default_provider,
      row.active_provider_thread_id,
      row.created_at,
      row.updated_at,
      row.archived_at,
      row.deleted_at,
      row.payload_json,
      row.provider_instance_id,
    );

  // 3-level tree: root -> child -> grandchild.
  put(T("raiz", { title: "Raíz", model: "refuseless/raiz", active: "provider-thread:provider:opencode:native-thread:ses_raiz000" }));
  put(T("hijo", { parent: "raiz", root: "raiz", title: "Hijo", model: "refuseless/hijo", active: "provider-thread:provider:opencode:native-thread:ses_hijo000" }));
  put(T("nieto", { parent: "hijo", root: "raiz", title: "Nieto", model: "refuseless/nieto" }));

  // Root with `pending:run` in the active provider-thread: the `ses_` is in provider_threads.
  put(T("raiz-pending", { title: "Raíz pendiente", model: "refuseless/pend", active: "provider-thread:provider:opencode:native-thread:pending%3Arun%3Athread%3Araiz-pending%3Aordinal%3A1" }));

  // Orphan: its parent does not exist.
  put(T("huerfano", { parent: "no-existe", root: "no-existe", title: "Huérfano" }));

  // Cycle: a <-> b.
  put(T("ciclo-a", { parent: "ciclo-b", root: "ciclo-a", title: "Ciclo A" }));
  put(T("ciclo-b", { parent: "ciclo-a", root: "ciclo-a", title: "Ciclo B" }));

  // Archived, deleted and from another project.
  put(T("archivada", { title: "Archivada", archived: "2026-01-03T00:00:00.000Z" }));
  put(T("borrada", { title: "Borrada", deleted: "2026-01-03T00:00:00.000Z" }));
  put(T("otro-proyecto", { title: "De p2" }), "p2");

  const sub = db.prepare(
    "insert into orchestration_v2_projection_subagents (subagent_id, thread_id, child_thread_id, status, started_at, completed_at, updated_at, payload_json) values (?,?,?,?,?,?,?,?)",
  );
  sub.run("s1", "raiz", "hijo", "completed", "2026-01-01T10:00:00.000Z", "2026-01-01T10:05:00.000Z", "2026-01-01T10:05:00.000Z", "{}");
  sub.run("s2", "hijo", "nieto", "running", "2026-01-01T11:00:00.000Z", null, "2026-01-01T11:00:00.000Z", "{}");

  const pt = db.prepare(
    "insert into orchestration_v2_projection_provider_threads (provider_thread_id, thread_id, provider_session_id, status, updated_at, payload_json) values (?,?,?,?,?,?)",
  );
  pt.run(
    "provider-thread:provider:opencode:native-thread:pending%3Arun%3Athread%3Araiz-pending%3Aordinal%3A1",
    "raiz-pending",
    "provider-session:shared",
    "idle",
    "2026-01-02T00:00:00.000Z",
    JSON.stringify({ nativeThreadRef: { nativeId: "ses_pending0" } }),
  );

  const msg = db.prepare(
    "insert into orchestration_v2_projection_messages (message_id, thread_id, role, created_at, updated_at, payload_json) values (?,?,?,?,?,?)",
  );
  msg.run("m1", "hijo", "user", "2026-01-01T10:00:00.000Z", "2026-01-01T10:00:00.000Z", JSON.stringify({ text: "hola" }));
  msg.run("m2", "hijo", "assistant", "2026-01-01T10:01:00.000Z", "2026-01-01T10:01:00.000Z", JSON.stringify({ text: "hecho" }));
  db.close();
}

// ------------------------------------------------------------------ synthetic OpenCode
{
  const db = new DatabaseSync(ocdb);
  db.exec(`
    create table session_v2 (
      id text primary key, parent_id text, title text, directory text, agent text, model text, cost real,
      tokens_input integer, tokens_output integer, tokens_reasoning integer, tokens_cache_read integer,
      tokens_cache_write integer, time_created integer, time_updated integer
    );
  `);
  db.prepare("insert into session_v2 values (?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
    "ses_hijo000",
    null,
    "Hijo",
    "C:/p1",
    "build",
    JSON.stringify({ id: "x", providerID: "refuseless" }),
    0.5,
    100,
    20,
    5,
    1000,
    0,
    1767225600000,
    1767225660000,
  );
  db.close();
}

process.env.ABLITERATED_OPTIMIZER_T3_DB = t3db;
process.env.ABLITERATED_OPTIMIZER_OPENCODE_DB = ocdb;

const threads = await import(pathToFileURL(THREADS_PATH).href + `?t=${Date.now()}`);

console.log("\n=== Threads: projects and conversations ===");
{
  const projects = threads.listProjects();
  check("lists the projects", projects.length === 2, JSON.stringify(projects));
  check("counts the roots per project", projects.find((p) => p.id === "p1")?.conversations === 3, JSON.stringify(projects));

  const convs = threads.listConversations({ limit: 50 });
  const ids = convs.map((c) => c.threadId);
  check("returns only roots", ids.includes("raiz") && !ids.includes("hijo") && !ids.includes("nieto"), JSON.stringify(ids));
  check("excludes archived and deleted", !ids.includes("archivada") && !ids.includes("borrada"), JSON.stringify(ids));
  check("includes the root with pending:run", ids.includes("raiz-pending"));
  check("brings model and session", convs.find((c) => c.threadId === "raiz")?.model === "refuseless/raiz" && convs.find((c) => c.threadId === "raiz")?.sessionId === "ses_raiz000", JSON.stringify(convs.find((c) => c.threadId === "raiz")));
  check("counts the direct branches", convs.find((c) => c.threadId === "raiz")?.children === 1, JSON.stringify(convs.find((c) => c.threadId === "raiz")));
  check("the project comes out by name", convs.find((c) => c.threadId === "raiz")?.project === "Proyecto Uno");

  const filtered = threads.listConversations({ project: "p2" });
  check("filters by project", filtered.length === 1 && filtered[0].threadId === "otro-proyecto", JSON.stringify(filtered.map((c) => c.threadId)));

  const withArchived = threads.listConversations({ includeArchived: true, limit: 100 });
  check("includeArchived brings the archived one", withArchived.some((c) => c.threadId === "archivada"));
  check("but never the deleted one", !withArchived.some((c) => c.threadId === "borrada"));
  check("thread status: active / archived (English values)", convs.find((c) => c.threadId === "raiz")?.status === "active" && withArchived.find((c) => c.threadId === "archivada")?.status === "archived", JSON.stringify(withArchived.map((c) => [c.threadId, c.status])));

  const info = threads.getThreadInfo("raiz");
  check("getThreadInfo brings the model, the status and the session", info?.model === "refuseless/raiz" && info?.status === "active" && info?.sessionId === "ses_raiz000" && info?.parent === null, JSON.stringify(info));
  check("getThreadInfo of a child carries its parent", threads.getThreadInfo("hijo")?.parent === "raiz" && threads.getThreadInfo("hijo")?.model === "refuseless/hijo", JSON.stringify(threads.getThreadInfo("hijo")));
  check("getThreadInfo of an archived thread: status archived", threads.getThreadInfo("archivada")?.status === "archived", JSON.stringify(threads.getThreadInfo("archivada")));
  check("getThreadInfo of an unknown thread: null", threads.getThreadInfo("no-existe") === null);

  const limited = threads.listConversations({ limit: 2 });
  check("respects the limit", limited.length === 2, String(limited.length));
}

console.log("\n=== Threads: tree ===");
{
  const tree = threads.treeOf("raiz");
  check("the root is the requested node", tree?.threadId === "raiz");
  check("the child hangs off it", tree?.children?.[0]?.threadId === "hijo", JSON.stringify(tree));
  check("the grandchild hangs off it (3 levels)", tree?.children?.[0]?.children?.[0]?.threadId === "nieto", JSON.stringify(tree?.children?.[0]));
  check("the subagent's state takes precedence", tree?.children?.[0]?.status === "completed" && tree?.children?.[0]?.children?.[0]?.status === "running", JSON.stringify(tree?.children?.[0]?.status));
  check("each node carries its session", tree?.children?.[0]?.sessionId === "ses_hijo000", String(tree?.children?.[0]?.sessionId));
  check("the root without a subagent is active", tree?.status === "active", String(tree?.status));

  check("a nonexistent thread returns null", threads.treeOf("no-existe") === null);

  const orphan = threads.treeOf("huerfano");
  check("the orphan is a one-node tree", orphan?.threadId === "huerfano" && orphan.children.length === 0, JSON.stringify(orphan));

  const cycle = threads.treeOf("ciclo-a");
  check("the cycle does not hang forever", !!cycle && cycle.threadId === "ciclo-a", JSON.stringify(cycle));
  check("the cycle does not repeat nodes", cycle.children.length === 1 && cycle.children[0].threadId === "ciclo-b" && cycle.children[0].children.length === 0, JSON.stringify(cycle));
}

console.log("\n=== Threads: ses_ <-> thread bridge ===");
{
  check("threadForSession with active_provider_thread_id", threads.threadForSession("ses_hijo000") === "hijo", String(threads.threadForSession("ses_hijo000")));
  check("threadForSession with pending:run (provider_threads)", threads.threadForSession("ses_pending0") === "raiz-pending", String(threads.threadForSession("ses_pending0")));
  check("threadForSession unknown returns null", threads.threadForSession("ses_nada") === null);
  check("threadForSession empty returns null", threads.threadForSession("") === null);
  check("sessionFromValue decodes %3A", threads.sessionFromValue("provider-thread:x:native-thread:ses_abc123") === "ses_abc123");
}

console.log("\n=== Threads: session detail ===");
{
  const d = threads.sessionDetail("ses_hijo000", { messages: 10 });
  check("finds the session in opencode.db", d?.foundInOpenCode === true, JSON.stringify(d));
  check("brings cost and tokens", d?.cost === 0.5 && d?.tokens?.input === 100 && d?.tokens?.total === 125, JSON.stringify(d?.tokens));
  check("brings the duration", d?.durationMs === 60000, String(d?.durationMs));
  check("brings the T3 thread's messages", d?.messages?.length === 2 && d.messages[0].text === "hola" && d.messages[1].text === "hecho", JSON.stringify(d?.messages));
  check("an unknown session returns null", threads.sessionDetail("ses_nada") === null);
}

console.log("\n=== Threads: missing files ===");
{
  process.env.ABLITERATED_OPTIMIZER_T3_DB = path.join(tmp, "no-existe.sqlite");
  process.env.ABLITERATED_OPTIMIZER_OPENCODE_DB = path.join(tmp, "tampoco.sqlite");
  check("without T3: empty projects", JSON.stringify(threads.listProjects()) === "[]");
  check("without T3: empty conversations", JSON.stringify(threads.listConversations({})) === "[]");
  check("without T3: tree null", threads.treeOf("raiz") === null);
  check("without T3: threadForSession null", threads.threadForSession("ses_x") === null);
  check("without files: detail null", threads.sessionDetail("ses_x") === null);
}

console.log("\n=== Threads: SQLITE_BUSY (database locked by another process) ===");
{
  process.env.ABLITERATED_OPTIMIZER_T3_DB = t3db;
  process.env.ABLITERATED_OPTIMIZER_OPENCODE_DB = ocdb;
  const lock = new DatabaseSync(t3db);
  lock.exec("begin exclusive");
  let threw = false;
  let projects = null;
  try {
    projects = threads.listProjects();
  } catch {
    threw = true;
  }
  lock.exec("rollback");
  lock.close();
  check("a locked database does not throw: returns empty", !threw, "listProjects threw");
  check("and the result is []", JSON.stringify(projects) === "[]", JSON.stringify(projects));
  check("after releasing the lock it reads again", threads.listProjects().length === 2, JSON.stringify(threads.listProjects()));
}

fs.rmSync(tmp, { recursive: true, force: true });

console.log(`\n${testCount - failures}/${testCount} tests passed`);
if (failures) {
  console.log(`${failures} FAILED`);
  process.exit(1);
}
console.log("all OK");
