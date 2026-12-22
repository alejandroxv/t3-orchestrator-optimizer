#!/usr/bin/env node
// mcp/delegations-mcp.mjs
//
// MCP server (stdio) «delegaciones»: the task plan for ANY T3 Code thread
// (Claude, Antigravity, Pi…), not just OpenCode ones. It is registered in T3 as a user MCP
// server (`t3_mcp_server_update`), so T3 hands it to all agents.
//
// Tools: proponer_plan, ver_plan, ver_destinos, marcar_tarea, cancelar_plan.
//
// Which thread the plan belongs to: T3 sets `T3CODE_THREAD_ID` in the agent's environment (Claude, Pi,
// Muse, ACP) and the MCP servers it launches inherit it. Without that variable:
//   * inside OpenCode (OPENCODE* variables present) no tool is offered: OpenCode
//     threads have the same tools in the abliterated-optimizer plugin, which also launches the
//     tasks itself;
//   * otherwise the tools ask for the thread id in `hilo` (orchestrator_capabilities provides it).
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
      "Id del hilo de T3 dueño del plan. Solo hace falta si este servidor no lo conoce " +
      "(el error lo dirá); `orchestrator_capabilities` de T3 lo da como parentThreadId.",
  },
};

const TOOLS = [
  {
    name: "proponer_plan",
    description:
      "Propone un plan de tareas para esta conversación de T3 (una tarea = un paso con instrucciones completas). " +
      "El plan queda en BORRADOR: el usuario lo revisa, elige qué agente/modelo hace cada tarea y lo confirma en " +
      "el panel Delegaciones de T3. Al confirmarlo, el vigía de delegaciones te pedirá lanzar cada tarea como " +
      "subagente de T3 (delegate_task). Tras proponerlo, espera: no ejecutes el trabajo tú.",
    inputSchema: {
      type: "object",
      properties: {
        summary: { type: "string", description: "Resumen del plan en una línea." },
        tasks: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: {
              title: { type: "string", description: "Título corto de la tarea." },
              prompt: {
                type: "string",
                description: "Instrucciones completas y autocontenidas (el subagente no ve esta conversación).",
              },
              destination: {
                type: "string",
                description:
                  "Quién la hace: auto | externo:<proveedor>/<modelo> (p. ej. externo:claudeAgent/claude-opus-5-5) | " +
                  "agente:<agente de OpenCode> | modelo:<proveedor>/<modelo> de OpenCode. Ver ver_destinos. " +
                  "Por defecto auto (lo decide el usuario o el destino de la conversación).",
              },
              fallback: { type: "string", description: "Plan B opcional (agent:NOMBRE, model:prov/modelo…)." },
            },
            required: ["titulo", "prompt"],
            additionalProperties: false,
          },
        },
        ...THREAD_PROP,
      },
      required: ["tareas"],
      additionalProperties: false,
    },
  },
  {
    name: "ver_plan",
    description: "Muestra el plan de esta conversación de T3: estado, tareas, destino y quién ejecuta cada una.",
    inputSchema: { type: "object", properties: { ...THREAD_PROP }, additionalProperties: false },
  },
  {
    name: "ver_destinos",
    description: "Lista los destinos posibles para las tareas del plan (agentes y modelos de T3/OpenCode).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "marcar_tarea",
    description:
      "Marca a mano una tarea del plan (pendiente, en_curso, hecha o cancelada). Normalmente NO hace falta: " +
      "el vigía sigue los subagentes en T3 y marca el plan solo. Úsala si hiciste una tarea sin subagente " +
      "o el usuario te lo pide.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: 'Id de la tarea (p. ej. "t1").' },
        status: { type: "string", enum: ["pending", "running", "done", "cancelled"] },
        ...THREAD_PROP,
      },
      required: ["id", "estado"],
      additionalProperties: false,
    },
  },
  {
    name: "cancelar_plan",
    description:
      "Cancela el plan de esta conversación: queda «cancelado» y el vigía lo ignora. Úsala cuando el usuario " +
      "pida cancelarlo o descartarlo.",
    inputSchema: { type: "object", properties: { ...THREAD_PROP }, additionalProperties: false },
  },
];

function threadOf(args) {
  const requested = typeof args?.thread === "string" ? args.thread.trim() : "";
  return requested || THREAD_ENV;
}

function keyOf(args) {
  const thread = threadOf(args);
  if (!thread) {
    throw new Error(
      "No sé de qué hilo de T3 es este plan: pasa `hilo` (el parentThreadId que da orchestrator_capabilities de T3).",
    );
  }
  const key = plans.threadKey(thread);
  if (!plans.validKey(key)) throw new Error(`id de hilo inválido "${thread}"`);
  return key;
}

function childLabel(h) {
  const v = String(h ?? "");
  if (!v) return "";
  if (v === "t3:lanzando") return " — lanzándose como subagente de T3";
  if (v.startsWith("t3:")) return ` — subagente ${v.slice(3)}`;
  return ` — ${v}`;
}

// Visible labels (in Spanish) for the states: the data is in English.
const LABEL_TASK_STATE = {
  draft: "borrador",
  pending: "pendiente",
  running: "en curso",
  done: "hecha",
  error: "error",
  cancelled: "cancelada",
};
const LABEL_PLAN_STATE = {
  draft: "borrador",
  confirmed: "confirmado",
  running: "ejecutando",
  finished: "terminado",
  cancelled: "cancelado",
};
const labelTaskState = (v) => LABEL_TASK_STATE[plans.normalizeTaskStatus(v)] ?? String(v ?? "");
const labelPlanState = (v) => LABEL_PLAN_STATE[plans.normalizePlanStatus(v)] ?? String(v ?? "");

