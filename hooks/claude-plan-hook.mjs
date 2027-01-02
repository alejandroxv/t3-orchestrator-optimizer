#!/usr/bin/env node
// hooks/claude-plan-hook.mjs
//
// Claude Code PreToolUse hook for T3 Code's Claude threads: the same thing the plugin does in OpenCode
// threads. Outside T3 (no T3CODE_THREAD_ID) it does nothing.
//
// Delegation rule whose origin is the thread's model: the work tools are blocked, and `delegate_task`
// has to go to the rule's destination (or its Plan B). A confirmed plan decides its own destinations.
//
// «Plan before running» (`alwaysPlan`, legacy key `planificarSiempre`), if it is on:
//   * Subagents (threads with a parent): never blocked (they execute the plan's tasks).
//   * Confirmed or running plan: lets work and delegation through (the watchdog asks to launch the tasks).
//   * Draft plan: blocks work until the user confirms or cancels it.
//   * No plan (or finished/cancelled): blocks work and asks to propose one (propose_plan
//     of the delegations MCP).
//
// The texts are read by the model, so they are in English.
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

/**
 * Decides on a call. Exportable for tests: returns null (allow) or the reason.
 * `rules`: {threadRule, ruleOrder, followsRule} of lib/plan-t3.mjs.
 */
export async function decide({ entry: input, thread: thread, dir, threadInfo: threadInfo, plans: plansLib, settings, rules }) {
  if (!thread) return null;
  const alwaysPlan = (settings?.alwaysPlan ?? settings?.["planificarSiempre"]) === true;
  if (!alwaysPlan && !rules) return null;
  const tool = String(input?.tool_name ?? "");
  // The plan's own tools (delegations MCP, legacy server name «delegaciones») always pass,
  // e.g. mcp__delegations__propose_plan and mcp__delegaciones__proponer_plan.
  if (/delegations|delegaciones/i.test(tool)) return null;
  const info = threadInfo(thread);
  if (info?.parent) return null; // subagent: it executes a plan task
  // In T3 PLAN MODE the agent runs read-only and its children cannot escalate
  // (`interaction_mode_escalation_denied`): even with a confirmed plan it cannot be
  // executed here. All blocks carry a warning so the model tells the user.
  const planModeNotice =
    String(info?.mode ?? "default") === "plan"
      ? "Note: this thread is in T3's PLAN MODE (read-only, subagents cannot escalate). " +
        "Tell the user and ask them to switch the thread to the normal mode to execute. "
      : "";
  const plan = plansLib.readPlan(dir, plansLib.threadKey(thread));
  const status = plan.exists && plan.tasks.length ? plan.status : "";
  const going = status === "confirmed" || status === "running";
  if (going || !alwaysPlan) {
    const rule = rules?.threadRule(dir, info, settings);
    if (!rule) return null;
    // Opening another thread is not doing the work here: it has its own model and its own rule.
    if (/(t3_thread_launch|create_threads)$/.test(tool)) return null;
    if (/delegate_task$/.test(tool) && (going || rules.followsRule(rule, input?.tool_input?.target))) return null;
    return planModeNotice + rules.ruleOrder(rule);
  }
  if (status === "draft") {
    return (
      planModeNotice +
      "The plan of this conversation is a DRAFT: it is not executed yet. Ask the user to review it and " +
      "confirm it in T3's Delegations panel (Conversations → Plan), or to cancel it. Meanwhile do not " +
      "work or delegate. Reply to the user in the language they use."
    );
  }
  const previous =
    status === "finished"
      ? "The previous plan of this conversation has already finished: new work needs a new plan. "
      : status === "cancelled"
        ? "The plan of this conversation is cancelled. "
        : "";
  return (
    planModeNotice +
    previous +
    "“Plan before running” is enabled (Delegations → Settings): you cannot work or delegate yet. " +
    "First propose a plan with the `propose_plan` tool of the delegations MCP (one task per step, with complete " +
    "instructions in each one). The user will choose which agent does each task and confirm it in the Delegations panel; " +
    "then you will receive the order to launch them. You may read files to prepare the plan. " +
    "Reply to the user in the language they use."
  );
}

async function main() {
  const thread = String(process.env.T3CODE_THREAD_ID ?? "").trim();
  if (!thread) return;
  const input = await readInput();
  const [core, plansLib, threads, rules] = await Promise.all([
    import("../lib/delegations-core.mjs"),
    import("../lib/plans.mjs"),
    import("../lib/threads.mjs"),
    import("../lib/plan-t3.mjs"),
  ]);
  const dir = path.resolve(process.env.ABLITERATED_OPTIMIZER_DIR || core.defaultDir());
  let settings;
  try {
    settings = core.loadSettings(dir).settings;
  } catch {
    return;
  }
  const reason = await decide({ entry: input, thread: thread, dir, threadInfo: threads.getThreadInfo, plans: plansLib, settings, rules });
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
