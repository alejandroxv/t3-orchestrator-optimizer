#!/usr/bin/env node
// Existing assertions check the Spanish interface texts; checks for English set it themselves.
process.env.ABLITERATED_OPTIMIZER_LANG ??= "es";
// tests/plan-t3-smoke.mjs — T3 plans for any provider (outside OpenCode).
//
// Without touching T3 or the real configuration: temporary folder, synthetic T3 SQLite and
// fake dependencies (subagents, sending to the thread). Covers:
//   A) thread keys (`t3:<thread>`) and plan folder
//   B) task destination -> delegate_task target
//   C) watchdog: batch, order to the thread, tracking by the marker, done/retry/error,
//      abandonment, send failure, busy thread, serial
//   D) threadSubagents / getThreadInfo / planKeyForThread with a synthetic database
//   E) «delegations» MCP server over stdio (legacy tool names still callable)
//   F) Claude hook (alwaysPlan)
//   G) interface server: built-in watchdog and routes with `t3:<thread>`
//   H) interface language (uiLanguage), legacy keys and the static L() scan
//
// Usage:  node tests/plan-t3-smoke.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "delegar-plan-t3-"));
// Isolates T3 (alias index, database) from the real installation.
process.env.ABLITERATED_OPTIMIZER_T3_DIR = path.join(tmp, "t3");
process.env.ABLITERATED_OPTIMIZER_T3_DB = path.join(tmp, "t3", "statev2.sqlite");
fs.mkdirSync(process.env.ABLITERATED_OPTIMIZER_T3_DIR, { recursive: true });

const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const plans = await imp("lib/plans.mjs");
const planT3 = await imp("lib/plan-t3.mjs");
const threads = await imp("lib/threads.mjs");
const core = await imp("lib/delegations-core.mjs");
const hook = await imp("hooks/claude-plan-hook.mjs");

