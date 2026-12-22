// lib/plan-t3.mjs
//
// T3 Code plan watchdog for ANY provider (Claude, Antigravity, Pi, OpenCode…).
//
// Plans of non-OpenCode threads are stored under the key `t3:<threadId>`
// (lib/plans.mjs: claveHilo). This watchdog lives OUTSIDE OpenCode (in the
// UI, ui/server.mjs) and advances those plans:
//
//   1. Plan confirmed in the UI/panel → picks the batch (tasks that do not clash run in parallel;
//      serially with `planParalelo:false`), marks them `running` (`t3:lanzando`) and sends
//      the thread, via `t3 thread send`, the order to launch them with `delegate_task`: exact title,
//      exact `target` (the target chosen for each task) and the task text with a mark
//      `[plan-id <folder>/<task>/r<retry>]`.
//   2. Follows the thread's subagents in the T3 database (read-only; subagent
//      projection table): the one carrying the mark (or the title `[plan tN]`) is the
//      task. `completed` → done; `failed`/`interrupted` → retry or error; `cancelled` → error.
//   3. A `running` task with no subagent after `planSinActividadMs` is retried (the order is
//      sent again) or goes to `error`, as in the plugin.
//
// Why this way: an external process cannot create subagents of a thread (delegate_task acts on
// behalf of the calling thread), but the thread's model can. The watchdog does not depend on the model
// marking anything: the state comes from T3. `ses_…` plans (OpenCode threads) are still driven by
// the plugin, which does have the thread's credential and launches the subagents itself.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import * as plans from "./plans.mjs";
import * as core from "./delegations-core.mjs";
import * as context from "./context.mjs";
import * as threads from "./threads.mjs";

export const LAUNCHING = "t3:lanzando";
const WATCHED_STATES = new Set(["confirmed", "running"]);
const RETRYABLE_FAILURE = new Set(["failed", "interrupted"]);
const FINISHED_OK = new Set(["completed"]);
const CANCELLED = new Set(["cancelled", "canceled"]);
// Slack to match by title a subagent launched right when `enCursoDesde` was stamped.
const SLACK_MS = 15000;
// Minimum window between two «propose a plan» notices to the same thread (second belt of the
// on-disk record: if it could not be written, the notice is not repeated on every watchdog pass).
const NOTICE_THROTTLE_MS = 10 * 60 * 1000;

// ------------------------------------------------------------------ marks and texts

/** Mark that identifies the task inside the subagent's text. */
export function markOf(key, t) {
  return `[plan-id ${plans.shortSessionId(key)}/${t.id}/r${Number(t.retries) || 0}]`;
}

/** Exact title of a task's subagent. */
export function titleOf(t) {
  const title = String(t?.title || t?.id || "").replace(/\s+/g, " ").trim().slice(0, 90);
  return `[plan ${t.id}] ${title}`;
}

function briefPrefix() {
  return [
    "[BRIEF DELEGADO]",
    "Eres un subagente lanzado para una única tarea. NO tienes el historial de la conversación padre.",
    "Todo lo necesario está en este brief: trátalo como la especificación completa.",
    "Inspecciona por tu cuenta los ficheros/comandos que necesites antes de cambiar nada.",
    "Si falta un dato imprescindible, dilo en la respuesta (qué necesitas y por qué) en vez de inventarlo.",
    "Devuelve un resultado autocontenido: qué hiciste, rutas tocadas, cómo lo verificaste y qué queda pendiente.",
  ].join("\n");
}

/** Full text received by a task's subagent. */
export function taskText(key, plan, t) {
  const n = (plan?.tasks ?? []).findIndex((x) => x.id === t.id) + 1;
  return [
    markOf(key, t),
    briefPrefix(),
    "",
    `Tarea ${n} del plan confirmado por el usuario: "${t.title}".`,
    t.fallback ? `Plan B si no puedes hacerla así: ${t.fallback}` : null,
    "",
    String(t.prompt || t.title || "").trim(),
  ]
    .filter((l) => l !== null)
    .join("\n");
}

// ------------------------------------------------------------------ target → T3 target

