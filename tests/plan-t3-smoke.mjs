#!/usr/bin/env node
// tests/plan-t3-smoke.mjs — T3 plans for any provider (outside OpenCode).
//
// Without touching T3 or the real configuration: temporary folder, synthetic T3 SQLite and
// fake dependencies (subagents, sending to the thread). Covers:
//   A) thread keys (`t3:<hilo>`) and plan folder
//   B) task destination -> delegate_task target
//   C) watchdog: batch, order to the thread, tracking by the marker, done/retry/error,
//      abandonment, send failure, busy thread, serial
//   D) threadSubagents / getThreadInfo / clavePlanDeHilo with a synthetic database
//   E) «delegaciones» MCP server over stdio
//   F) hook de Claude (alwaysPlan)
//   G) interface server: built-in watchdog and routes with `t3:<hilo>`
//
// Uso:  node tests/plan-t3-smoke.mjs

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
check("claveHilo", plans.threadKey(THREAD) === KEY);
check("esClaveHilo t3:", plans.isThreadKey(KEY) && !plans.isThreadKey("ses_abc") && !plans.isThreadKey("t3:"));
check("hiloDeClave", plans.threadFromKey(KEY) === THREAD && plans.threadFromKey("ses_x") === "");
check("claveValida ses_ y t3:", plans.validKey("ses_abc123") && plans.validKey(KEY));
check("claveValida rechaza basura", !plans.validKey("t3:a b") && !plans.validKey("../x") && !plans.validKey("ses_a-b"));
check("folder of a full UUID", plans.shortSessionId(KEY) === "t3-0b1c2d3e4f5046178899aabbccddeeff", plans.shortSessionId(KEY));
const childA = "thread:delegated-task:command%3Amcp%3Aaaaa%3Adelegate-task%3A11111111-2222-3333-4444-555555555555";
const childB = "thread:delegated-task:command%3Amcp%3Aaaaa%3Adelegate-task%3A99999999-2222-3333-4444-555555555555";
check("child threads: different folders", plans.shortSessionId(`t3:${childA}`) !== plans.shortSessionId(`t3:${childB}`));
check("OpenCode sessions do not change", plans.shortSessionId("ses_abc123def") === "abc123def");
check("claveValida accepts child threads", plans.validKey(`t3:${childA}`));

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
    envios: [],
    enviarOk: true,
    recibir: { ok: true },
    subagentes: () => f.subs,
    enviar: async (thread, text) => {
      f.envios.push({ hilo: thread, texto: text });
      return f.enviarOk ? { ok: true } : { ok: false, error: "sin servidor" };
    },
    puedeRecibir: async () => f.recibir,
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
  check("clavesVigiladas does not see drafts", planT3.watchedKeys(dir).length === 0);
  plans.changePlanStatus(dir, KEY, "confirmed");
  check("clavesVigiladas sees the confirmed one", JSON.stringify(planT3.watchedKeys(dir)) === JSON.stringify([KEY]));

  const f = fakes();
  const dep = { dir, clave: KEY, subagentes: f.subagentes, enviar: f.enviar, puedeRecibir: f.puedeRecibir };

  // busy thread (waiting for a reply): nothing is sent
  f.recibir = { ok: false, motivo: "el hilo espera una respuesta" };
  let r = await planT3.reviewThreadPlan(dep);
  check("busy thread: does not send", f.envios.length === 0 && r.esperando, r);
  check("busy thread: tasks stay pending", plans.readPlan(dir, KEY).tasks.every((t) => t.status === "pending"));
  f.recibir = { ok: true };

  r = await planT3.reviewThreadPlan(dep);
  let plan = plans.readPlan(dir, KEY);
  check("launches t1 and t2 (t3 conflicts with t1)", r.lanzadas === 2 && task(plan, "t1").status === "running" && task(plan, "t2").status === "running" && task(plan, "t3").status === "pending", plan.tasks.map((t) => `${t.id}:${t.status}`));
  check("a single order to the thread", f.envios.length === 1 && f.envios[0].hilo === THREAD);
  const order = f.envios[0]?.texto ?? "";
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
  check("plan running (ejecutando)", plan.status === "running");

  // second pass without subagents: nothing new
  r = await planT3.reviewThreadPlan(dep);
  check("no subagents yet: does not resend", f.envios.length === 1 && r.lanzadas === 0);

  // subagents appear (t1 by marker, t2 by title)
  const now = new Date().toISOString();
  f.subs = [
    { id: "n1", hilo: "thread:hijo-1", status: "running", title: "otro título", prompt: `${marker1}\nbla`, iniciado: now },
    { id: "n2", hilo: "thread:hijo-2", status: "running", title: "[plan t2] Docs", prompt: "reescrito por el modelo", iniciado: now },
    { id: "n0", hilo: "thread:viejo", status: "completed", title: "[plan t2] Docs", prompt: "", iniciado: "2020-01-01T00:00:00.000Z" },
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
  check("the order for t2 (r1) and t3 is sent", f.envios.length === 2 && f.envios[1].texto.includes("[plan t3]") && f.envios[1].texto.includes(`/t2/r1]`), f.envios[1]?.texto?.slice(0, 300));
  check("t3 without target inherits", f.envios[1].texto.includes("sin target"));
  check("the retry clears the notice after sending", plan.planError === "", plan.planError);

  // the old marker r0 of t2 no longer counts; the new t2 (r1) and t3 finish
  plan = plans.readPlan(dir, KEY);
  const marker2 = planT3.markOf(KEY, task(plan, "t2"));
  const marker3 = planT3.markOf(KEY, task(plan, "t3"));
  check("new marker with r1", marker2.endsWith("/t2/r1]"));
  f.subs.push({ id: "n3", hilo: "thread:hijo-3", status: "completed", title: "[plan t2] Docs", prompt: marker2, iniciado: new Date().toISOString() });
  f.subs.push({ id: "n4", hilo: null, origin: "provider_native", status: "completed", title: "", prompt: `${marker3} x`, iniciado: new Date().toISOString() });
  await planT3.reviewThreadPlan(dep);
  plan = plans.readPlan(dir, KEY);
  check("t2 done with the new subagent", task(plan, "t2").status === "done" && task(plan, "t2").childSession === "t3:thread:hijo-3", task(plan, "t2"));
  check("t3 done with a native subagent (no thread)", task(plan, "t3").status === "done" && task(plan, "t3").childSession === "t3:n4", task(plan, "t3"));
  check("plan finished (terminado)", plan.status === "finished");
  check("clavesVigiladas drops it", planT3.watchedKeys(dir).length === 0);
  r = await planT3.reviewThreadPlan(dep);
  check("a finished plan does nothing", r.cambios.length === 0 && f.envios.length === 2);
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
  const dep = { dir, clave: KEY, subagentes: f.subagentes, enviar: f.enviar, puedeRecibir: f.puedeRecibir };
  f.enviarOk = false;
  let r = await planT3.reviewThreadPlan(dep);
  let plan = plans.readPlan(dir, KEY);
  check("send failure: goes back to pending", task(plan, "t1").status === "pending" && !task(plan, "t1").childSession);
  check("send failure: the reason remains", /No se pudo mandar la orden/.test(plan.planError), plan.planError);
  f.enviarOk = true;
  r = await planT3.reviewThreadPlan(dep);
  plan = plans.readPlan(dir, KEY);
  check("serial: only t1", r.lanzadas === 1 && task(plan, "t2").status === "pending");
  // abandonment: the deadline passes without a subagent, without retries -> error
  r = await planT3.reviewThreadPlan({ ...dep, ahora: Date.now() + 5000 });
  plan = plans.readPlan(dir, KEY);
  check("no subagent after the deadline: error (0 retries)", task(plan, "t1").status === "error", task(plan, "t1"));
  check("a task in error does not block the others in serial", task(plan, "t2").status === "running", task(plan, "t2"));
  // t2 cancelled by the user
  plan = plans.readPlan(dir, KEY);
  f.subs = [{ id: "x", hilo: "thread:x", status: "cancelled", title: "", prompt: planT3.markOf(KEY, task(plan, "t2")), iniciado: new Date().toISOString() }];
  await planT3.reviewThreadPlan(dep);
  plan = plans.readPlan(dir, KEY);
  check("cancelled subagent -> error with notice", task(plan, "t2").status === "error" && /se canceló/.test(plan.planError), plan.planError);
  check("with errors the plan is not considered finished", plan.status === "running");
}
{
  const dir = newConfig("c3");
  plans.createPlan(dir, KEY, { tasks: [{ title: "x", prompt: "y", destination: "agent:fantasma" }], status: "confirmed" });
  const f = fakes();
  await planT3.reviewThreadPlan({ dir, clave: KEY, subagentes: f.subagentes, enviar: f.enviar });
  const plan = plans.readPlan(dir, KEY);
  check("invalid destination: error without sending", task(plan, "t1").status === "error" && f.envios.length === 0 && /fantasma/.test(plan.planError), plan.planError);
  check("ses_ plans do not belong to the T3 watchdog", (await planT3.reviewThreadPlan({ dir, clave: "ses_abc", subagentes: f.subagentes, enviar: f.enviar })).cambios.length === 0);
}
// PLANNER destination (Plans tab -> sesiones[clave].planDestino): the «auto» tasks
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
  setCtx(dirA, { destination: "auto", planDestino: "external:claudeAgent/claude-opus-5-5" });
  const fa = fakes();
  await planT3.reviewThreadPlan({ dir: dirA, clave: KEY, subagentes: fa.subagentes, enviar: fa.enviar, puedeRecibir: fa.puedeRecibir });
  check(
    "planDestino: the plan's «auto» task goes to the planner's destination",
    fa.envios.length === 1 && fa.envios[0].texto.includes('{"providerInstanceId":"claudeAgent","model":"claude-opus-5-5"}'),
    fa.envios[0]?.texto?.slice(0, 600),
  );
  const ses = context.sessionOf(context.loadContext(dirA).doc, KEY);
  check("planDestino does not contaminate the conversation's destination", ses.destination === "auto" && ses.planDestino === "external:claudeAgent/claude-opus-5-5", ses);
  // Saving destination/note from the UI (normal mode) keeps planDestino and does not promote it.
  const g = context.updateSession(dirA, KEY, { note: "n" });
  const ses2 = context.sessionOf(context.loadContext(dirA).doc, KEY);
  check("saving the session keeps planDestino without moving it to destino", g.ok && ses2.destination === "auto" && ses2.planDestino === "external:claudeAgent/claude-opus-5-5", ses2);

  // Planner on «auto»: nothing changes (inherits the thread's destination and, if that is auto, no target).
  const dirB = newConfig("c3c");
  plans.createPlan(dirB, KEY, { tasks: [{ title: "x", prompt: "y", destination: "auto" }], status: "confirmed" });
  setCtx(dirB, { destination: "auto", planDestino: "auto" });
  const fb = fakes();
  await planT3.reviewThreadPlan({ dir: dirB, clave: KEY, subagentes: fb.subagentes, enviar: fb.enviar, puedeRecibir: fb.puedeRecibir });
  check(
    "planDestino auto + destino auto: the task inherits the thread's provider (no target)",
    fb.envios.length === 1 && !fb.envios[0].texto.includes("providerInstanceId"),
    fb.envios[0]?.texto?.slice(0, 600),
  );
}
{
  const dir = newConfig("c4");
  plans.createPlan(dir, KEY, { tasks: [{ title: "x", prompt: "y" }], status: "confirmed" });
  const f = fakes();
  const v = planT3.startWatchdog({ dir, intervaloMs: 60000, subagentes: f.subagentes, enviar: f.enviar, puedeRecibir: f.puedeRecibir });
  const output = await v.revisarAhora();
  check("arrancarVigia checks the thread plans", output.length === 1 && f.envios.length === 1, output);
  check("and flags that there is work", v.active());
  const v2 = planT3.startWatchdog({ dir, intervaloMs: 60000, subagentes: f.subagentes, enviar: f.enviar, habilitado: () => false });
  check("disabled (planT3Threads:false) does not check", (await v2.revisarAhora()).length === 0);
  v.parar();
  v2.parar();
}

