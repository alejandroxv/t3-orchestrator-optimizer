#!/usr/bin/env node
// mcp/delegations-mcp.mjs
//
// MCP server (stdio) «delegations» (legacy name: «delegaciones»): the task plan for ANY T3 Code
// thread (Claude, Antigravity, Pi…), not just OpenCode ones. It is registered in T3 as a user MCP
// server (`t3_mcp_server_update`), so T3 hands it to all agents.
//
// Tools: propose_plan, get_plan, list_destinations, mark_task, cancel_plan. `tools/call` also
// accepts the legacy names (proponer_plan, ver_plan, ver_destinos, marcar_tarea, cancelar_plan)
// and the legacy Spanish argument names (tareas, titulo, destino, respaldo, estado, hilo…).
//
// Which thread the plan belongs to: T3 sets `T3CODE_THREAD_ID` in the agent's environment (Claude, Pi,
// Muse, ACP) and the MCP servers it launches inherit it. Without that variable:
//   * inside OpenCode (OPENCODE* variables present) no tool is offered: OpenCode
//     threads have the same tools in the abliterated-optimizer plugin, which also launches the
//     tasks itself;
//   * otherwise the tools ask for the thread id in `thread` (orchestrator_capabilities provides it).
//
// Execution of the confirmed plan is NOT here: the T3 watchdog (lib/plan-t3.mjs) does it, in
// the UI server, which this process starts if it is not running.
//
// Protocol: JSON-RPC 2.0, one message per line (MCP stdio transport). No dependencies.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as plans from "../lib/plans.mjs";
import * as core from "../lib/delegations-core.mjs";
import * as context from "../lib/context.mjs";
import { ruleOrder, threadRule } from "../lib/plan-t3.mjs";
import { getThreadInfo } from "../lib/threads.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIR = path.resolve(process.env.ABLITERATED_OPTIMIZER_DIR || core.defaultDir());
const VERSION = "1.0.0";
const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

const THREAD_ENV = String(process.env.T3CODE_THREAD_ID ?? "").trim();
const IN_OPENCODE = !THREAD_ENV && Object.keys(process.env).some((k) => /^OPENCODE/i.test(k));

// ------------------------------------------------------------------ tools

const THREAD_PROP = {
  thread: {
    type: "string",
    description:
      "Id of the T3 thread that owns the plan. Only needed if this server does not know it " +
      "(the error will say so); T3's `orchestrator_capabilities` gives it as parentThreadId.",
  },
};

const TOOLS = [
  {
    name: "propose_plan",
    description:
      "Proposes a task plan for this T3 conversation (one task = one step with complete instructions). " +
      "The plan stays as a DRAFT: the user reviews it, chooses which agent/model does each task and confirms it in " +
      "T3's Delegations panel. Once confirmed, the delegations watchdog will ask you to launch each task as a " +
      "T3 subagent (delegate_task). After proposing it, wait: do not do the work yourself.",
    inputSchema: {
      type: "object",
      properties: {
        summary: { type: "string", description: "One-line summary of the plan." },
        tasks: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: {
              title: { type: "string", description: "Short title of the task." },
              prompt: {
                type: "string",
                description: "Complete, self-contained instructions (the subagent does not see this conversation).",
              },
              destination: {
                type: "string",
                description:
                  "Who does it: auto | external:<provider>/<model> (e.g. external:claudeAgent/claude-opus-5-5) | " +
                  "agent:<OpenCode agent> | model:<provider>/<model> of OpenCode. See list_destinations. " +
                  "Default auto (decided by the user or by the conversation's destination).",
              },
              fallback: { type: "string", description: "Optional Plan B (agent:NAME, model:prov/model…)." },
            },
            required: ["title", "prompt"],
            additionalProperties: false,
          },
        },
        ...THREAD_PROP,
      },
      required: ["tasks"],
      additionalProperties: false,
    },
  },
  {
    name: "get_plan",
    description: "Shows the plan of this T3 conversation: status, tasks, destination and who runs each one.",
    inputSchema: { type: "object", properties: { ...THREAD_PROP }, additionalProperties: false },
  },
  {
    name: "list_destinations",
    description: "Lists the possible destinations for the plan's tasks (T3/OpenCode agents and models).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "mark_task",
    description:
      "Marks a plan task by hand (pending, running, done or cancelled). Normally NOT needed: " +
      "the watchdog follows the subagents in T3 and marks the plan by itself. Use it if you did a task without a subagent " +
      "or the user asks you to.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: 'Id of the task (e.g. "t1").' },
        status: { type: "string", enum: ["pending", "running", "done", "cancelled"] },
        ...THREAD_PROP,
      },
      required: ["id", "status"],
      additionalProperties: false,
    },
  },
  {
    name: "cancel_plan",
    description:
      "Cancels the plan of this conversation: it becomes “cancelled” and the watchdog ignores it. Use it when the user " +
      "asks to cancel or discard it.",
    inputSchema: { type: "object", properties: { ...THREAD_PROP }, additionalProperties: false },
  },
];

