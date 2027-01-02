// lib/plan-t3.mjs
//
// T3 Code plan watchdog for ANY provider (Claude, Antigravity, Pi, OpenCode…).
//
// Plans of non-OpenCode threads are stored under the key `t3:<threadId>`
// (lib/plans.mjs: threadKey). This watchdog lives OUTSIDE OpenCode (in the
// UI, ui/server.mjs) and advances those plans:
//
//   1. Plan confirmed in the UI/panel → picks the batch (tasks that do not clash run in parallel;
//      serially with `parallelPlan:false`), marks them `running` (`t3:lanzando`) and sends
//      the thread, via `t3 thread send`, the order to launch them with `delegate_task`: exact title,
//      exact `target` (the target chosen for each task) and the task text with a mark
//      `[plan-id <folder>/<task>/r<retry>]`.
//   2. Follows the thread's subagents in the T3 database (read-only; subagent
//      projection table): the one carrying the mark (or the title `[plan tN]`) is the
//      task. `completed` → done; `failed`/`interrupted` → retry or error; `cancelled` → error.
//   3. A `running` task with no subagent after `planIdleMs` is retried (the order is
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

// «delegate_task in flight» marker in `childSession`. Persisted value shared with the plugin, the
// MCP server and the UI, so it keeps its historical spelling.
export const LAUNCHING = "t3:lanzando";
const WATCHED_STATES = new Set(["confirmed", "running"]);
const RETRYABLE_FAILURE = new Set(["failed", "interrupted"]);
const FINISHED_OK = new Set(["completed"]);
const CANCELLED = new Set(["cancelled", "canceled"]);
// Slack to match by title a subagent launched right when `runningSince` was stamped.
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
    "[DELEGATED BRIEF]",
    "You are a subagent launched for a single task. You do NOT have the parent conversation's history.",
    "Everything you need is in this brief: treat it as the complete specification.",
    "Inspect on your own the files/commands you need before changing anything.",
    "If an essential piece of information is missing, say so in your answer (what you need and why) instead of making it up.",
    "Return a self-contained result: what you did, paths touched, how you verified it and what is left pending.",
  ].join("\n");
}

/** Full text received by a task's subagent. */
export function taskText(key, plan, t) {
  const n = (plan?.tasks ?? []).findIndex((x) => x.id === t.id) + 1;
  return [
    markOf(key, t),
    briefPrefix(),
    "",
    `Task ${n} of the plan confirmed by the user: "${t.title}".`,
    t.fallback ? `Plan B if you cannot do it this way: ${t.fallback}` : null,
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
 *   * external:prov/model → { providerInstanceId: prov, model }
 *   * agent:X             → OpenCode with agent X's model
 *   * model:prov/model    → OpenCode with that model
 *   (the legacy prefixes externo:/agente:/modelo: are accepted too)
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
    if (!rest.includes("/"))
      return {
        error: core.L(
          `destination "${destination}" has no provider (expected model:provider/model)`,
          `destino "${destination}" sin proveedor (se espera model:proveedor/modelo)`,
        ),
      };
    return { target: { providerInstanceId: "opencode", model: rest } };
  }
  if (type === "agent") {
    const model = agentModel(dir, rest);
    if (!model)
      return {
        error: core.L(
          `I do not know which model the agent "${rest}" uses (destinations.json / agents/${rest}.md)`,
          `no sé qué modelo usa el agente "${rest}" (destinations.json / agents/${rest}.md)`,
        ),
      };
    return { target: { providerInstanceId: "opencode", model } };
  }
  return { error: core.L(`destination "${destination}" not recognized`, `destino "${destination}" no reconocido`) };
}

// ------------------------------------------------------------------ rules outside OpenCode

/**
 * Delegation rule that applies to a T3 thread, as {id, model, target, fallback}, or null. OpenCode's
 * threads are left to the plugin, and subagents are never delegated again. `info`: getThreadInfo().
 */