// Fail-closed behavior of «Planificar antes de ejecutar» and unreadable settings (CAPA 0/5 audit).
console.log("\n=== C5) alwaysPlan: watchdog fails closed ===");
{
  // 1) Plan confirmed + toggle on: it launches (control).
  const dir = newConfig("c5", { alwaysPlan: true });
  plans.createPlan(dir, KEY, { tasks: [{ title: "x", prompt: "y" }], status: "confirmed" });
  const f = fakes();
  const dep = { dir, clave: KEY, subagentes: f.subagentes, enviar: f.enviar };
  const r = await planT3.reviewThreadPlan(dep);
  check("toggle ON + confirmed: launches", r.lanzadas === 1 && f.envios.length === 1, r);

  // 2) Toggle encendido y plan NO confirmado: no sale ninguna orden.
  const dir2 = newConfig("c5b", { alwaysPlan: true });
  plans.createPlan(dir2, KEY, { tasks: [{ title: "x", prompt: "y" }] }); // borrador
  const f2 = fakes();
  const r2 = await planT3.reviewThreadPlan({ dir: dir2, clave: KEY, subagentes: f2.subagentes, enviar: f2.enviar });
  check("toggle ON + draft: launches nothing", r2.lanzadas === 0 && f2.envios.length === 0 && /Planificar antes de ejecutar/.test(r2.esperando ?? ""), r2);

  // 3) UNREADABLE settings (broken JSON): it cannot be known whether the toggle is on → it does not launch.
  const dir3 = newConfig("c5c");
  plans.createPlan(dir3, KEY, { tasks: [{ title: "x", prompt: "y" }], status: "confirmed" });
  fs.writeFileSync(path.join(dir3, "abliterated-optimizer.json"), "{ roto");
  const f3 = fakes();
  const r3 = await planT3.reviewThreadPlan({ dir: dir3, clave: KEY, subagentes: f3.subagentes, enviar: f3.enviar });
  check("unreadable settings: fail closed (does not launch)", r3.lanzadas === 0 && f3.envios.length === 0 && /ajustes/.test(r3.esperando ?? ""), r3);
  check("unreadable settings: the task stays pending", plans.readPlan(dir3, KEY).tasks[0]?.status === "pending");
}