let testCount = 0;
let failures = 0;
function check(title, condition, detail) {
  testCount++;
  if (condition) console.log(`  ok    ${title}`);
  else {
    failures++;
    console.log(`  FAIL ${title}${detail !== undefined ? `\n        -> ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
  }
}

function newConfig(title, settings = {}) {
  const dir = path.join(tmp, title);
  fs.mkdirSync(path.join(dir, "agents"), { recursive: true });
  fs.writeFileSync(path.join(dir, "abliterated-optimizer.json"), JSON.stringify({ alwaysPlan: false, ...settings }, null, 2));
  fs.writeFileSync(
    path.join(dir, "destinations.json"),
    JSON.stringify({
      version: 1,
      local: [{ agent: "executor-qwen4", model: "refuseless/qwen4-35b" }],
      external: [{ providerInstanceId: "claudeAgent", model: "claude-opus-5-5" }],
    }),
  );
  fs.writeFileSync(path.join(dir, "agents", "executor-kimi.md"), "---\nmodel: refuseless/kimi-k3.1-pro\n---\nx\n");
  return dir;
}

const THREAD = "0b1c2d3e-4f50-4617-8899-aabbccddeeff";
const KEY = `t3:${THREAD}`;

// ====================================================================== A
console.log("\n=== A) Thread keys ===");
check("threadKey", plans.threadKey(THREAD) === KEY);
check("isThreadKey t3:", plans.isThreadKey(KEY) && !plans.isThreadKey("ses_abc") && !plans.isThreadKey("t3:"));
check("threadFromKey", plans.threadFromKey(KEY) === THREAD && plans.threadFromKey("ses_x") === "");
check("validKey ses_ and t3:", plans.validKey("ses_abc123") && plans.validKey(KEY));
check("validKey rejects garbage", !plans.validKey("t3:a b") && !plans.validKey("../x") && !plans.validKey("ses_a-b"));
check("folder of a full UUID", plans.shortSessionId(KEY) === "t3-0b1c2d3e4f5046178899aabbccddeeff", plans.shortSessionId(KEY));
const childA = "thread:delegated-task:command%3Amcp%3Aaaaa%3Adelegate-task%3A11111111-2222-3333-4444-555555555555";
const childB = "thread:delegated-task:command%3Amcp%3Aaaaa%3Adelegate-task%3A99999999-2222-3333-4444-555555555555";
check("child threads: different folders", plans.shortSessionId(`t3:${childA}`) !== plans.shortSessionId(`t3:${childB}`));
check("OpenCode sessions do not change", plans.shortSessionId("ses_abc123def") === "abc123def");
check("validKey accepts child threads", plans.validKey(`t3:${childA}`));

// ====================================================================== B
console.log("\n=== B) Destination -> target ===");
{
  const dir = newConfig("b");
  const T = (destination) => planT3.taskTarget(dir, { destination });
  check("external", JSON.stringify(T("external:claudeAgent/claude-opus-5-5").target) === JSON.stringify({ providerInstanceId: "claudeAgent", model: "claude-opus-5-5" }), T("external:claudeAgent/claude-opus-5-5"));
  check("agent from destinations.json", JSON.stringify(T("agent:executor-qwen4").target) === JSON.stringify({ providerInstanceId: "opencode", model: "refuseless/qwen4-35b" }));
  check("agent by frontmatter", T("agent:executor-kimi").target?.model === "refuseless/kimi-k3.1-pro");
  check("unknown agent -> error", !!T("agent:nadie").error);
  check("model", JSON.stringify(T("model:refuseless/x").target) === JSON.stringify({ providerInstanceId: "opencode", model: "refuseless/x" }));
  check("model without provider -> error", !!T("model:x").error);
  check("auto without thread destination -> no target", T("auto").target === null && !T("auto").error);
  check("auto inherits the thread's destination", planT3.taskTarget(dir, { destination: "auto" }, "external:claudeAgent/claude-opus-5-5").target?.providerInstanceId === "claudeAgent");
  check("odd destination -> error", !!T("cosa:rara").error);
}

// ====================================================================== C
console.log("\n=== C) Watchdog of a thread plan ===");
function fakes() {
  const f = {
    subs: [],
    sends: [],
    sendOk: true,
    receive: { ok: true },
    subagents: () => f.subs,
    send: async (thread, text) => {
      f.sends.push({ thread: thread, text: text });
      return f.sendOk ? { ok: true } : { ok: false, error: "sin servidor" };
    },
    canReceive: async () => f.receive,
  };
  return f;
}
const task = (plan, id) => plan.tasks.find((t) => t.id === id);
{
  const dir = newConfig("c");
  const r0 = plans.createPlan(dir, KEY, {
    summary: "prueba",
    tasks: [
      { title: "Arreglar src/a.js", prompt: "Edita src/a.js", destination: "external:claudeAgent/claude-opus-5-5" },
      { title: "Docs", prompt: "Escribe docs/b.md", destination: "agent:executor-qwen4" },
      { title: "Test de a", prompt: "Prueba src/a.js otra vez", destination: "auto" },
    ],
  });
  check("plan created as draft", r0.ok && plans.readPlan(dir, KEY).status === "draft");
  check("folder t3-…", fs.existsSync(path.join(dir, "plans", plans.shortSessionId(KEY), "plan.json")));
  check("watchedKeys does not see drafts", planT3.watchedKeys(dir).length === 0);
  plans.changePlanStatus(dir, KEY, "confirmed");
  check("watchedKeys sees the confirmed one", JSON.stringify(planT3.watchedKeys(dir)) === JSON.stringify([KEY]));

  const f = fakes();
  const dep = { dir, key: KEY, subagents: f.subagents, send: f.send, canReceive: f.canReceive };

  // busy thread (waiting for a reply): nothing is sent
  f.receive = { ok: false, reason: "el hilo espera una respuesta" };
  let r = await planT3.reviewThreadPlan(dep);
  check("busy thread: does not send", f.sends.length === 0 && r.waiting, r);
  check("busy thread: tasks stay pending", plans.readPlan(dir, KEY).tasks.every((t) => t.status === "pending"));
  f.receive = { ok: true };

  r = await planT3.reviewThreadPlan(dep);
  let plan = plans.readPlan(dir, KEY);
  check("launches t1 and t2 (t3 conflicts with t1)", r.launched === 2 && task(plan, "t1").status === "running" && task(plan, "t2").status === "running" && task(plan, "t3").status === "pending", plan.tasks.map((t) => `${t.id}:${t.status}`));
  check("a single order to the thread", f.sends.length === 1 && f.sends[0].thread === THREAD);
  const order = f.sends[0]?.text ?? "";
  check("the order carries exact titles", order.includes('"[plan t1] Arreglar src/a.js"') && order.includes('"[plan t2] Docs"'));
  check("the order carries the targets", order.includes('{"providerInstanceId":"claudeAgent","model":"claude-opus-5-5"}') && order.includes('"model":"refuseless/qwen4-35b"'));
  const marker1 = planT3.markOf(KEY, task(plan, "t1"));
  check("the order carries each task's marker", order.includes(marker1) && order.includes(planT3.markOf(KEY, task(plan, "t2"))));
  check("the order includes the prompt", order.includes("Edita src/a.js") && order.includes("delegate_task"));
  check(
    "the order sets interactionMode:default on the children (they never inherit Plan mode)",
    order.includes('interactionMode: \\"default\\"') || order.includes('interactionMode: "default"'),
    order.slice(0, 900),
  );
  check("tasks marked t3:lanzando", task(plan, "t1").childSession === planT3.LAUNCHING);
  check("plan running", plan.status === "running");
  check("the order is in English and uses the TASK delimiters", /Launch NOW/.test(order) && order.includes("<<<TASK t1") && order.includes("TASK t1>>>") && order.includes("[DELEGATED BRIEF]"), order.slice(0, 400));
  check("the order needs no mark_task", /no `mark_task` needed/.test(order));

  // second pass without subagents: nothing new
  r = await planT3.reviewThreadPlan(dep);
  check("no subagents yet: does not resend", f.sends.length === 1 && r.launched === 0);

  // subagents appear (t1 by marker, t2 by title)
  const now = new Date().toISOString();
  f.subs = [
    { id: "n1", thread: "thread:hijo-1", status: "running", title: "otro título", prompt: `${marker1}\nbla`, started: now },
    { id: "n2", thread: "thread:hijo-2", status: "running", title: "[plan t2] Docs", prompt: "reescrito por el modelo", started: now },
    { id: "n0", thread: "thread:viejo", status: "completed", title: "[plan t2] Docs", prompt: "", started: "2020-01-01T00:00:00.000Z" },
  ];
  await planT3.reviewThreadPlan(dep);
  plan = plans.readPlan(dir, KEY);
  check("t1 matched by the marker", task(plan, "t1").childSession === "t3:thread:hijo-1", task(plan, "t1").childSession);
  check("t2 matched by title (not the old one)", task(plan, "t2").childSession === "t3:thread:hijo-2", task(plan, "t2").childSession);
  check("they are still in progress", task(plan, "t1").status === "running" && task(plan, "t2").status === "running");

  // t1 finishes, t2 fails -> t1 done, t2 retry, t3 and t2 are launched
  f.subs[0].status = "completed";
  f.subs[1].status = "failed";
  f.subs[1].error = "boom";
  r = await planT3.reviewThreadPlan(dep);
  plan = plans.readPlan(dir, KEY);
  check("t1 done with its subagent", task(plan, "t1").status === "done" && task(plan, "t1").childSession === "t3:thread:hijo-1", task(plan, "t1"));
  check("t2 retried (retries=1)", task(plan, "t2").retries === 1, task(plan, "t2"));
  check("the order for t2 (r1) and t3 is sent", f.sends.length === 2 && f.sends[1].text.includes("[plan t3]") && f.sends[1].text.includes(`/t2/r1]`), f.sends[1]?.text?.slice(0, 300));
  check("t3 without target inherits", f.sends[1].text.includes("no target"));
  check("the retry clears the notice after sending", plan.planError === "", plan.planError);

  // the old marker r0 of t2 no longer counts; the new t2 (r1) and t3 finish
  plan = plans.readPlan(dir, KEY);
  const marker2 = planT3.markOf(KEY, task(plan, "t2"));
  const marker3 = planT3.markOf(KEY, task(plan, "t3"));
  check("new marker with r1", marker2.endsWith("/t2/r1]"));
  f.subs.push({ id: "n3", thread: "thread:hijo-3", status: "completed", title: "[plan t2] Docs", prompt: marker2, started: new Date().toISOString() });
  f.subs.push({ id: "n4", thread: null, origin: "provider_native", status: "completed", title: "", prompt: `${marker3} x`, started: new Date().toISOString() });
  await planT3.reviewThreadPlan(dep);
  plan = plans.readPlan(dir, KEY);
  check("t2 done with the new subagent", task(plan, "t2").status === "done" && task(plan, "t2").childSession === "t3:thread:hijo-3", task(plan, "t2"));
  check("t3 done with a native subagent (no thread)", task(plan, "t3").status === "done" && task(plan, "t3").childSession === "t3:n4", task(plan, "t3"));
  check("plan finished", plan.status === "finished");
  check("watchedKeys drops it", planT3.watchedKeys(dir).length === 0);
  r = await planT3.reviewThreadPlan(dep);
  check("a finished plan does nothing", r.changes.length === 0 && f.sends.length === 2);
}
{
  // cancelled / exhausted / abandonment / send failure / invalid destination / serial
  const dir = newConfig("c2", { planMaxRetries: 0, planIdleMs: 1000, parallelPlan: false });
  plans.createPlan(dir, KEY, {
    tasks: [
      { title: "uno", prompt: "uno.txt" },
      { title: "dos", prompt: "dos.txt" },
    ],
    status: "confirmed",
  });
  const f = fakes();
  const dep = { dir, key: KEY, subagents: f.subagents, send: f.send, canReceive: f.canReceive };
  f.sendOk = false;
  let r = await planT3.reviewThreadPlan(dep);
  let plan = plans.readPlan(dir, KEY);
  check("send failure: goes back to pending", task(plan, "t1").status === "pending" && !task(plan, "t1").childSession);
  check("send failure: the reason remains", /No se pudo mandar la orden/.test(plan.planError), plan.planError);
  f.sendOk = true;
  r = await planT3.reviewThreadPlan(dep);
  plan = plans.readPlan(dir, KEY);
  check("serial: only t1", r.launched === 1 && task(plan, "t2").status === "pending");
  // abandonment: the deadline passes without a subagent, without retries -> error
  r = await planT3.reviewThreadPlan({ ...dep, now: Date.now() + 5000 });
  plan = plans.readPlan(dir, KEY);
  check("no subagent after the deadline: error (0 retries)", task(plan, "t1").status === "error", task(plan, "t1"));
  check("a task in error does not block the others in serial", task(plan, "t2").status === "running", task(plan, "t2"));
  // t2 cancelled by the user
  plan = plans.readPlan(dir, KEY);
  f.subs = [{ id: "x", thread: "thread:x", status: "cancelled", title: "", prompt: planT3.markOf(KEY, task(plan, "t2")), started: new Date().toISOString() }];
  await planT3.reviewThreadPlan(dep);
  plan = plans.readPlan(dir, KEY);
  check("cancelled subagent -> error with notice", task(plan, "t2").status === "error" && /se canceló/.test(plan.planError), plan.planError);
  check("with errors the plan is not considered finished", plan.status === "running");
}
{
  const dir = newConfig("c3");
  plans.createPlan(dir, KEY, { tasks: [{ title: "x", prompt: "y", destination: "agent:fantasma" }], status: "confirmed" });
  const f = fakes();
  await planT3.reviewThreadPlan({ dir, key: KEY, subagents: f.subagents, send: f.send });
  const plan = plans.readPlan(dir, KEY);
  check("invalid destination: error without sending", task(plan, "t1").status === "error" && f.sends.length === 0 && /fantasma/.test(plan.planError), plan.planError);
  check("ses_ plans do not belong to the T3 watchdog", (await planT3.reviewThreadPlan({ dir, key: "ses_abc", subagents: f.subagents, send: f.send })).changes.length === 0);
}
// PLANNER destination (Plans tab -> sessions[key].planDestination): the «auto» tasks
// of the plan inherit it; the conversation's destination is not touched (bug: the «claude» chosen in the
// planner stayed as a fixed destination and also sent in normal mode).
{
  const context = await imp("lib/context.mjs");
  const setCtx = (dir, fields) => {
    const filePath = path.join(dir, "session-context.json");
    const doc = JSON.parse(fs.readFileSync(filePath, "utf8"));
    doc.sessions[KEY] = { ...doc.sessions[KEY], ...fields };
    fs.writeFileSync(filePath, JSON.stringify(doc, null, 2));
  };
  const dirA = newConfig("c3b");
  plans.createPlan(dirA, KEY, { tasks: [{ title: "x", prompt: "y", destination: "auto" }], status: "confirmed" });
  setCtx(dirA, { destination: "auto", planDestination: "external:claudeAgent/claude-opus-5-5" });
  const fa = fakes();
  await planT3.reviewThreadPlan({ dir: dirA, key: KEY, subagents: fa.subagents, send: fa.send, canReceive: fa.canReceive });
  check(
    "planDestination: the plan's «auto» task goes to the planner's destination",
    fa.sends.length === 1 && fa.sends[0].text.includes('{"providerInstanceId":"claudeAgent","model":"claude-opus-5-5"}'),
    fa.sends[0]?.text?.slice(0, 600),
  );
  const ses = context.sessionOf(context.loadContext(dirA).doc, KEY);
  check("planDestination does not contaminate the conversation's destination", ses.destination === "auto" && ses.planDestination === "external:claudeAgent/claude-opus-5-5", ses);
  // Saving destination/note from the UI (normal mode) keeps planDestination and does not promote it.
  const g = context.updateSession(dirA, KEY, { note: "n" });
  const ses2 = context.sessionOf(context.loadContext(dirA).doc, KEY);
  check("saving the session keeps planDestination without moving it to destination", g.ok && ses2.destination === "auto" && ses2.planDestination === "external:claudeAgent/claude-opus-5-5", ses2);

  // Planner on «auto»: nothing changes (inherits the thread's destination and, if that is auto, no target).
  const dirB = newConfig("c3c");
  plans.createPlan(dirB, KEY, { tasks: [{ title: "x", prompt: "y", destination: "auto" }], status: "confirmed" });
  setCtx(dirB, { destination: "auto", planDestination: "auto" });
  const fb = fakes();
  await planT3.reviewThreadPlan({ dir: dirB, key: KEY, subagents: fb.subagents, send: fb.send, canReceive: fb.canReceive });
  check(
    "planDestination auto + destination auto: the task inherits the thread's provider (no target)",
    fb.sends.length === 1 && !fb.sends[0].text.includes("providerInstanceId"),
    fb.sends[0]?.text?.slice(0, 600),
  );
}
{
  const dir = newConfig("c4");
  plans.createPlan(dir, KEY, { tasks: [{ title: "x", prompt: "y" }], status: "confirmed" });
  const f = fakes();
  const v = planT3.startWatchdog({ dir, intervalMs: 60000, subagents: f.subagents, send: f.send, canReceive: f.canReceive });
  const output = await v.checkNow();
  check("startWatchdog checks the thread plans", output.length === 1 && f.sends.length === 1, output);
  check("and flags that there is work", v.active());
  const v2 = planT3.startWatchdog({ dir, intervalMs: 60000, subagents: f.subagents, send: f.send, enabled: () => false });
  check("disabled (planT3Threads:false) does not check", (await v2.checkNow()).length === 0);
  v.stop();
  v2.stop();
}

// Fail-closed behavior of «Plan before running» and unreadable settings (LAYER 0/5 audit).
console.log("\n=== C5) alwaysPlan: watchdog fails closed ===");
{
  // 1) Plan confirmed + toggle on: it launches (control).
  const dir = newConfig("c5", { alwaysPlan: true });
  plans.createPlan(dir, KEY, { tasks: [{ title: "x", prompt: "y" }], status: "confirmed" });
  const f = fakes();
  const dep = { dir, key: KEY, subagents: f.subagents, send: f.send };
  const r = await planT3.reviewThreadPlan(dep);
  check("toggle ON + confirmed: launches", r.launched === 1 && f.sends.length === 1, r);

  // 2) Toggle on and plan NOT confirmed: no order goes out.
  const dir2 = newConfig("c5b", { alwaysPlan: true });
  plans.createPlan(dir2, KEY, { tasks: [{ title: "x", prompt: "y" }] }); // draft
  const f2 = fakes();
  const r2 = await planT3.reviewThreadPlan({ dir: dir2, key: KEY, subagents: f2.subagents, send: f2.send });
  check("toggle ON + draft: launches nothing", r2.launched === 0 && f2.sends.length === 0 && /Planificar antes de ejecutar/.test(r2.waiting ?? ""), r2);

  // 3) UNREADABLE settings (broken JSON): it cannot be known whether the toggle is on → it does not launch.
  const dir3 = newConfig("c5c");
  plans.createPlan(dir3, KEY, { tasks: [{ title: "x", prompt: "y" }], status: "confirmed" });
  fs.writeFileSync(path.join(dir3, "abliterated-optimizer.json"), "{ roto");
  const f3 = fakes();
  const r3 = await planT3.reviewThreadPlan({ dir: dir3, key: KEY, subagents: f3.subagents, send: f3.send });
  check("unreadable settings: fail closed (does not launch)", r3.launched === 0 && f3.sends.length === 0 && /ajustes/.test(r3.waiting ?? ""), r3);
  check("unreadable settings: the task stays pending", plans.readPlan(dir3, KEY).tasks[0]?.status === "pending");
}

// «propose a plan» notice to a T3 thread in Plan mode (LAYER B).
console.log("\n=== C6) plan notice for threads in T3 PLAN MODE ===");
{
  const info = (extra = {}) => ({ parent: null, status: "active", mode: "plan", ...extra });
  // The notice only exists with «Plan before running» on (off: see C6g).
  const ON = { alwaysPlan: true };
  const dir = newConfig("c6", ON);
  const f = fakes();
  const base = { dir, key: KEY, send: f.send };

  // Normal mode: nothing is sent (the hook already blocks writing; a notice would wake the thread).
  let r = await planT3.notifyProposePlan({ ...base, threadInfo: () => info({ mode: "default" }) });
  check("normal mode: does not notify", r.notified === false && f.sends.length === 0, r);

  // A subagent (child) never receives the notice: it executes, it does not propose.
  r = await planT3.notifyProposePlan({ ...base, threadInfo: () => info({ parent: "otro" }) });
  check("subagent: does not notify", r.notified === false && f.sends.length === 0, r);

  // Plan mode and no plan: it notifies, and the message asks for propose_plan and to warn about Plan mode.
  r = await planT3.notifyProposePlan({ ...base, threadInfo: () => info() });
  const text = f.sends[0]?.text ?? "";
  check("plan mode without plan: notifies", r.notified === true && f.sends.length === 1, r);
  check("the notice asks for propose_plan", /propose_plan/.test(text) && !/proponer_plan/.test(text), text);
  check("the notice warns the user about T3's PLAN MODE", /T3's PLAN MODE/.test(text) && /interaction_mode_escalation_denied/.test(text), text);
  check("the notice tells the model to reply in the user's language", /Reply to the user in the language they use\./.test(text), text);
  check("the notice records the notification (it is not repeated)", fs.existsSync(planT3.noticesPath(dir)));

  // Second cycle with the same state: it is not repeated.
  r = await planT3.notifyProposePlan({ ...base, threadInfo: () => info() });
  check("does not repeat the notice with the same state", r.notified === false && f.sends.length === 1, r);

  // The legacy record (plans/avisos-plan.json with Spanish keys) is still honoured.
  const dirLegacy = newConfig("c6-legacy", ON);
  fs.mkdirSync(path.join(dirLegacy, "plans"), { recursive: true });
  fs.writeFileSync(path.join(dirLegacy, "plans", "avisos-plan.json"), JSON.stringify({ [KEY]: { estado: "", modo: "plan", en: "2026-01-01T00:00:00.000Z" } }));
  const fl = fakes();
  r = await planT3.notifyProposePlan({ dir: dirLegacy, key: KEY, send: fl.send, threadInfo: () => info() });
  check("legacy notice record: read (with its Spanish keys) and not repeated", r.notified === false && fl.sends.length === 0 && planT3.readNotices(dirLegacy)[KEY]?.mode === "plan", r);
  // A thread status from an older threads.mjs ("activo") still counts as active.
  const dirActivo = newConfig("c6-activo", ON);
  const fa = fakes();
  r = await planT3.notifyProposePlan({ dir: dirActivo, key: KEY, send: fa.send, threadInfo: () => info({ status: "activo" }) });
  check("legacy thread status «activo» counts as active", r.notified === true && fa.sends.length === 1, r);
  r = await planT3.notifyProposePlan({ dir: newConfig("c6-archived", ON), key: KEY, send: fa.send, threadInfo: () => info({ status: "archived" }) });
  check("archived thread: does not notify", r.notified === false && fa.sends.length === 1, r);

  // Thread waiting for a reply: it does not sneak in.
  const f2 = fakes();
  f2.receive = { ok: false, reason: "el hilo espera una aprobación" };
  const dir2 = newConfig("c6b", ON);
  r = await planT3.notifyProposePlan({ dir: dir2, key: KEY, send: f2.send, canReceive: f2.canReceive, threadInfo: () => info() });
  check("busy thread: does not notify", r.notified === false && f2.sends.length === 0 && /aprobación/.test(r.waiting), r);

  // With a confirmed plan the normal watchdog sends, not this notice.
  const dir3 = newConfig("c6c", ON);
  plans.createPlan(dir3, KEY, { tasks: [{ title: "x", prompt: "y" }], status: "confirmed" });
  const f3 = fakes();
  r = await planT3.notifyProposePlan({ dir: dir3, key: KEY, send: f3.send, threadInfo: () => info() });
  check("confirmed plan: does not notify", r.notified === false && f3.sends.length === 0, r);

  // With a draft plan neither: what is missing is the user confirming it.
  const dir4 = newConfig("c6d", ON);
  plans.createPlan(dir4, KEY, { tasks: [{ title: "x", prompt: "y" }] });
  const f4 = fakes();
  r = await planT3.notifyProposePlan({ dir: dir4, key: KEY, send: f4.send, threadInfo: () => info() });
  check("draft: does not notify", r.notified === false && f4.sends.length === 0, r);

  // The built-in watchdog: notifies once and does not repeat on every pass; with the toggle off it does not notify.
  const dirV = newConfig("c6e", { alwaysPlan: true });
  const fv = fakes();
  const deps = {
    intervalMs: 60000,
    subagents: fv.subagents,
    send: fv.send,
    canReceive: fv.canReceive,
    planKeys: () => [KEY],
    threadInfo: () => info(),
  };
  const v = planT3.startWatchdog({ dir: dirV, ...deps });
  await v.checkNow();
  check("watchdog: asks the Plan-mode thread for the plan", fv.sends.length === 1 && /propose_plan/.test(fv.sends[0].text), fv.sends.length);
  await v.checkNow();
  check("watchdog: does not repeat the notice (record on disk)", fv.sends.length === 1, fv.sends.length);
  v.stop();

  const dirOff = newConfig("c6f", { alwaysPlan: false });
  const fo = fakes();
  const vo = planT3.startWatchdog({ dir: dirOff, ...deps, subagents: fo.subagents, send: fo.send });
  await vo.checkNow();
  check("watchdog: with the toggle off it does not notify", fo.sends.length === 0, fo.sends.length);
  vo.stop();

  // Legacy option name `clavesPlan` is still accepted.
  const dirLegacyOpt = newConfig("c6e-legacy", { alwaysPlan: true });
  const fz = fakes();
  const { planKeys: _unused, ...legacyDeps } = deps;
  const vz = planT3.startWatchdog({ dir: dirLegacyOpt, ...legacyDeps, subagents: fz.subagents, send: fz.send, clavesPlan: () => [KEY] });
  await vz.checkNow();
  check("watchdog: legacy option clavesPlan still works", fz.sends.length === 1, fz.sends.length);
  vz.stop();
}

// Regression: with «Plan before running» OFF the main agent works and delegates without a
// plan, so it must NEVER receive «… is enabled… you cannot work or delegate». Before,
// `notifyProposePlan` did not look at the setting (only the watchdog did, once per pass and before an
// async wait), so the notice could go out with the switch off.
console.log("\n=== C6g) alwaysPlan:false never sends the plan notice ===");
{
  const info = () => ({ parent: null, status: "active", mode: "plan" });
  for (const [title, content] of [
    ["c6g-false", JSON.stringify({ alwaysPlan: false })],
    ["c6g-default", "{}"],
  ]) {
    const dir = newConfig(title);
    fs.writeFileSync(path.join(dir, "abliterated-optimizer.json"), content);
    const f = fakes();
    const r = await planT3.notifyProposePlan({ dir, key: KEY, send: f.send, canReceive: f.canReceive, threadInfo: info });
    check(`off (${title}): does not notify`, r.notified === false && f.sends.length === 0, r);
  }

  // Unreadable settings: fail closed here too (it is not claimed that the switch is on).
  const dirBroken = newConfig("c6g-broken", { alwaysPlan: true });
  fs.writeFileSync(path.join(dirBroken, "abliterated-optimizer.json"), "{ broken");
  const fr = fakes();
  const rr = await planT3.notifyProposePlan({ dir: dirBroken, key: KEY, send: fr.send, threadInfo: info });
  check("unreadable settings: does not notify", rr.notified === false && fr.sends.length === 0, rr);

  // Race: on at the start; the user turns it off while checking whether the thread can
  // receive. The notice can no longer go out.
  const dirRace = newConfig("c6g-race", { alwaysPlan: true });
  const fc = fakes();
  const rc = await planT3.notifyProposePlan({
    dir: dirRace,
    key: KEY,
    send: fc.send,
    canReceive: async () => {
      fs.writeFileSync(path.join(dirRace, "abliterated-optimizer.json"), JSON.stringify({ alwaysPlan: false }));
      return { ok: true };
    },
    threadInfo: info,
  });
  check("turned off during the wait: does not notify", rc.notified === false && fc.sends.length === 0, rc);

  // Control: the same scenario on from start to finish DOES notify (it is not a closed door).
  const dirOn = newConfig("c6g-on", { alwaysPlan: true });
  const fon = fakes();
  const ron = await planT3.notifyProposePlan({ dir: dirOn, key: KEY, send: fon.send, canReceive: fon.canReceive, threadInfo: info });
  check(
    "on: it does notify and says it is enabled",
    ron.notified === true && /“Plan before running” is enabled/.test(fon.sends[0]?.text ?? ""),
    ron,
  );
}

// ====================================================================== D
console.log("\n=== D) T3 database: subagents and keys ===");

{
  const db = new DatabaseSync(process.env.ABLITERATED_OPTIMIZER_T3_DB);
  db.exec(`create table orchestration_v2_projection_threads (thread_id text primary key, project_id text, title text,
    default_provider text, provider_instance_id text, active_provider_thread_id text, created_at text, updated_at text,
    archived_at text, deleted_at text, payload_json text);
    create table orchestration_v2_projection_subagents (subagent_id text primary key, thread_id text not null, run_id text,
    parent_node_id text not null, provider text not null, provider_thread_id text, child_thread_id text, origin text not null,
    status text not null, started_at text, completed_at text, updated_at text not null, payload_json text not null,
    driver text, provider_instance_id text, completion_delivery_state text);
    create table projection_projects (project_id text primary key, title text);`);
  const ins = db.prepare("insert into orchestration_v2_projection_threads values (?,?,?,?,?,?,?,?,?,?,?)");
  ins.run(THREAD, "p1", "Padre", "claudeAgent", "claudeAgent", null, "2026-01-01", "2026-01-02", null, null, JSON.stringify({ modelSelection: { model: "claude-opus-5-5" }, lineage: {} }));
  ins.run("thread:hijo-1", "p1", "[plan t1] Arreglar", "opencode", "opencode", null, "2026-01-01", "2026-01-02", null, null, JSON.stringify({ lineage: { parentThreadId: THREAD } }));
  ins.run("hilo-oc", "p1", "OC", "opencode", "opencode", "provider-thread:x:native-thread:ses_abc123", "2026-01-01", "2026-01-02", null, null, JSON.stringify({ lineage: {} }));
  // Claude thread in T3's PLAN MODE (`interactionMode: "plan"`).
  ins.run("hilo-plan", "p1", "En modo Plan", "claudeAgent", "claudeAgent", null, "2026-01-01", "2026-01-03", null, null, JSON.stringify({ interactionMode: "plan", modelSelection: { model: "claude-opus-5-5" }, lineage: {} }));
  db.prepare("insert into orchestration_v2_projection_subagents (subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status, started_at, updated_at, payload_json, provider_instance_id) values (?,?,?,?,?,?,?,?,?,?,?)").run(
    "node:1", THREAD, "root", "opencode", "thread:hijo-1", "app_owned", "running", "2026-01-01T00:00:01.000Z", "2026-01-01", JSON.stringify({ title: "[plan t1] Arreglar", prompt: "[plan-id t3-x/t1/r0]\nhaz", model: "m" }), "opencode",
  );
  db.close();
  const subs = threads.threadSubagents(THREAD);
  check("threadSubagents reads the subagent", subs.length === 1 && subs[0].thread === "thread:hijo-1" && subs[0].status === "running" && subs[0].prompt.startsWith("[plan-id"), subs);
  check("threadSubagents of a thread without children -> []", threads.threadSubagents("nadie").length === 0);
  const info = threads.getThreadInfo(THREAD);
  check("getThreadInfo: provider and t3: key", info?.provider === "claudeAgent" && info?.sessionId === KEY, info);
  check("getThreadInfo: active thread, model read from the payload", info?.status === "active" && info?.model === "claude-opus-5-5", info);
  check("getThreadInfo of the child carries the parent", threads.getThreadInfo("thread:hijo-1")?.parent === THREAD);
  check("getThreadInfo of OpenCode: ses_ key", threads.getThreadInfo("hilo-oc")?.sessionId === "ses_abc123", threads.getThreadInfo("hilo-oc"));
  check("planKeyForThread: Claude with old ses_ -> t3:", threads.planKeyForThread({ threadId: "h", provider: "claudeAgent", openCodeSession: "ses_x" }) === "t3:h");
  check("planKeyForThread: OpenCode -> ses_", threads.planKeyForThread({ threadId: "h", provider: "opencode", openCodeSession: "ses_x" }) === "ses_x");
  const tree = threads.treeOf(THREAD);
  check("treeOf uses the t3: key in sessionId", tree?.sessionId === KEY && tree.children.length === 1, tree);
  check("getThreadInfo exposes the mode (default/plan)", threads.getThreadInfo("hilo-plan")?.mode === "plan" && threads.getThreadInfo(THREAD)?.mode === "default", threads.getThreadInfo("hilo-plan"));
  check("listConversations carries the mode", (threads.listConversations({ limit: 50 }).find((c) => c.threadId === "hilo-plan") ?? {}).mode === "plan");
  check("planModeKeys lists only the threads in Plan mode", JSON.stringify(planT3.planModeKeys()) === JSON.stringify(["t3:hilo-plan"]), planT3.planModeKeys());
}

// ====================================================================== E
console.log("\n=== E) «delegations» MCP server ===");
function mcp(env, messages) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, "mcp", "delegations-mcp.mjs")], {
      env: { ...env, ABLITERATED_OPTIMIZER_MCP_NO_UI: "1", ABLITERATED_OPTIMIZER_T3_DIR: process.env.ABLITERATED_OPTIMIZER_T3_DIR, DELEGAR_T3_DB: process.env.ABLITERATED_OPTIMIZER_T3_DB, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? "" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("close", () => {
      const resp = out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
      resolve(new Map(resp.map((r) => [r.id, r])));
    });
    child.stdin.end(messages.map((m) => JSON.stringify({ jsonrpc: "2.0", ...m })).join("\n") + "\n");
  });
}
{
  const dir = newConfig("e");
  const env = { T3CODE_THREAD_ID: THREAD, ABLITERATED_OPTIMIZER_DIR: dir };
  const call = (id, name, args = {}) => ({ id, method: "tools/call", params: { name, arguments: args } });
  let r = await mcp(env, [
    { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
    call(3, "get_plan"),
    call(4, "propose_plan", { summary: "r", tasks: [{ title: "A", prompt: "haz A", destination: "external:claudeAgent/claude-opus-5-5" }, { title: "B", prompt: "haz B" }] }),
    call(5, "list_destinations"),
  ]);
  check("initialize", r.get(1)?.result?.serverInfo?.name === "delegations" && r.get(1).result.protocolVersion === "2025-06-18");
  check("initialize: English instructions with the new tool name", /propose_plan/.test(r.get(1)?.result?.instructions ?? "") && /Reply to the user in the language they use/.test(r.get(1)?.result?.instructions ?? ""), r.get(1)?.result?.instructions);
  const names = (r.get(2)?.result?.tools ?? []).map((t) => t.name).sort().join(",");
  check("tools/list shows only the new names", names === "cancel_plan,get_plan,list_destinations,mark_task,propose_plan", names);
  const schemaOf = (name) => (r.get(2)?.result?.tools ?? []).find((t) => t.name === name)?.inputSchema ?? {};
  check(
    "tool schemas require the English argument names",
    JSON.stringify(schemaOf("propose_plan").required) === '["tasks"]' &&
      JSON.stringify(schemaOf("propose_plan").properties?.tasks?.items?.required) === '["title","prompt"]' &&
      JSON.stringify(schemaOf("mark_task").required) === '["id","status"]',
    [schemaOf("propose_plan").required, schemaOf("mark_task").required],
  );
  check("get_plan without plan", /has no plan/.test(r.get(3)?.result?.content?.[0]?.text ?? ""), r.get(3));
  check("propose_plan creates the thread's draft", /DRAFT/.test(r.get(4)?.result?.content?.[0]?.text ?? "") && plans.readPlan(dir, KEY).tasks.length === 2, r.get(4));
  check("propose_plan: the result shows the summary", /Plan \(draft\): r/.test(r.get(4)?.result?.content?.[0]?.text ?? ""), r.get(4)?.result?.content?.[0]?.text);
  check("list_destinations lists the catalog", /agent:executor-qwen4/.test(r.get(5)?.result?.content?.[0]?.text ?? ""), r.get(5));
  plans.changePlanStatus(dir, KEY, "confirmed");
  r = await mcp(env, [
    call(1, "propose_plan", { tasks: [{ title: "C", prompt: "c" }] }),
    call(2, "mark_task", { id: "t1", status: "done" }),
    call(3, "mark_task", { id: "t9", status: "done" }),
    call(4, "get_plan"),
  ]);
  check("does not overwrite a running plan", /it is not replaced/.test(r.get(1)?.result?.content?.[0]?.text ?? "") && plans.readPlan(dir, KEY).tasks.length === 2);
  check("mark_task", /Task t1 marked as done/.test(r.get(2)?.result?.content?.[0]?.text ?? ""), r.get(2));
  check("mark_task of one that does not exist -> isError", r.get(3)?.result?.isError === true);
  check("get_plan shows states", /\[done\] t1/.test(r.get(4)?.result?.content?.[0]?.text ?? ""), r.get(4)?.result?.content?.[0]?.text);
  r = await mcp(env, [call(1, "cancel_plan")]);
  check("cancel_plan", plans.readPlan(dir, KEY).status === "cancelled" && /Plan cancelled/.test(r.get(1)?.result?.content?.[0]?.text ?? ""));
  // no thread in the environment
  r = await mcp({ ABLITERATED_OPTIMIZER_DIR: dir }, [{ id: 1, method: "tools/list" }, call(2, "get_plan"), call(3, "get_plan", { thread: THREAD })]);
  check("without T3CODE_THREAD_ID it offers the tools", (r.get(1)?.result?.tools ?? []).length === 5);
  check("and asks for the thread", r.get(2)?.result?.isError === true && /pass `thread`/.test(r.get(2)?.result?.content?.[0]?.text ?? ""), r.get(2));
  check("with an explicit `thread` it works", /\(cancelled\)/.test(r.get(3)?.result?.content?.[0]?.text ?? ""), r.get(3));
  r = await mcp({ ABLITERATED_OPTIMIZER_DIR: dir, OPENCODE_SERVER_PASSWORD: "x" }, [{ id: 1, method: "tools/list" }, call(2, "get_plan", { thread: THREAD })]);
  check("inside OpenCode it offers no tools (the plugin provides them)", (r.get(1)?.result?.tools ?? []).length === 0 && !!r.get(2)?.error);
  r = await mcp(env, [{ id: 7, method: "odd/method" }, { id: 8, method: "ping" }, call(9, "no_such_tool")]);
  check("unknown method -> JSON-RPC error; ping responds", r.get(7)?.error?.code === -32601 && r.get(8)?.result !== undefined);
  check("unknown tool -> JSON-RPC error", r.get(9)?.error?.code === -32602 && /unknown tool/.test(r.get(9)?.error?.message ?? ""), r.get(9));

  // The legacy (Spanish) tool and argument names are still callable.
  const dirOld = newConfig("e-legacy");
  const envOld = { T3CODE_THREAD_ID: THREAD, ABLITERATED_OPTIMIZER_DIR: dirOld };
  r = await mcp(envOld, [
    call(1, "ver_plan"),
    call(2, "proponer_plan", { resumen: "viejo", tareas: [{ titulo: "Vieja", prompt: "p", destino: "agent:executor-qwen4", respaldo: "model:refuseless/x" }] }),
    call(3, "ver_destinos"),
  ]);
  check("legacy ver_plan still callable", /has no plan/.test(r.get(1)?.result?.content?.[0]?.text ?? "") && !r.get(1)?.error, r.get(1));
  const oldPlan = plans.readPlan(dirOld, KEY);
  check(
    "legacy proponer_plan with Spanish arguments creates the plan",
    !r.get(2)?.result?.isError && oldPlan.tasks.length === 1 && oldPlan.tasks[0].title === "Vieja" && oldPlan.tasks[0].destination === "agent:executor-qwen4" && oldPlan.tasks[0].fallback === "model:refuseless/x" && oldPlan.summary === "viejo",
    [r.get(2), oldPlan.tasks[0], oldPlan.summary],
  );
  check("legacy ver_destinos still callable", /agent:executor-qwen4/.test(r.get(3)?.result?.content?.[0]?.text ?? ""), r.get(3));
  plans.changePlanStatus(dirOld, KEY, "confirmed");
  r = await mcp(envOld, [call(1, "marcar_tarea", { id: "t1", estado: "hecha" }), call(2, "cancelar_plan", { hilo: THREAD })]);
  check("legacy marcar_tarea with Spanish arguments", /Task t1 marked as done/.test(r.get(1)?.result?.content?.[0]?.text ?? ""), r.get(1));
  check("legacy cancelar_plan with `hilo`", plans.readPlan(dirOld, KEY).status === "cancelled" && !r.get(2)?.result?.isError, r.get(2));
}

// ====================================================================== F
console.log("\n=== F) Claude hook (alwaysPlan) ===");
{
  const dir = newConfig("f");
  const H = "11111111-0000-0000-0000-000000000000";
  const base = { dir, thread: H, plans: plans, threadInfo: () => ({ parent: null }), entry: { tool_name: "Edit" } };
  check("off: passes", (await hook.decide({ ...base, settings: { alwaysPlan: false } })) === null);
  // Off (explicit or without the key): neither working nor DELEGATING requires a plan, not even with a
  // draft or cancelled plan in the conversation.
  for (const settings of [{ alwaysPlan: false }, {}, undefined]) {
    for (const tool_name of ["Edit", "Bash", "Agent", "Task", "mcp__t3-code__delegate_task"]) {
      const r = await hook.decide({ ...base, settings, entry: { tool_name } });
      check(`off (${JSON.stringify(settings)}): ${tool_name} passes without a plan`, r === null, r);
    }
  }
  const dirOffDraft = newConfig("f-off-draft");
  plans.createPlan(dirOffDraft, plans.threadKey(H), { tasks: [{ title: "x", prompt: "y" }] });
  check(
    "off + draft plan: delegating passes",
    (await hook.decide({ ...base, dir: dirOffDraft, settings: { alwaysPlan: false }, entry: { tool_name: "mcp__t3-code__delegate_task" } })) === null,
  );
  const on = { ...base, settings: { alwaysPlan: true } };
  check(
    "on without plan: delegating is blocked with the planning notice",
    /“Plan before running” is enabled/.test((await hook.decide({ ...on, entry: { tool_name: "mcp__t3-code__delegate_task" } })) ?? ""),
  );
  check("no thread: passes", (await hook.decide({ ...on, thread: "" })) === null);
  const blockText = (await hook.decide(on)) ?? "";
  check("without plan: blocks and asks for propose_plan", /propose_plan/.test(blockText) && !/proponer_plan/.test(blockText), blockText);
  check("the block tells the model to reply in the user's language", /Reply to the user in the language they use\./.test(blockText), blockText);
  check("legacy delegaciones MCP tools: pass", (await hook.decide({ ...on, entry: { tool_name: "mcp__delegaciones__proponer_plan" } })) === null);
  for (const tool_name of ["mcp__delegations__propose_plan", "mcp__delegations__get_plan", "mcp__delegations__mark_task", "mcp__delegations__cancel_plan", "mcp__delegations__list_destinations", "mcp__delegaciones__ver_plan"]) {
    check(`delegations MCP tool ${tool_name}: passes`, (await hook.decide({ ...on, entry: { tool_name } })) === null);
  }
  check("subagent (thread with parent): passes", (await hook.decide({ ...on, threadInfo: () => ({ parent: "p" }) })) === null);
  plans.createPlan(dir, plans.threadKey(H), { tasks: [{ title: "x", prompt: "y" }] });
  check("draft: blocks", /DRAFT/.test((await hook.decide(on)) ?? ""));
  plans.changePlanStatus(dir, plans.threadKey(H), "confirmed");
  check("confirmed: passes", (await hook.decide(on)) === null);
  plans.changePlanStatus(dir, plans.threadKey(H), "cancelled");
  check("cancelled: blocks", /is cancelled/.test((await hook.decide(on)) ?? ""));
  // T3 Plan mode: the block says so, so the model warns the user (even if the plan
  // is confirmed, in Plan mode it cannot be executed: children do not escalate).
  const inPlan = { ...on, threadInfo: () => ({ parent: null, mode: "plan" }) };
  check("plan mode: the block warns about T3's PLAN MODE", /T3's PLAN MODE/.test((await hook.decide(inPlan)) ?? ""));
  plans.changePlanStatus(dir, plans.threadKey(H), "confirmed");
  check("plan mode + confirmed: passes (the notice goes in the blocks)", (await hook.decide(inPlan)) === null);
  plans.changePlanStatus(dir, plans.threadKey(H), "cancelled");
  check("default mode: the block does not mention Plan mode", !/PLAN MODE/.test((await hook.decide(on)) ?? ""));
  check("legacy settings key planificarSiempre still enables the hook", /propose_plan/.test((await hook.decide({ ...base, settings: { planificarSiempre: true } })) ?? ""));
  // Delegation rules with a non-OpenCode model as origin.
  {
    const dirR = newConfig("f-rules");
    const ruleSet = (...rules) => fs.writeFileSync(path.join(dirR, "delegations.json"), JSON.stringify({ version: 1, rules }));
    const rule = { id: "r-1", model: "claudeAgent/claude-x", type: "external", destination: "codex/gpt-6", fallback: "model:refuseless/b", enabled: true };
    ruleSet({ ...rule, id: "r-0", enabled: false, destination: "off/off" }, rule);
    const info = { provider: "claudeAgent", model: "claude-x", parent: null };
    const found = planT3.threadRule(dirR, info);
    check("threadRule: the enabled rule, with its targets", found?.id === "r-1" && JSON.stringify([found.target, found.fallback]) ===
      JSON.stringify([{ providerInstanceId: "codex", model: "gpt-6" }, { providerInstanceId: "opencode", model: "refuseless/b" }]), found);
    for (const [title, other, settings] of [
      ["another model", { model: "claude-y" }],
      ["a subagent", { parent: "p" }],
      ["an OpenCode thread (the plugin's)", { provider: "opencode" }],
      ["delegation turned off", {}, { enabled: false }],
    ]) check(`threadRule: none for ${title}`, planT3.threadRule(dirR, { ...info, ...other }, settings) === null);
    ruleSet({ ...rule, model: "claude-x" });
    check("threadRule: a model without provider also matches", planT3.threadRule(dirR, info)?.id === "r-1");

    const decide = (tool_name, { target, ...extra } = {}) =>
      hook.decide({ ...base, dir: dirR, settings: {}, rules: planT3, threadInfo: () => info, entry: { tool_name, tool_input: { target } }, ...extra });
    const blocked = (await decide("Edit")) ?? "";
    check("rule: work is blocked and the destination is given", blocked.includes("delegate_task") && blocked.includes('{"providerInstanceId":"codex","model":"gpt-6"}') && blocked.includes("refuseless/b"), blocked);
    check("rule: the native subagent is blocked", (await decide("Agent")) !== null);
    const delegate = "mcp__t3-code__delegate_task";
    check("rule: delegating to the destination passes", (await decide(delegate, { target: { providerInstanceId: "codex", model: "gpt-6" } })) === null);
    check("rule: delegating to its Plan B passes", (await decide(delegate, { target: { providerInstanceId: "opencode", model: "refuseless/b" } })) === null);
    check("rule: delegating elsewhere or without target is blocked", (await decide(delegate, { target: { providerInstanceId: "codex", model: "z" } })) !== null && (await decide(delegate)) !== null);
    check("rule: opening a new thread passes", (await decide("mcp__t3-code__create_threads")) === null);
    check("rule: with another model everything passes", (await decide("Edit", { threadInfo: () => ({ ...info, model: "claude-y" }) })) === null);
    plans.createPlan(dirR, plans.threadKey(H), { tasks: [{ title: "x", prompt: "y" }] });
    plans.changePlanStatus(dirR, plans.threadKey(H), "confirmed");
    check("rule + confirmed plan: its tasks go to their own destinations, the work stays blocked", (await decide(delegate)) === null && (await decide("Edit")) !== null);
  }
  // as a process, the same way Claude Code launches it
  fs.writeFileSync(path.join(dir, "abliterated-optimizer.json"), JSON.stringify({ alwaysPlan: true }));
  const output = await new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, "hooks", "claude-plan-hook.mjs")], {
      env: { ...process.env, T3CODE_THREAD_ID: H, ABLITERATED_OPTIMIZER_DIR: dir },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out }));
    child.stdin.end(JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" } }));
  });
  let j = null;
  try {
    j = JSON.parse(output.out);
  } catch {}
  check("process: denies with PreToolUse JSON", output.code === 0 && j?.hookSpecificOutput?.permissionDecision === "deny", output);
  const outside = await new Promise((resolve) => {
    const env = { ...process.env, ABLITERATED_OPTIMIZER_DIR: dir };
    delete env.T3CODE_THREAD_ID;
    const child = spawn(process.execPath, [path.join(ROOT, "hooks", "claude-plan-hook.mjs")], { env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out }));
    child.stdin.end(JSON.stringify({ tool_name: "Bash" }));
  });
  check("process outside T3: says nothing", outside.code === 0 && outside.out === "", outside);
}

