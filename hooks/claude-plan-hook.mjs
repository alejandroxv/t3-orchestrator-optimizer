#!/usr/bin/env node
// hooks/claude-plan-hook.mjs
//
// Claude Code PreToolUse hook for «Planificar antes de ejecutar» (`planificarSiempre`)
// in T3 Code's Claude threads: the same thing the plugin does in OpenCode threads.
//
//   * Outside T3 (no T3CODE_THREAD_ID) or with `planificarSiempre` off: does nothing.
//   * Subagents (threads with a parent): never blocked (they execute the plan's tasks).
//   * Confirmed or running plan: lets work and delegation through (the watchdog asks to launch the tasks).
//   * Draft plan: blocks work until the user confirms or cancels it.
//   * No plan (or finished/cancelled): blocks work and asks to propose one (proponer_plan
//     of the delegaciones MCP).
//
// Only registered for the work tools (matcher in ~/.claude/settings.json, set by
// install.mjs), so read tools never go through here. Any failure lets the call through:
// the hook must never break a session.

import path from "node:path";
import { fileURLToPath } from "node:url";

function readInput() {
  return new Promise((resolve) => {
    let s = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => (s += d));
    process.stdin.on("end", () => {
      try {
        resolve(JSON.parse(s || "{}"));
      } catch {
        resolve({});
      }
    });
    process.stdin.on("error", () => resolve({}));
  });
}

function deny(reason) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
    }),
  );
}

/** Decides on a call. Exportable for tests: returns null (allow) or the reason. */
export async function decide({ entry: input, thread: thread, dir, threadInfo: threadInfo, plans: plansLib, settings }) {
  if (!thread) return null;
  if ((settings?.alwaysPlan ?? settings?.["planificarSiempre"]) !== true) return null;
  const tool = String(input?.tool_name ?? "");
  // The plan's own tools (delegaciones MCP) always pass.
  if (/delegaciones/i.test(tool)) return null;
  const info = threadInfo(thread);
  if (info?.parent) return null; // subagent: it executes a plan task
  // In T3 PLAN MODE the agent runs read-only and its children cannot escalate
  // (`interaction_mode_escalation_denied`): even with a confirmed plan it cannot be
  // executed here. All blocks carry a warning so the model tells the user.
  const planModeNotice =
    String(info?.mode ?? "default") === "plan"
      ? "Ojo: este hilo está en MODO PLAN de T3 (solo lectura, los subagentes no pueden escalar). " +
        "Avisa al usuario y pídele que cambie el hilo al modo normal para ejecutar. "
      : "";
  const plan = plansLib.readPlan(dir, plansLib.threadKey(thread));
  const status = plan.exists && plan.tasks.length ? plan.status : "";
  if (status === "confirmed" || status === "running") return null;
  if (status === "draft") {
    return (
      planModeNotice +
      "El plan de esta conversación está en BORRADOR: todavía no se ejecuta. Pide al usuario que lo revise y lo " +
      "confirme en el panel Delegaciones de T3 (Conversaciones → Plan), o que lo cancele. Mientras tanto no " +
      "trabajes ni delegues."
    );
  }
  const previous =
    status === "finished"
      ? "El plan anterior de esta conversación ya terminó: para trabajo nuevo hace falta un plan nuevo. "
      : status === "cancelled"
        ? "El plan de esta conversación está cancelado. "
        : "";
  return (
    planModeNotice +
    previous +
    "Está activado «Planificar antes de ejecutar» (Delegaciones → Ajustes): todavía no puedes trabajar ni delegar. " +
    "Propón primero un plan con la tool `proponer_plan` del MCP delegaciones (una tarea por paso, con instrucciones " +
    "completas en cada una). El usuario elegirá qué agente hace cada tarea y lo confirmará en el panel Delegaciones; " +
    "entonces recibirás la orden de lanzarlas. Puedes leer ficheros para preparar el plan."
  );
}

async function main() {
  const thread = String(process.env.T3CODE_THREAD_ID ?? "").trim();
  if (!thread) return;
  const input = await readInput();
  const [core, plansLib, threads] = await Promise.all([
    import("../lib/delegations-core.mjs"),
    import("../lib/plans.mjs"),
    import("../lib/threads.mjs"),
  ]);
  const dir = path.resolve(process.env.ABLITERATED_OPTIMIZER_DIR || core.defaultDir());
  let settings;
  try {
    settings = core.loadSettings(dir).settings;
  } catch {
    return;
  }
  const reason = await decide({ entry: input, thread: thread, dir, threadInfo: threads.getThreadInfo, plans: plansLib, settings });
  if (reason) deny(reason);
}

const isMain = (() => {
  try {
    return path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();
if (isMain) {
  main().catch(() => {});
}