// «propón un plan» notice to a T3 thread in Plan mode (CAPA B).
console.log("\n=== C6) plan notice for threads in T3 PLAN MODE ===");
{
  const info = (extra = {}) => ({ padre: null, status: "activo", modo: "plan", ...extra });
  // The notice only exists with «Planificar antes de ejecutar» on (off: see C6g).
  const ON = { alwaysPlan: true };
  const dir = newConfig("c6", ON);
  const f = fakes();
  const base = { dir, clave: KEY, enviar: f.enviar };

  // Normal mode: nothing is sent (the hook already blocks writing; a notice would wake the thread).
  let r = await planT3.notifyProposePlan({ ...base, infoHilo: () => info({ modo: "default" }) });
  check("normal mode: does not notify", r.avisado === false && f.envios.length === 0, r);

  // A subagent (child) never receives the notice: it executes, it does not propose.
  r = await planT3.notifyProposePlan({ ...base, infoHilo: () => info({ padre: "otro" }) });
  check("subagent: does not notify", r.avisado === false && f.envios.length === 0, r);

  // Plan mode and no plan: it notifies, and the message asks for proponer_plan and to warn about Plan mode.
  r = await planT3.notifyProposePlan({ ...base, infoHilo: () => info() });
  const text = f.envios[0]?.texto ?? "";
  check("plan mode without plan: notifies", r.avisado === true && f.envios.length === 1, r);
  check("the notice asks for proponer_plan", /proponer_plan/.test(text), text);
  check("the notice warns the user about T3's PLAN MODE", /MODO PLAN de T3/.test(text) && /interaction_mode_escalation_denied/.test(text), text);
  check("the notice records the notification (it is not repeated)", fs.existsSync(planT3.noticesPath(dir)));

  // Second cycle with the same state: it is not repeated.
  r = await planT3.notifyProposePlan({ ...base, infoHilo: () => info() });
  check("does not repeat the notice with the same state", r.avisado === false && f.envios.length === 1, r);

  // Thread waiting for a reply: it does not sneak in.
  const f2 = fakes();
  f2.recibir = { ok: false, motivo: "el hilo espera una aprobación" };
  const dir2 = newConfig("c6b", ON);
  r = await planT3.notifyProposePlan({ dir: dir2, clave: KEY, enviar: f2.enviar, puedeRecibir: f2.puedeRecibir, infoHilo: () => info() });
  check("busy thread: does not notify", r.avisado === false && f2.envios.length === 0 && /aprobación/.test(r.esperando), r);

  // With a confirmed plan the normal watchdog sends, not this notice.
  const dir3 = newConfig("c6c", ON);
  plans.createPlan(dir3, KEY, { tasks: [{ title: "x", prompt: "y" }], status: "confirmed" });
  const f3 = fakes();
  r = await planT3.notifyProposePlan({ dir: dir3, clave: KEY, enviar: f3.enviar, infoHilo: () => info() });
  check("confirmed plan: does not notify", r.avisado === false && f3.envios.length === 0, r);

  // With a draft plan neither: what is missing is the user confirming it.
  const dir4 = newConfig("c6d", ON);
  plans.createPlan(dir4, KEY, { tasks: [{ title: "x", prompt: "y" }] });
  const f4 = fakes();
  r = await planT3.notifyProposePlan({ dir: dir4, clave: KEY, enviar: f4.enviar, infoHilo: () => info() });
  check("draft: does not notify", r.avisado === false && f4.envios.length === 0, r);

  // The built-in watchdog: notifies once and does not repeat on every pass; with the toggle off it does not notify.
  const dirV = newConfig("c6e", { alwaysPlan: true });
  const fv = fakes();
  const deps = {
    intervaloMs: 60000,
    subagentes: fv.subagentes,
    enviar: fv.enviar,
    puedeRecibir: fv.puedeRecibir,
    clavesPlan: () => [KEY],
    infoHilo: () => info(),
  };
  const v = planT3.startWatchdog({ dir: dirV, ...deps });
  await v.revisarAhora();
  check("watchdog: asks the Plan-mode thread for the plan", fv.envios.length === 1 && /proponer_plan/.test(fv.envios[0].texto), fv.envios.length);
  await v.revisarAhora();
  check("watchdog: does not repeat the notice (record on disk)", fv.envios.length === 1, fv.envios.length);
  v.parar();

  const dirOff = newConfig("c6f", { alwaysPlan: false });
  const fo = fakes();
  const vo = planT3.startWatchdog({ dir: dirOff, ...deps, subagentes: fo.subagentes, enviar: fo.enviar });
  await vo.revisarAhora();
  check("watchdog: with the toggle off it does not notify", fo.envios.length === 0, fo.envios.length);
  vo.parar();
}