/** `model:` from the frontmatter of an OpenCode agent (<dir>/agents/<name>.md), or "". */
function agentModel(dir, agentName) {
  const n = String(agentName ?? "").trim();
  if (!n || /[\\/]/.test(n)) return "";
  try {
    const cat = core.loadDestinations(dir).catalog;
    const local = (cat.local ?? []).find((l) => l?.agent === n);
    if (local?.model) return String(local.model);
  } catch {}
  for (const sub of ["agents", "agent"]) {
    try {
      const src = fs.readFileSync(path.join(dir, sub, `${n}.md`), "utf8");
      const m = src.match(/^model:\s*(\S+)\s*$/m);
      if (m) return m[1].replace(/^["']|["']$/g, "");
    } catch {}
  }
  return "";
}

/**
 * `target` of `delegate_task` for a task:
 *   * externo:prov/modelo → { providerInstanceId: prov, model }
 *   * agente:X            → OpenCode with agent X's model
 *   * modelo:prov/modelo  → OpenCode with that model
 *   * auto                → the thread's fixed target and, if that is also auto, none (the
 *                           subagent inherits the thread's provider and model).
 * Returns { target } (target null = inherit) or { error }.
 */
export function taskTarget(dir, t, threadTarget = "auto") {
  let destination = String(t?.destination ?? t?.["destino"] ?? "").trim();
  if (!destination || destination === "auto") destination = String(threadTarget ?? "").trim();
  if (!destination || destination === "auto") return { target: null };
  const i = destination.indexOf(":");
  const rawType = i > 0 ? destination.slice(0, i).toLowerCase() : "";
  // Canonical English types with the legacy Spanish ones as aliases.
  const type = rawType === "externo" ? "external" : rawType === "agente" ? "agent" : rawType === "modelo" ? "model" : rawType;
  const rest = i > 0 ? destination.slice(i + 1).trim() : destination;
  if (type === "external") {
    let ref = rest;
    try {
      ref = String(core.normalizeExternalReference(`external:${rest}`)).replace(/^external:/i, "");
    } catch {}
    const j = ref.indexOf("/");
    if (j <= 0) return { target: { providerInstanceId: ref } };
    const model = ref.slice(j + 1).trim();
    return { target: model ? { providerInstanceId: ref.slice(0, j).trim(), model } : { providerInstanceId: ref.slice(0, j).trim() } };
  }
  if (type === "model") {
    if (!rest.includes("/")) return { error: `destino "${destination}" sin proveedor (se espera model:proveedor/modelo)` };
    return { target: { providerInstanceId: "opencode", model: rest } };
  }
  if (type === "agent") {
    const model = agentModel(dir, rest);
    if (!model) return { error: `no sé qué modelo usa el agente "${rest}" (destinations.json / agents/${rest}.md)` };
    return { target: { providerInstanceId: "opencode", model } };
  }
  return { error: `destino "${destination}" no reconocido` };
}

/** Message the thread receives to launch a batch of tasks. */
export function batchOrder(key, plan, batch) {
  const n = batch.length;
  const head = [
    `[delegaciones · plan confirmado] Lanza AHORA ${n === 1 ? "esta tarea" : `estas ${n} tasks`} del plan como ` +
      `subagente${n === 1 ? "" : "s"} de T3, sin hacer${n === 1 ? "la" : "las"} tú.`,
    "Por cada bloque, llama a `delegate_task` con `mode: \"async\"`, `interactionMode: \"default\"`, el `title` " +
      "EXACTO, el `target` indicado (si dice «sin target», no lo pases) y `task` = el texto entre las líneas " +
      "`<<<TAREA tN` y `TAREA tN>>>`, copiado literalmente (la primera línea `[plan-id …]` es la que usa el vigía " +
      "para reconocer el subagente).",
    "`interactionMode: \"default\"` es obligatorio: si este hilo está en modo Plan de T3, los hijos heredarían " +
      "el plan (solo lectura) y no podrían ejecutar la tarea.",
    n > 1 ? "Lánzalas todas seguidas, en este orden, sin esperar a que termine ninguna." : "",
    "Si `delegate_task` falla con parent_not_active, repite la misma llamada. Si no tienes `delegate_task`, usa tu " +
      "herramienta nativa de subagentes con el mismo título y el mismo texto.",
    "Después no esperes ni consultes su estado: el vigía de delegaciones sigue los subagentes en T3 y marca el plan " +
      "solo (no hace falta `marcar_tarea`). T3 te avisará cuando terminen.",
  ].filter(Boolean);
  const blocks = batch.map(({ t, target }) =>
    [
      `### ${t.id} · ${t.title}`,
      `title: ${JSON.stringify(titleOf(t))}`,
      target ? `target: ${JSON.stringify(target)}` : "target: sin target (mismo proveedor y modelo que este hilo)",
      `<<<TAREA ${t.id}`,
      taskText(key, plan, t),
      `TAREA ${t.id}>>>`,
    ].join("\n"),
  );
  return [...head, "", ...blocks].join("\n\n").replace(/\n{3,}/g, "\n\n");
}

// ------------------------------------------------------------------ missing plan
//
// In a T3 thread in PLAN MODE the agent never gets to try writing (T3 prevents it first),
// so Claude's PreToolUse hook never fires and the model does not learn that it has to
// propose a plan. The only channel is a watchdog message: this section sends it once per
// thread and state (record in `plans/avisos-plan.json`).

/** File where it is recorded which thread was already asked for the plan (and in which state). */
export function noticesPath(dir) {
  return path.join(plans.plansPath(dir), "avisos-plan.json");
}

/** Notice record: { "<key>": { estado, modo, en } }. Never throws. */
export function readNotices(dir) {
  try {
    const raw = JSON.parse(fs.readFileSync(noticesPath(dir), "utf8").replace(/^\uFEFF/, ""));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function saveNotices(dir, warnings) {
  try {
    fs.mkdirSync(plans.plansPath(dir), { recursive: true });
    core.writeAtomic(noticesPath(dir), `${JSON.stringify(warnings, null, 2)}\n`);
  } catch {}
}

/** Text of the «propose a plan» notice for a T3 thread without a confirmed plan. */
export function planOrder(key, { status = "", modo: mode = "default" } = {}) {
  const previous =
    status === "finished"
      ? "El plan anterior de esta conversación ya terminó: para trabajo nuevo hace falta uno nuevo."
      : status === "cancelled"
        ? "El plan de esta conversación está cancelado."
        : "Esta conversación no tiene un plan de tareas.";
  const lines = [
    `[delegaciones · falta el plan] ${previous} Está activado «Planificar antes de ejecutar», así que no puedes ` +
      "trabajar ni delegar hasta que el usuario confirme un plan.",
  ];
  if (mode === "plan") {
    lines.push(
      "AVISA AL USUARIO, antes de nada, de que este hilo está en MODO PLAN de T3: el agente corre en solo " +
        "lectura y sus subagentes no pueden escalar (T3 rechaza con `interaction_mode_escalation_denied`), " +
        "así que aunque el plan se confirme aquí no se podrá ejecutar. Tiene que cambiar el hilo al modo " +
        "normal (selector de modo del hilo, arriba) para pasar a ejecutar; tú no puedes cambiarlo.",
    );
  }
  lines.push(
    "Propón el plan con la tool `proponer_plan` del MCP delegaciones (una tarea por paso, con instrucciones " +
      "completas en cada una): el usuario elige qué agente hace cada tarea y lo confirma en el panel " +
      "Delegaciones. Después espera sin delegar; puedes leer ficheros para prepararlo.",
  );
  return lines.join("\n\n");
}

/** `t3:` keys of T3 threads that are in PLAN MODE (read-only). Never throws. */
export function planModeKeys({ listar: list = threads.listConversations } = {}) {
  const keys = new Set();
  try {
    for (const c of list({ limite: 200 }) ?? []) {
      if (String(c?.modo ?? "") !== "plan") continue;
      if (!plans.isThreadKey(c?.sesId)) continue;
      keys.add(String(c.sesId));
    }
  } catch {}
  return [...keys];
}

/**
 * Asks a T3 thread in PLAN MODE that has no plan (or has a finished or
 * cancelled one) for a plan. It is only sent to threads in Plan mode: in normal mode Claude's hook already stops the
 * first write with the same message and a proactive notice would wake the thread (wasted
 * tokens). It is recorded so it is not repeated with the same state.
 * Injectable dependencies (tests): enviar, canReceive, getThreadInfo.
 * Returns { clave, avisado, esperando? }.
 */
export async function notifyProposePlan({
  dir,
  clave: key,
  enviar: send,
  puedeRecibir: canReceive,
  infoHilo: threadInfo = threads.getThreadInfo,
  ahora: now = Date.now(),
  log = () => {},
}) {
  const res = { clave: key, avisado: false, esperando: "" };
  const thread = plans.threadFromKey(String(key ?? ""));
  if (!thread) return res;
  // The notice says ««Planificar antes de ejecutar» is on: you cannot work or
  // delegate». With the switch OFF (or unreadable settings) it is NEVER sent: before, only
  // the caller filtered it, once per pass, so a notice could go out with the setting
  // already off and the agent was left believing it had to plan.
  if (!planningActive(dir)) return res;
  const plan = plans.readPlan(dir, key);
  const status = plan.exists && plan.tasks.length ? plan.status : "";
  // With a confirmed/running plan it sends revisarPlanHilo; with a draft, what is missing is that the
  // user confirms it (not that the model proposes another).
  if (WATCHED_STATES.has(status) || status === "draft") return res;
  const info = threadInfo ? threadInfo(thread) : null;
  if (!info || info.padre) return res; // subagent: it executes, it does not propose
  if (info.status && info.status !== "activo") return res;
  const mode = String(info.modo ?? "default") || "default";
  if (mode !== "plan") return res;
  const warnings = readNotices(dir);
  const previous = warnings[key];
  if (previous && String(previous.status ?? "") === status) return res; // already notified with this state
  if (canReceive) {
    const p = await canReceive(thread);
    if (!p?.ok) {
      res.esperando = p?.motivo || "el hilo no puede recibir mensajes ahora";
      return res;
    }
  }
  // Second read right before sending: `canReceive` queries T3 (async) and the user
  // may have turned the switch off in the meantime.
  if (!planningActive(dir)) return res;
  const sendResult = await send(thread, planOrder(key, { status, modo: mode }));
  if (!sendResult?.ok) {
    log("plan-t3.aviso.error", { clave: key, error: sendResult?.error });
    return res;
  }
  warnings[key] = { status, modo: mode, en: new Date(now).toISOString() };
  saveNotices(dir, warnings);
  res.avisado = true;
  log("plan-t3.aviso", { clave: key, status, modo: mode });
  return res;
}

// ------------------------------------------------------------------ matching subagents

/** The subagent (among the thread's) that runs task `t`, or null. The most recent wins. */
export function taskSubagent(key, t, subagents) {
  const mark = markOf(key, t);
  const titlePrefix = `[plan ${t.id}]`;
  const since = Date.parse(String(t.enCursoDesde ?? "")) || 0;
  const candidates = (subagents ?? []).filter((s) => {
    if (String(s.prompt ?? "").includes(mark)) return true;
    // Without the mark (the model rewrote the text): by title, and only if it started after
    // the order was sent (a `[plan t1]` from an earlier retry does not count).
    if (!String(s.title ?? "").startsWith(titlePrefix)) return false;
    const start = Date.parse(String(s.iniciado ?? "")) || 0;
    return since > 0 && start >= since - SLACK_MS;
  });
  if (!candidates.length) return null;
  return candidates.sort((a, b) => String(a.iniciado ?? "").localeCompare(String(b.iniciado ?? ""))).at(-1);
}

/** What is recorded in `sesionHija` for a subagent: `t3:<child thread>` or `t3:<node id>`. */
export function childOf(sub) {
  return `t3:${sub.hilo || sub.id}`;
}

// ------------------------------------------------------------------ choosing a batch

/** Tasks to launch now (same criterion as the plugin: parallel without conflicts, or serial). */
export function pickBatch(plan, { paralelo: parallel = true } = {}) {
  const tasks = plan?.tasks ?? [];
  const inProgress = tasks.filter((t) => t.status === "running");
  const batch = [];
  for (const t of tasks.filter((x) => x.status === "pending")) {
    if (!parallel && (inProgress.length || batch.length)) break;
    if (batch.some((x) => plans.tasksConflict(x, t))) continue;
    if (inProgress.some((x) => plans.tasksConflict(x, t))) continue;
    batch.push(t);
  }
  return batch;
}

// ------------------------------------------------------------------ one watchdog step

function settingsOf(dir) {
  try {
    const settings = core.loadSettings(dir).settings ?? {};
    // `planificarSiempre` is read EXPLICITLY («whatever the file brings» is not enough): it decides whether
    // the watchdog may send batches, so it is normalized here to a strict boolean.
    return { ...settings, planificarSiempre: settings.planificarSiempre === true, legible: true };
  } catch {
    // Fail closed: without readable settings it cannot be known whether «Planificar antes de ejecutar»
    // is on, so NOTHING is launched (better a stalled plan than running without the filter
    // the user asked for). `legible` tells it apart from empty settings.
    return { ...core.DEFAULT_SETTINGS, planificarSiempre: false, legible: false };
  }
}

/** «Planificar antes de ejecutar» on and readable right now (fail closed: otherwise, false). */
function planningActive(dir) {
  const cfg = settingsOf(dir);
  return cfg.legible !== false && cfg.planificarSiempre === true;
}

/**
 * Target inherited by the thread plan's «auto» tasks: the planner's (`planDestino`,
 * Plans tab) and, if it is «auto», the conversation's fixed target. Only used when launching
 * plan tasks: outside the plan, `planDestino` does not count (target and rules rule).
 */
function threadDefaultTarget(dir, key) {
  try {
    const s = context.sessionOf(context.loadContext(dir).doc, key);
    const plan = String(s.planDestino ?? "").trim();
    if (plan && plan.toLowerCase() !== "auto") return plan;
    return s.destination || "auto";
  } catch {
    return "auto";
  }
}

/**
 * Advances ONE thread plan. Injectable dependencies (tests):
 *   subagentes(threadId) → [{ id, hilo, estado, titulo, prompt, iniciado, resultado, error }]
 *   enviar(threadId, texto) → Promise<{ ok, error? }>
 *   canReceive(threadId) → Promise<{ ok, motivo? }> (e.g. it is not waiting for an answer)
 * Returns { clave, cambios: [...], lanzadas, esperando? }.
 */
export async function reviewThreadPlan({ dir, clave: key, subagentes: subagents, enviar: send, puedeRecibir: canReceive, ahora: now = Date.now(), log = () => {} }) {
  const res = { clave: key, cambios: [], lanzadas: 0 };
  const thread = plans.threadFromKey(key);
  if (!thread) return res;
  let plan = plans.readPlan(dir, key);
  if (!plan.exists) return res;
  const cfg = settingsOf(dir);
  // Fail closed: without readable settings it is not known whether «Planificar antes de ejecutar» is
  // on. No batch is sent until the file can be read.
  if (cfg.legible === false) {
    res.esperando = "no se pueden leer los ajustes (abliterated-optimizer.json)";
    log("plan-t3.ajustes.ilegibles", { clave: key });
    return res;
  }
  // Confirmed or running plan: the only thing the watchdog may execute. With «Planificar antes
  // de ejecutar» on this is also the filter the user imposes: a plan without
  // confirm (draft, finished, cancelled) sends NO order to the thread.
  if (!WATCHED_STATES.has(plan.status)) {
    if (cfg.planificarSiempre) {
      res.esperando = `«Planificar antes de ejecutar» activo y el plan está en ${plan.status}`;
      log("plan-t3.planificar.sin.confirmar", { clave: key, status: plan.status });
    }
    return res;
  }
  const timeoutMs = Number(cfg.planSinActividadMs) > 0 ? Number(cfg.planSinActividadMs) : plans.PLAN_IDLE_MS;
  const maxRetries = Number.isInteger(Number(cfg.planMaxReintentos)) ? Number(cfg.planMaxReintentos) : plans.PLAN_MAX_RETRIES;

  // Confirmed with tasks still in draft (confirmed by hand in the file): to pending.
  if (plan.status === "confirmed" && plan.tasks.some((t) => t.status === "draft")) {
    plans.changePlanStatus(dir, key, "confirmed");
    plan = plans.readPlan(dir, key);
  }

  // ---- 1) running tasks: their subagent rules
  const subs = plan.tasks.some((t) => t.status === "running") ? (subagents(thread) ?? []) : [];
  for (const t of plan.tasks.filter((x) => x.status === "running")) {
    const sub = taskSubagent(key, t, subs);
    if (sub) {
      const child = childOf(sub);
      const status = String(sub.status ?? "");
      // `marcarTarea` only saves the child when moving to en_curso: it is recorded before closing it so
      // the trace of which subagent did it remains (and not «t3:lanzando»).
      if (t.childSession !== child) plans.markTask(dir, key, t.id, "running", { childSession: child });
      if (FINISHED_OK.has(status)) {
        plans.markTask(dir, key, t.id, "done");
        res.cambios.push({ tarea: t.id, status: "done", hija: child });
        continue;
      }
      if (RETRYABLE_FAILURE.has(status) || CANCELLED.has(status)) {
        const retries = Number(t.retries) || 0;
        const reason = String(sub.error || "").slice(0, 300);
        if (!CANCELLED.has(status) && retries < maxRetries) {
          plans.markTask(dir, key, t.id, "pending", { retries: retries + 1 });
          plans.notePlan(dir, key, {
            planError: `El subagente de la tarea "${t.id}" terminó en ${status}${reason ? ` (${reason})` : ""}; reintento ${retries + 1}.`,
          });
          res.cambios.push({ tarea: t.id, status: "pending", reintento: retries + 1 });
        } else {
          plans.markTask(dir, key, t.id, "error");
          plans.notePlan(dir, key, {
            planError: CANCELLED.has(status)
              ? `El subagente de la tarea "${t.id}" se canceló.`
              : `El subagente de la tarea "${t.id}" terminó en ${status}${reason ? ` (${reason})` : ""} tras ${retries} reintento(s).`,
          });
          res.cambios.push({ tarea: t.id, status: "error" });
        }
        continue;
      }
      // Running: who executes it was already recorded above.
      if (t.childSession !== child) res.cambios.push({ tarea: t.id, status: "running", hija: child });
      continue;
    }
    // No subagent yet: if the deadline since the order has passed, retry or error.
    const decision = plans.abandonedTask(t, now, { timeoutMs, maxReintentos: maxRetries });
    if (decision) {
      plans.recoverAbandonedTask(dir, key, t.id, decision);
      res.cambios.push({ tarea: t.id, abandonada: decision.accion });
    }
  }

  // ---- 2) launch what is due
  plan = plans.readPlan(dir, key);
  if (!WATCHED_STATES.has(plan.status)) return res;
  const batch = pickBatch(plan, { paralelo: cfg.planParalelo !== false });
  if (!batch.length) return res;

  const threadTarget = threadDefaultTarget(dir, key);
  const withTarget = [];
  for (const t of batch) {
    const r = taskTarget(dir, t, threadTarget);
    if (r.error) {
      // The plan's order rules: a task without a valid target blocks the batch.
      plans.markTask(dir, key, t.id, "error");
      plans.notePlan(dir, key, { planError: `No se pudo lanzar la tarea "${t.id}": ${r.error}` });
      res.cambios.push({ tarea: t.id, status: "error", motivo: r.error });
      break;
    }
    withTarget.push({ t, target: r.target });
  }
  if (!withTarget.length) return res;

  if (canReceive) {
    const p = await canReceive(thread);
    if (!p?.ok) {
      res.esperando = p?.motivo || "el hilo no puede recibir mensajes ahora";
      return res;
    }
  }

  const stamp = new Date(now).toISOString();
  for (const { t } of withTarget) plans.markTask(dir, key, t.id, "running", { childSession: LAUNCHING, ahora: stamp });
  plan = plans.readPlan(dir, key);
  const currentBatch = withTarget.map(({ t, target }) => ({ t: plan.tasks.find((x) => x.id === t.id) ?? t, target }));
  const text = batchOrder(key, plan, currentBatch);
  const sendResult = await send(thread, text);
  if (!sendResult?.ok) {
    for (const { t } of withTarget) plans.markTask(dir, key, t.id, "pending");
    plans.notePlan(dir, key, { planError: `No se pudo mandar la orden al hilo: ${String(sendResult?.error ?? "error desconocido").slice(0, 300)}` });
    res.cambios.push({ error: "envio", detalle: sendResult?.error });
    log("plan-t3.envio.error", { clave: key, error: sendResult?.error });
    return res;
  }
  plans.notePlan(dir, key, { planError: "", ultimoPromptEn: stamp });
  res.lanzadas = withTarget.length;
  res.cambios.push({ lanzadas: withTarget.map(({ t }) => t.id) });
  log("plan-t3.orden", { clave: key, tasks: withTarget.map(({ t }) => t.id) });
  return res;
}

/** `t3:` keys with a confirmed or running plan (index + plans on disk). */
export function watchedKeys(dir) {
  const keys = new Set();
  try {
    const { doc } = plans.loadDoc(dir);
    for (const [id, s] of Object.entries(doc.sessions ?? {})) {
      if (plans.isThreadKey(id) && WATCHED_STATES.has(String(s?.planStatus ?? ""))) keys.add(id);
    }
  } catch {}
  try {
    for (const e of fs.readdirSync(plans.plansPath(dir), { withFileTypes: true })) {
      if (!e.isDirectory() || !e.name.startsWith("t3-")) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(plans.plansPath(dir), e.name, "plan.json"), "utf8").replace(/^﻿/, ""));
        if (plans.isThreadKey(raw?.sesion) && WATCHED_STATES.has(String(raw?.status ?? ""))) keys.add(raw.sesion);
      } catch {}
    }
  } catch {}
  return [...keys];
}

// ------------------------------------------------------------------ T3 CLI

/**
 * How to invoke the `t3` CLI without going through cmd.exe (child thread ids contain `%`, which
 * cmd would expand). On Windows the t3.cmd launcher written by T3 Code is read and the
 * executable is called with its script. Returns { exe, args, env } or null.
 */
export function t3Command() {
  const candidates = [
    process.env.T3CODE_CLI_PATH,
    path.join(process.env.T3CODE_HOME || path.join(os.homedir(), ".t3"), "bin", process.platform === "win32" ? "t3.cmd" : "t3"),
  ].filter(Boolean);
  for (const c of candidates) {
    if (!fs.existsSync(c)) continue;
    if (!/\.cmd$/i.test(c)) return { exe: c, args: [], env: {} };
    try {
      const src = fs.readFileSync(c, "utf8");
      const m = src.match(/^\s*"([^"]+\.exe)"\s+"([^"]+)"\s+%\*/m);
      if (!m) continue;
      const env = { ELECTRON_RUN_AS_NODE: "1", T3CODE_DESKTOP_CLI_LAUNCHER: "1", T3CODE_CLI_PATH: c };
      const home = src.match(/set "T3CODE_HOME=([^"]+)"/);
      if (home && !process.env.T3CODE_HOME) env.T3CODE_HOME = home[1];
      return { exe: m[1], args: [m[2]], env };
    } catch {}
  }
  return null;
}