/** Legacy (Spanish) tool names, still accepted by `tools/call` (not listed). */
const LEGACY_TOOL_NAMES = {
  proponer_plan: "propose_plan",
  ver_plan: "get_plan",
  ver_destinos: "list_destinations",
  marcar_tarea: "mark_task",
  cancelar_plan: "cancel_plan",
};

/** Canonical name of a tool (legacy names map to the new one). */
function canonicalToolName(name) {
  const n = String(name ?? "");
  return Object.prototype.hasOwnProperty.call(LEGACY_TOOL_NAMES, n) ? LEGACY_TOOL_NAMES[n] : n;
}

/** Arguments with the legacy Spanish names (tareas, titulo, destino, respaldo, estado, hilo…) renamed. */
function normalizeArgs(args) {
  const a = args && typeof args === "object" && !Array.isArray(args) ? core.migrateLegacyKeys(args) : {};
  // `tarea` (legacy) / `task` / `taskId` as the id of mark_task.
  if (a.id === undefined) {
    const id = a.taskId ?? (typeof a.task === "string" ? a.task : undefined);
    if (id !== undefined) a.id = id;
  }
  return a;
}

function threadOf(args) {
  const requested = typeof args?.thread === "string" ? args.thread.trim() : "";
  return requested || THREAD_ENV;
}

function keyOf(args) {
  const thread = threadOf(args);
  if (!thread) {
    throw new Error(
      "I do not know which T3 thread this plan belongs to: pass `thread` (the parentThreadId given by T3's orchestrator_capabilities).",
    );
  }
  const key = plans.threadKey(thread);
  if (!plans.validKey(key)) throw new Error(`invalid thread id "${thread}"`);
  return key;
}

function childLabel(h) {
  const v = String(h ?? "");
  if (!v) return "";
  if (v === "t3:lanzando" || v === "t3:launching") return " — being launched as a T3 subagent";
  if (v.startsWith("t3:")) return ` — subagent ${v.slice(3)}`;
  return ` — ${v}`;
}

// The states are shown with their canonical (English) values: the reader is the model.
const labelTaskState = (v) => plans.normalizeTaskStatus(v) || String(v ?? "");
const labelPlanState = (v) => plans.normalizePlanStatus(v) || String(v ?? "");

function planText(plan) {
  if (!plan?.exists) return "This conversation has no plan.";
  const lines = [
    `Plan (${labelPlanState(plan.status)})${plan.summary ? `: ${plan.summary}` : ""}`,
    ...plan.tasks.map(
      (t, i) => `${i + 1}. [${labelTaskState(t.status)}] ${t.id} · ${t.title} — destination ${t.destination || "auto"}${childLabel(t.childSession)}`,
    ),
  ];
  if (plan.planError) lines.push("", `Notice: ${plan.planError}`);
  return lines.join("\n");
}

/** T3's providers may have changed since the catalog was written. */
function syncDestinations() {
  try {
    core.syncDestinations(DIR);
  } catch {}
}