export function threadRule(dir, info, settings = {}) {
  if (!info?.model || info.parent || settings.enabled === false) return null;
  if (info.openCodeSession || /^opencode/i.test(info.provider)) return null;
  const canonical = (ref) => String(core.normalizeExternalReference(ref)).toLowerCase();
  const full = canonical(`${info.provider}/${info.model}`);
  const bare = full.slice(full.indexOf("/") + 1);
  const rule = core
    .load(dir)
    .doc.rules.map(core.ruleFields)
    .find((r) => r?.enabled && r.model && [full, bare].includes(canonical(r.model)));
  if (!rule) return null;
  const target = taskTarget(dir, { destination: `${rule.type}:${rule.destination}` }).target;
  if (!target) return null;
  const fallback = rule.fallback ? taskTarget(dir, { destination: rule.fallback }).target : null;
  return { id: rule.id, model: `${info.provider}/${info.model}`, target, fallback: fallback ?? null };
}

/** What the model of the thread is told (it is the reader: English only). */
export function ruleOrder(rule) {
  return (
    `Delegation rule ${rule.id}: in this conversation the model ${rule.model} only plans and reviews; the work is delegated. ` +
    `Call \`delegate_task\` with target ${JSON.stringify(rule.target)} and a self-contained task (goal, files, constraints and ` +
    "how to check it: the subagent does not see this conversation), and review its result. " +
    (rule.fallback ? `If that target is unavailable or refuses, use target ${JSON.stringify(rule.fallback)}. ` : "") +
    "You may read files to prepare it. Do not do the work yourself. Reply to the user in the language they use."
  );
}

/** Does a `delegate_task` go where the rule says (its destination or its Plan B)? */
export function followsRule(rule, target) {
  return [rule.target, rule.fallback].some(
    (t) => t && target?.providerInstanceId === t.providerInstanceId && (!t.model || target.model === t.model),
  );
}

/** Message the thread receives to launch a batch of tasks. */
export function batchOrder(key, plan, batch) {
  const n = batch.length;
  const head = [
    `[delegations · plan confirmed] Launch NOW ${n === 1 ? "this task" : `these ${n} tasks`} of the plan as ` +
      `T3 subagent${n === 1 ? "" : "s"}, without doing ${n === 1 ? "it" : "them"} yourself.`,
    "For each block, call `delegate_task` with `mode: \"async\"`, `interactionMode: \"default\"`, the EXACT " +
      "`title`, the given `target` (if it says “no target”, do not pass it) and `task` = the text between the lines " +
      "`<<<TASK tN` and `TASK tN>>>`, copied literally (the first line `[plan-id …]` is what the watchdog uses " +
      "to recognize the subagent).",
    "`interactionMode: \"default\"` is mandatory: if this thread is in T3's Plan mode, the children would inherit " +
      "the plan mode (read-only) and could not carry out the task.",
    n > 1 ? "Launch them all one after another, in this order, without waiting for any of them to finish." : "",
    "If `delegate_task` fails with parent_not_active, repeat the same call. If you do not have `delegate_task`, use your " +
      "native subagent tool with the same title and the same text.",
    "Afterwards do not wait for them or check their status: the delegations watchdog follows the subagents in T3 and " +
      "marks the plan by itself (no `mark_task` needed). T3 will notify you when they finish.",
  ].filter(Boolean);
  const blocks = batch.map(({ t, target }) =>
    [
      `### ${t.id} · ${t.title}`,
      `title: ${JSON.stringify(titleOf(t))}`,
      target ? `target: ${JSON.stringify(target)}` : "target: no target (same provider and model as this thread)",
      `<<<TASK ${t.id}`,
      taskText(key, plan, t),
      `TASK ${t.id}>>>`,
    ].join("\n"),
  );
  return [...head, "", ...blocks].join("\n\n").replace(/\n{3,}/g, "\n\n");
}

// ------------------------------------------------------------------ missing plan
//
// In a T3 thread in PLAN MODE the agent never gets to try writing (T3 prevents it first),
// so Claude's PreToolUse hook never fires and the model does not learn that it has to
// propose a plan. The only channel is a watchdog message: this section sends it once per
// thread and state (record in `plans/plan-notices.json`).