// ====================================================================== G
console.log("\n=== G) Interface server ===");
{
  const dir = newConfig("g");
  // Without this, importing the server starts the REAL interface (main) on the user's config.
  globalThis.__ABLITERATED_OPTIMIZER_NO_AUTOSTART__ = true;
  const { start } = await imp("ui/server.mjs");
  const f = fakes();
  const s = await start({
    dir,
    port: 0,
    idleMin: 0,
    uiRoot: path.join(ROOT, "ui"),
    exitOnClose: false,
    t3Watchdog: { intervalMs: 600000, subagents: f.subagents, send: f.send, canReceive: f.canReceive },
  });
  const api = async (filePath, method = "GET", body) => {
    const r = await fetch(`${s.urlBase}${filePath}`, {
      method: method,
      headers: { "x-token": s.token, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, j: await r.json().catch(() => null) };
  };
  const enc = encodeURIComponent(KEY);
  let r = await api(`/api/session/${enc}/plan`, "POST", { title: "Desde la UI", prompt: "haz algo en z.txt" });
  check("add a task to a t3: thread through the API", r.status === 200 && r.j?.plan?.tasks?.length === 1, r);
  r = await api(`/api/session/${enc}`);
  check("GET /api/session/t3:… responds", r.status === 200 && r.j?.plan?.exists === true, r);
  r = await api(`/api/session/${enc}`, "PUT", { destination: "external:claudeAgent/claude-opus-5-5" });
  check("thread destination saved", r.status === 200 && r.j?.context?.destination === "external:claudeAgent/claude-opus-5-5", r.j);
  r = await api(`/api/session/${enc}/plan/confirm`, "PUT", {});
  check("confirm through the API", r.status === 200 && r.j?.plan?.status === "confirmed");
  await s.watchdog.checkNow();
  check("the built-in watchdog sends the order", f.sends.length === 1 && f.sends[0].text.includes('"providerInstanceId":"claudeAgent"'), f.sends[0]?.text?.slice(0, 200));
  r = await api(`/api/session/${encodeURIComponent("t3:a b")}`);
  check("invalid key -> 400", r.status === 400);
  s.close();
}

// ====================================================================== H
console.log("\n=== H) Interface language, legacy keys and L() ===");
{
  // uiLanguage(): the environment override wins.
  const savedLang = process.env.ABLITERATED_OPTIMIZER_LANG;
  const savedT3 = process.env.ABLITERATED_OPTIMIZER_T3_DIR;
  for (const [value, expected] of [["es", "es"], ["en", "en"], ["es-MX", "es"], ["fr", "en"]]) {
    process.env.ABLITERATED_OPTIMIZER_LANG = value;
    check(`uiLanguage() with ${core.LANGUAGE_ENV}=${value} -> ${expected}`, core.uiLanguage() === expected, core.uiLanguage());
  }
  process.env.ABLITERATED_OPTIMIZER_LANG = "en";
  check("L() follows the language (en)", core.L("Saved", "Guardado") === "Saved");
  process.env.ABLITERATED_OPTIMIZER_LANG = "es";
  check("L() follows the language (es)", core.L("Saved", "Guardado") === "Guardado");

  // Without the override: T3's client-settings.json decides ("auto" or missing -> system locale).
  delete process.env.ABLITERATED_OPTIMIZER_LANG;
  const t3Dir = path.join(tmp, "t3-language");
  fs.mkdirSync(t3Dir, { recursive: true });
  process.env.ABLITERATED_OPTIMIZER_T3_DIR = t3Dir;
  const settingsFile = core.t3ClientSettingsPath();
  check("t3ClientSettingsPath uses ABLITERATED_OPTIMIZER_T3_DIR", settingsFile === path.join(t3Dir, "client-settings.json"), settingsFile);
  const systemLanguage = core.pickLanguage(core.systemLocale());
  // Any Spanish variant is Spanish; other languages (including ones that merely start with
  // "es", like "est") are English.
  const variants = ["es", "ES", "es-ES", "es-MX", "es-AR", "es-CO", "es-CL", "es-US", "es-419", "es_ES.UTF-8", "es_MX.utf8", " es-PE "];
  // Catalan (also Valencian), Basque and Galician speakers get Spanish too.
  variants.push("ca", "ca-ES", "ca-ES-valencia", "ca_ES.UTF-8", "eu", "eu-ES", "gl", "gl-ES", "gl_ES.UTF-8");
  const others = ["en", "en-US", "fr-FR", "pt-BR", "it-IT", "est", "esu", "cat", "glk", "", "C", "POSIX"];
  check("every Spanish variant -> es", variants.every((v) => core.pickLanguage(v) === "es"), variants.filter((v) => core.pickLanguage(v) !== "es").join(","));
  check("other languages -> en", others.every((v) => core.pickLanguage(v) === "en"), others.filter((v) => core.pickLanguage(v) !== "en").join(","));
  check("systemLocale() gives the OS language as a locale tag", /^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})*/.test(core.systemLocale()), core.systemLocale());
  let stamp = Date.now() / 1000 - 1000;
  const writeT3Settings = (doc) => {
    fs.writeFileSync(settingsFile, JSON.stringify(doc));
    // A distinct mtime each time: the language is cached by the file's mtime.
    stamp += 10;
    fs.utimesSync(settingsFile, stamp, stamp);
  };
  writeT3Settings({ language: "es" });
  check("client-settings.json language es -> es", core.uiLanguage() === "es", core.uiLanguage());
  writeT3Settings({ language: "en" });
  check("client-settings.json language en -> en (cache follows the mtime)", core.uiLanguage() === "en", core.uiLanguage());
  writeT3Settings({ language: "auto" });
  check(`client-settings.json language auto -> system locale (${systemLanguage})`, core.uiLanguage() === systemLanguage, core.uiLanguage());
  fs.rmSync(settingsFile, { force: true });
  check(`client-settings.json missing -> system locale (${systemLanguage})`, core.uiLanguage() === systemLanguage, core.uiLanguage());
  if (savedT3 === undefined) delete process.env.ABLITERATED_OPTIMIZER_T3_DIR;
  else process.env.ABLITERATED_OPTIMIZER_T3_DIR = savedT3;
  if (savedLang === undefined) delete process.env.ABLITERATED_OPTIMIZER_LANG;
  else process.env.ABLITERATED_OPTIMIZER_LANG = savedLang;

  // English texts for a person, picked at call time.
  process.env.ABLITERATED_OPTIMIZER_LANG = "en";
  const dirEn = newConfig("h-en");
  plans.createPlan(dirEn, KEY, { tasks: [{ title: "x", prompt: "y" }], status: "confirmed" });
  const fe = fakes();
  fe.sendOk = false;
  await planT3.reviewThreadPlan({ dir: dirEn, key: KEY, subagents: fe.subagents, send: fe.send });
  check("en: the send failure notice is in English", /Could not send the order to the thread/.test(plans.readPlan(dirEn, KEY).planError), plans.readPlan(dirEn, KEY).planError);
  check("en: target errors in English", /not recognized/.test(planT3.taskTarget(dirEn, { destination: "odd:thing" }).error ?? ""));
  process.env.ABLITERATED_OPTIMIZER_LANG = savedLang ?? "es";
  check("es: target errors in Spanish", /no reconocido/.test(planT3.taskTarget(dirEn, { destination: "odd:thing" }).error ?? ""));

  // Legacy (Spanish) keys in our own persisted files are migrated on read.
  const dirLegacy = newConfig("h-legacy");
  const legacyKey = "t3:legacy-thread";
  const folder = path.join(dirLegacy, "plans", plans.shortSessionId(legacyKey));
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(
    path.join(folder, "plan.json"),
    JSON.stringify({
      version: 1,
      sesion: legacyKey,
      estado: "confirmado",
      resumen: "plan viejo",
      tareas: [{ id: "t1", titulo: "Tarea vieja", orden: 1, estado: "hecha", destino: "agent:executor-qwen4", respaldo: "model:refuseless/x" }],
    }),
  );
  fs.writeFileSync(
    path.join(dirLegacy, "session-context.json"),
    JSON.stringify({ version: 1, sesiones: { [legacyKey]: { destino: "external:claudeAgent/claude-opus-5-5", nota: "vieja", planDestino: "auto" } } }),
  );
  const legacyPlan = plans.readPlan(dirLegacy, legacyKey);
  const legacyTask = legacyPlan.tasks[0] ?? {};
  check(
    "migrateLegacyKeys: old-format plan.json is read",
    legacyPlan.exists && legacyTask.title === "Tarea vieja" && legacyTask.status === "done" && legacyTask.destination === "agent:executor-qwen4" && legacyTask.fallback === "model:refuseless/x",
    legacyPlan,
  );
  check("watchedKeys sees an old-format confirmed plan.json", planT3.watchedKeys(dirLegacy).includes(legacyKey), planT3.watchedKeys(dirLegacy));
  const contextLib = await imp("lib/context.mjs");
  const legacySession = contextLib.sessionOf(contextLib.loadContext(dirLegacy).doc, legacyKey);
  check(
    "migrateLegacyKeys: old-format session-context.json is read",
    legacySession.destination === "external:claudeAgent/claude-opus-5-5" && legacySession.note === "vieja" && legacySession.planDestination === "auto",
    legacySession,
  );
  const migrated = core.migrateLegacyKeys({ tareas: [{ titulo: "a", estado: "hecha" }], resumen: "r", title: "kept", titulo: "dropped" });
  check(
    "migrateLegacyKeys renames nested keys and keeps the English one when both exist",
    migrated.tasks?.[0]?.title === "a" && migrated.tasks[0].status === "hecha" && migrated.summary === "r" && migrated.title === "kept" && !("tareas" in migrated),
    migrated,
  );

  // Static scan: every L(...) call in this group's files has two non-empty, different string literals.
  const files = [
    "lib/delegations-core.mjs",
    "lib/plan-t3.mjs",
    "lib/plans.mjs",
    "lib/context.mjs",
    "lib/capabilities.mjs",
    "lib/refuseless-models.mjs",
    "lib/threads.mjs",
    "mcp/delegations-mcp.mjs",
    "hooks/claude-plan-hook.mjs",
    "t3/delegations-t3.js",
  ];
  const bad = [];
  let calls = 0;
  for (const rel of files) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    for (const call of scanLCalls(src)) {
      calls++;
      if (call.error) bad.push(`${rel}:${call.line}: ${call.error}`);
    }
  }
  check(`every L() call has two different non-empty literals (${calls} calls)`, calls > 50 && bad.length === 0, bad.slice(0, 10));
}