/** Runs the T3 CLI. Resolves { ok, code, stdout, stderr }. Never throws. */
export function runT3(args, { entrada: input = null, timeoutMs = 60000 } = {}) {
  return new Promise((resolve) => {
    const cmd = t3Command();
    if (!cmd) return resolve({ ok: false, code: -1, stdout: "", stderr: "no encuentro la CLI t3 de T3 Code" });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const end = (r) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    let childProc;
    try {
      childProc = spawn(cmd.exe, [...cmd.args, ...args], {
        env: { ...process.env, ...cmd.env },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (e) {
      return end({ ok: false, code: -1, stdout: "", stderr: String(e?.message ?? e) });
    }
    const clock = setTimeout(() => {
      try {
        childProc.kill();
      } catch {}
      end({ ok: false, code: -1, stdout, stderr: `${stderr}\n(tiempo agotado)` });
    }, timeoutMs);
    childProc.stdout.on("data", (d) => (stdout += d));
    childProc.stderr.on("data", (d) => (stderr += d));
    childProc.on("error", (e) => {
      clearTimeout(clock);
      end({ ok: false, code: -1, stdout, stderr: String(e?.message ?? e) });
    });
    childProc.on("close", (code) => {
      clearTimeout(clock);
      end({ ok: code === 0, code, stdout, stderr });
    });
    try {
      if (input !== null) childProc.stdin.end(input);
      else childProc.stdin.end();
    } catch {}
  });
}

/** Sends a message to a thread with `t3 thread send <thread> -` (text via stdin). */
export async function sendWithCli(threadId, text) {
  const r = await runT3(["thread", "send", String(threadId), "-"], { entrada: String(text) });
  return r.ok ? { ok: true } : { ok: false, error: (r.stderr || r.stdout || `código ${r.code}`).trim().slice(0, 500) };
}

/** Can the thread receive the order? Not if it is waiting for an answer to a question or approval. */
export async function canReceiveWithCli(threadId) {
  const r = await runT3(["thread", "show", String(threadId), "--json"], { timeoutMs: 30000 });
  if (!r.ok) return { ok: false, motivo: (r.stderr || "no pude leer el hilo").trim().slice(0, 300) };
  try {
    const j = JSON.parse(r.stdout);
    const h = j?.thread ?? {};
    if (h.archived) return { ok: false, motivo: "el hilo está archivado" };
    if (Number(h.pendingRequestCount) > 0) return { ok: false, motivo: "el hilo espera una respuesta o aprobación" };
    return { ok: true };
  } catch {
    return { ok: false, motivo: "respuesta de `t3 thread show` ilegible" };
  }
}

// ------------------------------------------------------------------ loop

/**
 * Starts the watchdog: checks the `t3:` plans every `intervalMs`. A plan is not checked twice
 * at once. Returns { parar, revisarAhora, activo() }.
 */
export function startWatchdog({
  dir,
  intervaloMs: intervalMs = 8000,
  subagentes: subagents,
  enviar: send = sendWithCli,
  puedeRecibir: canReceive = canReceiveWithCli,
  infoHilo: threadInfo = threads.getThreadInfo,
  clavesPlan: planKeys = planModeKeys,
  habilitado: enabled = () => true,
  alHaberTrabajo: onWork = () => {},
  log = () => {},
} = {}) {
  const inFlight = new Set();
  const notifiedInMemory = new Map();
  let stopped = false;
  let lastWithWork = 0;
  const round = async () => {
    if (stopped || !enabled()) return [];
    const keys = watchedKeys(dir);
    if (keys.length) {
      lastWithWork = Date.now();
      onWork();
    }
    const output = [];
    for (const key of keys) {
      if (inFlight.has(key)) continue;
      inFlight.add(key);
      try {
        output.push(await reviewThreadPlan({ dir, clave: key, subagentes: subagents, enviar: send, puedeRecibir: canReceive, log }));
      } catch (e) {
        log("plan-t3.error", { clave: key, error: String(e?.message ?? e) });
      } finally {
        inFlight.delete(key);
      }
    }
    // T3 threads in PLAN MODE without a plan: they cannot write (T3 stops them before the hook), so
    // they are asked to propose one. Only with «Planificar antes de ejecutar» on.
    try {
      const cfg = settingsOf(dir);
      if (cfg.legible !== false && cfg.planificarSiempre === true) {
        const nowMs = Date.now();
        for (const key of planKeys({ dir })) {
          if (inFlight.has(key)) continue;
          // Second belt besides `plans/avisos-plan.json`: if the record could not be
          // written, the notice (and the cost) is not repeated on every pass.
          if (nowMs - (notifiedInMemory.get(key) ?? 0) < NOTICE_THROTTLE_MS) continue;
          inFlight.add(key);
          notifiedInMemory.set(key, nowMs);
          try {
            const r = await notifyProposePlan({ dir, clave: key, enviar: send, puedeRecibir: canReceive, infoHilo: threadInfo, log });
            if (r.avisado) onWork();
          } catch (e) {
            log("plan-t3.aviso.excepcion", { clave: key, error: String(e?.message ?? e) });
          } finally {
            inFlight.delete(key);
          }
        }
      }
    } catch (e) {
      log("plan-t3.avisos.error", { error: String(e?.message ?? e) });
    }
    return output;
  };
  const clock = setInterval(() => void round(), intervalMs);
  if (typeof clock.unref === "function") clock.unref();
  setTimeout(() => void round(), 1500).unref?.();
  return {
    parar: () => {
      stopped = true;
      clearInterval(clock);
    },
    revisarAhora: round,
    active: () => Date.now() - lastWithWork < intervalMs * 2,
  };
}