/** File where it is recorded which thread was already asked for the plan (and in which state). */
export function noticesPath(dir) {
  return path.join(plans.plansPath(dir), "plan-notices.json");
}

/** Legacy name of the notice record (read when the new one does not exist yet). */
function legacyNoticesPath(dir) {
  return path.join(plans.plansPath(dir), "avisos-plan.json");
}

/** Notice record: { "<key>": { status, mode, at } }. Never throws. */
export function readNotices(dir) {
  for (const filePath of [noticesPath(dir), legacyNoticesPath(dir)]) {
    try {
      const raw = core.migrateLegacyKeys(JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "")));
      return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    } catch {}
  }
  return {};
}

function saveNotices(dir, warnings) {
  try {
    fs.mkdirSync(plans.plansPath(dir), { recursive: true });
    core.writeAtomic(noticesPath(dir), `${JSON.stringify(warnings, null, 2)}\n`);
  } catch {}
}

/** Text of the «propose a plan» notice for a T3 thread without a confirmed plan. */
export function planOrder(key, { status = "", mode: mode = "default" } = {}) {
  const previous =
    status === "finished"
      ? "The previous plan of this conversation has already finished: new work needs a new one."
      : status === "cancelled"
        ? "The plan of this conversation is cancelled."
        : "This conversation has no task plan.";
  const lines = [
    `[delegations · plan missing] ${previous} “Plan before running” is enabled, so you cannot ` +
      "work or delegate until the user confirms a plan.",
  ];
  if (mode === "plan") {
    lines.push(
      "TELL THE USER, before anything else, that this thread is in T3's PLAN MODE: the agent runs read-only " +
        "and its subagents cannot escalate (T3 rejects with `interaction_mode_escalation_denied`), " +
        "so even if the plan is confirmed here it cannot be executed. They have to switch the thread to the " +
        "normal mode (the thread's mode selector, at the top) to move on to executing; you cannot change it.",
    );
  }
  lines.push(
    "Propose the plan with the `propose_plan` tool of the delegations MCP (one task per step, with complete " +
      "instructions in each one): the user chooses which agent does each task and confirms it in the " +
      "Delegations panel. Then wait without delegating; you may read files to prepare it.",
    "Reply to the user in the language they use.",
  );
  return lines.join("\n\n");
}

/** `t3:` keys of T3 threads that are in PLAN MODE (read-only). Never throws. */
export function planModeKeys({ list: list = threads.listConversations } = {}) {
  const keys = new Set();
  try {
    for (const c of list({ limit: 200 }) ?? []) {
      if (String(c?.mode ?? "") !== "plan") continue;
      if (!plans.isThreadKey(c?.sessionId)) continue;
      keys.add(String(c.sessionId));
    }
  } catch {}
  return [...keys];
}

/**
 * Asks a T3 thread in PLAN MODE that has no plan (or has a finished or
 * cancelled one) for a plan. It is only sent to threads in Plan mode: in normal mode Claude's hook already stops the
 * first write with the same message and a proactive notice would wake the thread (wasted
 * tokens). It is recorded so it is not repeated with the same state.
 * Injectable dependencies (tests): send, canReceive, threadInfo.
 * Returns { key, notified, waiting? }.
 */