/**
 * Finds the `L(` calls of a source (also `core.L(`), skipping comments, strings, regexes and the
 * definitions `L(en, es)`, and checks their first two arguments: string or template literals,
 * non-empty and different.
 */
function scanLCalls(src) {
  const out = [];
  const lineAt = (i) => src.slice(0, i).split("\n").length;
  // Skips a literal starting at i (quote or backtick); returns the index after it.
  const skipString = (i) => {
    const q = src[i];
    let j = i + 1;
    while (j < src.length) {
      const c = src[j];
      if (c === "\\") j += 2;
      else if (c === q) return j + 1;
      else if (q === "`" && c === "$" && src[j + 1] === "{") j = skipBalanced(j + 1);
      else j++;
    }
    return j;
  };
  // Skips a balanced {…} / (…) starting at i; returns the index after it.
  const skipBalanced = (i) => {
    const open = src[i];
    const close = open === "{" ? "}" : ")";
    let depth = 0;
    let j = i;
    while (j < src.length) {
      const c = src[j];
      if (c === '"' || c === "'" || c === "`") {
        j = skipString(j);
        continue;
      }
      if (c === open) depth++;
      else if (c === close && --depth === 0) return j + 1;
      j++;
    }
    return j;
  };
  const literalValue = (i) => {
    const end = skipString(i);
    return { end, raw: src.slice(i + 1, end - 1) };
  };
  const skipSpace = (i) => {
    while (i < src.length && /\s/.test(src[i])) i++;
    return i;
  };
  let i = 0;
  let prevSignificant = "";
  while (i < src.length) {
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") {
      i = src.indexOf("\n", i);
      if (i < 0) break;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      i = src.indexOf("*/", i + 2) + 2;
      if (i < 2) break;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      if (c === "`") {
        // Template literals can hold L() calls inside ${…}: scan them recursively.
        const end = skipString(i);
        const body = src.slice(i, end);
        let k = 0;
        while ((k = body.indexOf("${", k)) >= 0) {
          const start = i + k + 1;
          const stop = skipBalanced(start);
          for (const inner of scanLCalls(src.slice(start + 1, stop - 1))) out.push({ ...inner, line: inner.line + lineAt(start) - 1 });
          k = stop - i;
        }
        i = end;
      } else i = skipString(i);
      prevSignificant = "x";
      continue;
    }
    if (c === "/" && /[(,=:[!&|?{};]$|^$/.test(prevSignificant)) {
      // Regular expression literal.
      let j = i + 1;
      let inClass = false;
      while (j < src.length && src[j] !== "\n") {
        if (src[j] === "\\") j += 2;
        else if (src[j] === "[") (inClass = true), j++;
        else if (src[j] === "]") (inClass = false), j++;
        else if (src[j] === "/" && !inClass) break;
        else j++;
      }
      i = j + 1;
      prevSignificant = "x";
      continue;
    }
    if (c === "L" && src[i + 1] === "(" && !/[\w$]/.test(src[i - 1] ?? "")) {
      const line = lineAt(i);
      let j = skipSpace(i + 2);
      if (/^en\s*,\s*es\s*\)/.test(src.slice(j))) {
        // Definition `function L(en, es)` / `const L = (en, es) =>`.
        i = j;
        continue;
      }
      const args = [];
      let error = "";
      for (let n = 0; n < 2; n++) {
        if (!['"', "'", "`"].includes(src[j])) {
          error = `argument ${n + 1} is not a string literal`;
          break;
        }
        // A literal, or several joined with `+`.
        let v = literalValue(j);
        let text = v.raw;
        j = skipSpace(v.end);
        while (src[j] === "+") {
          j = skipSpace(j + 1);
          if (!['"', "'", "`"].includes(src[j])) {
            error = `argument ${n + 1} is not a string literal`;
            break;
          }
          v = literalValue(j);
          text += v.raw;
          j = skipSpace(v.end);
        }
        if (error) break;
        args.push(text);
        if (n === 0) {
          if (src[j] !== ",") {
            error = "expected two arguments";
            break;
          }
          j = skipSpace(j + 1);
        }
      }
      if (!error && args.some((a) => !a.trim())) error = "empty literal";
      if (!error && args[0] === args[1]) error = `both texts are equal: ${args[0].slice(0, 60)}`;
      out.push({ line, error });
      i += 2;
      prevSignificant = "(";
      continue;
    }
    if (!/\s/.test(c)) prevSignificant = c;
    i++;
  }
  return out;
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${testCount - failures}/${testCount} tests passed`);
if (failures) {
  console.log(`${failures} FAILED`);
  process.exit(1);
}
console.log("all OK");