// Regression: with «Planificar antes de ejecutar» OFF the main agent works and delegates without a
// plan, so it must NEVER receive «Está activado… no puedes trabajar ni delegar». Before,
// `avisarProponerPlan` did not look at the setting (only the watchdog did, once per pass and before an
// async wait), so the notice could go out with the switch off.
console.log("\n=== C6g) alwaysPlan:false never sends the plan notice ===");
{
  const info = () => ({ padre: null, status: "activo", modo: "plan" });
  for (const [title, content] of [
    ["c6g-false", JSON.stringify({ alwaysPlan: false })],
    ["c6g-defecto", "{}"],
  ]) {
    const dir = newConfig(title);
    fs.writeFileSync(path.join(dir, "abliterated-optimizer.json"), content);
    const f = fakes();
    const r = await planT3.notifyProposePlan({ dir, clave: KEY, enviar: f.enviar, puedeRecibir: f.puedeRecibir, infoHilo: info });
    check(`off (${title}): does not notify`, r.avisado === false && f.envios.length === 0, r);
  }

  // Unreadable settings: fail closed here too (it is not claimed that the switch is on).
  const dirBroken = newConfig("c6g-roto", { alwaysPlan: true });
  fs.writeFileSync(path.join(dirBroken, "abliterated-optimizer.json"), "{ roto");
  const fr = fakes();
  const rr = await planT3.notifyProposePlan({ dir: dirBroken, clave: KEY, enviar: fr.enviar, infoHilo: info });
  check("unreadable settings: does not notify", rr.avisado === false && fr.envios.length === 0, rr);

  // Race: on at the start; the user turns it off while checking whether the thread can
  // receive. The notice can no longer go out.
  const dirRace = newConfig("c6g-carrera", { alwaysPlan: true });
  const fc = fakes();
  const rc = await planT3.notifyProposePlan({
    dir: dirRace,
    clave: KEY,
    enviar: fc.enviar,
    puedeRecibir: async () => {
      fs.writeFileSync(path.join(dirRace, "abliterated-optimizer.json"), JSON.stringify({ alwaysPlan: false }));
      return { ok: true };
    },
    infoHilo: info,
  });
  check("turned off during the wait: does not notify", rc.avisado === false && fc.envios.length === 0, rc);

  // Control: the same scenario on from start to finish DOES notify (it is not a closed door).
  const dirOn = newConfig("c6g-on", { alwaysPlan: true });
  const fon = fakes();
  const ron = await planT3.notifyProposePlan({ dir: dirOn, clave: KEY, enviar: fon.enviar, puedeRecibir: fon.puedeRecibir, infoHilo: info });
  check(
    "on: it does notify and says it is enabled",
    ron.avisado === true && /Está activado «Planificar antes de ejecutar»/.test(fon.envios[0]?.texto ?? ""),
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
  // Hilo de Claude en MODO PLAN de T3 (`interactionMode: "plan"`).
  ins.run("hilo-plan", "p1", "En modo Plan", "claudeAgent", "claudeAgent", null, "2026-01-01", "2026-01-03", null, null, JSON.stringify({ interactionMode: "plan", modelSelection: { model: "claude-opus-5-5" }, lineage: {} }));
  db.prepare("insert into orchestration_v2_projection_subagents (subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status, started_at, updated_at, payload_json, provider_instance_id) values (?,?,?,?,?,?,?,?,?,?,?)").run(
    "node:1", THREAD, "root", "opencode", "thread:hijo-1", "app_owned", "running", "2026-01-01T00:00:01.000Z", "2026-01-01", JSON.stringify({ title: "[plan t1] Arreglar", prompt: "[plan-id t3-x/t1/r0]\nhaz", model: "m" }), "opencode",
  );
  db.close();
  const subs = threads.threadSubagents(THREAD);
  check("subagentesDeHilo reads the subagent", subs.length === 1 && subs[0].hilo === "thread:hijo-1" && subs[0].status === "running" && subs[0].prompt.startsWith("[plan-id"), subs);
  check("subagentesDeHilo of a thread without children -> []", threads.threadSubagents("nadie").length === 0);
  const info = threads.getThreadInfo(THREAD);
  check("infoHilo: provider and t3: key", info?.provider === "claudeAgent" && info?.sesId === KEY, info);
  check("infoHilo of the child carries the parent", threads.getThreadInfo("thread:hijo-1")?.padre === THREAD);
  check("infoHilo of OpenCode: ses_ key", threads.getThreadInfo("hilo-oc")?.sesId === "ses_abc123", threads.getThreadInfo("hilo-oc"));
  check("clavePlanDeHilo: Claude with old ses_ -> t3:", threads.planKeyForThread({ threadId: "h", provider: "claudeAgent", sesOpenCode: "ses_x" }) === "t3:h");
  check("clavePlanDeHilo: OpenCode -> ses_", threads.planKeyForThread({ threadId: "h", provider: "opencode", sesOpenCode: "ses_x" }) === "ses_x");
  const tree = threads.treeOf(THREAD);
  check("arbolDe uses the t3: key in sesId", tree?.sesId === KEY && tree.hijos.length === 1, tree);
  check("infoHilo exposes the mode (default/plan)", threads.getThreadInfo("hilo-plan")?.modo === "plan" && threads.getThreadInfo(THREAD)?.modo === "default", threads.getThreadInfo("hilo-plan"));
  check("listarConversaciones carries the mode", (threads.listConversations({ limite: 50 }).find((c) => c.threadId === "hilo-plan") ?? {}).modo === "plan");
  check("clavesModoPlan lists only the threads in Plan mode", JSON.stringify(planT3.planModeKeys()) === JSON.stringify(["t3:hilo-plan"]), planT3.planModeKeys());
}

// ====================================================================== E
console.log("\n=== E) «delegaciones» MCP server ===");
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
    call(3, "ver_plan"),
    call(4, "proponer_plan", { summary: "r", tasks: [{ title: "A", prompt: "haz A", destination: "external:claudeAgent/claude-opus-5-5" }, { title: "B", prompt: "haz B" }] }),
    call(5, "ver_destinos"),
  ]);
  check("initialize", r.get(1)?.result?.serverInfo?.name === "delegaciones" && r.get(1).result.protocolVersion === "2025-06-18");
  const names = (r.get(2)?.result?.tools ?? []).map((t) => t.name).sort().join(",");
  check("tools/list", names === "cancelar_plan,marcar_tarea,proponer_plan,ver_destinos,ver_plan", names);
  check("ver_plan without plan", /no tiene plan/.test(r.get(3)?.result?.content?.[0]?.text ?? ""));
  check("proponer_plan creates the thread's draft", /BORRADOR/.test(r.get(4)?.result?.content?.[0]?.text ?? "") && plans.readPlan(dir, KEY).tasks.length === 2);
  check("ver_destinos lists the catalog", /agent:executor-qwen4/.test(r.get(5)?.result?.content?.[0]?.text ?? ""), r.get(5));
  plans.changePlanStatus(dir, KEY, "confirmed");
  r = await mcp(env, [
    call(1, "proponer_plan", { tasks: [{ title: "C", prompt: "c" }] }),
    call(2, "marcar_tarea", { id: "t1", status: "done" }),
    call(3, "marcar_tarea", { id: "t9", status: "done" }),
    call(4, "ver_plan"),
  ]);
  check("does not overwrite a running plan", /no se reemplaza/.test(r.get(1)?.result?.content?.[0]?.text ?? "") && plans.readPlan(dir, KEY).tasks.length === 2);
  check("marcar_tarea", /t1 marcada como hecha/.test(r.get(2)?.result?.content?.[0]?.text ?? ""));
  check("marcar_tarea of one that does not exist -> isError", r.get(3)?.result?.isError === true);
  check("ver_plan shows states", /\[hecha\] t1/.test(r.get(4)?.result?.content?.[0]?.text ?? ""), r.get(4)?.result?.content?.[0]?.text);
  r = await mcp(env, [call(1, "cancelar_plan")]);
  check("cancelar_plan", plans.readPlan(dir, KEY).status === "cancelled" && /cancelado/.test(r.get(1)?.result?.content?.[0]?.text ?? ""));
  // no thread in the environment
  r = await mcp({ ABLITERATED_OPTIMIZER_DIR: dir }, [{ id: 1, method: "tools/list" }, call(2, "ver_plan"), call(3, "ver_plan", { hilo: THREAD })]);
  check("without T3CODE_THREAD_ID it offers the tools", (r.get(1)?.result?.tools ?? []).length === 5);
  check("and asks for the thread", r.get(2)?.result?.isError === true && /hilo/.test(r.get(2)?.result?.content?.[0]?.text ?? ""));
  check("with an explicit `hilo` it works", /cancelado/.test(r.get(3)?.result?.content?.[0]?.text ?? ""));
  r = await mcp({ ABLITERATED_OPTIMIZER_DIR: dir, OPENCODE_SERVER_PASSWORD: "x" }, [{ id: 1, method: "tools/list" }, call(2, "ver_plan", { hilo: THREAD })]);
  check("inside OpenCode it offers no tools (the plugin provides them)", (r.get(1)?.result?.tools ?? []).length === 0 && !!r.get(2)?.error);
  r = await mcp(env, [{ id: 7, method: "metodo/raro" }, { id: 8, method: "ping" }]);
  check("unknown method -> JSON-RPC error; ping responds", r.get(7)?.error?.code === -32601 && r.get(8)?.result !== undefined);
}