export async function notifyProposePlan({
  dir,
  key: key,
  send: send,
  canReceive: canReceive,
  threadInfo: threadInfo = threads.getThreadInfo,
  now: now = Date.now(),
  log = () => {},
}) {
  const res = { key: key, notified: false, waiting: "" };
  const thread = plans.threadFromKey(String(key ?? ""));
  if (!thread) return res;
  // The notice says ««Plan before running» is on: you cannot work or
  // delegate». With the switch OFF (or unreadable settings) it is NEVER sent: before, only
  // the caller filtered it, once per pass, so a notice could go out with the setting
  // already off and the agent was left believing it had to plan.
  if (!planningActive(dir)) return res;
  const plan = plans.readPlan(dir, key);
  const status = plan.exists && plan.tasks.length ? plan.status : "";
  // With a confirmed/running plan it sends reviewThreadPlan; with a draft, what is missing is that the
  // user confirms it (not that the model proposes another).
  if (WATCHED_STATES.has(status) || status === "draft") return res;
  const info = threadInfo ? threadInfo(thread) : null;
  if (!info || info.parent) return res; // subagent: it executes, it does not propose
  // "active" (lib/threads.mjs) or the legacy "activo".
  if (info.status && info.status !== "active" && info.status !== "activo") return res;
  const mode = String(info.mode ?? "default") || "default";
  if (mode !== "plan") return res;
  const warnings = readNotices(dir);
  const previous = warnings[key];
  if (previous && String(previous.status ?? "") === status) return res; // already notified with this state
  if (canReceive) {
    const p = await canReceive(thread);
    if (!p?.ok) {
      res.waiting = p?.reason || core.L("the thread cannot receive messages right now", "el hilo no puede recibir mensajes ahora");
      return res;
    }
  }
  // Second read right before sending: `canReceive` queries T3 (async) and the user
  // may have turned the switch off in the meantime.
  if (!planningActive(dir)) return res;
  const sendResult = await send(thread, planOrder(key, { status, mode: mode }));
  if (!sendResult?.ok) {
    log("plan-t3.notice.error", { key: key, error: sendResult?.error });
    return res;
  }
  warnings[key] = { status, mode: mode, at: new Date(now).toISOString() };
  saveNotices(dir, warnings);
  res.notified = true;
  log("plan-t3.notice", { key: key, status, mode: mode });
  return res;
}

// ------------------------------------------------------------------ matching subagents

/** The subagent (among the thread's) that runs task `t`, or null. The most recent wins. */
export function taskSubagent(key, t, subagents) {
  const mark = markOf(key, t);
  const titlePrefix = `[plan ${t.id}]`;
  const since = Date.parse(String(t.runningSince ?? "")) || 0;
  const candidates = (subagents ?? []).filter((s) => {
    if (String(s.prompt ?? "").includes(mark)) return true;
    // Without the mark (the model rewrote the text): by title, and only if it started after
    // the order was sent (a `[plan t1]` from an earlier retry does not count).
    if (!String(s.title ?? "").startsWith(titlePrefix)) return false;
    const start = Date.parse(String(s.started ?? "")) || 0;
    return since > 0 && start >= since - SLACK_MS;
  });
  if (!candidates.length) return null;
  return candidates.sort((a, b) => String(a.started ?? "").localeCompare(String(b.started ?? ""))).at(-1);
}

/** What is recorded in `childSession` for a subagent: `t3:<child thread>` or `t3:<node id>`. */
export function childOf(sub) {
  return `t3:${sub.thread || sub.id}`;
}

// ------------------------------------------------------------------ choosing a batch

/** Tasks to launch now (same criterion as the plugin: parallel without conflicts, or serial). */
export function pickBatch(plan, { parallel: parallel = true } = {}) {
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
    // `alwaysPlan` is read EXPLICITLY («whatever the file brings» is not enough): it decides whether
    // the watchdog may send batches, so it is normalized here to a strict boolean.
    return { ...settings, alwaysPlan: settings.alwaysPlan === true, readable: true };
  } catch {
    // Fail closed: without readable settings it cannot be known whether «Plan before running»
    // is on, so NOTHING is launched (better a stalled plan than running without the filter
    // the user asked for). `readable` tells it apart from empty settings.
    return { ...core.DEFAULT_SETTINGS, alwaysPlan: false, readable: false };
  }
}

/** «Plan before running» on and readable right now (fail closed: otherwise, false). */
function planningActive(dir) {
  const cfg = settingsOf(dir);
  return cfg.readable !== false && cfg.alwaysPlan === true;
}

/**
 * Target inherited by the thread plan's «auto» tasks: the planner's (`planDestination`,
 * Plans tab) and, if it is «auto», the conversation's fixed target. Only used when launching
 * plan tasks: outside the plan, `planDestination` does not count (target and rules rule).
 */