function planText(plan) {
  if (!plan?.exists) return "Esta conversación no tiene plan.";
  const lines = [
    `Plan (${labelPlanState(plan.status)})${plan["resumen"] ? `: ${plan.summary}` : ""}`,
    ...plan.tasks.map(
      (t, i) => `${i + 1}. [${labelTaskState(t.status)}] ${t.id} · ${t.title} — destino ${t.destination || "auto"}${childLabel(t.childSession)}`,
    ),
  ];
  if (plan.planError) lines.push("", `Aviso: ${plan.planError}`);
  return lines.join("\n");
}

function targetsText() {
  const d = core.loadDestinations(DIR);
  const options = core.destinationOptions(d.catalog).filter((o) => o.id !== "auto");
  if (!options.length) {
    return (
      "No hay catálogo de destinos (destinations.json). Puedes usar igualmente " +
      "external:<proveedor>/<modelo> (p. ej. external:claudeAgent/claude-opus-5-5) o auto."
    );
  }
  return ["Destinos disponibles (valor de `destino`):", "- auto", ...options.map((o) => `- ${o.id}${o["etiqueta"] ? ` — ${o.label}` : ""}`)].join(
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

async function callTool(toolName, args) {
  switch (toolName) {
    case "proponer_plan": {
      const key = keyOf(args);
      const previous = plans.readPlan(DIR, key);
      if (previous.exists && (previous.status === "confirmed" || previous.status === "running")) {
        return (
          "Ya hay un plan en marcha en esta conversación; no se reemplaza. Espera a que termine o pide al " +
          "usuario que lo cancele.\n\n" + planText(previous)
        );
      }
      const r = plans.createPlan(DIR, key, {
        summary: String(args?.summary ?? ""),
        tasks: Array.isArray(args?.tasks) ? args.tasks : [],
      });
      if (!r.ok) throw new Error(`No se pudo proponer el plan: ${r.error}`);
      void ensureUi();
      return (
        `Plan propuesto con ${r.plan.tasks.length} tarea(s) en BORRADOR. Pide al usuario que lo revise, elija ` +
        `el agente de cada tarea y lo confirme en el panel Delegaciones de T3 (Conversaciones → Plan). ` +
        `No ejecutes ni delegues el trabajo hasta entonces: al confirmarlo recibirás la orden de lanzarlo.\n\n` +
        planText(plans.readPlan(DIR, key))
      );
    }
    case "ver_plan":
      return planText(plans.readPlan(DIR, keyOf(args)));
    case "ver_destinos":
      return targetsText();
    case "marcar_tarea": {
      const key = keyOf(args);
      const r = plans.markTask(DIR, key, String(args?.id ?? ""), String(args?.status ?? ""));
      if (!r.ok) throw new Error(`No se pudo marcar la tarea: ${r.error}`);
      return `Tarea ${r.task.id} marcada como ${labelTaskState(r.task.status)}. Plan: ${labelPlanState(r.plan.status)}.`;
    }
    case "cancelar_plan": {
      const r = plans.changePlanStatus(DIR, keyOf(args), "cancelled");
      if (!r.ok) throw new Error(`cancelar_plan: ${r.error}`);
      return `Plan cancelado (${r.plan.tasks.length} tarea(s)). No se ejecutará.`;
    }
    default:
      throw new Error(`tool desconocida "${toolName}"`);
  }
}

// ------------------------------------------------------------------ UI (watchdog)

function uiAlive(port, token) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: "127.0.0.1", port: port, path: `/api/estado?t=${encodeURIComponent(token || "")}`, timeout: 1500 },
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
 * If T3 Code was updated and the compiled Delegaciones panel stayed on the previous version,
 * asks (once per version, with a system dialog box) whether to rebuild it. All
 * detached: this MCP neither waits for nor depends on the answer. Dynamic import: if the lib is from
 * an earlier installation without the module, nothing happens.
 */
let t3NoticeChecked = false;
function noticeT3Update() {
  if (t3NoticeChecked) return;
  t3NoticeChecked = true;
  import("../lib/t3-native.mjs")
    .then((m) => m.notifyInBackground(DIR))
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
      if (THREAD_ENV) noticeT3Update();
      return reply({
        protocolVersion: PROTOCOLS.includes(requested) ? requested : PROTOCOLS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "delegaciones", version: VERSION },
        instructions:
          "Plan de tareas de esta conversación de T3: propón con proponer_plan; el usuario lo confirma en el " +
          "panel Delegaciones y el vigía te pide lanzar cada tarea con delegate_task.",
      });
    }
    if (method === "notifications/initialized" || method?.startsWith?.("notifications/")) return;
    if (method === "ping") return reply({});
    if (method === "tools/list") return reply({ tools: IN_OPENCODE ? [] : TOOLS });
    if (method === "tools/call") {
      const toolName = String(params?.name ?? "");
      if (IN_OPENCODE || !TOOLS.some((t) => t.name === toolName)) return fail(-32602, `tool desconocida "${toolName}"`);
      try {
        const text = await callTool(toolName, params?.arguments ?? {});
        return reply({ content: [{ type: "text", text: text }] });
      } catch (e) {
        return reply({ content: [{ type: "text", text: String(e?.message ?? e) }], isError: true });
      }
    }
    if (method === "resources/list") return reply({ resources: [] });
    if (method === "prompts/list") return reply({ prompts: [] });
    return fail(-32601, `método no soportado "${method}"`);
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
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON inválido" } });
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