// ====================================================================== F
console.log("\n=== F) Claude hook (alwaysPlan) ===");
{
  const dir = newConfig("f");
  const H = "11111111-0000-0000-0000-000000000000";
  const base = { dir, hilo: H, planes: plans, infoHilo: () => ({ padre: null }), entrada: { tool_name: "Edit" } };
  check("off: passes", (await hook.decide({ ...base, settings: { alwaysPlan: false } })) === null);
  // Off (explicit or without the key): neither working nor DELEGATING requires a plan, not even with a
  // draft or cancelled plan in the conversation.
  for (const settings of [{ alwaysPlan: false }, {}, undefined]) {
    for (const tool_name of ["Edit", "Bash", "Agent", "Task", "mcp__t3-code__delegate_task"]) {
      const r = await hook.decide({ ...base, settings, entrada: { tool_name } });
      check(`off (${JSON.stringify(settings)}): ${tool_name} passes without a plan`, r === null, r);
    }
  }
  const dirOffDraft = newConfig("f-off-borrador");
  plans.createPlan(dirOffDraft, plans.threadKey(H), { tasks: [{ title: "x", prompt: "y" }] });
  check(
    "off + draft plan: delegating passes",
    (await hook.decide({ ...base, dir: dirOffDraft, settings: { alwaysPlan: false }, entrada: { tool_name: "mcp__t3-code__delegate_task" } })) === null,
  );
  const on = { ...base, settings: { alwaysPlan: true } };
  check(
    "on without plan: delegating is blocked with the planning notice",
    /Planificar antes de ejecutar/.test((await hook.decide({ ...on, entrada: { tool_name: "mcp__t3-code__delegate_task" } })) ?? ""),
  );
  check("no thread: passes", (await hook.decide({ ...on, hilo: "" })) === null);
  check("without plan: blocks and asks for proponer_plan", /proponer_plan/.test((await hook.decide(on)) ?? ""));
  check("delegaciones MCP tools: pass", (await hook.decide({ ...on, entrada: { tool_name: "mcp__delegaciones__proponer_plan" } })) === null);
  check("subagent (thread with parent): passes", (await hook.decide({ ...on, infoHilo: () => ({ padre: "p" }) })) === null);
  plans.createPlan(dir, plans.threadKey(H), { tasks: [{ title: "x", prompt: "y" }] });
  check("draft: blocks", /BORRADOR/.test((await hook.decide(on)) ?? ""));
  plans.changePlanStatus(dir, plans.threadKey(H), "confirmed");
  check("confirmed: passes", (await hook.decide(on)) === null);
  plans.changePlanStatus(dir, plans.threadKey(H), "cancelled");
  check("cancelled: blocks", /cancelado/.test((await hook.decide(on)) ?? ""));
  // T3 Plan mode: the block says so, so the model warns the user (even if the plan
  // is confirmed, in Plan mode it cannot be executed: children do not escalate).
  const inPlan = { ...on, infoHilo: () => ({ padre: null, modo: "plan" }) };
  check("plan mode: the block warns about T3's PLAN MODE", /MODO PLAN de T3/.test((await hook.decide(inPlan)) ?? ""));
  plans.changePlanStatus(dir, plans.threadKey(H), "confirmed");
  check("plan mode + confirmed: passes (the notice goes in the blocks)", (await hook.decide(inPlan)) === null);
  plans.changePlanStatus(dir, plans.threadKey(H), "cancelled");
  check("default mode: the block does not mention Plan mode", !/MODO PLAN/.test((await hook.decide(on)) ?? ""));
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
    raizUi: path.join(ROOT, "ui"),
    exitOnClose: false,
    vigiaT3: { intervaloMs: 600000, subagentes: f.subagentes, enviar: f.enviar, puedeRecibir: f.puedeRecibir },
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
  let r = await api(`/api/sesion/${enc}/plan`, "POST", { title: "Desde la UI", prompt: "haz algo en z.txt" });
  check("add a task to a t3: thread through the API", r.status === 200 && r.j?.plan?.tasks?.length === 1, r);
  r = await api(`/api/sesion/${enc}`);
  check("GET /api/sesion/t3:… responds", r.status === 200 && r.j?.plan?.exists === true, r);
  r = await api(`/api/sesion/${enc}`, "PUT", { destination: "external:claudeAgent/claude-opus-5-5" });
  check("thread destination saved", r.status === 200 && r.j?.context?.destination === "external:claudeAgent/claude-opus-5-5", r.j);
  r = await api(`/api/sesion/${enc}/plan/confirmar`, "PUT", {});
  check("confirm through the API", r.status === 200 && r.j?.plan?.status === "confirmed");
  await s.vigia.revisarAhora();
  check("the built-in watchdog sends the order", f.envios.length === 1 && f.envios[0].texto.includes('"providerInstanceId":"claudeAgent"'), f.envios[0]?.texto?.slice(0, 200));
  r = await api(`/api/sesion/${encodeURIComponent("t3:a b")}`);
  check("invalid key -> 400", r.status === 400);
  s.cerrar();
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${testCount - failures}/${testCount} tests passed`);
if (failures) {
  console.log(`${failures} FAILED`);
  process.exit(1);
}
console.log("all OK");