function threadDefaultTarget(dir, key) {
  try {
    const s = context.sessionOf(context.loadContext(dir).doc, key);
    const plan = String(s.planDestination ?? "").trim();
    if (plan && plan.toLowerCase() !== "auto") return plan;
    return s.destination || "auto";
  } catch {
    return "auto";
  }
}

/**
 * Advances ONE thread plan. Injectable dependencies (tests):
 *   subagents(threadId) → [{ id, thread, status, title, prompt, started, result, error }]
 *   send(threadId, text) → Promise<{ ok, error? }>
 *   canReceive(threadId) → Promise<{ ok, reason? }> (e.g. it is not waiting for an answer)
 * Returns { key, changes: [...], launched, waiting? }.
 */
export async function reviewThreadPlan({ dir, key: key, subagents: subagents, send: send, canReceive: canReceive, now: now = Date.now(), log = () => {} }) {
  const res = { key: key, changes: [], launched: 0 };
  const thread = plans.threadFromKey(key);
  if (!thread) return res;
  let plan = plans.readPlan(dir, key);
  if (!plan.exists) return res;
  const cfg = settingsOf(dir);
  // Fail closed: without readable settings it is not known whether «Plan before running» is
  // on. No batch is sent until the file can be read.
  if (cfg.readable === false) {
    res.waiting = core.L("the settings cannot be read (abliterated-optimizer.json)", "no se pueden leer los ajustes (abliterated-optimizer.json)");
    log("plan-t3.settings.unreadable", { key: key });
    return res;
  }
  // Confirmed or running plan: the only thing the watchdog may execute. With «Plan before
  // running» on this is also the filter the user imposes: a plan without
  // confirm (draft, finished, cancelled) sends NO order to the thread.
  if (!WATCHED_STATES.has(plan.status)) {
    if (cfg.alwaysPlan) {
      res.waiting = core.L(
        `“Plan before running” is on and the plan is ${plan.status}`,
        `«Planificar antes de ejecutar» activo y el plan está en ${plan.status}`,
      );
      log("plan-t3.plan.unconfirmed", { key: key, status: plan.status });
    }
    return res;
  }
  const timeoutMs = Number(cfg.planIdleMs) > 0 ? Number(cfg.planIdleMs) : plans.PLAN_IDLE_MS;
  const maxRetries = Number.isInteger(Number(cfg.planMaxRetries)) ? Number(cfg.planMaxRetries) : plans.PLAN_MAX_RETRIES;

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
      // `markTask` only saves the child when moving to running: it is recorded before closing it so
      // the trace of which subagent did it remains (and not «t3:lanzando»).
      if (t.childSession !== child) plans.markTask(dir, key, t.id, "running", { childSession: child });
      if (FINISHED_OK.has(status)) {
        plans.markTask(dir, key, t.id, "done");
        res.changes.push({ task: t.id, status: "done", child: child });
        continue;
      }
      if (RETRYABLE_FAILURE.has(status) || CANCELLED.has(status)) {
        const retries = Number(t.retries) || 0;
        const reason = String(sub.error || "").slice(0, 300);
        if (!CANCELLED.has(status) && retries < maxRetries) {
          plans.markTask(dir, key, t.id, "pending", { retries: retries + 1 });
          plans.notePlan(dir, key, {
            planError: core.L(
              `The subagent of task "${t.id}" ended in ${status}${reason ? ` (${reason})` : ""}; retry ${retries + 1}.`,
              `El subagente de la tarea "${t.id}" terminó en ${status}${reason ? ` (${reason})` : ""}; reintento ${retries + 1}.`,
            ),
          });
          res.changes.push({ task: t.id, status: "pending", retry: retries + 1 });
        } else {
          plans.markTask(dir, key, t.id, "error");
          plans.notePlan(dir, key, {
            planError: CANCELLED.has(status)
              ? core.L(`The subagent of task "${t.id}" was cancelled.`, `El subagente de la tarea "${t.id}" se canceló.`)
              : core.L(
                  `The subagent of task "${t.id}" ended in ${status}${reason ? ` (${reason})` : ""} after ${retries} retry(ies).`,
                  `El subagente de la tarea "${t.id}" terminó en ${status}${reason ? ` (${reason})` : ""} tras ${retries} reintento(s).`,
                ),
          });
          res.changes.push({ task: t.id, status: "error" });
        }
        continue;
      }
      // Running: who executes it was already recorded above.
      if (t.childSession !== child) res.changes.push({ task: t.id, status: "running", child: child });
      continue;
    }
    // No subagent yet: if the deadline since the order has passed, retry or error.
    const decision = plans.abandonedTask(t, now, { timeoutMs, maxRetries: maxRetries });
    if (decision) {
      plans.recoverAbandonedTask(dir, key, t.id, decision);
      res.changes.push({ task: t.id, abandoned: decision.action });
    }
  }

  // ---- 2) launch what is due
  plan = plans.readPlan(dir, key);
  if (!WATCHED_STATES.has(plan.status)) return res;
  const batch = pickBatch(plan, { parallel: cfg.parallelPlan !== false });
  if (!batch.length) return res;

  const threadTarget = threadDefaultTarget(dir, key);
  const withTarget = [];
  for (const t of batch) {
    const r = taskTarget(dir, t, threadTarget);
    if (r.error) {
      // The plan's order rules: a task without a valid target blocks the batch.
      plans.markTask(dir, key, t.id, "error");
      plans.notePlan(dir, key, { planError: core.L(`Could not launch task "${t.id}": ${r.error}`, `No se pudo lanzar la tarea "${t.id}": ${r.error}`) });
      res.changes.push({ task: t.id, status: "error", reason: r.error });
      break;
    }
    withTarget.push({ t, target: r.target });
  }
  if (!withTarget.length) return res;

  if (canReceive) {
    const p = await canReceive(thread);
    if (!p?.ok) {
      res.waiting = p?.reason || core.L("the thread cannot receive messages right now", "el hilo no puede recibir mensajes ahora");
      return res;
    }
  }

  const stamp = new Date(now).toISOString();
  for (const { t } of withTarget) plans.markTask(dir, key, t.id, "running", { childSession: LAUNCHING, now: stamp });
  plan = plans.readPlan(dir, key);
  const currentBatch = withTarget.map(({ t, target }) => ({ t: plan.tasks.find((x) => x.id === t.id) ?? t, target }));
  const text = batchOrder(key, plan, currentBatch);
  const sendResult = await send(thread, text);
  if (!sendResult?.ok) {
    for (const { t } of withTarget) plans.markTask(dir, key, t.id, "pending");
    const detail = String(sendResult?.error ?? core.L("unknown error", "error desconocido")).slice(0, 300);
    plans.notePlan(dir, key, {
      planError: core.L(`Could not send the order to the thread: ${detail}`, `No se pudo mandar la orden al hilo: ${detail}`),
    });
    res.changes.push({ error: "send", detail: sendResult?.error });
    log("plan-t3.send.error", { key: key, error: sendResult?.error });
    return res;
  }
  plans.notePlan(dir, key, { planError: "", lastPromptAt: stamp });
  res.launched = withTarget.length;
  res.changes.push({ launched: withTarget.map(({ t }) => t.id) });
  log("plan-t3.order", { key: key, tasks: withTarget.map(({ t }) => t.id) });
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
        const raw = core.migrateLegacyKeys(JSON.parse(fs.readFileSync(path.join(plans.plansPath(dir), e.name, "plan.json"), "utf8").replace(/^﻿/, "")));
        if (plans.isThreadKey(raw?.session) && WATCHED_STATES.has(plans.normalizePlanStatus(raw?.status))) keys.add(raw.session);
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
export function runT3(args, { entry: input = null, timeoutMs = 60000 } = {}) {
  return new Promise((resolve) => {
    const cmd = t3Command();
    if (!cmd) return resolve({ ok: false, code: -1, stdout: "", stderr: core.L("cannot find T3 Code's t3 CLI", "no encuentro la CLI t3 de T3 Code") });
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
      end({ ok: false, code: -1, stdout, stderr: `${stderr}\n${core.L("(timed out)", "(tiempo agotado)")}` });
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
  const r = await runT3(["thread", "send", String(threadId), "-"], { entry: String(text) });
  return r.ok ? { ok: true } : { ok: false, error: (r.stderr || r.stdout || core.L(`code ${r.code}`, `código ${r.code}`)).trim().slice(0, 500) };
}

/** Can the thread receive the order? Not if it is waiting for an answer to a question or approval. */
export async function canReceiveWithCli(threadId) {
  const r = await runT3(["thread", "show", String(threadId), "--json"], { timeoutMs: 30000 });
  if (!r.ok) return { ok: false, reason: (r.stderr || core.L("could not read the thread", "no pude leer el hilo")).trim().slice(0, 300) };
  try {
    const j = JSON.parse(r.stdout);
    const h = j?.thread ?? {};
    if (h.archived) return { ok: false, reason: core.L("the thread is archived", "el hilo está archivado") };
    if (Number(h.pendingRequestCount) > 0)
      return { ok: false, reason: core.L("the thread is waiting for an answer or approval", "el hilo espera una respuesta o aprobación") };
    return { ok: true };
  } catch {
    return { ok: false, reason: core.L("unreadable `t3 thread show` response", "respuesta de `t3 thread show` ilegible") };
  }
}

// ------------------------------------------------------------------ loop

/**
 * Starts the watchdog: checks the `t3:` plans every `intervalMs`. A plan is not checked twice
 * at once. Returns { stop, checkNow, active() }.
 * `planKeys` (legacy option name: `clavesPlan`) lists the keys of the threads in Plan mode.
 */
export function startWatchdog({
  dir,
  intervalMs: intervalMs = 8000,
  subagents: subagents,
  send: send = sendWithCli,
  canReceive: canReceive = canReceiveWithCli,
  threadInfo: threadInfo = threads.getThreadInfo,
  planKeys: planKeysOption,
  clavesPlan: legacyPlanKeys,
  enabled: enabled = () => true,
  onWork: onWork = () => {},
  log = () => {},
} = {}) {
  const planKeys = planKeysOption ?? legacyPlanKeys ?? planModeKeys;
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
        output.push(await reviewThreadPlan({ dir, key: key, subagents: subagents, send: send, canReceive: canReceive, log }));
      } catch (e) {
        log("plan-t3.error", { key: key, error: String(e?.message ?? e) });
      } finally {
        inFlight.delete(key);
      }
    }
    // T3 threads in PLAN MODE without a plan: they cannot write (T3 stops them before the hook), so
    // they are asked to propose one. Only with «Plan before running» on.
    try {
      const cfg = settingsOf(dir);
      if (cfg.readable !== false && cfg.alwaysPlan === true) {
        const nowMs = Date.now();
        for (const key of planKeys({ dir })) {
          if (inFlight.has(key)) continue;
          // Second belt besides `plans/plan-notices.json`: if the record could not be
          // written, the notice (and the cost) is not repeated on every pass.
          if (nowMs - (notifiedInMemory.get(key) ?? 0) < NOTICE_THROTTLE_MS) continue;
          inFlight.add(key);
          notifiedInMemory.set(key, nowMs);
          try {
            const r = await notifyProposePlan({ dir, key: key, send: send, canReceive: canReceive, threadInfo: threadInfo, log });
            if (r.notified) onWork();
          } catch (e) {
            log("plan-t3.notice.exception", { key: key, error: String(e?.message ?? e) });
          } finally {
            inFlight.delete(key);
          }
        }
      }
    } catch (e) {
      log("plan-t3.notices.error", { error: String(e?.message ?? e) });
    }
    return output;
  };
  const clock = setInterval(() => void round(), intervalMs);
  if (typeof clock.unref === "function") clock.unref();
  setTimeout(() => void round(), 1500).unref?.();
  return {
    stop: () => {
      stopped = true;
      clearInterval(clock);
    },
    checkNow: round,
    active: () => Date.now() - lastWithWork < intervalMs * 2,
  };
}