/** Delegation rule of this thread's model, for its instructions ("" if there is none). */
function ruleText() {
  try {
    const rule = THREAD_ENV ? threadRule(DIR, getThreadInfo(THREAD_ENV), settings()) : null;
    return rule ? ` ${ruleOrder(rule)}` : "";
  } catch {
    return "";
  }
}

function targetsText() {
  syncDestinations();
  const d = core.loadDestinations(DIR);
  const options = core.destinationOptions(d.catalog).filter((o) => o.id !== "auto");
  if (!options.length) {
    return (
      "There is no destination catalog (destinations.json). You can still use " +
      "external:<provider>/<model> (e.g. external:claudeAgent/claude-opus-5-5) or auto."
    );
  }
  return ["Available destinations (value of `destination`):", "- auto", ...options.map((o) => `- ${o.id}${o.label ? ` — ${o.label}` : ""}`)].join(
    "\n",
  );
}

function settings() {
  try {
    return core.loadSettings(DIR).settings;
  } catch {
    return { ...core.DEFAULT_SETTINGS };
  }
}

async function callTool(toolName, rawArgs) {
  const args = normalizeArgs(rawArgs);
  switch (canonicalToolName(toolName)) {
    case "propose_plan": {
      const key = keyOf(args);
      const previous = plans.readPlan(DIR, key);
      if (previous.exists && (previous.status === "confirmed" || previous.status === "running")) {
        return (
          "There is already a plan in progress in this conversation; it is not replaced. Wait for it to finish or ask the " +
          "user to cancel it.\n\n" + planText(previous)
        );
      }
      const r = plans.createPlan(DIR, key, {
        summary: String(args?.summary ?? ""),
        tasks: Array.isArray(args?.tasks) ? args.tasks : [],
      });
      if (!r.ok) throw new Error(`Could not propose the plan: ${r.error}`);
      void ensureUi();
      return (
        `Plan proposed with ${r.plan.tasks.length} task(s) as a DRAFT. Ask the user to review it, choose ` +
        `the agent for each task and confirm it in T3's Delegations panel (Conversations → Plan). ` +
        `Do not do or delegate the work until then: once it is confirmed you will receive the order to launch it. ` +
        `Reply to the user in the language they use.\n\n` +
        planText(plans.readPlan(DIR, key))
      );
    }
    case "get_plan":
      return planText(plans.readPlan(DIR, keyOf(args)));
    case "list_destinations":
      return targetsText();
    case "mark_task": {
      const key = keyOf(args);
      const r = plans.markTask(DIR, key, String(args?.id ?? ""), String(args?.status ?? ""));
      if (!r.ok) throw new Error(`Could not mark the task: ${r.error}`);
      return `Task ${r.task.id} marked as ${labelTaskState(r.task.status)}. Plan: ${labelPlanState(r.plan.status)}.`;
    }
    case "cancel_plan": {
      const r = plans.changePlanStatus(DIR, keyOf(args), "cancelled");
      if (!r.ok) throw new Error(`cancel_plan: ${r.error}`);
      return `Plan cancelled (${r.plan.tasks.length} task(s)). It will not be executed.`;
    }
    default:
      throw new Error(`unknown tool "${toolName}"`);
  }
}

// ------------------------------------------------------------------ UI (watchdog)

function uiAlive(port, token) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: "127.0.0.1", port: port, path: `/api/state?t=${encodeURIComponent(token || "")}`, timeout: 1500 },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
  });
}

/**
 * The T3 watchdog lives in the UI server. If it does not respond, it is started (without opening the
 * browser). It shuts itself down after a while without plans or use (--idle-timeout).
 */
let uiChecked = false;
async function ensureUi() {
  if (uiChecked || process.env.ABLITERATED_OPTIMIZER_MCP_NO_UI === "1") return;
  uiChecked = true;
  try {
    const status = core.readUiState(DIR);
    const port = status?.port ?? status?.["puerto"] ?? core.UI_DEFAULT_PORT;
    if (await uiAlive(port, status?.token ?? "")) return;
    const launcher = [path.join(ROOT, "delegations-ui.mjs"), path.join(DIR, "delegations-ui.mjs")].find((p) => fs.existsSync(p));
    if (!launcher) return;
    // Double hop: an intermediate process launches the UI detached and exits right away.
    // That way the UI does not hang from this MCP: when the agent closes its session, it kills the tree
    // of MCP processes (taskkill /T follows the parent pid) and would take it down with it.
    const uiArgs = [launcher, "--no-open", "--idle-timeout", "120", "--dir", DIR];
    const intermediate =
      "const{spawn}=require('node:child_process');" +
      `const h=spawn(process.execPath,${JSON.stringify(uiArgs)},{detached:true,stdio:'ignore',windowsHide:true});` +
      "h.on('error',()=>{});h.unref();setTimeout(()=>process.exit(0),200);";
    const child = spawn(process.execPath, ["-e", intermediate], { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => {});
    child.unref();
  } catch {}
}

/**
 * If T3 Code was updated and the compiled Delegations panel stayed on the previous version,
 * asks (once per version, with a system dialog box) whether to rebuild it. All
 * detached: this MCP neither waits for nor depends on the answer. The same for a new release of this
 * package. Dynamic import: if the lib is from an earlier installation without the module, nothing happens.
 */
let t3NoticeChecked = false;
function noticeUpdates() {
  if (t3NoticeChecked) return;
  t3NoticeChecked = true;
  import("../lib/t3-native.mjs")
    .then((m) => m.notifyInBackground(DIR))
    .catch(() => {});
  import("../lib/updates.mjs")
    .then((m) => m.checkUpdatesInBackground(DIR))
    .catch(() => {});
}

// ------------------------------------------------------------------ JSON-RPC over stdio

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handle(msg) {
  const { id, method, params } = msg ?? {};
  const reply = (result) => id !== undefined && send({ jsonrpc: "2.0", id, result });
  const fail = (code, message) => id !== undefined && send({ jsonrpc: "2.0", id, error: { code, message } });
  try {
    if (method === "initialize") {
      const requested = String(params?.protocolVersion ?? "");
      if (THREAD_ENV && settings().planT3Threads !== false) void ensureUi();
      if (THREAD_ENV) noticeUpdates();
      if (THREAD_ENV) syncDestinations();
      return reply({
        protocolVersion: PROTOCOLS.includes(requested) ? requested : PROTOCOLS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "delegations", version: VERSION },
        instructions:
          "Task plan of this T3 conversation: propose it with propose_plan; the user confirms it in the " +
          "Delegations panel and the watchdog asks you to launch each task with delegate_task. " +
          "Reply to the user in the language they use." +
          ruleText(),
      });
    }
    if (method === "notifications/initialized" || method?.startsWith?.("notifications/")) return;
    if (method === "ping") return reply({});
    if (method === "tools/list") return reply({ tools: IN_OPENCODE ? [] : TOOLS });
    if (method === "tools/call") {
      const toolName = String(params?.name ?? "");
      // Legacy (Spanish) names are still accepted.
      const canonical = canonicalToolName(toolName);
      if (IN_OPENCODE || !TOOLS.some((t) => t.name === canonical)) return fail(-32602, `unknown tool "${toolName}"`);
      try {
        const text = await callTool(toolName, params?.arguments ?? {});
        return reply({ content: [{ type: "text", text: text }] });
      } catch (e) {
        return reply({ content: [{ type: "text", text: String(e?.message ?? e) }], isError: true });
      }
    }
    if (method === "resources/list") return reply({ resources: [] });
    if (method === "prompts/list") return reply({ prompts: [] });
    return fail(-32601, `unsupported method "${method}"`);
  } catch (e) {
    return fail(-32603, String(e?.message ?? e));
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let i;
  while ((i = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, i).trim();
    buffer = buffer.slice(i + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "invalid JSON" } });
      continue;
    }
    for (const m of Array.isArray(msg) ? msg : [msg]) {
      const p = handle(m).finally(() => pending.delete(p));
      pending.add(p);
    }
  }
});
// When the input closes, in-flight responses are finished before exiting.
const pending = new Set();
process.stdin.on("end", () => {
  Promise.allSettled([...pending]).then(() => process.exit(0));
});
