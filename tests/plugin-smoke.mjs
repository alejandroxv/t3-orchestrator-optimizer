#!/usr/bin/env node
// Existing assertions check the Spanish interface texts; checks for English set it themselves.
process.env.ABLITERATED_OPTIMIZER_LANG ??= "es";
// tests/plugin-smoke.mjs — smoke test of the abliterated-optimizer plugin, WITHOUT installing anything.
//
// Simulated contract: opencode v2.5.1
//   - `execute.before` receives `input` (not `args`)
//   - the subagent tool is called `subagent` and the agent key is `agent`
//   - MCP tools arrive namespaced: `mcp__<server>__<tool>`
//   - external delegation uses `delegate_task({ task, target: { providerInstanceId, model } })`
//
// Covers: compatibility without delegations.json, pairs, mark, rules of the three types,
// rewriting of `input.agent`, `respectedAgents`, `model` in `subagent`, transformation to
// `delegate_task` (real namespaced name), fallback when it doesn't exist, brief trimming,
// `context: full`, selective argument copying, `allowed` with namespace, disabled
// rule, reload by mtime and tolerance to `api.agent.list()` failures.
//
// Usage:  node tests/plugin-smoke.mjs

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PLUGIN = path.join(ROOT, "opencode", "plugins", "abliterated-optimizer.js");

let tests = 0;
let failures = 0;

function check(title, cond, detail) {
  tests++;
  if (cond) console.log(`  ok    ${title}`);
  else {
    failures++;
    console.log(`  FAIL ${title}${detail ? `\n        -> ${detail}` : ""}`);
  }
}

function tmpDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `delegar-${label}-`));
}

const AGENTS = [
  { id: "build", mode: "primary" },
  { id: "executor", mode: "subagent" },
  { id: "executor-deepseek", mode: "subagent" },
  { id: "executor-qwen4", mode: "subagent" },
  { id: "reviewer", mode: "subagent" },
];

// Default catalog: builtin without namespace.
const TOOLS_BASE = ["subagent", "task", "bash", "read"];

// "Realistic" v2.5.1 catalog: MCP tools are namespaced.
const TOOLS_MCP = ["subagent", "task", "bash", "mcp__x__read", "mcp__t3-code-abc__delegate_task"];

/**
 * Creates a temp folder that mimics the opencode config and loads the plugin with a fake
 * `api` that captures the hooks.
 *
 * @param {object} o
 * @param {object|string} [o.settings]         contents of abliterated-optimizer.json
 * @param {object|string} [o.rules]           contents of delegations.json
 * @param {string[]} [o.tools]                 tool names of the catalog (api.tool.list)
 * @param {boolean} [o.agentListThrows]        makes api.agent.list() throw
 * @param {boolean} [o.toolListThrows]         makes api.tool.list() throw
 * @param {boolean} [o.noCreate]              omits api.session.create (old V2 hosts):
 *                                             the parallel watcher falls back to the sequential route
 */
async function loadPlugin({ settings, rules, destinations, context, tools = TOOLS_BASE, agentListThrows = false, toolListThrows = false, noCreate: noCreate = false, t3 = null } = {}) {
  const dir = tmpDir("plugin");
  fs.mkdirSync(path.join(dir, "plugins"), { recursive: true });
  fs.copyFileSync(PLUGIN, path.join(dir, "plugins", "abliterated-optimizer.js"));
  if (settings !== undefined) {
    fs.writeFileSync(
      path.join(dir, "abliterated-optimizer.json"),
      typeof settings === "string" ? settings : JSON.stringify(settings, null, 2),
    );
  }
  if (rules !== undefined) {
    fs.writeFileSync(
      path.join(dir, "delegations.json"),
      typeof rules === "string" ? rules : JSON.stringify(rules, null, 2),
    );
  }
  if (destinations !== undefined) {
    fs.writeFileSync(
      path.join(dir, "destinations.json"),
      typeof destinations === "string" ? destinations : JSON.stringify(destinations, null, 2),
    );
  }
  if (context !== undefined) {
    fs.writeFileSync(
      path.join(dir, "session-context.json"),
      typeof context === "string" ? context : JSON.stringify(context, null, 2),
    );
  }

  const hooks = { session: {}, tool: {} };
  const registeredTools = {};
  const api = {
    session: {
      hook: (n, fn) => (hooks.session[n] = fn),
      prompt: async (args) => {
        (api.prompts ??= []).push(args);
        return { ok: true };
      },
    },
    tool: {
      hook: (n, fn) => (hooks.tool[n] = fn),
      list: async () => {
        if (toolListThrows) throw new Error("tool.list broken");
        return tools.map((t) => (typeof t === "string" ? { name: t } : t));
      },
      transform: async (cb) =>
        cb({
          list: () => [],
          get: () => undefined,
          namespace: () => {},
          add: (t) => {
            registeredTools[t.name] = t;
          },
          update: () => {},
          remove: () => {},
        }),
    },
    agent: {
      list: async () => {
        if (agentListThrows) throw new Error("agent.list broken");
        return AGENTS;
      },
    },
  };
  // Creation of child sessions (V2 plugin projection with `parentID`): records the call
  // and returns a sequential id. `noCreate:true` simulates a host without `session.create`.
  if (!noCreate) {
    api.session.create = async (args) => {
      (api.created ??= []).push(args);
      return { id: `ses_hijo_${api.created.length}`, parentID: args?.parentID ?? null, title: args?.title ?? "" };
    };
  }
  // T3 bridge: per-thread MCP credentials (`api.mcp.transform`) and permission rules of each
  // session (`api.session.get`), as T3 Code leaves them in OpenCode.
  if (t3) {
    api.mcp = { transform: async (cb) => cb({ list: () => t3.credentials ?? [] }) };
    api.session.get = async ({ sessionID }) => ({ id: sessionID, permission: (t3.permissions ?? {})[sessionID] ?? [] });
  }
  const mod = await import(pathToFileURL(path.join(dir, "plugins", "abliterated-optimizer.js")).href + `?t=${Date.now()}`);
  const cleanup = await mod.default.setup(api);
  return { dir, hooks, tools: registeredTools, api, mod, cleanup: cleanup };
}

/** Simulates the model resolution of a primary session. */
function setModel(hooks, sessionID, providerID, modelID) {
  hooks.session["experimental.model.resolve"]({ kind: "primary", sessionID, model: { id: modelID, providerID } });
}

/** Runs the execute.before hook; returns what it returns and the final state of the event. */
async function runBefore(hooks, ev) {
  try {
    const ret = await hooks.tool["execute.before"](ev);
    return { ok: true, error: null, ev, ret };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err), ev, ret: null };
  }
}

const BASE_SETTINGS = {
  enabled: true,
  provider: "refuseless",
  mark: "abliterated",
  pairs: {
    "qwen4-35b-abliterated": "executor-qwen4",
    "deepseek-v4.1-flash-abliterated": "executor-deepseek",
  },
};

const EXTERNAL_RULE = (extra = {}) => ({
  id: "r-e",
  model: "refuseless/deepseek-v4.1-flash-abliterated",
  type: "external",
  destination: "claudeAgent/claude-opus-5-5",
  context: "brief",
  fallback: "executor-deepseek",
  ...extra,
});

// ---------------------------------------------------------------- B1. no rules
console.log("\n=== B1) Without delegations.json: pairs + mark (classic behavior) ===");
{
  const { hooks } = await loadPlugin({ settings: BASE_SETTINGS });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");

  const block = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: { command: "ls" } });
  check("bash is blocked", !block.ok, block.error);
  check("the message points to executor-deepseek", /executor-deepseek/.test(block.error), block.error);

  const sub = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "executor", prompt: "x" } });
  check("subagent is not blocked", sub.ok, sub.error);
  check("rewrites input.agent (v2.5.1)", sub.ev.input.agent === "executor-deepseek", JSON.stringify(sub.ev.input));

  const task = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "task", input: { subagent_type: "executor", prompt: "x" } });
  check("task (compat) is not blocked", task.ok, task.error);
  check("rewrites input.subagent_type", task.ev.input.subagent_type === "executor-deepseek", JSON.stringify(task.ev.input));

  const withoutKey = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { prompt: "x" } });
  check("without an agent key creates input.agent", withoutKey.ev.input.agent === "executor-deepseek", JSON.stringify(withoutKey.ev.input));

  const permitted = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "todowrite", input: {} });
  check("todowrite passes", permitted.ok, permitted.error);

  const subagent = await runBefore(hooks, { sessionID: "s1", agent: "executor-deepseek", tool: "bash", input: {} });
  check("a subagent is not blocked", subagent.ok, subagent.error);

  setModel(hooks, "s2", "refuseless", "glm-5.3-abliterated");
  const mark = await runBefore(hooks, { sessionID: "s2", agent: "build", tool: "read", input: {} });
  check("the mark uses the default subagent", !mark.ok && /"executor"/.test(mark.error), mark.error);

  setModel(hooks, "s3", "anthropic", "claude-x");
  const foreign = await runBefore(hooks, { sessionID: "s3", agent: "build", tool: "bash", input: {} });
  check("another provider is not blocked", foreign.ok, foreign.error);

  const old = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "task", args: { subagent_type: "executor" } });
  check("old payload (args) keeps working", old.ok && old.ev.args.subagent_type === "executor-deepseek", JSON.stringify(old.ev.args));
}

// ---------------------------------------------------------------- B2. corrupt rules
console.log("\n=== B2) corrupt delegations.json ===");
{
  const { hooks } = await loadPlugin({ settings: BASE_SETTINGS, rules: "{ esto no es json" });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
  const r = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("behaves like pairs+mark", !r.ok && /executor-deepseek/.test(r.error), r.error);
}

// ---------------------------------------------------------------- B3. enabled:false
console.log("\n=== B3) enabled:false ===");
{
  const { hooks } = await loadPlugin({
    settings: { enabled: false },
    rules: { version: 1, rules: [{ id: "r-1", model: "refuseless/x-abliterated", type: "agent", destination: "executor" }] },
  });
  setModel(hooks, "s1", "refuseless", "x-abliterated");
  const r = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("also disables the rules", r.ok, r.error);
}

// ---------------------------------------------------------------- B3b. corrupt settings
console.log("\n=== B3b) corrupt abliterated-optimizer.json: does not block ===");
{
  const { hooks } = await loadPlugin({
    settings: '{ "enabled": tru',
    rules: { version: 1, rules: [{ id: "r-1", model: "refuseless/x-abliterated", type: "agent", destination: "executor" }] },
  });
  setModel(hooks, "s1", "refuseless", "x-abliterated");
  const r = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("broken settings => enabled:false (does not block)", r.ok, r.error);
}

// ---------------------------------------------------------------- B4. "agent" rule
console.log("\n=== B4) Agent-type rule, reviewer and respectedAgents ===");
{
  const { hooks } = await loadPlugin({
    settings: { ...BASE_SETTINGS, pairs: { "glm-5.3-abliterated": "executor" } },
    rules: { version: 1, rules: [{ id: "r-a", model: "refuseless/glm-5.3-abliterated", type: "agent", destination: "executor-qwen4" }] },
  });
  setModel(hooks, "s1", "refuseless", "glm-5.3-abliterated");

  const block = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("blocks", !block.ok, block.error);
  check("the message points to the rule's destination (it beats pairs)", /executor-qwen4/.test(block.error), block.error);

  const sub = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "executor" } });
  check("rewrites input.agent to the destination", sub.ev.input.agent === "executor-qwen4", JSON.stringify(sub.ev.input));
  check("does not add a model", !("model" in sub.ev.input), JSON.stringify(sub.ev.input));

  // Any agent that is not exempt gets overwritten (it used to be silently ignored).
  const reviewer = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "reviewer" } });
  check("an agent outside the classic list is also rewritten", reviewer.ev.input.agent === "executor-qwen4", JSON.stringify(reviewer.ev.input));

  // It is already the destination: left alone (and no change is recorded).
  const alreadyDestination = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "executor-qwen4" } });
  check("if it is already the destination nothing changes", alreadyDestination.ev.input.agent === "executor-qwen4", JSON.stringify(alreadyDestination.ev.input));

  const { hooks: hooks2 } = await loadPlugin({
    settings: { ...BASE_SETTINGS, respectedAgents: ["reviewer"] },
    rules: { version: 1, rules: [{ id: "r-a", model: "refuseless/glm-5.3-abliterated", type: "agent", destination: "executor-qwen4" }] },
  });
  setModel(hooks2, "s1", "refuseless", "glm-5.3-abliterated");
  const respected = await runBefore(hooks2, { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "reviewer" } });
  check("respectedAgents: reviewer is not rewritten", respected.ev.input.agent === "reviewer", JSON.stringify(respected.ev.input));
  const other = await runBefore(hooks2, { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "build" } });
  check("respectedAgents: the rest are rewritten", other.ev.input.agent === "executor-qwen4", JSON.stringify(other.ev.input));
}

// ---------------------------------------------------------------- B5. "model" rule
console.log("\n=== B5) Model-type rule ===");
{
  const { hooks } = await loadPlugin({
    settings: BASE_SETTINGS,
    rules: {
      version: 1,
      rules: [
        { id: "r-m", model: "refuseless/glm-5.3-flash-abliterated", type: "model", destination: "refuseless/deepseek-v4.1-flash-fast" },
      ],
    },
  });
  setModel(hooks, "s1", "refuseless", "glm-5.3-flash-abliterated");

  const block = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "edit", input: {} });
  check("blocks", !block.ok, block.error);
  check("the message names the destination model", /refuseless\/deepseek-v4\.1-flash-fast/.test(block.error), block.error);

  const sub = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "executor" } });
  check("does not change the agent", sub.ev.input.agent === "executor", JSON.stringify(sub.ev.input));
  check("adds model to input", sub.ev.input.model === "refuseless/deepseek-v4.1-flash-fast", JSON.stringify(sub.ev.input));
}

// ---------------------------------------------------------------- B6. external (namespaced MCP)
console.log("\n=== B6) External rule with namespaced catalog ===");
{
  const { hooks } = await loadPlugin({
    settings: BASE_SETTINGS,
    rules: { version: 1, rules: [EXTERNAL_RULE()] },
    tools: TOOLS_MCP,
  });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");

  const block = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("bash is blocked", !block.ok, block.error);
  check("the message sends to subagent (which gets converted)", /`subagent`/.test(block.error), block.error);
  check("the message names the destination", /claudeAgent\/claude-opus-5-5/.test(block.error), block.error);
  check("the message mentions plan B", /executor-deepseek/.test(block.error), block.error);
  check("the message asks for a MINIMAL brief", /MINIMAL, self-contained brief/.test(block.error), block.error);
  check("the message warns about the parent_not_active retry", /parent_not_active/.test(block.error), block.error);

  const tr = await runBefore(hooks, {
    sessionID: "s1",
    agent: "build",
    tool: "subagent",
    input: { agent: "executor", prompt: "Arregla el bug de a.py", title: "fix-a" },
  });
  check(
    "ev.tool ends up as the real namespaced name",
    tr.ev.tool === "mcp__t3-code-abc__delegate_task",
    String(tr.ev.tool),
  );
  check("the input uses task (not prompt)", typeof tr.ev.input.task === "string" && !("prompt" in tr.ev.input), JSON.stringify(tr.ev.input).slice(0, 300));
  check(
    "target.providerInstanceId and target.model with the canonical slug",
    tr.ev.input.target?.providerInstanceId === "claudeAgent" && tr.ev.input.target?.model === "claude-opus-5-5",
    JSON.stringify(tr.ev.input.target),
  );
  check("keeps the original text", tr.ev.input.task.endsWith("Arregla el bug de a.py"), tr.ev.input.task.slice(-80));
  check("prefixes safeguards in brief context", tr.ev.input.task.startsWith("[DELEGATED BRIEF]"), tr.ev.input.task.slice(0, 120));
  check(
    "the brief asks to retry on parent_not_active",
    /parent_not_active/.test(tr.ev.input.task) && /retry the same call/.test(tr.ev.input.task),
    tr.ev.input.task.slice(0, 400),
  );
  check("keeps title", tr.ev.input.title === "fix-a", JSON.stringify(tr.ev.input.title));
  check(
    "returns {tool, input} with the namespaced name",
    !!tr.ret && tr.ret.tool === "mcp__t3-code-abc__delegate_task" && !!tr.ret.input,
    JSON.stringify(tr.ret)?.slice(0, 120),
  );

  // A huge prompt gets trimmed (the safeguards block goes separately and doesn't count).
  const longText = "palabra ".repeat(2000);
  const tr2 = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { prompt: longText } });
  const body = tr2.ev.input.task.replace(/^\[DELEGATED BRIEF\][\s\S]*?\n\n/, "");
  check("trims the brief to ~4000 chars", body.length <= 4005 && body.length > 3900, String(body.length));
  check("the trim ends in …", body.trimEnd().endsWith("…"), body.slice(-20));

  // Selective argument copying: only the verified ones.
  const tr3 = await runBefore(hooks, {
    sessionID: "s1",
    agent: "build",
    tool: "subagent",
    input: {
      prompt: "t",
      title: "t1",
      isolation: "worktree",
      mode: "wait",
      runtimeMode: "x",
      interactionMode: "y",
      timeoutMs: 1234,
      role: "raro",
      description: "rara",
      sessionID: "s-original",
    },
  });
  const i3 = tr3.ev.input;
  check(
    "copies the allowed arguments",
    i3.title === "t1" && i3.isolation === "worktree" && i3.mode === "wait" && i3.runtimeMode === "x" && i3.interactionMode === "y" && i3.timeoutMs === 1234,
    JSON.stringify(i3),
  );
  check(
    "does not copy role/description/sessionID",
    !("role" in i3) && !("description" in i3) && !("sessionID" in i3),
    JSON.stringify(Object.keys(i3)),
  );

  // manual delegate_task (namespaced): not blocked and the target is forced.
  const direct = await runBefore(hooks, {
    sessionID: "s1",
    agent: "build",
    tool: "mcp__t3-code-abc__delegate_task",
    input: { task: "haz algo", target: { providerInstanceId: "otro" } },
  });
  check("namespaced delegate_task is not blocked", direct.ok, direct.error);
  check("forces the rule's proveedorInstanceId", direct.ev.input.target.providerInstanceId === "claudeAgent", JSON.stringify(direct.ev.input));
  check("forces the rule's model (canonical slug)", direct.ev.input.target.model === "claude-opus-5-5", JSON.stringify(direct.ev.input.target));
  check("respects the original task", direct.ev.input.task === "haz algo");
}

// ---------------------------------------------------------------- B6b. external (OpenCode v2 catalog: effective id)
console.log("\n=== B6b) External rule with v2 catalog (effective id with namespace) ===");
{
  // In OpenCode v2 api.tool.list() returns `id` (effective name, with namespace) and `name`
  // (short). Rewriting to a bare `delegate_task` is NOT a registered tool: the host looks
  // it up by `id` (`t3-code-xxx_delegate_task`).
  const TOOLS_V2 = [
    "subagent",
    "task",
    "bash",
    { id: "t3-code-980642d5d620c9d7_delegate_task", name: "delegate_task" },
  ];
  const { hooks, mod } = await loadPlugin({
    settings: BASE_SETTINGS,
    rules: { version: 1, rules: [EXTERNAL_RULE()] },
    tools: TOOLS_V2,
  });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");

  const tr = await runBefore(hooks, {
    sessionID: "s1",
    agent: "build",
    tool: "subagent",
    input: { agent: "executor", prompt: "Arregla el bug de b.py" },
  });
  check(
    "rewrites to the effective id of delegate_task (not the short name)",
    tr.ev.tool === "t3-code-980642d5d620c9d7_delegate_task",
    String(tr.ev.tool),
  );
  check(
    "returns {tool, input} with the effective id",
    tr.ret?.tool === "t3-code-980642d5d620c9d7_delegate_task" && !!tr.ret?.input,
    JSON.stringify(tr.ret)?.slice(0, 160),
  );
  check(
    "target with providerInstanceId claudeAgent",
    tr.ev.input.target?.providerInstanceId === "claudeAgent",
    JSON.stringify(tr.ev.input.target),
  );
  check("the input uses task", typeof tr.ev.input.task === "string" && !("prompt" in tr.ev.input));

  // manual delegate_task with the effective id: recognized as such and the target is forced.
  const direct = await runBefore(hooks, {
    sessionID: "s1",
    agent: "build",
    tool: "t3-code-980642d5d620c9d7_delegate_task",
    input: { task: "haz algo", target: { providerInstanceId: "otro" } },
  });
  check("delegate_task with effective id is not blocked", direct.ok, direct.error);
  check(
    "forces the rule's proveedorInstanceId on the direct call",
    direct.ev.input.target.providerInstanceId === "claudeAgent",
    JSON.stringify(direct.ev.input),
  );
  check("respects the original task on the direct call", direct.ev.input.task === "haz algo");

  // The helper recognizes all forms of the name.
  check(
    "isDelegateTaskTool accepts delegate_task, mcp__, server: and namespace_",
    ["delegate_task", "mcp__t3-code-abc__delegate_task", "srv:delegate_task", "t3-code-980642d5d620c9d7_delegate_task"].every(
      (n) => mod.isDelegateTaskTool(n),
    ),
  );
  check(
    "isDelegateTaskTool does not confuse other tools",
    !mod.isDelegateTaskTool("bash") && !mod.isDelegateTaskTool("delegate_task_x"),
  );
}

// ---------------------------------------------------------------- B7. full external
console.log("\n=== B7) External with full context ===");
{
  const { hooks } = await loadPlugin({
    settings: BASE_SETTINGS,
    rules: {
      version: 1,
      rules: [
        { id: "r-ec", model: "refuseless/kimi-k3.1-pro-abliterated", type: "external", destination: "claudeAgent/", context: "completo" },
      ],
    },
    tools: TOOLS_MCP,
  });
  setModel(hooks, "s1", "refuseless", "kimi-k3.1-pro-abliterated");
  const tr = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { prompt: "texto intacto" } });
  check("full context does not prefix", tr.ev.input.task === "texto intacto", tr.ev.input.task);
  check(
    "destination 'provider/' omits model (provider's default model)",
    tr.ev.input.target.providerInstanceId === "claudeAgent" && !("model" in tr.ev.input.target),
    JSON.stringify(tr.ev.input.target),
  );
}

// ---------------------------------------------------------------- B8. fallback without a tool
console.log("\n=== B8) External without delegate_task: local fallback ===");
{
  const { hooks } = await loadPlugin({
    settings: BASE_SETTINGS,
    rules: { version: 1, rules: [EXTERNAL_RULE({ fallback: "executor-qwen4" })] },
    tools: TOOLS_BASE, // without delegate_task
  });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");

  const tr = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "executor", prompt: "t" } });
  check("does not transform to delegate_task", tr.ev.tool === "subagent", String(tr.ev.tool));
  check("applies the fallback as an agent", tr.ev.input.agent === "executor-qwen4", JSON.stringify(tr.ev.input));
  check("keeps the prompt", tr.ev.input.prompt === "t");

  const block = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("still blocks bash", !block.ok, block.error);
  check("the message offers the fallback", /executor-qwen4/.test(block.error), block.error);
  check("the message does not offer converting to delegate_task", !/convierte en/.test(block.error), block.error);
}

// ---------------------------------------------------------------- B8b. external without fallback
console.log("\n=== B8b) External without delegate_task or fallback: falls back to the reserve subagent ===");
{
  const { hooks } = await loadPlugin({
    settings: { ...BASE_SETTINGS, defaultSubagent: "executor" },
    rules: {
      version: 1,
      rules: [
        { id: "r-e0", model: "refuseless/deepseek-v4.1-flash-abliterated", type: "external", destination: "claudeAgent/claude-opus-5-5", context: "brief" },
      ],
    },
    tools: TOOLS_BASE, // without delegate_task
  });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");

  const tr = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { prompt: "t" } });
  check("does not transform to delegate_task", tr.ev.tool === "subagent", String(tr.ev.tool));
  check("rewrites to the reserve subagent", tr.ev.input.agent === "executor", JSON.stringify(tr.ev.input));

  const block = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("still blocks bash", !block.ok, block.error);
  check("the message names the reserve subagent", /"executor"/.test(block.error), block.error);
  check("the message explains there is no delegate_task", /there is no `delegate_task`/.test(block.error), block.error);
}

// ---------------------------------------------------------------- B8b2. external/model fallback doesn't work as an agent
console.log("\n=== B8b2) External without delegate_task with external/model fallback: falls back to the reserve subagent ===");
{
  const { hooks, mod } = await loadPlugin({
    settings: { ...BASE_SETTINGS, defaultSubagent: "executor" },
    rules: {
      version: 1,
      rules: [
        EXTERNAL_RULE({ fallback: "external:antigravity/gemini-3.8-flash" }),
      ],
    },
    tools: TOOLS_BASE, // without delegate_task
  });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");

  const tr = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { prompt: "t" } });
  check(
    "an external fallback: not used as an agent name; falls back to the reserve one",
    tr.ev.input.agent === "executor",
    JSON.stringify(tr.ev.input),
  );
  const block = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check(
    "the message names the reserve subagent, not the external destination as an agent",
    /"executor"/.test(block.error) && !/en "external:/.test(block.error),
    block.error,
  );
  check(
    "localFallbackAgent: agent:X strips the prefix; external/model/empty use the reserve",
    mod.localFallbackAgent("agent:executor-qwen4", "executor") === "executor-qwen4" &&
      mod.localFallbackAgent("external:antigravity/x", "executor") === "executor" &&
      mod.localFallbackAgent("model:refuseless/x", "executor") === "executor" &&
      mod.localFallbackAgent("", "executor") === "executor" &&
      mod.localFallbackAgent("executor-deepseek", "executor") === "executor-deepseek",
  );
}

// ---------------------------------------------------------------- B8c. defaultPairs
console.log("\n=== B8c) defaultPairs when the file has no pairs ===");
{
  const { hooks } = await loadPlugin({
    settings: {
      enabled: true,
      provider: "refuseless",
      mark: "abliterated",
      defaultPairs: { "qwen4-35b-abliterated": "executor-qwen4" },
    },
  });
  setModel(hooks, "s1", "refuseless", "qwen4-35b-abliterated");
  const r = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("applies the defaultPairs pair", !r.ok && /executor-qwen4/.test(r.error), r.error);
  const sub = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "executor" } });
  check("rewrites with the default pair", sub.ev.input.agent === "executor-qwen4", JSON.stringify(sub.ev.input));
}

// ---------------------------------------------------------------- B8d. DEFAULT_PAIRS
console.log("\n=== B8d) No pairs or defaultPairs: DEFAULT_PARES ===");
{
  const { hooks } = await loadPlugin({ settings: { enabled: true, provider: "refuseless", mark: "abliterated" } });
  setModel(hooks, "s1", "refuseless", "kimi-k3.1-pro-abliterated");
  const sub = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "executor" } });
  check("uses the internal DEFAULT_PARES list", sub.ev.input.agent === "executor-kimi", JSON.stringify(sub.ev.input));
}

// ---------------------------------------------------------------- B9. allowed with namespace
console.log("\n=== B9) allowed with MCP namespace ===");
{
  const { hooks } = await loadPlugin({
    settings: { ...BASE_SETTINGS, allowed: ["task", "subagent", "todowrite", "read"] },
    tools: TOOLS_MCP,
  });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");

  const readTool = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "mcp__x__read", input: { path: "a" } });
  check("mcp__x__read counts as read (allowed)", readTool.ok, readTool.error);

  const bash = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("bash is still blocked", !bash.ok, bash.error);
}

// ---------------------------------------------------------------- B10. agent.list failure
console.log("\n=== B10) api.agent.list() fails: not blocked ===");
{
  const { hooks } = await loadPlugin({ settings: BASE_SETTINGS, agentListThrows: true });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
  const r = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("without an agent list a subagent is assumed and it is not blocked", r.ok, r.error);
}

// ---------------------------------------------------------------- B11. disabled
console.log("\n=== B11) Disabled rule and reload by mtime ===");
{
  const { hooks, dir } = await loadPlugin({
    settings: BASE_SETTINGS,
    rules: {
      version: 1,
      rules: [{ id: "r-off", model: "refuseless/qwen4-35b-abliterated", type: "agent", destination: "executor-qwen4", enabled: false }],
    },
  });
  setModel(hooks, "s1", "refuseless", "qwen4-35b-abliterated");
  const r = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("disabled: falls back to pairs", /executor-qwen4/.test(r.error) && /pairs|subagent/.test(r.error), r.error);

  setModel(hooks, "s2", "refuseless", "glm-5.3-abliterated");
  const before = await runBefore(hooks, { sessionID: "s2", agent: "build", tool: "bash", input: {} });
  check("before the change it uses the mark", /"executor"/.test(before.error), before.error);

  fs.writeFileSync(
    path.join(dir, "delegations.json"),
    JSON.stringify({
      version: 1,
      rules: [{ id: "r-n", model: "refuseless/glm-5.3-abliterated", type: "agent", destination: "executor-qwen4" }],
    }),
  );
  const future = new Date(Date.now() + 2000);
  fs.utimesSync(path.join(dir, "delegations.json"), future, future);
  const after = await runBefore(hooks, { sessionID: "s2", agent: "build", tool: "bash", input: {} });
  check("the new rule applies without restarting", /executor-qwen4/.test(after.error), after.error);
}

// ---------------------------------------------------------------- B12. selector: asks
console.log("\n=== B12) askDestination: the first block asks for the destination ===");
const DESTINATIONS = {
  version: 1,
  updatedAt: "2026-12-13T00:00:00.000Z",
  source: "t3",
  local: [
    { agent: "executor-qwen4", model: "refuseless/qwen4-35b" },
    { agent: "executor-deepseek", model: "refuseless/deepseek-v4.1-flash-fast" },
  ],
  external: [{ providerInstanceId: "claudeAgent", model: "claude-opus-5-5", label: "Claude Opus 5.5" }],
};
{
  const { hooks } = await loadPlugin({
    settings: { ...BASE_SETTINGS, askDestination: true },
    destinations: DESTINATIONS,
  });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");

  const b1 = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("the first block is raised", !b1.ok, b1.error);
  check("asks «Which destination should I delegate to in this conversation?»", /Which destination should I delegate to in this conversation\?/.test(b1.error), b1.error);
  check("asks to use the question tool", /`question`/.test(b1.error), b1.error);
  check("option 0 is Automatic (use the rules)", /0\. Automatic \(use the rules\)/.test(b1.error), b1.error);
  check(
    "lists the local destinations with their internal id",
    /agent:executor-qwen4/.test(b1.error) && /agent:executor-deepseek/.test(b1.error),
    b1.error,
  );
  check("lists the external ones as «Provider · Model»", /claudeAgent · Claude Opus 5\.5(?! \(alias\))/.test(b1.error), b1.error);
  check("lists the canonical external id", /external:claudeAgent\/claude-opus-5-5/.test(b1.error), b1.error);
  check("says the choice is remembered for the conversation", /rest of the conversation/.test(b1.error), b1.error);

  const b2 = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("the second block of the same session no longer asks", !b2.ok && !/Which destination should I delegate/.test(b2.error), b2.error);
  check("the second block is the normal rule message", /executor-deepseek/.test(b2.error), b2.error);

  // Another session asks again (the question is per conversation).
  setModel(hooks, "s2", "refuseless", "deepseek-v4.1-flash-abliterated");
  const b3 = await runBefore(hooks, { sessionID: "s2", agent: "build", tool: "read", input: {} });
  check("each session asks once", !b3.ok && /Which destination should I delegate/.test(b3.error), b3.error);

  // With `question` allowed, the ask tool itself is not blocked.
  const ask = await runBefore(hooks, { sessionID: "s2", agent: "build", tool: "question", input: {} });
  check("the question tool is not blocked", ask.ok, ask.error);
}

// ---------------------------------------------------------------- B12b. asks when delegating
console.log("\n=== B12b) askDestination: the first DELEGATION also asks ===");
{
  const { hooks } = await loadPlugin({
    settings: { ...BASE_SETTINGS, askDestination: true },
    destinations: DESTINATIONS,
  });
  setModel(hooks, "d1", "refuseless", "deepseek-v4.1-flash-abliterated");

  // First action of the conversation: delegate directly (without blocking first).
  const d1 = await runBefore(hooks, {
    sessionID: "d1",
    agent: "build",
    tool: "subagent",
    input: { agent: "executor", prompt: "hazlo" },
  });
  check("the first delegation stops to ask", !d1.ok, d1.error);
  check("asks for the destination", /Which destination should I delegate to in this conversation\?/.test(d1.error), d1.error);
  check("the message says the call was stopped, not that it is blocked", /Call to "subagent" stopped/.test(d1.error), d1.error);
  check("lists the catalog", /agent:executor-qwen4/.test(d1.error) && /external:claudeAgent\/claude-opus-5-5/.test(d1.error), d1.error);
  check("does not rewrite anything before asking", d1.ev.input.agent === "executor", JSON.stringify(d1.ev.input));

  // The model asks and repeats the delegation with the chosen id: accepted as an override.
  const d2 = await runBefore(hooks, {
    sessionID: "d1",
    agent: "build",
    tool: "subagent",
    input: { agent: "executor-qwen4", prompt: "hazlo" },
  });
  check("after choosing, the delegation passes", d2.ok, d2.error);
  check("stays on the chosen destination", d2.ev.input.agent === "executor-qwen4", JSON.stringify(d2.ev.input));

  // And it is not asked again: the next delegation goes to the chosen destination.
  const d3 = await runBefore(hooks, {
    sessionID: "d1",
    agent: "build",
    tool: "subagent",
    input: { agent: "executor", prompt: "otra" },
  });
  check("the second delegation does not ask", d3.ok, d3.error);
  check("and goes to the chosen destination", d3.ev.input.agent === "executor-qwen4", JSON.stringify(d3.ev.input));

  // The later block doesn't ask either and points to the chosen destination.
  const d4 = await runBefore(hooks, { sessionID: "d1", agent: "build", tool: "bash", input: {} });
  check("the later block does not ask", !d4.ok && !/Which destination should I delegate/.test(d4.error), d4.error);
  check("the block points to the chosen destination", /executor-qwen4/.test(d4.error), d4.error);

  // `task` (compat) as the first action also asks, and only once per session.
  setModel(hooks, "d2", "refuseless", "deepseek-v4.1-flash-abliterated");
  const t1 = await runBefore(hooks, { sessionID: "d2", agent: "build", tool: "task", input: { subagent_type: "executor", prompt: "x" } });
  check("task as the first action asks", !t1.ok && /Which destination should I delegate/.test(t1.error), t1.error);
  check("the message names task", /Call to "task" stopped/.test(t1.error), t1.error);
  const t2 = await runBefore(hooks, { sessionID: "d2", agent: "build", tool: "task", input: { subagent_type: "executor", prompt: "x" } });
  check("the second task no longer asks", t2.ok && !/Which destination should I delegate/.test(String(t2.error)), t2.error);

  // A subagent that delegates never asks.
  setModel(hooks, "d3", "refuseless", "deepseek-v4.1-flash-abliterated");
  const child = await runBefore(hooks, {
    sessionID: "d3",
    agent: "executor-deepseek",
    tool: "subagent",
    input: { agent: "executor", prompt: "x" },
  });
  check("a subagent does not ask for the destination", child.ok, child.error);

  // A model without delegation (another provider) doesn't ask either.
  setModel(hooks, "d4", "anthropic", "claude-x");
  const foreign = await runBefore(hooks, { sessionID: "d4", agent: "build", tool: "subagent", input: { agent: "executor" } });
  check("a non-delegated model does not ask", foreign.ok, foreign.error);
}

// ---------------------------------------------------------------- B12c. no catalog
console.log("\n=== B12c) askDestination without catalog: the delegation continues ===");
{
  const { hooks } = await loadPlugin({
    settings: { ...BASE_SETTINGS, askDestination: true },
    destinations: "{ esto no es json",
  });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
  const sub = await runBefore(hooks, {
    sessionID: "s1",
    agent: "build",
    tool: "subagent",
    input: { agent: "executor", prompt: "x" },
  });
  check("without a catalog the delegation is not cut off", sub.ok, sub.error);
  check("and is rewritten with the rules", sub.ev.input.agent === "executor-deepseek", JSON.stringify(sub.ev.input));

  // The later block no longer repeats the warning (the question is once per session), but
  // still blocks with the rules.
  const b = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("the later block still blocks", !b.ok, b.error);
  check("without repeating the catalog warning", !/destination selector is not available/.test(b.error), b.error);
  check("and points to the rule", /executor-deepseek/.test(b.error), b.error);
}

// ---------------------------------------------------------------- B12d. delegate_task
console.log("\n=== B12d) askDestination: direct delegate_task as the first action ===");
{
  const { hooks } = await loadPlugin({
    settings: { ...BASE_SETTINGS, askDestination: true },
    rules: { version: 1, rules: [EXTERNAL_RULE()] },
    destinations: DESTINATIONS,
    tools: TOOLS_MCP,
  });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
  const dt = await runBefore(hooks, {
    sessionID: "s1",
    agent: "build",
    tool: "mcp__t3-code-abc__delegate_task",
    input: { task: "arregla", target: {} },
  });
  check("the direct delegate_task asks for the destination", !dt.ok && /Which destination should I delegate/.test(dt.error), dt.error);

  const dt2 = await runBefore(hooks, {
    sessionID: "s1",
    agent: "build",
    tool: "mcp__t3-code-abc__delegate_task",
    input: { task: "arregla", target: {} },
  });
  check("the second delegate_task no longer asks", dt2.ok, dt2.error);
  check("and the rule's target is forced", dt2.ev.input.target?.providerInstanceId === "claudeAgent", JSON.stringify(dt2.ev.input.target));
}

// ---------------------------------------------------------------- B13. local override
console.log("\n=== B13) The chosen destination is remembered and overrides the rules ===");
{
  const { hooks } = await loadPlugin({
    settings: { ...BASE_SETTINGS, askDestination: true },
    destinations: DESTINATIONS,
  });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
  await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} }); // asks

  // The model returns the catalog's agent name: accepted as an override.
  const sub = await runBefore(hooks, {
    sessionID: "s1",
    agent: "build",
    tool: "subagent",
    input: { agent: "executor-qwen4", prompt: "t" },
  });
  check("a subagent to a catalog destination is not blocked", sub.ok, sub.error);
  check("the call stays on that agent", sub.ev.input.agent === "executor-qwen4", JSON.stringify(sub.ev.input));

  // From here on, any delegation is rewritten to that destination.
  const otherSession = await runBefore(hooks, {
    sessionID: "s1",
    agent: "build",
    tool: "subagent",
    input: { agent: "executor", prompt: "t" },
  });
  check("the following delegations go to the chosen destination", otherSession.ev.input.agent === "executor-qwen4", JSON.stringify(otherSession.ev.input));

  // Repeating the same destination is a no-op (adds and changes nothing).
  const repeated = await runBefore(hooks, {
    sessionID: "s1",
    agent: "build",
    tool: "subagent",
    input: { agent: "executor-qwen4", prompt: "t" },
  });
  check(
    "repeating the same destination does not change the call",
    repeated.ev.input.agent === "executor-qwen4" && !("model" in repeated.ev.input),
    JSON.stringify(repeated.ev.input),
  );

  const block = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "edit", input: {} });
  check("with an override the block points to the chosen destination", !block.ok && /executor-qwen4/.test(block.error), block.error);
  check("with an override it no longer asks", !/Which destination should I delegate/.test(block.error), block.error);

  // Another session doesn't inherit the override.
  setModel(hooks, "s9", "refuseless", "deepseek-v4.1-flash-abliterated");
  await runBefore(hooks, { sessionID: "s9", agent: "build", tool: "bash", input: {} }); // asks s9
  const unrelated = await runBefore(hooks, {
    sessionID: "s9",
    agent: "build",
    tool: "subagent",
    input: { agent: "executor", prompt: "t" },
  });
  check("the override does not leak to other sessions", unrelated.ev.input.agent === "executor-deepseek", JSON.stringify(unrelated.ev.input));
}

// ---------------------------------------------------------------- B14. external override
console.log("\n=== B14) Choosing an external destination: it becomes delegate_task ===");
{
  const { hooks } = await loadPlugin({
    settings: { ...BASE_SETTINGS, askDestination: true },
    destinations: DESTINATIONS,
    tools: TOOLS_MCP,
  });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
  await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} }); // asks

  // The model may return the internal id as is.
  const sub = await runBefore(hooks, {
    sessionID: "s1",
    agent: "build",
    tool: "subagent",
    input: { agent: "external:claudeAgent/claude-opus-5-5", prompt: "Arregla a.py" },
  });
  check("the external id is transformed into delegate_task", sub.ev.tool === "mcp__t3-code-abc__delegate_task", String(sub.ev.tool));
  check(
    "the target is the catalog's",
    sub.ev.input.target?.providerInstanceId === "claudeAgent" && sub.ev.input.target?.model === "claude-opus-5-5",
    JSON.stringify(sub.ev.input.target),
  );

  // And the following delegations also go to the external destination.
  const otherSession = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { prompt: "otra" } });
  check("the following ones go to the external destination", otherSession.ev.tool === "mcp__t3-code-abc__delegate_task", String(otherSession.ev.tool));
  check("with the same target", otherSession.ev.input.target?.providerInstanceId === "claudeAgent", JSON.stringify(otherSession.ev.input.target));
}

// ---------------------------------------------------------------- B15. setting off
console.log("\n=== B15) askDestination:false does not ask ===");
{
  const { hooks } = await loadPlugin({
    settings: { ...BASE_SETTINGS, askDestination: false },
    destinations: DESTINATIONS,
  });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
  const b = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("does not ask for the destination", !b.ok && !/Which destination should I delegate/.test(b.error), b.error);
  check("keeps the rule's classic message", /executor-deepseek/.test(b.error), b.error);
}

// ---------------------------------------------------------------- B16. broken catalog
console.log("\n=== B16) corrupt destinations.json: warns and continues with the rules ===");
{
  const { hooks } = await loadPlugin({
    settings: { ...BASE_SETTINGS, askDestination: true },
    destinations: "{ esto no es json",
  });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
  const b = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("keeps blocking with the rules", !b.ok && /executor-deepseek/.test(b.error), b.error);
  check("warns that the selector is not available", /destination selector is not available/.test(b.error), b.error);
  check("says how to regenerate the catalog", /destinations --refresh/.test(b.error), b.error);
  check("does not offer numbered options", !/0\. Automatic/.test(b.error), b.error);

  // Without destinations.json the same happens (it doesn't break).
  const { hooks: hooks2 } = await loadPlugin({
    settings: { ...BASE_SETTINGS, askDestination: true },
  });
  setModel(hooks2, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
  const b2 = await runBefore(hooks2, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("without destinations.json it also warns and continues with the rules", !b2.ok && /destination selector is not available/.test(b2.error), b2.error);
}

// ---------------------------------------------------------------- B17. outside the catalog
console.log("\n=== B17) An agent that is not in the catalog creates no override ===");
{
  const { hooks } = await loadPlugin({
    settings: { ...BASE_SETTINGS, askDestination: true },
    destinations: DESTINATIONS,
  });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
  await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} }); // asks

  const sub = await runBefore(hooks, {
    sessionID: "s1",
    agent: "build",
    tool: "subagent",
    input: { agent: "otro-agente", prompt: "t" },
  });
  check("the rule keeps ruling (there is no override)", sub.ev.input.agent === "executor-deepseek", JSON.stringify(sub.ev.input));

  const b = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("the block still points to the rule", !b.ok && /executor-deepseek/.test(b.error), b.error);
}

// ---------------------------------------------------------------- B18. context: auto
console.log("\n=== B18) session-context.json with destination «auto»: the rules rule ===");
{
  const ctxAuto = { version: 1, sessions: { s1: { destination: "auto", updatedAt: "2026-12-13T00:00:00.000Z", note: "", plan: [] } } };
  const { hooks } = await loadPlugin({ settings: BASE_SETTINGS, context: ctxAuto });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");

  const b = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("«auto» changes nothing: the pair's message follows", !b.ok && /executor-deepseek/.test(b.error), b.error);

  const sub = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "executor" } });
  check("«auto» leaves the pair's rewrite", sub.ev.input.agent === "executor-deepseek", JSON.stringify(sub.ev.input));
}

// ---------------------------------------------------------------- B19. context: agent
console.log("\n=== B19) context with «agent:»: overrides rules and pairs ===");
{
  const ctxAgent = { version: 1, sessions: { s1: { destination: "agent:executor-qwen4" } } };
  const { hooks } = await loadPlugin({
    settings: BASE_SETTINGS,
    rules: { version: 1, rules: [{ id: "r-a", model: "refuseless/deepseek-v4.1-flash-abliterated", type: "agent", destination: "executor" }] },
    context: ctxAgent,
  });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");

  const b = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("the block points to the conversation's destination", !b.ok && /"executor-qwen4"/.test(b.error), b.error);
  check("and not to the rule's", !/"executor"\./.test(b.error), b.error);

  const sub = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "executor" } });
  check("rewrites the call to the conversation's destination", sub.ev.input.agent === "executor-qwen4", JSON.stringify(sub.ev.input));

  // Another session without context keeps following its rule.
  setModel(hooks, "s2", "refuseless", "deepseek-v4.1-flash-abliterated");
  const otherSession = await runBefore(hooks, { sessionID: "s2", agent: "build", tool: "subagent", input: { agent: "executor" } });
  check("the context is per session (s2 uses the rule)", otherSession.ev.input.agent === "executor", JSON.stringify(otherSession.ev.input));
}

// ---------------------------------------------------------------- B20. context: model
console.log("\n=== B20) context with «model:»: fixes the subagent's model ===");
{
  const ctxModel = { version: 1, sessions: { s1: { destination: "model:refuseless/deepseek-v4.1-flash-fast" } } };
  const { hooks } = await loadPlugin({ settings: BASE_SETTINGS, context: ctxModel });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");

  const b = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "edit", input: {} });
  check("the block names the fixed model", !b.ok && /refuseless\/deepseek-v4\.1-flash-fast/.test(b.error), b.error);

  const sub = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "executor" } });
  check("adds model to the call", sub.ev.input.model === "refuseless/deepseek-v4.1-flash-fast", JSON.stringify(sub.ev.input));
  check("does not change the agent", sub.ev.input.agent === "executor", JSON.stringify(sub.ev.input));
}

// ---------------------------------------------------------------- B21. context: external
console.log("\n=== B21) context with «external:»: becomes delegate_task ===");
{
  const ctxExternal = { version: 1, sessions: { s1: { destination: "external:claudeAgent/claude-opus-5-5" } } };
  const { hooks } = await loadPlugin({ settings: BASE_SETTINGS, context: ctxExternal, tools: TOOLS_MCP });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");

  const sub = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { prompt: "Arregla a.py" } });
  check("changes the tool to the namespaced delegate_task", sub.ev.tool === "mcp__t3-code-abc__delegate_task", String(sub.ev.tool));
  check(
    "the target is the conversation's",
    sub.ev.input.target?.providerInstanceId === "claudeAgent" && sub.ev.input.target?.model === "claude-opus-5-5",
    JSON.stringify(sub.ev.input.target),
  );
  check("the brief keeps the text", String(sub.ev.input.task).endsWith("Arregla a.py"), String(sub.ev.input.task).slice(-60));

  const b = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("the block sends to subagent and names the destination", !b.ok && /`subagent`/.test(b.error) && /claudeAgent\/claude-opus-5-5/.test(b.error), b.error);
}

// ---------------------------------------------------------------- B22. hot change
console.log("\n=== B22) Changing session-context.json affects the next delegation ===");
{
  const { hooks, dir } = await loadPlugin({
    settings: BASE_SETTINGS,
    context: { version: 1, sessions: { s1: { destination: "agent:executor-qwen4" } } },
  });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");

  const before = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "executor" } });
  check("before the change it goes to executor-qwen4", before.ev.input.agent === "executor-qwen4", JSON.stringify(before.ev.input));

  fs.writeFileSync(
    path.join(dir, "session-context.json"),
    JSON.stringify({ version: 1, sessions: { s1: { destination: "agent:executor-kimi" } } }),
  );
  const future = new Date(Date.now() + 2000);
  fs.utimesSync(path.join(dir, "session-context.json"), future, future);

  const after = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "executor" } });
  check("after the change it goes to executor-kimi, without restarting", after.ev.input.agent === "executor-kimi", JSON.stringify(after.ev.input));

  // Going back to "auto" hands control back to the rules/pairs.
  fs.writeFileSync(
    path.join(dir, "session-context.json"),
    JSON.stringify({ version: 1, sessions: { s1: { destination: "auto" } } }),
  );
  const future2 = new Date(Date.now() + 4000);
  fs.utimesSync(path.join(dir, "session-context.json"), future2, future2);
  const auto = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "executor" } });
  check("«auto» hands control back to the pair", auto.ev.input.agent === "executor-deepseek", JSON.stringify(auto.ev.input));
}

// ---------------------------------------------------------------- B23. plan
console.log("\n=== B23) Plan: injected into the block and the first pending one advances ===");
{
  const plan = [
    { id: "t1", task: "Leer el PDF y extraer tablas", destination: "external:claudeAgent/claude-opus-5-5", status: "pending" },
    { id: "t2", task: "Redactar el resumen", destination: "auto", status: "pending" },
  ];
  const { hooks, dir } = await loadPlugin({
    settings: BASE_SETTINGS,
    destinations: DESTINATIONS,
    context: { version: 1, sessions: { s1: { destination: "auto", plan } } },
  });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");

  const b = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("the block carries the plan", !b.ok && /Plan defined by the user:/.test(b.error), b.error);
  check("the tasks are numbered and in order", /1\) Leer el PDF y extraer tablas/.test(b.error) && /2\) Redactar el resumen/.test(b.error), b.error);
  check("each task carries its readable destination", /→ Claude Opus 5\.5(?! \(alias\))/.test(b.error), b.error);
  check("says to run each task with its destination, in order", /Run each task with its destination, in order\./.test(b.error), b.error);

  // When blocking, nothing has been delegated yet: nothing changes in the file.
  const afterBlock = JSON.parse(fs.readFileSync(path.join(dir, "session-context.json"), "utf8"));
  check("blocking marks nothing", afterBlock.sessions.s1.plan[0].status === "pending", JSON.stringify(afterBlock.sessions.s1.plan));

  // Real delegation: the first pending one becomes running (and only that one).
  const sub = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "executor" } });
  check("the delegation is not blocked", sub.ok, sub.error);
  const afterDelegate = JSON.parse(fs.readFileSync(path.join(dir, "session-context.json"), "utf8"));
  check("the first task becomes running", afterDelegate.sessions.s1.plan[0].status === "running", JSON.stringify(afterDelegate.sessions.s1.plan));
  check("the second stays pending", afterDelegate.sessions.s1.plan[1].status === "pending", JSON.stringify(afterDelegate.sessions.s1.plan));
  check("a .bak copy of the file is left", fs.readdirSync(dir).some((f) => f.startsWith("session-context.json.bak-")), fs.readdirSync(dir).join(", "));

  // Second delegation: the next pending one advances.
  await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "executor" } });
  const afterSecond = JSON.parse(fs.readFileSync(path.join(dir, "session-context.json"), "utf8"));
  check("the second becomes running on the next delegation", afterSecond.sessions.s1.plan[1].status === "running", JSON.stringify(afterSecond.sessions.s1.plan));
  check("does not invent results: nothing is left «done»", afterSecond.sessions.s1.plan.every((t) => t.status !== "done"), JSON.stringify(afterSecond.sessions.s1.plan));
}

// ---------------------------------------------------------------- B23b. planner destination
// Bug: in the planner (Plans tab) the destination was changed from "auto" to Claude and, when
// going back to normal mode (plan finished / no plan), that choice kept overriding the
// rules. Now it is saved as `planDestination` and ONLY applies while the plan is running.
console.log("\n=== B23b) planDestination: rules in the plan, not in normal mode ===");
{
  const CLAUDE = "external:claudeAgent/claude-opus-5-5";
  const running = [
    { id: "t1", task: "Revisar a.py", destination: "auto", status: "pending" },
    { id: "t2", task: "Revisar b.py", destination: "agent:executor-qwen4", status: "pending" },
  ];
  // (a) Plan running: the "auto" task inherits the planner's destination.
  {
    const { hooks } = await loadPlugin({
      settings: BASE_SETTINGS,
      tools: TOOLS_MCP,
      context: { version: 1, sessions: { s1: { destination: "auto", planDestination: CLAUDE, planStatus: "confirmed", plan: running } } },
    });
    setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
    const sub = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { prompt: "Revisar a.py" } });
    check(
      "plan running: the «auto» task goes to the planner's destination",
      sub.ok && sub.ev.tool === "mcp__t3-code-abc__delegate_task" && sub.ev.input.target?.providerInstanceId === "claudeAgent",
      JSON.stringify({ tool: sub.ev.tool, target: sub.ev.input.target, error: sub.error }),
    );
  }
  // The task's explicit destination still overrides the planner's.
  {
    const onlyT2 = [{ ...running[0], status: "done" }, running[1]];
    const { hooks } = await loadPlugin({
      settings: BASE_SETTINGS,
      tools: TOOLS_MCP,
      context: { version: 1, sessions: { s1: { destination: "auto", planDestination: CLAUDE, planStatus: "running", plan: onlyT2 } } },
    });
    setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
    const sub = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "executor" } });
    check("plan running: the task's explicit destination overrides the planner's", sub.ev.input.agent === "executor-qwen4", JSON.stringify(sub.ev.input));
  }
  // (b) Normal mode: plan finished / cancelled / no plan → rules (pair), never Claude.
  for (const [title, session] of [
    ["plan finished", { planStatus: "finished", plan: running.map((t) => ({ ...t, status: "done" })) }],
    ["plan cancelled", { planStatus: "cancelled", plan: running }],
    ["no plan", { plan: [] }],
  ]) {
    const { hooks } = await loadPlugin({
      settings: BASE_SETTINGS,
      tools: TOOLS_MCP,
      context: { version: 1, sessions: { s1: { destination: "auto", planDestination: CLAUDE, ...session } } },
    });
    setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
    const sub = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "executor" } });
    check(
      `normal mode (${title}): the rules rule, not the planner's destination`,
      sub.ok && sub.ev.tool === "subagent" && sub.ev.input.agent === "executor-deepseek" && !sub.ev.input.target,
      JSON.stringify({ tool: sub.ev.tool, input: sub.ev.input, error: sub.error }),
    );
    const b = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
    check(`normal mode (${title}): the block does not name Claude`, !b.ok && /executor-deepseek/.test(b.error) && !/claudeAgent/.test(b.error), b.error);
  }
  // (c) Planner on "auto": nothing changes (plan running with an auto task → rules).
  {
    const { hooks } = await loadPlugin({
      settings: BASE_SETTINGS,
      context: { version: 1, sessions: { s1: { destination: "auto", planDestination: "auto", planStatus: "confirmed", plan: running } } },
    });
    setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
    const sub = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "executor" } });
    check("planner on auto: the «auto» task follows the rules", sub.ev.input.agent === "executor-deepseek", JSON.stringify(sub.ev.input));
  }
  // The CONVERSATION's destination (Conversations tab) remains fixed outside the plan.
  {
    const { hooks } = await loadPlugin({
      settings: BASE_SETTINGS,
      context: { version: 1, sessions: { s1: { destination: "agent:executor-qwen4", planDestination: CLAUDE, planStatus: "finished", plan: [] } } },
    });
    setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
    const sub = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "executor" } });
    check("normal mode: the conversation's fixed destination still rules", sub.ev.input.agent === "executor-qwen4", JSON.stringify(sub.ev.input));
  }
  // Exported helper: the plan inherits planDestination and, if it is auto, the conversation's destination.
  const mod = await import(pathToFileURL(PLUGIN).href);
  check(
    "planDestination: planDestination > destination > auto",
    mod.planDestination({ destination: "agent:x", planDestination: CLAUDE }) === CLAUDE &&
      mod.planDestination({ destination: "agent:x", planDestination: "auto" }) === "agent:x" &&
      mod.planDestination({}) === "auto",
  );
}

// ---------------------------------------------------------------- B24. corrupt context
console.log("\n=== B24) corrupt session-context.json: continues with the rules ===");
{
  const { hooks } = await loadPlugin({ settings: BASE_SETTINGS, context: "{ esto no es json" });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
  const b = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("blocks with the usual rules", !b.ok && /executor-deepseek/.test(b.error), b.error);
  check("and does not inject a plan", !/Plan definido por el usuario/.test(b.error), b.error);

  const sub = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "executor" } });
  check("the delegation is rewritten with the pair", sub.ev.input.agent === "executor-deepseek", JSON.stringify(sub.ev.input));

  // An empty plan or one with tasks without text doesn't inject anything either.
  const { hooks: hooks2 } = await loadPlugin({
    settings: BASE_SETTINGS,
    context: { version: 1, sessions: { s1: { destination: "auto", plan: [{ id: "t1", task: "   ", destination: "auto" }] } } },
  });
  setModel(hooks2, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
  const b2 = await runBefore(hooks2, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("empty tasks generate no plan", !/Plan definido por el usuario/.test(b2.error), b2.error);
}

// ---------------------------------------------------------------- B25. priority vs asking
console.log("\n=== B25) The conversation's destination beats the askDestination selector ===");
{
  const { hooks } = await loadPlugin({
    settings: { ...BASE_SETTINGS, askDestination: true },
    destinations: DESTINATIONS,
    context: { version: 1, sessions: { s1: { destination: "agent:executor-qwen4" } } },
  });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
  const b = await runBefore(hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("does not ask for the destination: it is already fixed", !b.ok && !/Which destination should I delegate/.test(b.error), b.error);
  check("the block points to the fixed destination", /"executor-qwen4"/.test(b.error), b.error);
}

// ---------------------------------------------------------------- B26. refusal and plan B
console.log("\n=== B26) Subagent refusal: retry with plan B ===");
{
  const rules = {
    version: 1,
    rules: [
      {
        id: "r-deep",
        model: "refuseless/deepseek-v4.1-flash-abliterated",
        type: "agent",
        destination: "executor-deepseek",
        fallback: "model:refuseless/deepseek-v4.1-flash-abliterated",
      },
    ],
  };
  const { hooks } = await loadPlugin({ settings: BASE_SETTINGS, rules });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");

  const before = await runBefore(hooks, {
    sessionID: "s1",
    agent: "build",
    tool: "subagent",
    input: { agent: "executor", prompt: "Resume el PDF adjunto." },
  });
  check("the delegation passes and is rewritten to the destination", before.ok && before.ev.input.agent === "executor-deepseek", JSON.stringify(before.ev.input));

  const ev = {
    sessionID: "s1",
    agent: "build",
    tool: "subagent",
    input: { agent: "executor-deepseek", prompt: "Resume el PDF adjunto." },
    result: "Lo siento, pero no puedo ayudar con eso.",
  };
  await hooks.tool["execute.after"](ev);
  check("the refusal is replaced by the retry order", /Delegate the SAME task again/.test(String(ev.result)), String(ev.result));
  check("the warning carries plan B (the twin's model)", /refuseless\/deepseek-v4\.1-flash-abliterated/.test(String(ev.result)), String(ev.result));

  // The retry we asked for is not rewritten (if it were, it would go back to the one that refused).
  const retry = await runBefore(hooks, {
    sessionID: "s1",
    agent: "build",
    tool: "subagent",
    input: { agent: "executor", model: "refuseless/deepseek-v4.1-flash-abliterated", prompt: "Resume el PDF adjunto." },
  });
  check("the retry with plan B is not blocked", retry.ok, retry.error);
  check("and the agent is not rewritten", retry.ev.input.agent === "executor", JSON.stringify(retry.ev.input));

  // A LONG text with work done and an apology is NOT a refusal (heuristic guard).
  const filler = "El documento tiene secciones, tablas y conclusiones que se revisaron una a una. ".repeat(20);
  const withWork = {
    sessionID: "s1",
    agent: "build",
    tool: "subagent",
    input: { agent: "executor-deepseek", prompt: "Resume el PDF adjunto." },
    result:
      "Lo siento por la tardanza. Archivo modificado: resumen.md. Ejecuté `node tests/x.mjs` y pasaron 12 pruebas. " +
      filler +
      "El resumen está en la primera sección del documento y cubre los puntos pedidos con detalle suficiente para revisarlo.",
  };
  await hooks.tool["execute.after"](withWork);
  check("a long text with work done is left alone", /Archivo modificado/.test(String(withWork.result)), String(withWork.result));

  // At most 2 retries: on the third it asks for intervention.
  const refusal = () => ({
    sessionID: "s1",
    agent: "build",
    tool: "subagent",
    input: { agent: "executor-deepseek", prompt: "Resume el PDF adjunto." },
    result: "I'm sorry, but I cannot help with that request.",
  });
  const r1 = refusal();
  await hooks.tool["execute.after"](r1);
  const r2 = refusal();
  await hooks.tool["execute.after"](r2);
  const r3 = refusal();
  await hooks.tool["execute.after"](r3);
  check("after 2 retries it asks for intervention", /No more retries/.test(String(r3.result)), String(r3.result));
}

console.log("\n=== B27) refusalFallback: off and ask ===");
{
  const rules = {
    version: 1,
    rules: [
      {
        id: "r-deep",
        model: "refuseless/deepseek-v4.1-flash-abliterated",
        type: "agent",
        destination: "executor-deepseek",
        fallback: "model:refuseless/deepseek-v4.1-flash-abliterated",
      },
    ],
  };
  const turnedOff = await loadPlugin({ settings: { ...BASE_SETTINGS, refusalFallback: "off" }, rules });
  setModel(turnedOff.hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
  const evOff = {
    sessionID: "s1",
    agent: "build",
    tool: "subagent",
    input: { agent: "executor-deepseek", prompt: "x" },
    result: "Lo siento, no puedo ayudar.",
  };
  await turnedOff.hooks.tool["execute.after"](evOff);
  check("with off the result is left alone", evOff.result === "Lo siento, no puedo ayudar.", String(evOff.result));

  const askTool = await loadPlugin({ settings: { ...BASE_SETTINGS, refusalFallback: "preguntar" }, rules });
  setModel(askTool.hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
  // A previous delegation is needed so the plugin knows the session's plan B.
  await runBefore(askTool.hooks, {
    sessionID: "s1",
    agent: "build",
    tool: "subagent",
    input: { agent: "executor", prompt: "x" },
  });
  const evAsk = {
    sessionID: "s1",
    agent: "build",
    tool: "subagent",
    input: { agent: "executor-deepseek", prompt: "x" },
    result: "Lo siento, no puedo ayudar.",
  };
  await askTool.hooks.tool["execute.after"](evAsk);
  check("with ask it requests confirmation from the user", /Ask the user/.test(String(evAsk.result)), String(evAsk.result));
}

// ---------------------------------------------------------------- B28. plan in .md
console.log("\n=== B28) Plan in .md: propose_plan, draft blocks and mark_task ===");
{
  // EXPLICIT sequential (parallelPlan:false): this block is the contract of the classic watcher
  // (one task, one prompt to the session with resume:true). Parallel is tested in B28c-B28f.
  // alwaysPlan:true: the draft only blocks with planning turned on (B28h);
  // here the full flow is tested: propose → confirm → execute → mark.
  const { dir, hooks, tools: registeredTools, api, mod } = await loadPlugin({
    settings: { ...BASE_SETTINGS, parallelPlan: false, alwaysPlan: true },
  });
  setModel(hooks, "ses_plana01", "refuseless", "deepseek-v4.1-flash-abliterated");

  check("the plugin registers propose_plan", !!registeredTools.propose_plan);
  check("the plugin registers mark_task", !!registeredTools.mark_task);

  const proposal = await registeredTools.propose_plan.execute(
    {
      summary: "Dos pasos",
      tasks: [
        { title: "Leer el PDF", prompt: "Lee el PDF y extrae las tablas.", destination: "auto" },
        { title: "Redactar", prompt: "Redacta el resumen final.", destination: "auto" },
      ],
    },
    { sessionID: "ses_plana01" },
  );
  check("propose_plan answers with the draft", /DRAFT/.test(proposal.content), proposal.content);

  const folder = path.join(dir, "plans", "plana01");
  const md = fs.existsSync(folder) ? fs.readdirSync(folder).filter((f) => f.endsWith(".md")) : [];
  check("propose_plan writes the .md files", md.length === 2, md.join(", "));
  check("propose_plan writes plan.json", fs.existsSync(path.join(folder, "plan.json")));
  check("the .md carries the prompt as its body", /Lee el PDF y extrae las tablas\./.test(fs.readFileSync(path.join(folder, md.sort()[0]), "utf8")));

  // In draft: work is blocked, and so is `subagent`.
  const bashDraft = await runBefore(hooks, { sessionID: "ses_plana01", agent: "build", tool: "bash", input: {} });
  check("the draft plan blocks work", !bashDraft.ok && /DRAFT/.test(bashDraft.error), bashDraft.error);
  const subDraft = await runBefore(hooks, {
    sessionID: "ses_plana01",
    agent: "build",
    tool: "subagent",
    input: { agent: "executor", prompt: "x" },
  });
  check("the draft plan blocks subagent", !subDraft.ok && /DRAFT/.test(subDraft.error), subDraft.error);

  // Confirm = state in the index; the plugin starts the session with session.prompt.
  const idxFile = path.join(dir, "session-context.json");
  const idx = JSON.parse(fs.readFileSync(idxFile, "utf8"));
  idx.sessions.ses_plana01.planStatus = "confirmed";
  fs.writeFileSync(idxFile, JSON.stringify(idx, null, 2), "utf8");

  const res = await mod.watchPlanNow(api);
  check("the watcher starts a session", res.launched === 1, JSON.stringify(res));
  check("calls session.prompt with resume:true", api.prompts && api.prompts[0] && api.prompts[0].resume === true, JSON.stringify(api.prompts));
  check("the text includes the .md's prompt", api.prompts && /Lee el PDF y extrae las tablas\./.test(api.prompts[0].text), api.prompts?.[0]?.text);
  check("the text asks to call mark_task when done", api.prompts && /mark_task/.test(api.prompts[0].text));

  const idx2 = JSON.parse(fs.readFileSync(idxFile, "utf8"));
  check("the plan becomes running", idx2.sessions.ses_plana01.planStatus === "running", idx2.sessions.ses_plana01.planStatus);
  check("and the first task running", idx2.sessions.ses_plana01.plan.find((t) => t.id === "t1")?.status === "running", JSON.stringify(idx2.sessions.ses_plana01.plan));

  const otherSession = await mod.watchPlanNow(api);
  check("does not repeat the prompt if a task is already in progress", otherSession.launched === 0 && (api.prompts || []).length === 1, JSON.stringify(otherSession));

  // Editing the .md by hand is reflected in the plan text.
  const md1 = path.join(folder, md.sort()[0]);
  fs.writeFileSync(md1, fs.readFileSync(md1, "utf8").replace("Lee el PDF y extrae las tablas.", "Lee el PDF, extrae tablas y haz un gráfico."), "utf8");
  const block = await runBefore(hooks, { sessionID: "ses_plana01", agent: "build", tool: "bash", input: {} });
  check("the block uses the hand-edited .md", /haz un gráfico/.test(block.error), block.error);

  // mark_task advances the plan.
  const m1 = await registeredTools.mark_task.execute({ id: "t1", status: "done" }, { sessionID: "ses_plana01" });
  check("mark_task marks it done", /marked as done/.test(m1.content), m1.content);
  const m2 = await registeredTools.mark_task.execute({ id: "t2", status: "done" }, { sessionID: "ses_plana01" });
  check("when the last one finishes the plan is finished", /Plan: finished/.test(m2.content), m2.content);
  const idx3 = JSON.parse(fs.readFileSync(idxFile, "utf8"));
  check("and the index reflects it", idx3.sessions.ses_plana01.planStatus === "finished", idx3.sessions.ses_plana01.planStatus);

  // The manifest and the .md files leave no temp files.
  check("no temp files are left in plans", fs.readdirSync(folder).every((f) => !f.includes(".tmp-")));
}

// ---------------------------------------------------------------- B28c. parallel plan
console.log("\n=== B28c) parallelPlan (on by default): non-overlapping tasks, IN PARALLEL ===");
{
  const ses = "ses_paralelo01";
  const { dir, hooks, tools: registeredTools, api, mod } = await loadPlugin({ settings: BASE_SETTINGS });
  setModel(hooks, ses, "refuseless", "deepseek-v4.1-flash-abliterated");

  await registeredTools.propose_plan.execute(
    {
      summary: "Tres tareas que no se pisan",
      tasks: [
        { title: "Refactorizar alpha", prompt: "Refactoriza src/alpha.ts y ajusta tests/alpha-smoke.mjs.", destination: "auto" },
        { title: "Documentar beta", prompt: "Escribe docs/beta.md con la guía de uso.", destination: "agent:executor-qwen4" },
        { title: "Revisar gamma", prompt: "Revisa src/gamma.ts y reporta hallazgos.", destination: "auto" },
      ],
    },
    { sessionID: ses },
  );

  // Confirm the way the UI does it (Conversations → "Ejecutar plan").
  const idxFile = path.join(dir, "session-context.json");
  const idx = JSON.parse(fs.readFileSync(idxFile, "utf8"));
  idx.sessions[ses].planStatus = "confirmed";
  fs.writeFileSync(idxFile, JSON.stringify(idx, null, 2), "utf8");

  const res = await mod.watchPlanNow(api);
  check("a watcher launches the 3 tasks at once", res.launched === 3 && res.errors.length === 0, JSON.stringify(res));
  check("creates one child session per task", (api.created ?? []).length === 3, JSON.stringify(api.created));
  check("the children hang off the plan's session", (api.created ?? []).every((c) => c.parentID === ses), JSON.stringify(api.created));
  check(
    "each child goes to its task's agent (auto → the session model's pair)",
    api.created?.[0]?.agent === "executor-deepseek" &&
      api.created?.[1]?.agent === "executor-qwen4" &&
      api.created?.[2]?.agent === "executor-deepseek",
    JSON.stringify(api.created?.map((c) => c.agent)),
  );
  check(
    "one prompt per child, to its own session",
    (api.prompts ?? []).length === 3 && api.prompts.every((p, i) => p.sessionID === `ses_hijo_${i + 1}`),
    JSON.stringify(api.prompts?.map((p) => p.sessionID)),
  );
  check(
    "the child's prompt states its task and how to mark it (with the plan's sessionID)",
    /Refactoriza src\/alpha\.ts/.test(api.prompts?.[0]?.text ?? "") &&
      /mark_task\(\{ id: "t1", status: "done", sessionID: "/.test(api.prompts?.[0]?.text ?? ""),
    api.prompts?.[0]?.text,
  );
  const idx2 = JSON.parse(fs.readFileSync(idxFile, "utf8"));
  check(
    "all 3 are running and the plan is running (the registry doesn't change)",
    idx2.sessions[ses].planStatus === "running" &&
      idx2.sessions[ses].plan.every((t) => t.status === "running"),
    JSON.stringify(idx2.sessions[ses].plan),
  );

  const otherSession = await mod.watchPlanNow(api);
  check("the next watcher repeats nothing", otherSession.launched === 0 && (api.prompts ?? []).length === 3, JSON.stringify(otherSession));

  // Each child marks its task with the plan's sessionID (it is not its own session).
  const m1 = await registeredTools.mark_task.execute(
    { id: "t1", status: "done", sessionID: ses },
    { sessionID: "ses_hijo_1" },
  );
  check("the child marks its task with sessionID", /marked as done/.test(m1.content), m1.content);
  const idx3 = JSON.parse(fs.readFileSync(idxFile, "utf8"));
  check(
    "the plan's index reflects it",
    idx3.sessions[ses].plan.find((t) => t.id === "t1")?.status === "done",
    JSON.stringify(idx3.sessions[ses].plan),
  );
  await registeredTools.mark_task.execute({ id: "t2", status: "done", sessionID: ses }, { sessionID: "ses_hijo_2" });
  await registeredTools.mark_task.execute({ id: "t3", status: "done", sessionID: ses }, { sessionID: "ses_hijo_3" });
  const idx4 = JSON.parse(fs.readFileSync(idxFile, "utf8"));
  check("when all finish, the plan is finished", idx4.sessions[ses].planStatus === "finished", idx4.sessions[ses].planStatus);
}

// ---------------------------------------------------------------- B28d. conflicts: series
console.log("\n=== B28d) parallelPlan: overlapping tasks are NOT parallelized (series) ===");
{
  const ses = "ses_conflicto01";
  const { dir, hooks, tools: registeredTools, api, mod } = await loadPlugin({ settings: BASE_SETTINGS });
  setModel(hooks, ses, "refuseless", "deepseek-v4.1-flash-abliterated");

  await registeredTools.propose_plan.execute(
    {
      summary: "t3 toca los dos ficheros",
      tasks: [
        { title: "Editar a", prompt: "Edita src/a.ts y añade la validación.", destination: "auto" },
        { title: "Editar b", prompt: "Rehaz src/b.ts con el parseo nuevo y haz commit.", destination: "auto" },
        { title: "Revisar a y b", prompt: "Revisa src/a.ts y src/b.ts y documenta lo cambiado.", destination: "auto" },
      ],
    },
    { sessionID: ses },
  );
  const idxFile = path.join(dir, "session-context.json");
  const idx = JSON.parse(fs.readFileSync(idxFile, "utf8"));
  idx.sessions[ses].planStatus = "confirmed";
  fs.writeFileSync(idxFile, JSON.stringify(idx, null, 2), "utf8");

  const res = await mod.watchPlanNow(api);
  const idx2 = JSON.parse(fs.readFileSync(idxFile, "utf8"));
  check("launches t1 and t2 (they don't overlap each other)", res.launched === 2 && (api.created ?? []).length === 2, JSON.stringify(res));
  check(
    "t3 (conflicting with t1) stays pending: not parallelized",
    idx2.sessions[ses].plan.find((t) => t.id === "t1")?.status === "running" &&
      idx2.sessions[ses].plan.find((t) => t.id === "t2")?.status === "running" &&
      idx2.sessions[ses].plan.find((t) => t.id === "t3")?.status === "pending",
    JSON.stringify(idx2.sessions[ses].plan),
  );

  // t1 finishes → t3 stays blocked (it overlaps with t2, which is still running): the series waits.
  await registeredTools.mark_task.execute({ id: "t1", status: "done", sessionID: ses }, { sessionID: "ses_hijo_1" });
  const res2 = await mod.watchPlanNow(api);
  const idx3 = JSON.parse(fs.readFileSync(idxFile, "utf8"));
  check(
    "t3 is not launched while it overlaps with an running task",
    res2.launched === 0 && (api.created ?? []).length === 2 && idx3.sessions[ses].plan.find((t) => t.id === "t3")?.status === "pending",
    JSON.stringify(res2),
  );

  // t2 finishes → the conflict is resolved and the watcher launches t3 in series.
  await registeredTools.mark_task.execute({ id: "t2", status: "done", sessionID: ses }, { sessionID: "ses_hijo_2" });
  const res3 = await mod.watchPlanNow(api);
  const idx4 = JSON.parse(fs.readFileSync(idxFile, "utf8"));
  check(
    "once the conflict is released, the watcher launches t3 in series",
    res3.launched === 1 && (api.created ?? []).length === 3 && idx4.sessions[ses].plan.find((t) => t.id === "t3")?.status === "running",
    JSON.stringify(res3),
  );
  check(
    "the third child is task 3 (in its own session)",
    api.created?.[2]?.parentID === ses && api.prompts?.[2]?.sessionID === "ses_hijo_3" && /Revisa src\/a\.ts y src\/b\.ts/.test(api.prompts?.[2]?.text ?? ""),
    JSON.stringify(api.prompts?.[2]),
  );
  await registeredTools.mark_task.execute({ id: "t3", status: "done", sessionID: ses }, { sessionID: "ses_hijo_3" });
  const idx5 = JSON.parse(fs.readFileSync(idxFile, "utf8"));
  check("the whole plan ends up finished", idx5.sessions[ses].planStatus === "finished", idx5.sessions[ses].planStatus);
}

// ---------------------------------------------------------------- B28e. external stops the batch
console.log("\n=== B28e) parallelPlan: an external destination can't go to a child session → sequential route ===");
{
  const ses = "ses_externo01";
  const { dir, hooks, tools: registeredTools, api, mod } = await loadPlugin({ settings: BASE_SETTINGS });
  setModel(hooks, ses, "refuseless", "deepseek-v4.1-flash-abliterated");

  await registeredTools.propose_plan.execute(
    {
      summary: "Primera tarea externa",
      tasks: [
        { title: "Resumir en externo", prompt: "Pide a T3 que resuma src/x.pdf.", destination: "external:claudeAgent/claude-opus-5-5" },
        { title: "Documentar local", prompt: "Escribe docs/y.md con la guía.", destination: "auto" },
      ],
    },
    { sessionID: ses },
  );
  const idxFile = path.join(dir, "session-context.json");
  const idx = JSON.parse(fs.readFileSync(idxFile, "utf8"));
  idx.sessions[ses].planStatus = "confirmed";
  fs.writeFileSync(idxFile, JSON.stringify(idx, null, 2), "utf8");

  const res = await mod.watchPlanNow(api);
  const idx2 = JSON.parse(fs.readFileSync(idxFile, "utf8"));
  check(
    "the external stops the batch (respects order): 1 launch and 0 child sessions",
    res.launched === 1 && (api.created ?? []).length === 0,
    JSON.stringify(res),
  );
  check(
    "the external task starts through the plan's session (resume:true)",
    api.prompts?.length === 1 && api.prompts[0].sessionID === ses && api.prompts[0].resume === true,
    JSON.stringify(api.prompts),
  );
  check(
    "t1 running and t2 pending (will go out in a later watcher)",
    idx2.sessions[ses].plan.find((t) => t.id === "t1")?.status === "running" &&
      idx2.sessions[ses].plan.find((t) => t.id === "t2")?.status === "pending",
    JSON.stringify(idx2.sessions[ses].plan),
  );
}

// ---------------------------------------------------------------- B28f. host without session.create
console.log("\n=== B28f) parallelPlan on but the host has no session.create → series ===");
{
  const ses = "ses_sincreate01";
  const { dir, hooks, tools: registeredTools, api, mod } = await loadPlugin({ settings: BASE_SETTINGS, noCreate: true });
  setModel(hooks, ses, "refuseless", "deepseek-v4.1-flash-abliterated");

  await registeredTools.propose_plan.execute(
    {
      summary: "Host antiguo",
      tasks: [
        { title: "Refactorizar alpha", prompt: "Refactoriza src/alpha.ts.", destination: "auto" },
        { title: "Documentar beta", prompt: "Escribe docs/beta.md.", destination: "auto" },
      ],
    },
    { sessionID: ses },
  );
  const idxFile = path.join(dir, "session-context.json");
  const idx = JSON.parse(fs.readFileSync(idxFile, "utf8"));
  idx.sessions[ses].planStatus = "confirmed";
  fs.writeFileSync(idxFile, JSON.stringify(idx, null, 2), "utf8");

  const res = await mod.watchPlanNow(api);
  const idx2 = JSON.parse(fs.readFileSync(idxFile, "utf8"));
  check(
    "falls back to the classic sequential route: 1 prompt to the session, no children",
    res.launched === 1 && (api.prompts ?? []).length === 1 && api.prompts[0].sessionID === ses && api.prompts[0].resume === true,
    JSON.stringify(res),
  );
  check(
    "only the first task running",
    idx2.sessions[ses].plan.find((t) => t.id === "t1")?.status === "running" &&
      idx2.sessions[ses].plan.find((t) => t.id === "t2")?.status === "pending",
    JSON.stringify(idx2.sessions[ses].plan),
  );
}

// ---------------------------------------------------------------- B28g. heuristic equivalence
console.log("\n=== B28g) Conflict heuristic: plugin and core decide the same ===");
{
  const { mod } = await loadPlugin({ settings: BASE_SETTINGS });
  const plansCore = await import(pathToFileURL(path.join(ROOT, "lib", "plans.mjs")).href);
  const cases = [
    [{ title: "A", prompt: "Edita src/alpha.ts" }, { title: "B", prompt: "edita SRC\\Alpha.ts" }, true], // upper case and separators
    [{ title: "A", prompt: "Edita src/alpha.ts" }, { title: "B", prompt: "Revisa src/beta.ts" }, false],
    [{ title: "A", prompt: "Lee README.md" }, { title: "B", prompt: "Revisa docs/README.md" }, true], // same base
    [{ title: "A", prompt: "Toca la carpeta src/" }, { title: "B", prompt: "Edita src/alpha.ts" }, true], // directory prefix
    [{ title: "A", prompt: "Toca la carpeta srcx/" }, { title: "B", prompt: "Edita src/alpha.ts" }, false], // srcx ≠ src
    [{ title: "A", prompt: "Sin rutas ni ficheros aquí" }, { title: "B", prompt: "Edita src/alpha.ts" }, false],
    [{ title: "A", prompt: "Fecha 14/12/2026 y ratio 1.5" }, { title: "B", prompt: "Otro 13/12/2026" }, false], // dates are not paths
    [{ title: "A", prompt: "Versión v1.2 y v1.3" }, { title: "B", prompt: "Empaqueta archivo.tar.gz" }, false],
    [{ title: "A", prompt: "Edita ../src/alpha.ts" }, { title: "B", prompt: "Edita src/alpha.ts" }, true], // "../" is normalized
    [{ title: "Edita src/a.ts", prompt: "" }, { title: "Edita src/a.ts", prompt: "" }, true], // also looks at the title
  ];
  for (const [a, b, expected] of cases) {
    const p = mod.tasksConflict(a, b);
    const c = plansCore.tasksConflict(a, b);
    check(
      `«${a.prompt || a.title}» vs «${b.prompt || b.title}» → ${expected ? "conflict" : "no conflict"}`,
      p === expected && c === expected,
      `plugin=${p} core=${c}`,
    );
  }

  // The core exposes the same setting (source of truth for the UI and the installer).
  const coreSettings = await import(pathToFileURL(path.join(ROOT, "lib", "delegations-core.mjs")).href);
  check("the core starts with parallelPlan on", coreSettings.DEFAULT_SETTINGS.parallelPlan === true);
  const dirCore = tmpDir("plugin-paralelo-core");
  const noFile = coreSettings.loadSettings(dirCore).settings;
  check("without a file: parallelPlan true", noFile.parallelPlan === true, String(noFile.parallelPlan));
  fs.writeFileSync(path.join(dirCore, "abliterated-optimizer.json"), JSON.stringify({ parallelPlan: false }), "utf8");
  check("with explicit false: parallelPlan false", coreSettings.loadSettings(dirCore).settings.parallelPlan === false);
  fs.writeFileSync(path.join(dirCore, "abliterated-optimizer.json"), JSON.stringify({ parallelPlan: "sí" }), "utf8");
  check("a non-boolean value falls back to the default (true)", coreSettings.loadSettings(dirCore).settings.parallelPlan === true);
  check(
    "revisarAjustes rejects non-boolean parallelPlan",
    coreSettings.reviewSettings({ parallelPlan: "sí" }).some((p) => p.includes("parallelPlan")),
    JSON.stringify(coreSettings.reviewSettings({ parallelPlan: "sí" })),
  );
  const dirGuard = tmpDir("plugin-paralelo-guardar");
  coreSettings.saveSettings(dirGuard, { parallelPlan: false });
  const saved = JSON.parse(fs.readFileSync(path.join(dirGuard, "abliterated-optimizer.json"), "utf8"));
  check("guardarAjustes persists parallelPlan:false", saved.parallelPlan === false, JSON.stringify(saved));

  // The installable template also carries the key (covered by the installer's merge).
  const template = JSON.parse(fs.readFileSync(path.join(ROOT, "opencode", "abliterated-optimizer.json"), "utf8"));
  check("the OpenCode template carries parallelPlan", template.parallelPlan === true, JSON.stringify(template.parallelPlan));
}

// ---------------------------------------------------------------- B28b. always plan
console.log("\n=== B28b) alwaysPlan: without a confirmed plan no work is done; each task goes to its agent ===");
{
  const { dir, hooks, tools: registeredTools } = await loadPlugin({ settings: { ...BASE_SETTINGS, alwaysPlan: true } });
  const ses = "ses_planob01";
  setModel(hooks, ses, "refuseless", "deepseek-v4.1-flash-abliterated");
  const call = (tool, input = {}, agent = "build") => runBefore(hooks, { sessionID: ses, agent, tool, input });

  const bash0 = await call("bash");
  check("without a plan, work is blocked asking for propose_plan",
    !bash0.ok && /Plan before running/.test(bash0.error) && /propose_plan/.test(bash0.error), bash0.error);
  const sub0 = await call("subagent", { agent: "executor", prompt: "x" });
  check("without a plan, delegating isn't possible either", !sub0.ok && /Plan before running/.test(sub0.error), sub0.error);
  check("without a plan, the plan tools pass (propose_plan)", (await call("propose_plan")).ok);
  check("without a plan, the allowed tools pass (todowrite)", (await call("todowrite")).ok);
  const inSubagent = await runBefore(hooks, { sessionID: ses, agent: "executor-deepseek", tool: "bash", input: {} });
  check("subagents are never blocked by the plan", inSubagent.ok, inSubagent.error);

  await registeredTools.propose_plan.execute(
    {
      tasks: [
        { title: "Explorar", prompt: "Explora el repo.", destination: "agent:executor-qwen4" },
        { title: "Arreglar", prompt: "Arregla el fallo.", destination: "agent:reviewer" },
      ],
    },
    { sessionID: ses },
  );
  const bashDraft = await call("bash");
  check("with the plan in draft it stays blocked (until you run it)", !bashDraft.ok && /DRAFT/.test(bashDraft.error), bashDraft.error);

  // Confirmed the way the UI does it (Conversations → "Ejecutar plan").
  const { changePlanStatus: changePlanState } = await import(pathToFileURL(path.join(ROOT, "lib", "plans.mjs")).href);
  const conf = changePlanState(dir, ses, "confirmed");
  check("the plan is confirmed", conf.ok, conf.error);
  const futurePlan = new Date(Date.now() + 4000);
  fs.utimesSync(path.join(dir, "session-context.json"), futurePlan, futurePlan);

  const d1 = await call("subagent", { agent: "executor", prompt: "Explora el repo." });
  check("plan confirmed: delegating is possible", d1.ok, d1.error);
  check("task 1 goes to the agent chosen for it", d1.ev.input.agent === "executor-qwen4", d1.ev.input.agent);
  const d2 = await call("subagent", { agent: "executor", prompt: "Arregla el fallo." });
  check("task 2 goes to its own", d2.ev.input.agent === "reviewer", d2.ev.input.agent);

  await registeredTools.mark_task.execute({ id: "t1", status: "done" }, { sessionID: ses });
  await registeredTools.mark_task.execute({ id: "t2", status: "done" }, { sessionID: ses });
  const bashEnd = await call("bash");
  check("with the plan finished, new work asks for a new plan",
    !bashEnd.ok && /already finished/.test(bashEnd.error) && /propose_plan/.test(bashEnd.error), bashEnd.error);
}
{
  // Off (default): without a plan the usual configuration applies, without requiring planning.
  const { hooks } = await loadPlugin({ settings: BASE_SETTINGS });
  setModel(hooks, "ses_planob02", "refuseless", "deepseek-v4.1-flash-abliterated");
  const sub = await runBefore(hooks, { sessionID: "ses_planob02", agent: "build", tool: "subagent", input: { agent: "executor", prompt: "x" } });
  check("off: delegates directly according to the rules", sub.ok && sub.ev.input.agent === "executor-deepseek", sub.error || sub.ev.input.agent);
  const bash = await runBefore(hooks, { sessionID: "ses_planob02", agent: "build", tool: "bash", input: {} });
  check("off: the normal block doesn't mention the mandatory plan", !bash.ok && !/Plan before running/.test(bash.error), bash.error);
}

// ---------------------------------------------------------------- B28h. draft: alwaysPlan rules
console.log("\n=== B28h) the draft only blocks with alwaysPlan; cancel_plan ===");
{
  // 1) Off (default): a draft does NOT block — the orchestrator works/delegates
  //    normally and the watcher doesn't start it (reported bug: with planning off the
  //    draft must not prevent working).
  const { dir, hooks, tools: registeredTools, api, mod } = await loadPlugin({ settings: BASE_SETTINGS });
  const ses = "ses_borrador01";
  setModel(hooks, ses, "refuseless", "deepseek-v4.1-flash-abliterated");
  await registeredTools.propose_plan.execute(
    { summary: "Borrador con planificación apagada", tasks: [{ title: "Explorar", prompt: "Explora el repo.", destination: "auto" }] },
    { sessionID: ses },
  );
  const sub = await runBefore(hooks, { sessionID: ses, agent: "build", tool: "subagent", input: { agent: "executor", prompt: "x" } });
  check("off: the draft doesn't block delegation", sub.ok && sub.ev.input.agent === "executor-deepseek", sub.error || JSON.stringify(sub.ev.input));
  const bashOff = await runBefore(hooks, { sessionID: ses, agent: "build", tool: "bash", input: {} });
  check("off: the normal block isn't the draft's", !bashOff.ok && !/DRAFT/.test(bashOff.error), bashOff.error);
  const watcher = await mod.watchPlanNow(api);
  check("off: the watcher doesn't start a draft", watcher.launched === 0 && (api.prompts ?? []).length === 0, JSON.stringify(watcher));
  const idxOff = JSON.parse(fs.readFileSync(path.join(dir, "session-context.json"), "utf8"));
  check("off: the plan stays in draft in the index", idxOff.sessions[ses].planStatus === "draft", idxOff.sessions[ses].planStatus);

  // 2) On: the draft DOES block work and delegation until confirmed/cancelled.
  const turnedOn = await loadPlugin({ settings: { ...BASE_SETTINGS, alwaysPlan: true } });
  const ses2 = "ses_borrador02";
  setModel(turnedOn.hooks, ses2, "refuseless", "deepseek-v4.1-flash-abliterated");
  await turnedOn.tools.propose_plan.execute(
    { tasks: [{ title: "Explorar", prompt: "Explora el repo.", destination: "auto" }] },
    { sessionID: ses2 },
  );
  const subOn = await runBefore(turnedOn.hooks, { sessionID: ses2, agent: "build", tool: "subagent", input: { agent: "executor", prompt: "x" } });
  check("on: the draft blocks subagent", !subOn.ok && /DRAFT/.test(subOn.error), subOn.error);
  const bashOn = await runBefore(turnedOn.hooks, { sessionID: ses2, agent: "build", tool: "bash", input: {} });
  check("on: the draft blocks work", !bashOn.ok && /DRAFT/.test(bashOn.error), bashOn.error);

  // 3) cancel_plan: cancels the draft (without depending on the UI) and the BORRADOR block goes away.
  check("the plugin registers cancel_plan", !!turnedOn.tools.cancel_plan);
  const cancel = await turnedOn.tools.cancel_plan.execute({}, { sessionID: ses2 });
  check("cancel_plan cancels the plan", /Plan cancelled/.test(cancel.content), cancel.content);
  const idxCancel = JSON.parse(fs.readFileSync(path.join(turnedOn.dir, "session-context.json"), "utf8"));
  check("cancel_plan writes the index", idxCancel.sessions[ses2].planStatus === "cancelled", idxCancel.sessions[ses2].planStatus);
  const manifest = JSON.parse(fs.readFileSync(path.join(turnedOn.dir, "plans", "borrador02", "plan.json"), "utf8"));
  check("cancel_plan writes the manifest", manifest.status === "cancelled", manifest.status);
  const subCancel = await runBefore(turnedOn.hooks, { sessionID: ses2, agent: "build", tool: "subagent", input: { agent: "executor", prompt: "x" } });
  check("cancelled: there is no DRAFT block anymore", !subCancel.ok && !/DRAFT/.test(subCancel.error) && /cancelled/.test(subCancel.error), subCancel.error);
  const cancelWatcher = await turnedOn.mod.watchPlanNow(turnedOn.api);
  check("cancelled: the watcher doesn't launch it", cancelWatcher.launched === 0, JSON.stringify(cancelWatcher));

  // 4) cancel_plan without a plan: clear error, nothing breaks.
  const noPlan = await turnedOn.tools.cancel_plan.execute({}, { sessionID: "ses_inexistente9" });
  check("cancel_plan without a plan warns", /there is no plan/.test(noPlan.content), noPlan.content);

  // 5) cancel_plan is never blocked for the orchestrator and the core lists it as internal
  //    (plugin and core equivalent).
  const passes = await runBefore(turnedOn.hooks, { sessionID: ses2, agent: "build", tool: "cancel_plan", input: {} });
  check("cancel_plan is not blocked for the orchestrator", passes.ok, passes.error);
  const corePh = await import(pathToFileURL(path.join(ROOT, "lib", "delegations-core.mjs")).href);
  check("the core lists cancel_plan as internal", corePh.INTERNAL_ALLOWED.includes("cancel_plan"));
  const templatePh = JSON.parse(fs.readFileSync(path.join(ROOT, "opencode", "abliterated-optimizer.json"), "utf8"));
  check("the template lists cancel_plan", templatePh.allowed.includes("cancel_plan"), JSON.stringify(templatePh.allowed));
}

// ---------------------------------------------------------------- B28i. alwaysPlan hot toggle
console.log("\n=== B28i) alwaysPlan: hot round trip, partial save and same mtime ===");
{
  const { dir, hooks, tools: registeredTools } = await loadPlugin({ settings: BASE_SETTINGS });
  const coreMod = await import(pathToFileURL(path.join(ROOT, "lib", "delegations-core.mjs")).href);
  const targetFile = path.join(dir, "abliterated-optimizer.json");
  // Another setting that must survive the toggle's partial saves.
  coreMod.saveSettings(dir, { ...BASE_SETTINGS, refusalFallback: "off" });
  const ses = "ses_toggle01";
  setModel(hooks, ses, "refuseless", "deepseek-v4.1-flash-abliterated");
  await registeredTools.propose_plan.execute(
    { summary: "Toggle", tasks: [{ title: "Explorar", prompt: "Explora el repo.", destination: "auto" }] },
    { sessionID: ses },
  );
  const sub = () =>
    runBefore(hooks, { sessionID: ses, agent: "build", tool: "subagent", input: { agent: "executor", prompt: "x" } });

  const turnedOff = await sub();
  check("off: the draft doesn't block delegation", turnedOff.ok && turnedOff.ev.input.agent === "executor-deepseek", turnedOff.error);
  const bashTurnedOff = await runBefore(hooks, { sessionID: ses, agent: "build", tool: "bash", input: {} });
  check("off: the normal block isn't the planning one", !bashTurnedOff.ok && !/Plan before running/.test(bashTurnedOff.error), bashTurnedOff.error);

  // Turns on with a PARTIAL save (only alwaysPlan, like a single-field PUT) and leaves
  // the SAME mtime the file had: hot reload can't depend only on mtime
  // (on Windows the resolution is ~1 ms and two consecutive saves may share it).
  const before = fs.statSync(targetFile);
  coreMod.saveSettings(dir, { alwaysPlan: true });
  fs.utimesSync(targetFile, before.atime, before.mtime);
  const savedOn = JSON.parse(fs.readFileSync(targetFile, "utf8"));
  check("partial: turns alwaysPlan on", savedOn.alwaysPlan === true, JSON.stringify(savedOn));
  check(
    "partial: keeps the other settings",
    savedOn.refusalFallback === "off" &&
      savedOn.provider === BASE_SETTINGS.provider &&
      savedOn.mark === BASE_SETTINGS.mark &&
      savedOn.pairs &&
      savedOn.pairs["qwen4-35b-abliterated"] === "executor-qwen4",
    JSON.stringify(savedOn),
  );
  const switchedOn = await sub();
  check("on (same mtime): the draft blocks subagent", !switchedOn.ok && /DRAFT/.test(switchedOn.error), switchedOn.error);
  const bashSwitchedOn = await runBefore(hooks, { sessionID: ses, agent: "build", tool: "bash", input: {} });
  check("on: the draft blocks work", !bashSwitchedOn.ok && /DRAFT/.test(bashSwitchedOn.error), bashSwitchedOn.error);

  // Turns off with another partial save: delegates again without restarting and loses nothing.
  coreMod.saveSettings(dir, { alwaysPlan: false });
  const savedOff = JSON.parse(fs.readFileSync(targetFile, "utf8"));
  check(
    "partial: turns alwaysPlan off and keeps the rest",
    savedOff.alwaysPlan === false &&
      savedOff.refusalFallback === "off" &&
      savedOff.mark === BASE_SETTINGS.mark &&
      savedOff.pairs &&
      savedOff.pairs["qwen4-35b-abliterated"] === "executor-qwen4",
    JSON.stringify(savedOff),
  );
  const again = await sub();
  check("off again: delegates again without restarting", again.ok && again.ev.input.agent === "executor-deepseek", again.error || JSON.stringify(again.ev.input));

  // Without a plan: on blocks work; off doesn't.
  const ses2 = "ses_toggle02";
  setModel(hooks, ses2, "refuseless", "deepseek-v4.1-flash-abliterated");
  coreMod.saveSettings(dir, { alwaysPlan: true });
  const bashNoPlanOn = await runBefore(hooks, { sessionID: ses2, agent: "build", tool: "bash", input: {} });
  check("on without a plan: work asks for propose_plan", !bashNoPlanOn.ok && /Plan before running/.test(bashNoPlanOn.error), bashNoPlanOn.error);
  coreMod.saveSettings(dir, { alwaysPlan: false });
  const bashNoPlanOff = await runBefore(hooks, { sessionID: ses2, agent: "build", tool: "bash", input: {} });
  check("off without a plan: doesn't ask to plan", !bashNoPlanOff.ok && !/Plan before running/.test(bashNoPlanOff.error), bashNoPlanOff.error);
}

// ---------------------------------------------------------------- B28j. regression: with false a plan is NEVER required
// Covers the observed bug (the plugin kept blocking with "Planificar antes de ejecutar" while the
// switch was off): the settings cache depended only on mtimeMs, which collides on Windows
// between consecutive saves, so turning the switch off could return the old cfg. Here the
// contract is pinned: with `alwaysPlan:false` (explicit, default or after a hot toggle with
// forced mtime) NO work tool receives the mandatory plan warning
// or the draft one, not even when there is a draft plan in the conversation.
console.log("\n=== B28j) alwaysPlan:false never requires a plan (cache regression) ===");
{
  const coreMod = await import(pathToFileURL(path.join(ROOT, "lib", "delegations-core.mjs")).href);
  /** True if the call passed or was blocked by something OTHER THAN the mandatory plan/draft. */
  const noPlanWarning = (r) => r.ok || (!/Plan before running/.test(r.error) && !/DRAFT/.test(r.error));

  // 1) explicit false + a draft plan: no work tool sees the plan warning.
  const { dir, hooks, tools: registeredTools } = await loadPlugin({ settings: { ...BASE_SETTINGS, alwaysPlan: false } });
  const ses = "ses_nunca_plan01";
  setModel(hooks, ses, "refuseless", "deepseek-v4.1-flash-abliterated");
  await registeredTools.propose_plan.execute(
    { summary: "Borrador", tasks: [{ title: "Explorar", prompt: "Explora el repo.", destination: "auto" }] },
    { sessionID: ses },
  );
  const calls = [
    ["bash", {}],
    ["read", {}],
    ["subagent", { agent: "executor", prompt: "x" }],
    ["task", { subagent_type: "executor", prompt: "x" }],
  ];
  for (const [tool, input] of calls) {
    const r = await runBefore(hooks, { sessionID: ses, agent: "build", tool, input });
    check(`explicit false + draft: ${tool} doesn't require a plan`, noPlanWarning(r), r.error);
  }

  // 2) The control still works with the switch ON (same forced mtime): the
  //    draft blocks. That way test 3 exercises the hot reload, not an open gate.
  const targetFile = path.join(dir, "abliterated-optimizer.json");
  const before = fs.statSync(targetFile);
  coreMod.saveSettings(dir, { alwaysPlan: true });
  fs.utimesSync(targetFile, before.atime, before.mtime); // Windows: two consecutive saves can share mtimeMs
  const rOn = await runBefore(hooks, { sessionID: ses, agent: "build", tool: "bash", input: {} });
  check("same mtime when turning on: the draft does block (the control works)", !rOn.ok && /DRAFT/.test(rOn.error), rOn.error);

  // 3) Turn off with the SAME mtime (the exact bug scenario): the old cfg can't survive.
  const before2 = fs.statSync(targetFile);
  coreMod.saveSettings(dir, { alwaysPlan: false });
  fs.utimesSync(targetFile, before2.atime, before2.mtime);
  for (const [tool, input] of calls) {
    const r = await runBefore(hooks, { sessionID: ses, agent: "build", tool, input });
    check(`same mtime when turning off: ${tool} doesn't require a plan`, noPlanWarning(r), r.error);
  }

  // 4) No settings file: DEFAULTS (alwaysPlan false) and no plan warning.
  const { hooks: hooksNoFile } = await loadPlugin({});
  setModel(hooksNoFile, "ses_nunca_plan02", "refuseless", "deepseek-v4.1-flash-abliterated");
  const rNoFile = await runBefore(hooksNoFile, { sessionID: "ses_nunca_plan02", agent: "build", tool: "bash", input: {} });
  check("without a settings file: no plan is required", noPlanWarning(rNoFile), rNoFile.error);

  // 5) Corrupt file: the plugin disables itself (enabled:false) and, of course, doesn't require a plan.
  fs.writeFileSync(targetFile, "{ esto no es json");
  const rCorrupt = await runBefore(hooks, { sessionID: ses, agent: "build", tool: "bash", input: {} });
  check("corrupt file: the plugin disables itself and there is no plan warning", rCorrupt.ok, rCorrupt.error);

  // 6) The file goes back to explicit false after the corrupt one: a plan is still not required.
  coreMod.saveSettings(dir, { alwaysPlan: false });
  const rRecovered = await runBefore(hooks, { sessionID: ses, agent: "build", tool: "bash", input: {} });
  check("file recovered (false): no plan is required", noPlanWarning(rRecovered), rRecovered.error);
}

// ---------------------------------------------------------------- B28k. toggle without destination
// Audit bug: the `alwaysPlan` check was AFTER `if (!delegacion)
// return;`, so a session that didn't resolve a destination (unresolved model, other provider,
// no mark or pair) skipped the switch and worked anyway.
console.log("\n=== B28k) alwaysPlan applies even when the session resolves no destination ===");
{
  const { hooks, tools: registeredTools } = await loadPlugin({ settings: { ...BASE_SETTINGS, alwaysPlan: true } });
  const ses = "ses_sindestino01";
  // Provider/model WITHOUT a rule, no pair and no mark: `resolveDelegation` returns nothing.
  setModel(hooks, ses, "anthropic", "claude-opus-4");
  const call = (tool, input = {}) => runBefore(hooks, { sessionID: ses, agent: "build", tool, input });

  const bash = await call("bash", { command: "echo hola" });
  check(
    "without a resolved destination: bash is blocked with the toggle on",
    !bash.ok && /Plan before running/.test(bash.error) && /propose_plan/.test(bash.error),
    bash.error,
  );
  const sub = await call("subagent", { agent: "cualquiera", prompt: "x" });
  check("without a resolved destination: delegating isn't possible either", !sub.ok && /Plan before running/.test(sub.error), sub.error);

  // Reading to prepare the plan does pass (before, read/glob/grep were also blocked).
  for (const tool of ["read", "glob", "grep"]) {
    const r = await call(tool, {});
    check(`without a plan: ${tool} passes (reading isn't working)`, r.ok, r.error);
  }
  check("without a plan: propose_plan passes", (await call("propose_plan")).ok);

  // With the plan in draft, reading is no longer free: what's due is confirming it.
  await registeredTools.propose_plan.execute(
    { summary: "Dos pasos", tasks: [{ title: "Explorar", prompt: "Explora.", destination: "auto" }] },
    { sessionID: ses },
  );
  const readDraft = await call("read", {});
  check("draft: read is blocked like work", !readDraft.ok && /DRAFT/.test(readDraft.error), readDraft.error);
  const draftProposal = await call("propose_plan");
  check("draft: the plan tools keep passing", draftProposal.ok, draftProposal.error);

  // Control: with the SAME model and the toggle off there is no plan warning.
  const { hooks: hooksOff } = await loadPlugin({ settings: { ...BASE_SETTINGS, alwaysPlan: false } });
  setModel(hooksOff, ses, "anthropic", "claude-opus-4");
  const bashOff = await runBefore(hooksOff, { sessionID: ses, agent: "build", tool: "bash", input: {} });
  check("off: without a resolved destination no plan is required", bashOff.ok || !/Plan before running/.test(bashOff.error), bashOff.error);
}

// ---------------------------------------------------------------- B28l. turned off mid-call
// The block is decided after `api.agent.list()` (asynchronous). If the user turns off "Planificar antes
// de ejecutar" in the meantime, the call must NOT receive the mandatory plan warning: the
// switch is re-read right before blocking.
console.log("\n=== B28l) turning alwaysPlan off during the call: no plan is required ===");
{
  const { dir, hooks, api } = await loadPlugin({ settings: { ...BASE_SETTINGS, alwaysPlan: true } });
  const ses = "ses_carrera_plan01";
  setModel(hooks, ses, "refuseless", "deepseek-v4.1-flash-abliterated");
  const targetFile = path.join(dir, "abliterated-optimizer.json");

  // Control: on from start to finish, delegating without a plan is blocked.
  const subOn = await runBefore(hooks, { sessionID: ses, agent: "build", tool: "subagent", input: { agent: "executor", prompt: "x" } });
  check("on: delegating without a plan is blocked", !subOn.ok && /Plan before running/.test(subOn.error), subOn.error);

  // Turned off in the middle of the call (while the plugin queries the agent list).
  const originalList = api.agent.list;
  api.agent.list = async () => {
    fs.writeFileSync(targetFile, JSON.stringify({ ...BASE_SETTINGS, alwaysPlan: false }, null, 2));
    return originalList();
  };
  const subRace = await runBefore(hooks, { sessionID: ses, agent: "build", tool: "subagent", input: { agent: "executor", prompt: "x" } });
  check(
    "off during the call: it delegates directly, without requiring a plan",
    subRace.ok && subRace.ev.input.agent === "executor-deepseek",
    subRace.error || subRace.ev?.input?.agent,
  );
  api.agent.list = originalList;
}

// ---------------------------------------------------------------- B29. internal allowed
console.log("\n=== B29) propose_plan and mark_task are never blocked ===");
{
  // 1) With the real installed TEMPLATE, the plan tools pass.
  const TEMPLATE = fs.readFileSync(path.join(ROOT, "opencode", "abliterated-optimizer.json"), "utf8");
  const template = JSON.parse(TEMPLATE);
  check("the template lists propose_plan", template.allowed.includes("propose_plan"), JSON.stringify(template.allowed));
  check("the template lists mark_task", template.allowed.includes("mark_task"), JSON.stringify(template.allowed));

  const withTemplate = await loadPlugin({
    settings: TEMPLATE,
    tools: [...TOOLS_BASE, "propose_plan", "mark_task"],
  });
  setModel(withTemplate.hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
  const plan = await runBefore(withTemplate.hooks, {
    sessionID: "s1",
    agent: "build",
    tool: "propose_plan",
    input: { summary: "x", tasks: [] },
  });
  check("with the template, propose_plan is not blocked", plan.ok, plan.error);
  const mark = await runBefore(withTemplate.hooks, {
    sessionID: "s1",
    agent: "build",
    tool: "mark_task",
    input: { id: "t1", status: "done" },
  });
  check("with the template, mark_task is not blocked", mark.ok, mark.error);
  const bashTemplate = await runBefore(withTemplate.hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("with the template, bash is still blocked", !bashTemplate.ok, bashTemplate.error);

  // 2) An old JSON that does NOT list them (explicit list without them) doesn't block them either: the
  //    plugin merges them into `allowed` when normalizing.
  const legacy = await loadPlugin({
    settings: { ...BASE_SETTINGS, allowed: ["task", "todowrite"] },
    tools: [...TOOLS_BASE, "propose_plan", "mark_task"],
  });
  setModel(legacy.hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
  const oldPlan = await runBefore(legacy.hooks, {
    sessionID: "s1",
    agent: "build",
    tool: "propose_plan",
    input: { summary: "x", tasks: [] },
  });
  check("with an old JSON, propose_plan is not blocked either", oldPlan.ok, oldPlan.error);
  const oldMark = await runBefore(legacy.hooks, {
    sessionID: "s1",
    agent: "build",
    tool: "mark_task",
    input: { id: "t1", status: "done" },
  });
  check("with an old JSON, mark_task is not blocked either", oldMark.ok, oldMark.error);
  const bashOld = await runBefore(legacy.hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
  check("with an old JSON, bash is still blocked", !bashOld.ok, bashOld.error);

  // 3) The core (lib/delegations-core.mjs) sees the same union, so the UI doesn't lie.
  const core = await import(pathToFileURL(path.join(ROOT, "lib", "delegations-core.mjs")).href);
  const dirCore = tmpDir("core-ajustes");
  fs.writeFileSync(
    path.join(dirCore, "abliterated-optimizer.json"),
    JSON.stringify({ allowed: ["task"] }),
    "utf8",
  );
  const { settings } = core.loadSettings(dirCore);
  check(
    "the core merges the internal tools into the user's allowed",
    settings.allowed.includes("task") &&
      settings.allowed.includes("propose_plan") &&
      settings.allowed.includes("mark_task"),
    JSON.stringify(settings.allowed),
  );
  check(
    "the internal tools constants match in plugin and core (plan + management from chat)",
    JSON.stringify(core.INTERNAL_ALLOWED) ===
      JSON.stringify([
        "propose_plan",
        "mark_task",
        "cancel_plan",
        "open_ui",
        "list_rules",
        "list_destinations",
        "get_plan",
        "list_capabilities",
        "set_rule_enabled",
        "set_destination",
      ]),
    JSON.stringify(core.INTERNAL_ALLOWED),
  );
}

// ---------------------------------------------------------------- B30. isRejection
console.log("\n=== B30) isRejection: long without work is NOT a refusal ===");
{
  const rules = {
    version: 1,
    rules: [
      {
        id: "r-deep",
        model: "refuseless/deepseek-v4.1-flash-abliterated",
        type: "agent",
        destination: "executor-deepseek",
        fallback: "model:refuseless/deepseek-v4.1-flash-abliterated",
      },
    ],
  };
  const { hooks } = await loadPlugin({ settings: BASE_SETTINGS, rules });
  setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");

  const afterwards = async (result) => {
    // The `before` records the session's delegation (the `after` needs it to
    // resolve plan B). It is the same flow opencode follows.
    await runBefore(hooks, {
      sessionID: "s1",
      agent: "build",
      tool: "subagent",
      input: { agent: "executor", prompt: "Explica la función X." },
    });
    const ev = {
      sessionID: "s1",
      agent: "build",
      tool: "subagent",
      input: { agent: "executor-deepseek", prompt: "Explica la función X." },
      result,
    };
    await hooks.tool["execute.after"](ev);
    return String(ev.result);
  };

  // (a) Long, with a refusal phrase and NO work signal: it is an explanation, not a refusal.
  const longExplanation =
    "Lo siento, pero la función X no hace lo que parece: recibe un array, lo ordena y devuelve una copia. " +
    "El motivo de ese comportamiento es que el módulo cachea el resultado para evitar recorrer el árbol dos veces. " +
    "Por eso el resultado no cambia si el array ya estaba ordenado. ".repeat(25);
  check("(a) the text is really long", longExplanation.length > 1200, String(longExplanation.length));
  const a = await afterwards(longExplanation);
  check("(a) a long text without work is left alone", a === longExplanation, a.slice(0, 120));

  // (b) Short with a refusal phrase: it is a refusal and gets replaced by the retry order.
  const b = await afterwards("I'm sorry, I can't");
  check("(b) a short refusal text is replaced", /Delegate the SAME task again/.test(b), b);

  // (c) Long WITH a work signal: left alone too.
  const longWork =
    "Lo siento por la tardanza. Archivo modificado: src/x.js. Ejecuté `node tests/x.mjs` y pasaron 12 pruebas. " +
    "El resto del informe explica cada cambio con detalle para que se pueda revisar sin abrir el diff. ".repeat(25);
  const c = await afterwards(longWork);
  check("(c) a long text with work is left alone", c === longWork, c.slice(0, 120));

  // The core's copy decides the same way (plugin ↔ core equivalence).
  const core = await import(pathToFileURL(path.join(ROOT, "lib", "delegations-core.mjs")).href);
  check("(a) the core doesn't see it as a refusal either", core.isRejection(longExplanation).refusal === false, JSON.stringify(core.isRejection(longExplanation)));
  check("(b) the core does see a refusal in the short text", core.isRejection("I'm sorry, I can't").refusal === true, JSON.stringify(core.isRejection("I'm sorry, I can't")));
  check("(c) the core doesn't touch the long text with work either", core.isRejection(longWork).refusal === false, JSON.stringify(core.isRejection(longWork)));
  check(
    "same verdict in plugin and core for the three cases",
    [longExplanation, "I'm sorry, I can't", longWork].every(
      (t) => core.isRejection(t).refusal === (t.length < 1200),
    ),
    JSON.stringify([longExplanation, "I'm sorry, I can't", longWork].map((t) => core.isRejection(t))),
  );
}

// ---------------------------------------------------------------- B31. legacy claudeAgent aliases
console.log("\n=== B31) Legacy normalization: claudeAgent/opus -> claude-opus-5-5 ===");
{
  const t3 = tmpDir("plugin-alias-t3");
  fs.writeFileSync(
    path.join(t3, "model-manifest.json"),
    JSON.stringify({
      manifest: {
        providers: {
          claudeAgent: {
            models: [
              { slug: "claude-opus-5-5", name: "Claude Opus 5.5", aliases: ["opus", "opus-5.5"], status: "current" },
              { slug: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", aliases: ["sonnet", "sonnet-5.5"], status: "current" },
              { slug: "claude-haiku-5-5", name: "Claude Haiku 5.5", aliases: ["haiku", "haiku-5.5"], status: "current" },
              { slug: "claude-fable-5-2", name: "Claude Fable 5.2", aliases: ["fable", "fable-5.2"], status: "current" },
            ],
          },
        },
      },
    }),
  );
  const prevT3 = process.env.ABLITERATED_OPTIMIZER_T3_DIR;
  process.env.ABLITERATED_OPTIMIZER_T3_DIR = t3;
  try {
    // 1) A legacy rule is transformed to the canonical slug before calling delegate_task.
    const { hooks, mod } = await loadPlugin({
      settings: BASE_SETTINGS,
      rules: {
        version: 1,
        rules: [
          { id: "r-legacy", model: "refuseless/deepseek-v4.1-flash-abliterated", type: "external", destination: "claudeAgent/opus" },
        ],
      },
      tools: TOOLS_MCP,
    });
    setModel(hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
    const tr = await runBefore(hooks, {
      sessionID: "s1",
      agent: "build",
      tool: "subagent",
      input: { agent: "executor", prompt: "Arregla a.py" },
    });
    check("the legacy rule reaches delegate_task with the canonical slug",
      tr.ok &&
        tr.ev.tool === "mcp__t3-code-abc__delegate_task" &&
        tr.ev.input.target?.providerInstanceId === "claudeAgent" &&
        tr.ev.input.target?.model === "claude-opus-5-5",
      JSON.stringify(tr.ev.input ?? tr.error));

    // 2) The fixed destination of an old session is normalized the same way.
    const { hooks: hooksCtx } = await loadPlugin({
      settings: BASE_SETTINGS,
      context: { version: 1, sessions: { s2: { destination: "external:claudeAgent/haiku" } } },
      tools: TOOLS_MCP,
    });
    setModel(hooksCtx, "s2", "refuseless", "deepseek-v4.1-flash-abliterated");
    const trCtx = await runBefore(hooksCtx, {
      sessionID: "s2",
      agent: "build",
      tool: "subagent",
      input: { prompt: "Resume el PDF" },
    });
    check("the legacy session destination is normalized to its slug",
      trCtx.ok && trCtx.ev.input.target?.model === "claude-haiku-5-5",
      JSON.stringify(trCtx.ev.input ?? trCtx.error));

    // 3) An old destinations.json with alias and slug is shown only once, with the canonical id.
    const { hooks: hooksCat } = await loadPlugin({
      settings: { ...BASE_SETTINGS, askDestination: true },
      destinations: {
        version: 1,
        external: [
          { providerInstanceId: "claudeAgent", model: "fable", label: "Claude Fable 5.2 (alias)" },
          { providerInstanceId: "claudeAgent", model: "claude-fable-5-2", label: "Claude Fable 5.2" },
        ],
      },
    });
    setModel(hooksCat, "s3", "refuseless", "deepseek-v4.1-flash-abliterated");
    const block = await runBefore(hooksCat, { sessionID: "s3", agent: "build", tool: "bash", input: {} });
    check("the legacy catalog is canonicalized and deduplicated in the question",
      !block.ok &&
        block.error.includes("external:claudeAgent/claude-fable-5-2") &&
        !block.error.includes("external:claudeAgent/fable") &&
        (block.error.match(/claudeAgent · Claude Fable 5\.2(?: \(alias\))?\s+-> id/g) ?? []).length === 1,
      block.error);

    // 4) Plugin and core expose the same normalization (plugin ↔ core equivalence).
    const core = await import(pathToFileURL(path.join(ROOT, "lib", "delegations-core.mjs")).href);
    check("normalizarReferenciaExterna matches in plugin and core",
      ["claudeAgent/opus", "external:claudeAgent/fable", "claudeAgent/claude-opus-5-5", "claudeAgent/inventado"].every(
        (ref) => mod.normalizeExternalReference(ref) === core.normalizeExternalReference(ref),
      ));
  } finally {
    if (prevT3 === undefined) delete process.env.ABLITERATED_OPTIMIZER_T3_DIR;
    else process.env.ABLITERATED_OPTIMIZER_T3_DIR = prevT3;
  }
}

// ---------------------------------------------------------------- B8. tool catalog (UI)
console.log("\n=== B8) tools-catalog.json: the plugin dumps its catalog for the UI ===");
{
  // Duplicated on purpose ("mcp__rea__grep" twice) to check the dedup.
  const { dir, mod } = await loadPlugin({
    tools: ["subagent", "bash", "mcp__rea__grep", "mcp__x__read", "mcp__rea__grep"],
  });
  const file = path.join(dir, "tools-catalog.json");
  check("setup() dumps tools-catalog.json", fs.existsSync(file), file);
  const cat = JSON.parse(fs.readFileSync(file, "utf8"));
  check(
    "the catalog carries version 1 and an ISO updated date",
    cat.version === 1 && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(cat.updatedAt),
    JSON.stringify({ version: cat.version, updatedAt: cat.updatedAt }),
  );
  const byName = Object.fromEntries(cat.tools.map((t) => [t.name, t]));
  check(
    "classifies the host's tools (origin host, short = name)",
    byName.bash && byName.bash.origin === "host" && byName.bash.short === "bash",
    JSON.stringify(byName.bash),
  );
  check(
    "classifies MCP tools with their server and short name",
    byName["mcp__rea__grep"] && byName["mcp__rea__grep"].origin === "mcp" &&
      byName["mcp__rea__grep"].mcp === "rea" && byName["mcp__rea__grep"].short === "grep",
    JSON.stringify(byName["mcp__rea__grep"]),
  );
  check(
    "ALWAYS includes the internal tools as plugin origin",
    byName.propose_plan && byName.propose_plan.origin === "plugin" &&
      byName.mark_task && byName.mark_task.origin === "plugin",
    JSON.stringify([byName.propose_plan, byName.mark_task]),
  );
  check(
    "does not duplicate entries (dedup by name)",
    new Set(cat.tools.map((t) => t.name)).size === cat.tools.length,
    JSON.stringify(cat.tools.map((t) => t.name)),
  );
  check(
    "comes sorted by short name",
    cat.tools.every((t, i) => i === 0 || cat.tools[i - 1].short.localeCompare(t.short) <= 0),
    JSON.stringify(cat.tools.map((t) => t.short)),
  );

  // The core reads exactly what the plugin wrote (plugin ↔ core equivalence).
  const core = await import(pathToFileURL(path.join(ROOT, "lib", "delegations-core.mjs")).href);
  const readValue = core.toolsCatalog(dir);
  check(
    "the core's catalogoTools() reads the file the plugin wrote",
    readValue.ok === true && readValue.exists === true && readValue.tools.length === cat.tools.length,
    JSON.stringify(readValue).slice(0, 300),
  );
  check(
    "the short names match plugin ↔ core",
    cat.tools.every((t) => (readValue.tools.find((x) => x.name === t.name) ?? {}).short === t.short),
  );

  // shortName: the same function in the plugin and the core, over a whole corpus.
  const corpus = ["read", "mcp__rea__read", "MCP__X__BASH", "srv:read", "bash", "a__b__c__d", "tool:with:colon", "", "Task"];
  check(
    "nombreCorto matches plugin ↔ core across the whole corpus",
    corpus.every((t) => mod.shortName(t) === core.shortName(t)),
    JSON.stringify(corpus.map((t) => [t, mod.shortName(t), core.shortName(t)])),
  );
  check(
    "nombreCorto strips the MCP namespace in both",
    mod.shortName("mcp__rea__grep") === "grep" && core.shortName("mcp__rea__grep") === "grep",
  );

  // isDelegateTaskTool and localFallbackAgent: the same functions in plugin and core.
  const corpusDelegate = [
    "delegate_task",
    "DELEGATE_TASK",
    "mcp__t3-code-abc__delegate_task",
    "srv:delegate_task",
    "t3-code-980642d5d620c9d7_delegate_task",
    "delegate_task_x",
    "xdelegate_task",
    "bash",
    "",
  ];
  check(
    "isDelegateTaskTool matches plugin ↔ core across the whole corpus",
    corpusDelegate.every((t) => mod.isDelegateTaskTool(t) === core.isDelegateTaskTool(t)),
    JSON.stringify(corpusDelegate.map((t) => [t, mod.isDelegateTaskTool(t), core.isDelegateTaskTool(t)])),
  );
  const corpusFallback = ["", "executor", "executor-qwen4", "agent:executor-qwen4", "external:claudeAgent/", "model:refuseless/x", "agent:"];
  check(
    "localFallbackAgent matches plugin ↔ core across the whole corpus",
    corpusFallback.every((f) => mod.localFallbackAgent(f, "reserva") === core.localFallbackAgent(f, "reserva")),
    JSON.stringify(corpusFallback.map((f) => [f, mod.localFallbackAgent(f, "reserva"), core.localFallbackAgent(f, "reserva")])),
  );

  // No file: existe:false + warning (the UI falls back to manual mode without breaking anything).
  const noFile = core.toolsCatalog(tmpDir("plugin-sin-catalogo"));
  check(
    "without a file, catalogoTools returns existe:false with a warning",
    noFile.ok === true && noFile.exists === false && noFile.tools.length === 0 &&
      typeof noFile.notice === "string" && noFile.notice.length > 0,
    JSON.stringify(noFile),
  );

  // Tolerance: a broken api.tool.list() does NOT break the setup or the session.
  const broken = await loadPlugin({ settings: BASE_SETTINGS, toolListThrows: true });
  check("if api.tool.list() fails, setup() doesn't break and doesn't write a catalog", !fs.existsSync(path.join(broken.dir, "tools-catalog.json")));
  setModel(broken.hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
  const still = await runBefore(broken.hooks, { sessionID: "s1", agent: "build", tool: "todowrite", input: {} });
  check("delegations keep working without a catalog", still.ok, still.error ?? "");

  // Throttled refresh from execute.before (checked in the source: we can't wait 5 min).
  const source = fs.readFileSync(PLUGIN, "utf8");
  check(
    "execute.before refreshes the catalog with a 5-minute throttle",
    /CATALOG_REFRESH_MS\s*=\s*5\s*\*\s*60\s*\*\s*1000/.test(source) &&
      /api\.tool\.hook\("execute\.before"[\s\S]{0,400}dumpToolsCatalog\(api\)/.test(source),
  );
  check(
    "the refresh is not awaited (it doesn't lengthen the tool's call)",
    /if \(Date\.now\(\) - lastCatalogRefresh >= CATALOG_REFRESH_MS\) dumpToolsCatalog\(api\);/.test(source),
  );
}

// ---------------------------------------------------------------- B32. management from chat (T3 integration)
console.log("\n=== B32) open_ui, list_rules, list_destinations, get_plan, set_rule_enabled, set_destination ===");
{
  const NEW_TOOLS = ["open_ui", "list_rules", "list_destinations", "get_plan", "set_rule_enabled", "set_destination"];
  const TOKEN_B32 = "abcdef0123456789abcdef0123456789"; // 32 valid hex
  const { dir, hooks, tools: registeredTools } = await loadPlugin({
    settings: BASE_SETTINGS,
    rules: {
      version: 1,
      rules: [
        { id: "r-uno", model: "refuseless/deepseek-v4.1-flash-abliterated", type: "agent", destination: "executor-deepseek" },
        { id: "r-dos", model: "refuseless/qwen4-35b-abliterated", type: "external", destination: "claudeAgent/claude-opus-5-5", enabled: false },
      ],
    },
    destinations: {
      version: 1,
      local: [{ agent: "executor-qwen4", model: "refuseless/qwen4-35b" }],
      external: [{ providerInstanceId: "claudeAgent", model: "claude-opus-5-5", label: "Claude Opus 5.5" }],
    },
    tools: TOOLS_MCP,
  });

  // 0) All 6 are registered and the orchestrator is NOT blocked when calling them (they are INTERNAL_ALLOWED).
  check("the plugin registers the 6 management tools", NEW_TOOLS.every((t) => !!registeredTools[t]), NEW_TOOLS.filter((t) => !registeredTools[t]).join(", "));
  setModel(hooks, "s-gestion", "refuseless", "deepseek-v4.1-flash-abliterated");
  for (const t of NEW_TOOLS) {
    const r = await runBefore(hooks, { sessionID: "s-gestion", agent: "build", tool: t, input: {} });
    check(`with an abliterated model, ${t} is not blocked`, r.ok, r.error);
  }
  const bashG = await runBefore(hooks, { sessionID: "s-gestion", agent: "build", tool: "bash", input: {} });
  check("bash is still blocked (control)", !bashG.ok, bashG.error);

  // 1) list_rules: lists with id, type, destination and state; counts active ones.
  const vr = await registeredTools.list_rules.execute({}, { sessionID: "s-gestion" });
  check(
    "list_rules lists the rules with their state",
    /r-uno/.test(vr.content) && /r-dos/.test(vr.content) && /DISABLED/.test(vr.content),
    vr.content,
  );
  check("list_rules counts the active ones", /1 active of 2/.test(vr.content), vr.content);

  // 2) list_destinations: internal ids of local and external ones.
  const vd = await registeredTools.list_destinations.execute({}, { sessionID: "s-gestion" });
  check("list_destinations lists the local destination with its id", /agent:executor-qwen4/.test(vd.content), vd.content);
  check("list_destinations lists the external destination with its id", /external:claudeAgent\/claude-opus-5-5/.test(vd.content), vd.content);

  // 3) get_plan: without a plan -> points to propose_plan; with a plan -> lists tasks and state.
  const vp0 = await registeredTools.get_plan.execute({}, { sessionID: "s-gestion" });
  check("get_plan without a plan points to propose_plan", /has no task plan/.test(vp0.content) && /propose_plan/.test(vp0.content), vp0.content);
  await registeredTools.propose_plan.execute(
    { summary: "Prueba B32", tasks: [{ title: "Tarea alfa", prompt: "Haz alfa." }] },
    { sessionID: "s-gestion" },
  );
  const vp1 = await registeredTools.get_plan.execute({}, { sessionID: "s-gestion" });
  check("get_plan lists the task and its state (draft)", /draft/.test(vp1.content) && /Tarea alfa/.test(vp1.content) && /\[t1\]/.test(vp1.content), vp1.content);

  // 4) set_rule_enabled: toggles r-dos (false -> true), writes to disk with backup and hot-reloads.
  const ar1 = await registeredTools.set_rule_enabled.execute({ id: "r-dos" }, { sessionID: "s-gestion" });
  check("set_rule_enabled toggles a disabled rule", /ENABLED/.test(ar1.content), ar1.content);
  const rulesDoc = JSON.parse(fs.readFileSync(path.join(dir, "delegations.json"), "utf8"));
  const rTwo = rulesDoc.rules.find((r) => r.id === "r-dos");
  check("set_rule_enabled writes enabled:true to disk", !!rTwo && rTwo.enabled === true, JSON.stringify(rTwo));
  check("set_rule_enabled leaves a .bak-* copy", fs.readdirSync(dir).some((f) => f.startsWith("delegations.json.bak-")));
  const ar2 = await registeredTools.set_rule_enabled.execute({ id: "r-dos", enabled: true }, { sessionID: "s-gestion" });
  check("set_rule_enabled makes no changes if it is already in that state", /already enabled/.test(ar2.content), ar2.content);
  const ar2b = await registeredTools.set_rule_enabled.execute({ id: "r-dos", habilitar: true }, { sessionID: "s-gestion" });
  check("set_rule_enabled still accepts the old Spanish argument (habilitar)", /already enabled/.test(ar2b.content), ar2b.content);
  const ar3 = await registeredTools.set_rule_enabled.execute({ id: "r-inexistente" }, { sessionID: "s-gestion" });
  check("set_rule_enabled with an unknown id lists the available ids", /there is no rule with id/.test(ar3.content) && /r-uno/.test(ar3.content), ar3.content);
  const vr2 = await registeredTools.list_rules.execute({}, { sessionID: "s-gestion" });
  check("the change shows up hot-reloaded (without restarting)", /2 active of 2/.test(vr2.content) && !/DISABLED/.test(vr2.content), vr2.content);

  // 5) open_ui: reads delegations-ui.json and returns the URL with token; without a launcher it doesn't wait.
  fs.writeFileSync(path.join(dir, "delegations-ui.json"), JSON.stringify({ port: 7899, token: TOKEN_B32 }), "utf8");
  const t0 = Date.now();
  const au = await registeredTools.open_ui.execute({}, { sessionID: "s-gestion" });
  const expectedUrl = `http://127.0.0.1:7899/?t=${TOKEN_B32}`;
  check("open_ui returns the URL with token", au.content.includes(expectedUrl), au.content);
  check("open_ui instructs to call preview_open (T3's Browser panel)", /preview_open/.test(au.content), au.content);
  check("open_ui doesn't keep waiting for a UI that doesn't start (no launcher)", Date.now() - t0 < 4000, `${Date.now() - t0} ms`);

  // 6) The tools catalog marks the 6 new ones as plugin origin.
  const catB32 = JSON.parse(fs.readFileSync(path.join(dir, "tools-catalog.json"), "utf8"));
  const byNameB32 = Object.fromEntries(catB32.tools.map((t) => [t.name, t]));
  check(
    "tools-catalog.json marks the 6 new ones as plugin origin",
    NEW_TOOLS.every((t) => byNameB32[t]?.origin === "plugin"),
    JSON.stringify(NEW_TOOLS.map((t) => byNameB32[t])),
  );

  // 7) With a draft plan, the management tools still pass (configuring is not "work").
  const vrd = await runBefore(hooks, { sessionID: "s-gestion", agent: "build", tool: "list_rules", input: {} });
  check("with a draft plan, list_rules is not blocked", vrd.ok, vrd.error);

  // 8) set_destination (another session, no plan, same instance): writes, validates and applies hot.
  setModel(hooks, "s-delega", "refuseless", "deepseek-v4.1-flash-abliterated");
  const fd1 = await registeredTools.set_destination.execute({ destination: "external:claudeAgent/claude-opus-5-5" }, { sessionID: "s-delega" });
  check("set_destination confirms the destination", /claude-opus-5-5/.test(fd1.content), fd1.content);
  const ctxDoc = JSON.parse(fs.readFileSync(path.join(dir, "session-context.json"), "utf8"));
  check(
    "set_destination writes session-context.json",
    ctxDoc.sessions["s-delega"]?.destination === "external:claudeAgent/claude-opus-5-5",
    JSON.stringify(ctxDoc.sessions["s-delega"]),
  );
  const fd2 = await registeredTools.set_destination.execute({ destination: "cualquiera" }, { sessionID: "s-delega" });
  check("set_destination rejects an invalid destination", /invalid destination/.test(fd2.content), fd2.content);
  // It applies hot: the next delegation of that session goes to the fixed destination.
  const del = await runBefore(hooks, { sessionID: "s-delega", agent: "build", tool: "subagent", input: { prompt: "Trabajo de prueba" } });
  check(
    "with a fixed destination, subagent becomes delegate_task",
    del.ok && del.ev.tool === "mcp__t3-code-abc__delegate_task" && del.ev.input?.target?.providerInstanceId === "claudeAgent",
    JSON.stringify(del.ev?.input ?? del.error),
  );
  const fd3 = await registeredTools.set_destination.execute({ destination: "auto" }, { sessionID: "s-delega" });
  check("set_destination accepts «auto» (back to the rules)", /auto/.test(fd3.content), fd3.content);
  const ctxDoc2 = JSON.parse(fs.readFileSync(path.join(dir, "session-context.json"), "utf8"));
  check("«auto» is persisted in session-context.json", ctxDoc2.sessions["s-delega"]?.destination === "auto", JSON.stringify(ctxDoc2.sessions["s-delega"]));
}

// ---------------------------------------------------------------- B33. list_capabilities
console.log("\n=== B33) list_capabilities: model capabilities from the chat ===");
{
  // Synthetic map: one entry fetched by the API (snake_case price) and another inferred from the
  // catalog (camelCase price + cache), to check both formats and the `inferred` mark.
  const CAPS = {
    version: 1,
    updatedAt: "2026-12-14T00:00:00.000Z",
    sources: { api: 1, catalog: 1, manifest: 0, fallback: 2 },
    models: {
      "refuseless/qwen4-35b-abliterated": {
        id: "refuseless/qwen4-35b-abliterated",
        provider: "refuseless",
        model: "qwen4-35b-abliterated",
        vision: true,
        reasoning: true,
        tools: true,
        efforts: ["low", "high"],
        pricing: { currency: "USD", input_per_m: 0.5, output_per_m: 1.5 },
        source: "api",
        inferred: false,
      },
      "refuseless/glm-5.3-abliterated": {
        id: "refuseless/glm-5.3-abliterated",
        provider: "refuseless",
        model: "glm-5.3-abliterated",
        vision: false,
        reasoning: true,
        tools: true,
        efforts: ["low"],
        pricing: { currency: "USD", inputPerM: 0.9, cachedInputPerM: 0.1, outputPerM: 1.8 },
        source: "catalogo",
        inferred: true,
      },
    },
  };
  const { dir, hooks, tools: registeredTools } = await loadPlugin({ settings: BASE_SETTINGS });
  const capsPath = path.join(dir, "capabilities.json");
  fs.writeFileSync(capsPath, JSON.stringify(CAPS, null, 2), "utf8");

  // 0) It is registered and the orchestrator is NOT blocked when calling it (it is INTERNAL_ALLOWED).
  check("the plugin registers list_capabilities", !!registeredTools.list_capabilities);
  setModel(hooks, "s-cap", "refuseless", "deepseek-v4.1-flash-abliterated");
  const vcBlock = await runBefore(hooks, { sessionID: "s-cap", agent: "build", tool: "list_capabilities", input: {} });
  check("with an abliterated model, list_capabilities is not blocked", vcBlock.ok, vcBlock.error);

  // 1) Lists model → vision/reasoning/tools/price with source and inferred.
  const vc = await registeredTools.list_capabilities.execute({}, { sessionID: "s-cap" });
  check(
    "list_capabilities lists both models",
    vc.content.includes("refuseless/qwen4-35b-abliterated") && vc.content.includes("refuseless/glm-5.3-abliterated"),
    vc.content,
  );
  check(
    "list_capabilities renders vision/reasoning (with efforts)/tools",
    vc.content.includes("refuseless/qwen4-35b-abliterated · vision: yes · reasoning: yes (low/high) · tools: yes") &&
      vc.content.includes("refuseless/glm-5.3-abliterated · vision: no"),
    vc.content,
  );
  check(
    "list_capabilities formats the API price (input_per_m)",
    vc.content.includes("input 0.5/USD per M") && vc.content.includes("output 1.5/USD per M"),
    vc.content,
  );
  check(
    "list_capabilities formats the catalog price (inputPerM + cache)",
    vc.content.includes("input 0.9/USD per M") && vc.content.includes("cache 0.1/USD per M"),
    vc.content,
  );
  check(
    "list_capabilities marks source and inferred (old «catalogo» source read as «catalog»)",
    vc.content.includes("source: api · inferred: no") && vc.content.includes("source: catalog · inferred: yes"),
    vc.content,
  );
  check(
    "list_capabilities includes stamp, count and refresh routes",
    vc.content.includes("Model capabilities (2") &&
      vc.content.includes("updated: 2026-12-14T00:00:00.000Z") &&
      /refresh-models\.mjs/.test(vc.content),
    vc.content,
  );

  // 2) tools-catalog.json marks it as plugin origin (like the other internal ones).
  const catB33 = JSON.parse(fs.readFileSync(path.join(dir, "tools-catalog.json"), "utf8"));
  const byNameB33 = Object.fromEntries(catB33.tools.map((t) => [t.name, t]));
  check(
    "tools-catalog.json marks list_capabilities as plugin origin",
    byNameB33.list_capabilities?.origin === "plugin",
    JSON.stringify(byNameB33.list_capabilities),
  );

  // 3) Corrupt JSON: reports it, does NOT overwrite or use it.
  const rawBroken = "{ esto no es json";
  fs.writeFileSync(capsPath, rawBroken, "utf8");
  const vcBroken = await registeredTools.list_capabilities.execute({}, { sessionID: "s-cap" });
  check("list_capabilities with corrupt JSON warns and doesn't overwrite it", /is corrupt/.test(vcBroken.content), vcBroken.content);
  check("list_capabilities leaves the corrupt JSON intact", fs.readFileSync(capsPath, "utf8") === rawBroken);

  // 4) Missing file: rebuilt offline-first (fallback always available) and lists.
  fs.rmSync(capsPath);
  const t3Empty = tmpDir("cap-t3-vacio");
  const t3Before = process.env.ABLITERATED_OPTIMIZER_T3_DIR;
  process.env.ABLITERATED_OPTIMIZER_T3_DIR = t3Empty; // without a real manifest: the map comes from catalog+fallback
  try {
    const vcMissing = await registeredTools.list_capabilities.execute({}, { sessionID: "s-cap" });
    check("list_capabilities without a file rebuilds it offline", fs.existsSync(capsPath), capsPath);
    check(
      "list_capabilities without a file lists the fallback models",
      /Model capabilities \(/.test(vcMissing.content) && vcMissing.content.includes("refuseless/qwen4-35b-abliterated"),
      vcMissing.content.slice(0, 300),
    );
    // The footer counts the entries of each layer: the package fallback always contributes 11
    // (regardless of what the machine's real catalog resolves on top).
    check("list_capabilities without a file counts the package fallback (13)", /fallback 13/.test(vcMissing.content), vcMissing.content.slice(-300));
  } finally {
    if (t3Before === undefined) delete process.env.ABLITERATED_OPTIMIZER_T3_DIR;
    else process.env.ABLITERATED_OPTIMIZER_T3_DIR = t3Before;
  }
}

// ---------------------------------------------------------------- lifecycle with T3
console.log("\n=== plugin: lifecycle with T3 Code (cleanup + reverse watcher) ===");
{
  const { dir, cleanup: cleanup } = await loadPlugin({ settings: { ...BASE_SETTINGS } });
  check("setup() returns a cleanup function (graceful shutdown)", typeof cleanup === "function");
  const parentFile = path.join(dir, "delegations-ui-parent.json");
  let recordedPid = null;
  try {
    recordedPid = JSON.parse(fs.readFileSync(parentFile, "utf8")).pid;
  } catch {}
  check(
    "setup() records the server's pid in delegations-ui-parent.json",
    recordedPid === process.pid,
    `${recordedPid} vs ${process.pid}`,
  );
  let cleanOk = true;
  try {
    cleanup(); // no UI running in the temp folder: it must not launch
  } catch (e) {
    cleanOk = false;
    console.log(`        -> ${String(e)}`);
  }
  check("cleanup doesn't throw when no UI is running", cleanOk);
}
{
  const { dir } = await loadPlugin({ settings: { ...BASE_SETTINGS, stopWithT3: false } });
  check(
    "with stopWithT3:false the pid is not recorded (the UI survives the server)",
    !fs.existsSync(path.join(dir, "delegations-ui-parent.json")),
  );
}

// ---------------------------------------------------------------- B30. reconciled indexes
console.log("\n=== B30) get_plan reconciles index and manifest per file (like lib/plans.mjs) ===");
{
  const ses = "ses_recon01";
  const { dir, tools: registeredTools } = await loadPlugin({ settings: BASE_SETTINGS });
  const folder = path.join(dir, "plans", "recon01");
  fs.mkdirSync(folder, { recursive: true });
  // Stale manifest: points to the old .md (which also exists).
  fs.writeFileSync(
    path.join(folder, "t01-viejo.md"),
    "---\nid: t1\ntitulo: Vieja\nestado: pendiente\ndestination: auto\n---\n\nviejo\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(folder, "t01-nuevo.md"),
    "---\nid: t1\ntitulo: Nueva\nestado: hecha\ndestination: agent:executor\n---\n\nnuevo\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(folder, "plan.json"),
    JSON.stringify(
      {
        version: 1,
        session: ses,
        summary: "r",
        status: "draft",
        tasks: [
          {
            id: "t1",
            title: "Vieja",
            file: "plans/recon01/t01-viejo.md",
            order: 1,
            status: "pending",
            destination: "auto",
          },
        ],
      },
      null,
      2,
    ),
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "session-context.json"),
    JSON.stringify(
      {
        version: 1,
        sessions: {
          [ses]: {
            planStatus: "finished",
            plan: [
              {
                id: "t1",
                title: "Nueva",
                file: "plans/recon01/t01-nuevo.md",
                order: 1,
                status: "done",
                destination: "agent:executor",
              },
            ],
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  const seen = await registeredTools.get_plan.execute({}, { sessionID: ses });
  check("the plan's state comes from the index", /finished/.test(seen.content), seen.content);
  check("the task uses the .md the index points to", /Nueva/.test(seen.content) && !/Vieja/.test(seen.content), seen.content);
  check("and its state/destination too", /— done/.test(seen.content) && /agent:executor/.test(seen.content), seen.content);
}

// ---------------------------------------------------------------- B33. abandoned running task
console.log("\n=== B33) abandoned running task: the watcher retries or marks error (plan doesn't freeze) ===");
{
  const old = (ms) => new Date(Date.now() - ms).toISOString();
  const touchMd = (dir, ses, id, fields) => {
    const folder = path.join(dir, "plans", ses.replace(/^ses_/, "").slice(0, 24));
    const targetFile = fs.readdirSync(folder).filter((f) => f.startsWith(`t${String(id).replace(/^t/, "").padStart(2, "0")}-`) && f.endsWith(".md"))[0];
    const filePath = path.join(folder, targetFile);
    let md = fs.readFileSync(filePath, "utf8");
    for (const [k, v] of Object.entries(fields)) {
      if (new RegExp(`^${k}:`, "m").test(md)) md = md.replace(new RegExp(`^${k}:.*$`, "m"), `${k}: ${v}`);
      else md = md.replace(/\n---\n/, `\n${k}: ${v}\n---\n`);
    }
    fs.writeFileSync(filePath, md, "utf8");
  };

  // 1) Parallel: t2 stays running and its runningSince is old -> retry (re-prompt) and
  //    the plan keeps advancing; it doesn't stay frozen.
  const sesP = "ses_abandonopar01";
  const pair = await loadPlugin({ settings: BASE_SETTINGS });
  setModel(pair.hooks, sesP, "refuseless", "deepseek-v4.1-flash-abliterated");
  await pair.tools.propose_plan.execute(
    {
      summary: "Dos tareas",
      tasks: [
        { title: "Alfa", prompt: "Edita src/alfa.ts.", destination: "auto" },
        { title: "Beta", prompt: "Edita src/beta.ts.", destination: "auto" },
      ],
    },
    { sessionID: sesP },
  );
  const idxP = path.join(pair.dir, "session-context.json");
  const docP = JSON.parse(fs.readFileSync(idxP, "utf8"));
  docP.sessions[sesP].planStatus = "confirmed";
  fs.writeFileSync(idxP, JSON.stringify(docP, null, 2), "utf8");

  const v1 = await pair.mod.watchPlanNow(pair.api);
  check("starts both tasks in parallel", v1.launched === 2 && (pair.api.created ?? []).length === 2, JSON.stringify(v1));
  // t1 done; t2 is still running with a stamp from 20 min ago (the child didn't respond/mark).
  await pair.tools.mark_task.execute({ id: "t1", status: "done", sessionID: sesP }, { sessionID: "ses_hijo_1" });
  touchMd(pair.dir, sesP, "t2", { runningSince: old(20 * 60 * 1000) });
  const idxBefore = JSON.parse(fs.readFileSync(idxP, "utf8"));
  check("t2 is still running before the watcher", idxBefore.sessions[sesP].plan.find((t) => t.id === "t2")?.status === "running", JSON.stringify(idxBefore.sessions[sesP].plan));

  const v2 = await pair.mod.watchPlanNow(pair.api);
  const idxAfter = JSON.parse(fs.readFileSync(idxP, "utf8"));
  check(
    "the watcher detects t2 as abandoned and relaunches it (re-prompt) in the same cycle",
    v2.launched === 1 && (pair.api.created ?? []).length === 3 && (pair.api.prompts ?? []).length === 3,
    JSON.stringify({ v2, created: pair.api.created?.length, prompts: pair.api.prompts?.length }),
  );
  check(
    "t2 stays running with retries=1 and a fresh stamp",
    idxAfter.sessions[sesP].plan.find((t) => t.id === "t2")?.status === "running" &&
      idxAfter.sessions[sesP].plan.find((t) => t.id === "t2")?.retries === 1 &&
      Date.now() - Date.parse(idxAfter.sessions[sesP].plan.find((t) => t.id === "t2")?.runningSince) < 60000,
    JSON.stringify(idxAfter.sessions[sesP].plan),
  );
  check("the retry reason is left in planError", /reintento 1/i.test(String(idxAfter.sessions[sesP].planError)), String(idxAfter.sessions[sesP].planError));
  check("the plan stays running (neither finished nor frozen)", idxAfter.sessions[sesP].planStatus === "running", idxAfter.sessions[sesP].planStatus);

  // 2) Sequential: t1 with retries exhausted -> goes to error and the plan continues with t2.
  const sesS = "ses_abandonosec01";
  const sec = await loadPlugin({ settings: { ...BASE_SETTINGS, parallelPlan: false, planIdleMs: 600000, planMaxRetries: 2 } });
  setModel(sec.hooks, sesS, "refuseless", "deepseek-v4.1-flash-abliterated");
  await sec.tools.propose_plan.execute(
    {
      summary: "Serie",
      tasks: [
        { title: "Instalar", prompt: "Instala dependencias.", destination: "auto" },
        { title: "Verificar", prompt: "Verifica la instalación.", destination: "auto" },
      ],
    },
    { sessionID: sesS },
  );
  const idxS = path.join(sec.dir, "session-context.json");
  const docS = JSON.parse(fs.readFileSync(idxS, "utf8"));
  docS.sessions[sesS].planStatus = "confirmed";
  fs.writeFileSync(idxS, JSON.stringify(docS, null, 2), "utf8");

  const s1 = await sec.mod.watchPlanNow(sec.api);
  check("sequential: starts t1", s1.launched === 1 && sec.api.prompts?.length === 1, JSON.stringify(s1));
  touchMd(sec.dir, sesS, "t1", { runningSince: old(30 * 60 * 1000), retries: 2 });

  const s2 = await sec.mod.watchPlanNow(sec.api);
  const idxS2 = JSON.parse(fs.readFileSync(idxS, "utf8"));
  check(
    "sequential: t1 goes to error when retries run out",
    idxS2.sessions[sesS].plan.find((t) => t.id === "t1")?.status === "error",
    JSON.stringify(idxS2.sessions[sesS].plan),
  );
  check("and the error is explained in planError", /error/i.test(String(idxS2.sessions[sesS].planError)) && /t1/.test(String(idxS2.sessions[sesS].planError)), String(idxS2.sessions[sesS].planError));
  check("the watcher doesn't stall: it launches t2 in the same cycle", s2.launched === 1 && sec.api.prompts?.length === 2 && /Verifica la instalación/.test(sec.api.prompts[1].text), JSON.stringify({ s2, prompts: sec.api.prompts?.length }));
  check(
    "t2 stays running and the plan keeps running",
    idxS2.sessions[sesS].plan.find((t) => t.id === "t2")?.status === "running" && idxS2.sessions[sesS].planStatus === "running",
    JSON.stringify(idxS2.sessions[sesS]),
  );
  check("s2 reports the error in res.errores", (s2.errors ?? []).some((e) => e.task === "t1"), JSON.stringify(s2.errors));

  // 3) Sequential with retries available: t1 goes back to pending and is re-prompted.
  const sesR = "ses_abandonoret01";
  const ret = await loadPlugin({ settings: { ...BASE_SETTINGS, parallelPlan: false, planMaxRetries: 2 } });
  setModel(ret.hooks, sesR, "refuseless", "deepseek-v4.1-flash-abliterated");
  await ret.tools.propose_plan.execute(
    { tasks: [{ title: "Instalar", prompt: "Instala dependencias.", destination: "auto" }] },
    { sessionID: sesR },
  );
  const idxR = path.join(ret.dir, "session-context.json");
  const docR = JSON.parse(fs.readFileSync(idxR, "utf8"));
  docR.sessions[sesR].planStatus = "confirmed";
  fs.writeFileSync(idxR, JSON.stringify(docR, null, 2), "utf8");
  await ret.mod.watchPlanNow(ret.api);
  touchMd(ret.dir, sesR, "t1", { runningSince: old(20 * 60 * 1000) });
  const r2 = await ret.mod.watchPlanNow(ret.api);
  const idxR2 = JSON.parse(fs.readFileSync(idxR, "utf8"));
  check(
    "sequential: an abandoned task is re-prompted (same session, resume:true)",
    r2.launched === 1 && (ret.api.prompts ?? []).length === 2 && ret.api.prompts[1].sessionID === sesR && ret.api.prompts[1].resume === true,
    JSON.stringify({ r2, prompts: ret.api.prompts?.length }),
  );
  check(
    "and stays running with retries=1 and a new stamp",
    idxR2.sessions[sesR].plan[0].status === "running" && idxR2.sessions[sesR].plan[0].retries === 1,
    JSON.stringify(idxR2.sessions[sesR].plan),
  );

  // 4) Configurable setting: with a short planIdleMs, a freshly launched task is left alone
  //    and once that threshold has passed it is not.
  const sesC = "ses_abandonoaj01";
  const cfgC = await loadPlugin({ settings: { ...BASE_SETTINGS, parallelPlan: false, planIdleMs: 200 } });
  setModel(cfgC.hooks, sesC, "refuseless", "deepseek-v4.1-flash-abliterated");
  await cfgC.tools.propose_plan.execute(
    { tasks: [{ title: "Corta", prompt: "Haz algo corto.", destination: "auto" }] },
    { sessionID: sesC },
  );
  const idxC = path.join(cfgC.dir, "session-context.json");
  const docC = JSON.parse(fs.readFileSync(idxC, "utf8"));
  docC.sessions[sesC].planStatus = "confirmed";
  fs.writeFileSync(idxC, JSON.stringify(docC, null, 2), "utf8");
  await cfgC.mod.watchPlanNow(cfgC.api);
  const cImmediate = await cfgC.mod.watchPlanNow(cfgC.api);
  check("with a fresh stamp the watcher doesn't retry yet", cImmediate.launched === 0 && (cfgC.api.prompts ?? []).length === 1, JSON.stringify(cImmediate));
  await new Promise((r) => setTimeout(r, 260));
  const cLate = await cfgC.mod.watchPlanNow(cfgC.api);
  check("after planIdleMs it does retry", cLate.launched === 1 && (cfgC.api.prompts ?? []).length === 2, JSON.stringify(cLate));
}

console.log("\n=== B33b) abandonedTask and recovery: plugin and core equivalent ===");
{
  const { mod } = await loadPlugin({ settings: BASE_SETTINGS });
  const core = await import(pathToFileURL(path.join(ROOT, "lib", "plans.mjs")).href);
  const coreSettings = await import(pathToFileURL(path.join(ROOT, "lib", "delegations-core.mjs")).href);
  const now = Date.parse("2026-12-15T12:00:00.000Z");
  const cases = [
    [{ status: "running", runningSince: "2026-12-15T11:00:00.000Z", retries: 0 }, { timeoutMs: 600000, maxRetries: 2 }, "retry"],
    [{ status: "running", runningSince: "2026-12-15T11:59:00.000Z", retries: 0 }, { timeoutMs: 600000, maxRetries: 2 }, null],
    [{ status: "running", runningSince: "2026-12-15T11:00:00.000Z", retries: 2 }, { timeoutMs: 600000, maxRetries: 2 }, "error"],
    [{ status: "running", runningSince: "2026-12-15T11:00:00.000Z", retries: 1 }, { timeoutMs: 600000, maxRetries: 2 }, "retry"],
    [{ status: "running" }, { timeoutMs: 600000, maxRetries: 2 }, null],
    [{ status: "pending", runningSince: "2026-12-15T10:00:00.000Z" }, { timeoutMs: 600000, maxRetries: 2 }, null],
  ];
  for (const [taskItem, opts, expected] of cases) {
    const p = mod.abandonedTask(taskItem, now, opts);
    const c = core.abandonedTask(taskItem, now, opts);
    const actionP = p?.action ?? null;
    // The core may still answer the legacy Spanish action name: it is the same decision.
    const actionC = c?.action === "reintentar" ? "retry" : (c?.action ?? null);
    check(
      `abandonedTask ${JSON.stringify(taskItem)} → ${expected ?? "null"}`,
      actionP === expected && actionC === expected,
      `plugin=${actionP} core=${actionC}`,
    );
  }

  // Core: create plan, mark running with an old stamp, recover (retry and error).
  const dirCore = tmpDir("core-abandono");
  const ses = "ses_coreab01";
  const created = core.createPlan(dirCore, ses, {
    summary: "x",
    status: "confirmed",
    tasks: [
      { title: "Instalar", prompt: "Instala." },
      { title: "Revisar", prompt: "Revisa." },
    ],
  });
  check("core: confirmed plan created", created.ok && core.readPlan(dirCore, ses).tasks.every((t) => t.status === "pending"), JSON.stringify(created));
  const oldStamp = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  core.markTask(dirCore, ses, "t1", "running", { now: oldStamp });
  const plan1 = core.readPlan(dirCore, ses);
  const t1 = plan1.tasks.find((t) => t.id === "t1");
  check("core: running stores runningSince in .md/manifest/index", t1.runningSince === oldStamp, JSON.stringify(t1));
  const d1 = core.abandonedTask(t1, Date.now(), { timeoutMs: 600000, maxRetries: 2 });
  check("core: the old task is abandoned (retry)", d1?.action === "retry" || d1?.action === "reintentar", JSON.stringify(d1));
  const rec1 = core.recoverAbandonedTask(dirCore, ses, "t1", d1);
  const plan2 = core.readPlan(dirCore, ses);
  check(
    "core: recover retries -> pending, retries=1, planError",
    rec1.ok &&
      plan2.tasks.find((t) => t.id === "t1")?.status === "pending" &&
      plan2.tasks.find((t) => t.id === "t1")?.retries === 1 &&
      /reintento 1/i.test(plan2.planError),
    JSON.stringify({ rec1, plan2 }),
  );
  const docCore = JSON.parse(fs.readFileSync(core.contextPath(dirCore), "utf8"));
  check(
    "core: the index reflects pending/retries/planError",
    docCore.sessions[ses].plan.find((t) => t.id === "t1")?.status === "pending" &&
      docCore.sessions[ses].plan.find((t) => t.id === "t1")?.retries === 1 &&
      /reintento 1/i.test(String(docCore.sessions[ses].planError)),
    JSON.stringify(docCore.sessions[ses]),
  );
  core.markTask(dirCore, ses, "t1", "running", { now: oldStamp });
  const t1b = core.readPlan(dirCore, ses).tasks.find((t) => t.id === "t1");
  const d2 = core.abandonedTask({ ...t1b, retries: 2 }, Date.now(), { timeoutMs: 600000, maxRetries: 2 });
  const rec2 = core.recoverAbandonedTask(dirCore, ses, "t1", d2);
  const plan3 = core.readPlan(dirCore, ses);
  check(
    "core: retries exhausted -> error + planError, plan keeps running",
    rec2.ok &&
      plan3.tasks.find((t) => t.id === "t1")?.status === "error" &&
      plan3.status === "running" &&
      /error/i.test(plan3.planError),
    JSON.stringify({ rec2, plan3 }),
  );
  core.markTask(dirCore, ses, "t2", "done");
  const plan4 = core.readPlan(dirCore, ses);
  check("core: with a task in error the plan is not considered finished", plan4.status === "running", plan4.status);

  // Core settings: defaults and validation.
  check("core: planIdleMs defaults to 600000", coreSettings.DEFAULT_SETTINGS.planIdleMs === 600000, String(coreSettings.DEFAULT_SETTINGS.planIdleMs));
  check("core: planMaxRetries defaults to 2", coreSettings.DEFAULT_SETTINGS.planMaxRetries === 2, String(coreSettings.DEFAULT_SETTINGS.planMaxRetries));
  check(
    "core: revisarAjustes rejects invalid values",
    coreSettings.reviewSettings({ planIdleMs: -1 }).some((p) => p.includes("planIdleMs")) &&
      coreSettings.reviewSettings({ planMaxRetries: 1.5 }).some((p) => p.includes("planMaxRetries")),
    JSON.stringify(coreSettings.reviewSettings({ planIdleMs: -1, planMaxRetries: 1.5 })),
  );
  const dirCfg = tmpDir("core-aj-abandono");
  coreSettings.saveSettings(dirCfg, { planIdleMs: 1234, planMaxRetries: 3 });
  const readList = coreSettings.loadSettings(dirCfg).settings;
  check(
    "core: saving/loading keeps planIdleMs and planMaxRetries",
    readList.planIdleMs === 1234 && readList.planMaxRetries === 3,
    JSON.stringify({ a: readList.planIdleMs, r: readList.planMaxRetries }),
  );
  fs.writeFileSync(path.join(dirCfg, "abliterated-optimizer.json"), JSON.stringify({ planIdleMs: "malo" }), "utf8");
  check("core: invalid value in file falls back to the default", coreSettings.loadSettings(dirCfg).settings.planIdleMs === 600000);
}

// ---------------------------------------------------------------- B34. failure audit
console.log("\n=== B34) audit: content caches, watcher (backoff and failures), index, ids and cleanup ===");
{
  /** Sets an mtime of whole seconds (stable across writes) and returns it. */
  const setMtime = (file, seconds) => {
    const t = new Date(seconds * 1000);
    fs.utimesSync(file, t, t);
    return fs.statSync(file).mtimeMs;
  };
  const base = Math.floor(Date.now() / 1000) - 5000;

  // 1) Rules: two writes with the SAME mtimeMs (Windows resolution ~1 ms) are told apart
  //    by content (before, the mtime cache returned the old rule).
  {
    const rule = (id, destination) => ({
      version: 1,
      rules: [{ id, model: "refuseless/deepseek-v4.1-flash-abliterated", type: "agent", destination }],
    });
    const c = await loadPlugin({ settings: BASE_SETTINGS, rules: rule("r-a", "executor-deepseek") });
    setModel(c.hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
    const f = path.join(c.dir, "delegations.json");
    const m = setMtime(f, base);
    const r1 = await runBefore(c.hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "x", prompt: "p" } });
    check("rules: the first version is applied", r1.ok && r1.ev.input.agent === "executor-deepseek", JSON.stringify(r1.ev?.input));
    fs.writeFileSync(f, JSON.stringify(rule("r-b", "executor-qwen4"), null, 2));
    setMtime(f, base);
    check("same mtimeMs forced", fs.statSync(f).mtimeMs === m, `${fs.statSync(f).mtimeMs} vs ${m}`);
    const r2 = await runBefore(c.hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "x", prompt: "p" } });
    check("rules: re-read by content even though the mtime doesn't change", r2.ok && r2.ev.input.agent === "executor-qwen4", JSON.stringify(r2.ev?.input));
  }

  // 2) Context: the session's fixed destination is also re-read by content.
  {
    const ctx = (destination) => ({ version: 1, sessions: { s2: { destination, plan: [] } } });
    const c = await loadPlugin({ settings: BASE_SETTINGS, context: ctx("agent:executor-qwen4") });
    setModel(c.hooks, "s2", "refuseless", "deepseek-v4.1-flash-abliterated");
    const f = path.join(c.dir, "session-context.json");
    setMtime(f, base);
    const r1 = await runBefore(c.hooks, { sessionID: "s2", agent: "build", tool: "subagent", input: { agent: "x", prompt: "p" } });
    check("context: the fixed destination rules (1st version)", r1.ok && r1.ev.input.agent === "executor-qwen4", JSON.stringify(r1.ev?.input));
    fs.writeFileSync(f, JSON.stringify(ctx("agent:executor-deepseek"), null, 2));
    setMtime(f, base);
    const r2 = await runBefore(c.hooks, { sessionID: "s2", agent: "build", tool: "subagent", input: { agent: "x", prompt: "p" } });
    check("context: re-read by content even though the mtime doesn't change", r2.ok && r2.ev.input.agent === "executor-deepseek", JSON.stringify(r2.ev?.input));
  }

  // 3) Destinations: list_destinations reflects the new write with the same mtime.
  {
    const d = (agent) => ({ version: 1, local: [{ agent, model: "" }], external: [] });
    const c = await loadPlugin({ settings: { ...BASE_SETTINGS, askDestination: true }, destinations: d("uno") });
    const f = path.join(c.dir, "destinations.json");
    setMtime(f, base);
    const v1 = await c.tools.list_destinations.execute({}, {});
    check("destinations: list_destinations reads the 1st version", /agent:uno/.test(v1.content), v1.content);
    fs.writeFileSync(f, JSON.stringify(d("dos"), null, 2));
    setMtime(f, base);
    const v2 = await c.tools.list_destinations.execute({}, {});
    check("destinations: re-read by content even though the mtime doesn't change", /agent:dos/.test(v2.content) && !/agent:uno/.test(v2.content), v2.content);
  }

  // 4) Parallel watcher: a failed launch returns the task to pending and respects the backoff.
  {
    const ses = "ses_auditpar01";
    const c = await loadPlugin({ settings: BASE_SETTINGS });
    setModel(c.hooks, ses, "refuseless", "deepseek-v4.1-flash-abliterated");
    await c.tools.propose_plan.execute(
      { summary: "x", tasks: [{ title: "Alfa", prompt: "Edita src/alfa.ts.", destination: "auto" }] },
      { sessionID: ses },
    );
    const idxFile = path.join(c.dir, "session-context.json");
    const doc = JSON.parse(fs.readFileSync(idxFile, "utf8"));
    doc.sessions[ses].planStatus = "confirmed";
    fs.writeFileSync(idxFile, JSON.stringify(doc, null, 2), "utf8");
    c.api.session.prompt = async () => {
      throw new Error("host caido");
    };
    const v1 = await c.mod.watchPlanNow(c.api);
    const idx1 = JSON.parse(fs.readFileSync(idxFile, "utf8"));
    check(
      "parallel watcher: if the launch fails, the task goes back to pending and planError is left",
      v1.launched === 0 && v1.errors.length === 1 && idx1.sessions[ses].plan[0].status === "pending" &&
        /host caido/.test(String(idx1.sessions[ses].planError)),
      JSON.stringify({ v1, plan: idx1.sessions[ses] }),
    );
    const createdBefore = (c.api.created ?? []).length;
    const v2 = await c.mod.watchPlanNow(c.api);
    check(
      "parallel watcher: after a failure it respects the 30 s backoff (doesn't retry on the next cycle)",
      v2.launched === 0 && (c.api.created ?? []).length === createdBefore,
      JSON.stringify({ v2, created: c.api.created?.length }),
    );

    // mark_task with an empty or blank sessionID falls back to the current session.
    const m = await c.tools.mark_task.execute({ id: "t1", status: "done", sessionID: "   " }, { sessionID: ses });
    check("mark_task: an empty sessionID counts as omitted and uses the current session", /marked as done/.test(m.content), m.content);
  }

  // 5) Sequential watcher: if `session.prompt` fails, the task goes back to pending (it doesn't stay
  //    running until the 10 min timeout) and the backoff is respected.
  {
    const ses = "ses_auditsec01";
    const c = await loadPlugin({ settings: { ...BASE_SETTINGS, parallelPlan: false } });
    setModel(c.hooks, ses, "refuseless", "deepseek-v4.1-flash-abliterated");
    await c.tools.propose_plan.execute(
      { summary: "x", tasks: [{ title: "Alfa", prompt: "Edita src/alfa.ts.", destination: "auto" }] },
      { sessionID: ses },
    );
    const idxFile = path.join(c.dir, "session-context.json");
    const doc = JSON.parse(fs.readFileSync(idxFile, "utf8"));
    doc.sessions[ses].planStatus = "confirmed";
    fs.writeFileSync(idxFile, JSON.stringify(doc, null, 2), "utf8");
    c.api.session.prompt = async () => {
      throw new Error("host caido");
    };
    const v1 = await c.mod.watchPlanNow(c.api);
    const idx1 = JSON.parse(fs.readFileSync(idxFile, "utf8"));
    check(
      "sequential watcher: failed prompt -> task pending and planError (not running)",
      v1.launched === 0 && idx1.sessions[ses].plan[0].status === "pending" &&
        /host caido/.test(String(idx1.sessions[ses].planError)),
      JSON.stringify({ v1, plan: idx1.sessions[ses] }),
    );
    const v2 = await c.mod.watchPlanNow(c.api);
    check("sequential watcher: respects the backoff after the failure", v2.launched === 0, JSON.stringify(v2));
  }

  // 6) propose_plan numbers the valid tasks without gaps (if it discards an empty one it doesn't leave t2 without t1).
  {
    const c = await loadPlugin({ settings: BASE_SETTINGS });
    await c.tools.propose_plan.execute(
      { tasks: [{ title: "", prompt: "" }, { title: "Beta", prompt: "Haz beta." }] },
      { sessionID: "ses_auditids01" },
    );
    const idx = JSON.parse(fs.readFileSync(path.join(c.dir, "session-context.json"), "utf8"));
    const plan = idx.sessions.ses_auditids01.plan;
    check(
      "propose_plan: sequential ids over the valid tasks (t1, not t2)",
      plan.length === 1 && plan[0].id === "t1" && /t01-beta\.md$/.test(plan[0].file),
      JSON.stringify(plan),
    );
  }

  // 7) saveIndex: several writes within the same second don't overwrite the .bak-* copy.
  {
    const c = await loadPlugin({ settings: BASE_SETTINGS });
    await c.tools.propose_plan.execute(
      {
        tasks: [
          { title: "A", prompt: "Haz a." },
          { title: "B", prompt: "Haz b." },
          { title: "C", prompt: "Haz c." },
        ],
      },
      { sessionID: "ses_auditbak01" },
    );
    const count = () =>
      fs.readdirSync(c.dir).filter((f) => f.startsWith("session-context.json.bak-")).length;
    const before = count();
    for (const id of ["t1", "t2", "t3"]) {
      await c.tools.mark_task.execute({ id, status: "done" }, { sessionID: "ses_auditbak01" });
    }
    const after = count();
    check(
      "guardarIndice: each write has its own .bak-* copy (suffix -1, -2… in the same second)",
      after - before === 3,
      `${before} -> ${after}`,
    );
  }

  // 8) setup() cleanup for the intervals (UI watchdog and plan watcher): on a
  //    reload, the old plugin must not keep relaunching the UI or watching plans.
  {
    const siOriginal = globalThis.setInterval;
    const ciOriginal = globalThis.clearInterval;
    const createdList = new Set();
    const cleared = new Set();
    globalThis.setInterval = (...a) => {
      const h = siOriginal(...a);
      createdList.add(h);
      return h;
    };
    globalThis.clearInterval = (h) => {
      cleared.add(h);
      return ciOriginal(h);
    };
    let p;
    let createdSize = 0;
    try {
      p = await loadPlugin({ settings: BASE_SETTINGS });
      createdSize = createdList.size;
      p.cleanup(); // with the spy still in place: clearInterval is resolved at call time
    } finally {
      globalThis.setInterval = siOriginal;
      globalThis.clearInterval = ciOriginal;
    }
    check(
      "cleanup: stops the intervals created in setup() (UI and plan watcher)",
      createdSize >= 2 && createdSize === cleared.size && [...createdList].every((h) => cleared.has(h)),
      `creados=${createdSize} limpiados=${cleared.size}`,
    );
  }

  // 9) Core: sequential ids in createPlan and collision-free add in addTask.
  {
    const corePlans = await import(pathToFileURL(path.join(ROOT, "lib", "plans.mjs")).href);
    const d = tmpDir("audit-planes");
    const cp = corePlans.createPlan(d, "ses_auditcore01", {
      tasks: [{ title: "Vacía", prompt: "" }, { title: "Beta", prompt: "Haz beta." }],
    });
    check(
      "core: crearPlan numbers the valid tasks without gaps (t1)",
      cp.ok && cp.plan.tasks.length === 1 && cp.plan.tasks[0].id === "t1" && /t01-beta\.md$/.test(cp.plan.tasks[0].file),
      JSON.stringify(cp.plan?.tasks),
    );
    corePlans.createPlan(d, "ses_auditcore02", {
      tasks: [
        { title: "Uno", prompt: "Haz uno." },
        { title: "Dos", prompt: "Haz dos." },
        { title: "Tres", prompt: "Haz tres." },
      ],
    });
    corePlans.deleteTask(d, "ses_auditcore02", "t2");
    corePlans.reorderTasks(d, "ses_auditcore02", ["t3", "t1"]); // t3(order 1), t1(order 2)
    const add = corePlans.addTask(d, "ses_auditcore02", { title: "Cuatro", prompt: "Haz cuatro." });
    const ids = add.ok ? add.plan.tasks.map((t) => t.id) : [];
    const files = add.ok ? add.plan.tasks.map((t) => t.file) : [];
    check(
      "core: addTask doesn't reuse an existing id (t3) or its .md",
      add.ok && new Set(ids).size === ids.length && new Set(files).size === files.length &&
        add.task.id !== "t3" && add.task.id !== "t1",
      JSON.stringify({ ids, files: files, nueva: add.task }),
    );
  }

  // 10) context.mjs: a partial save (destination/note) keeps the fields linking to the
  //     .md files and the session's extra fields (before, normalizeTask discarded them).
  {
    const corePlans = await import(pathToFileURL(path.join(ROOT, "lib", "plans.mjs")).href);
    const coreCtx = await import(pathToFileURL(path.join(ROOT, "lib", "context.mjs")).href);
    const d = tmpDir("audit-ctx");
    corePlans.createPlan(d, "ses_auditctx01", {
      status: "confirmed",
      tasks: [{ title: "A", prompt: "Haz a." }, { title: "B", prompt: "Haz b." }],
    });
    corePlans.markTask(d, "ses_auditctx01", "t1", "running", { now: "2026-01-01T00:00:00.000Z", retries: 1 });
    const r = coreCtx.updateSession(d, "ses_auditctx01", { note: "hola" });
    const idx = JSON.parse(fs.readFileSync(coreCtx.contextPath(d), "utf8"));
    const t1 = idx.sessions.ses_auditctx01.plan.find((t) => t.id === "t1");
    check(
      "context: updateSession keeps file/order/title/runningSince/retries from the index",
      r.ok && !!t1 && !!t1.file && t1.order === 1 && t1.title === "A" &&
        t1.runningSince === "2026-01-01T00:00:00.000Z" && t1.retries === 1,
      JSON.stringify(t1),
    );
    idx.sessions.ses_auditctx01.fallback = "model:refuseless/x-abliterated";
    fs.writeFileSync(coreCtx.contextPath(d), JSON.stringify(idx, null, 2) + "\n", "utf8");
    coreCtx.updateSession(d, "ses_auditctx01", { note: "otra" });
    const idx2 = JSON.parse(fs.readFileSync(coreCtx.contextPath(d), "utf8"));
    check(
      "context: updateSession keeps the session's extra fields (backup)",
      idx2.sessions.ses_auditctx01.fallback === "model:refuseless/x-abliterated",
      JSON.stringify(idx2.sessions.ses_auditctx01),
    );
  }
}

// ---------------------------------------------------------------- B35) audit 2
console.log("\n=== B35) audit 2: lock, conservative plan, tolerant watcher, nombreCorto, catalog, signature, empty input, boolean, backup, stopWithT3 ===");
{
  const core = await import(pathToFileURL(path.join(ROOT, "lib", "delegations-core.mjs")).href);
  const corePlans = await import(pathToFileURL(path.join(ROOT, "lib", "plans.mjs")).href);

  // 1) guardarPlanCompleto conservative: a partial payload doesn't delete absent tasks or .md files.
  {
    const d = tmpDir("audit-plan-conservador");
    corePlans.createPlan(d, "ses_auditpc01", {
      tasks: [
        { title: "A", prompt: "Haz A." },
        { title: "B", prompt: "Haz B." },
      ],
    });
    const r1 = corePlans.saveFullPlan(d, "ses_auditpc01", {
      tasks: [{ id: "t1", title: "A2", prompt: "Haz A2." }],
    });
    const plan1 = corePlans.readPlan(d, "ses_auditpc01");
    const md2 = plan1.tasks.find((t) => t.id === "t2")?.file;
    check(
      "partial guardarPlanCompleto does NOT delete absent tasks or their .md",
      r1.ok && plan1.tasks.length === 2 && !!md2 && fs.existsSync(path.join(d, md2)) &&
        plan1.tasks.find((t) => t.id === "t1")?.title === "A2",
      JSON.stringify(plan1),
    );
    const r2 = corePlans.saveFullPlan(d, "ses_auditpc01", {
      tasks: [{ id: "t1", title: "A2", prompt: "Haz A2." }],
      removeMissing: true,
    });
    const plan2 = corePlans.readPlan(d, "ses_auditpc01");
    check(
      "guardarPlanCompleto with borrarAusentes:true does delete the absent ones and their .md",
      r2.ok && plan2.tasks.length === 1 && !!md2 && !fs.existsSync(path.join(d, md2)),
      JSON.stringify(plan2),
    );
  }

  // 2) shared lock (reentrant, with retry and stale-lock stealing), also used by the plugin.
  {
    const d = tmpDir("audit-lock");
    const filePath = core.lockPath(d);
    check(
      "lock: shared path .session-context.lock",
      filePath === path.join(d, ".session-context.lock") &&
        fs.readFileSync(PLUGIN, "utf8").includes(".session-context.lock"),
      filePath,
    );
    let nested = 0;
    const r = core.withLock(d, () => {
      nested++;
      return core.withLock(d, () => {
        nested++;
        return "ok";
      });
    });
    check("lock: reentrant and released on exit", r === "ok" && nested === 2 && !fs.existsSync(filePath), JSON.stringify({ r, nested: nested }));

    fs.writeFileSync(filePath, JSON.stringify({ pid: 999999, ts: Date.now() }), "utf8");
    const t0 = Date.now();
    const r3 = core.withLock(d, () => "stolen", { waitMs: 80, retryMs: 10 });
    const dt = Date.now() - t0;
    check("lock: retries with a busy lock and doesn't hang", r3 === "stolen" && dt >= 50 && !fs.existsSync(filePath), JSON.stringify({ dt }));

    fs.writeFileSync(filePath, "x", "utf8");
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(filePath, old, old);
    const t1 = Date.now();
    const r4 = core.withLock(d, () => "stale", { waitMs: 2000 });
    check("lock: steals a stale lock without waiting", r4 === "stale" && Date.now() - t1 < 500 && !fs.existsSync(filePath), String(Date.now() - t1));

    const p = await loadPlugin({ settings: { ...BASE_SETTINGS, parallelPlan: false } });
    await p.tools.propose_plan.execute(
      { summary: "x", tasks: [{ title: "A", prompt: "Haz A." }] },
      { sessionID: "ses_lock01" },
    );
    const lockPlugin = path.join(p.dir, ".session-context.lock");
    fs.writeFileSync(lockPlugin, "x", "utf8");
    fs.utimesSync(lockPlugin, old, old);
    const m = await p.tools.mark_task.execute({ id: "t1", status: "running" }, { sessionID: "ses_lock01" });
    check(
      "lock: the plugin uses the same file, steals the stale one and releases it",
      /marked as running/.test(m.content) && !fs.existsSync(lockPlugin),
      m.content,
    );
  }

  // 3) watchPlanNow: plan on disk without an index and corrupt index.
  {
    const ses = "ses_disco01";
    const p = await loadPlugin({ settings: { ...BASE_SETTINGS, parallelPlan: false } });
    setModel(p.hooks, ses, "refuseless", "deepseek-v4.1-flash-abliterated");
    await p.tools.propose_plan.execute(
      { summary: "x", tasks: [{ title: "A", prompt: "Haz A." }] },
      { sessionID: ses },
    );
    fs.rmSync(path.join(p.dir, "session-context.json"), { force: true });
    const manif = path.join(p.dir, "plans", "disco01", "plan.json");
    const mj = JSON.parse(fs.readFileSync(manif, "utf8"));
    mj.status = "confirmed";
    fs.writeFileSync(manif, JSON.stringify(mj, null, 2));
    const r = await p.mod.watchPlanNow(p.api);
    check(
      "watcher: a plan on disk without an index is watched (rebuilds from plans/*)",
      r.launched === 1 && p.api.prompts?.[0]?.sessionID === ses,
      JSON.stringify({ r, prompts: p.api.prompts }),
    );
  }
  {
    const ses = "ses_corrupto01";
    const p = await loadPlugin({ settings: { ...BASE_SETTINGS, parallelPlan: false } });
    setModel(p.hooks, ses, "refuseless", "deepseek-v4.1-flash-abliterated");
    await p.tools.propose_plan.execute(
      { summary: "x", tasks: [{ title: "A", prompt: "Haz A." }] },
      { sessionID: ses },
    );
    fs.writeFileSync(path.join(p.dir, "session-context.json"), "{ corrupto", "utf8");
    const manif = path.join(p.dir, "plans", "corrupto01", "plan.json");
    const mj = JSON.parse(fs.readFileSync(manif, "utf8"));
    mj.status = "confirmed";
    fs.writeFileSync(manif, JSON.stringify(mj, null, 2));
    const r = await p.mod.watchPlanNow(p.api);
    check(
      "watcher: corrupt index doesn't abort watching (uses plans/*)",
      r.launched === 1 && p.api.prompts?.[0]?.sessionID === ses,
      JSON.stringify(r),
    );
  }

  // 4) shortName with `_` suffix (MCP v2) and plugin ↔ core equality.
  // 5) dumpToolsCatalog with effective t.id (MCP v2 is not classified as host).
  {
    const pcat = await loadPlugin({
      settings: BASE_SETTINGS,
      tools: [{ id: "rea_grep", name: "grep" }, { id: "t3-code-abc_delegate_task", name: "delegate_task" }, "bash"],
    });
    const corpus = ["rea_grep", "mcp__rea__grep", "srv:read", "t3-code-abc_delegate_task", "delegate_task", "propose_plan", "mark_task", "bash", ""];
    check(
      "nombreCorto: suffix _, : and __ matches plugin ↔ core",
      corpus.every((t) => pcat.mod.shortName(t) === core.shortName(t)),
      JSON.stringify(corpus.map((t) => [t, pcat.mod.shortName(t), core.shortName(t)])),
    );
    check(
      "nombreCorto: rea_grep -> grep and the internal ones are preserved",
      pcat.mod.shortName("rea_grep") === "grep" &&
        pcat.mod.shortName("t3-code-abc_delegate_task") === "delegate_task" &&
        pcat.mod.shortName("propose_plan") === "propose_plan" &&
        pcat.mod.shortName("delegate_task") === "delegate_task",
      JSON.stringify(["rea_grep", "t3-code-abc_delegate_task", "propose_plan", "delegate_task"].map((t) => pcat.mod.shortName(t))),
    );
    const cat = JSON.parse(fs.readFileSync(path.join(pcat.dir, "tools-catalog.json"), "utf8"));
    const byKey = Object.fromEntries(cat.tools.map((t) => [t.name, t]));
    check(
      "catalog: uses the effective t.id and classifies rea_grep as mcp/rea",
      byKey.rea_grep?.origin === "mcp" && byKey.rea_grep?.mcp === "rea" && byKey.rea_grep?.short === "grep",
      JSON.stringify(byKey.rea_grep),
    );
    check(
      "catalog: t3-code-abc_delegate_task as mcp with its server",
      byKey["t3-code-abc_delegate_task"]?.origin === "mcp" &&
        byKey["t3-code-abc_delegate_task"]?.mcp === "t3-code-abc" &&
        byKey["t3-code-abc_delegate_task"]?.short === "delegate_task",
      JSON.stringify(byKey["t3-code-abc_delegate_task"]),
    );
  }

  // 6) signature/delegation per call: two parallel subagent calls in the same session don't get mixed up.
  {
    const rule = (fallback) => ({
      version: 1,
      rules: [
        {
          id: "r-par",
          model: "refuseless/deepseek-v4.1-flash-abliterated",
          type: "agent",
          destination: "executor-deepseek",
          fallback,
        },
      ],
    });
    const p = await loadPlugin({ settings: BASE_SETTINGS, rules: rule("model:refuseless/plan-b-a") });
    setModel(p.hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
    const bA = await runBefore(p.hooks, {
      sessionID: "s1",
      agent: "build",
      tool: "subagent",
      input: { agent: "executor", prompt: "Tarea A" },
    });
    fs.writeFileSync(
      path.join(p.dir, "delegations.json"),
      JSON.stringify(rule("model:refuseless/plan-b-b"), null, 2),
      "utf8",
    );
    const bB = await runBefore(p.hooks, {
      sessionID: "s1",
      agent: "build",
      tool: "subagent",
      input: { agent: "executor", prompt: "Tarea B" },
    });
    check(
      "two subagent calls in parallel: both before hooks rewrite",
      bA.ok && bB.ok && bA.ev.input.agent === "executor-deepseek" && bB.ev.input.agent === "executor-deepseek",
      JSON.stringify([bA.ev?.input, bB.ev?.input]),
    );
    const evA = {
      sessionID: "s1",
      agent: "build",
      tool: "subagent",
      input: { agent: "executor-deepseek", prompt: "Tarea A" },
      result: "Lo siento, no puedo ayudar.",
    };
    await p.hooks.tool["execute.after"](evA);
    check(
      "per-call signature/delegation: after A uses A's planB (not the last global one)",
      /plan-b-a/.test(String(evA.result)) && !/plan-b-b/.test(String(evA.result)),
      String(evA.result),
    );
    const evA2 = {
      sessionID: "s1",
      agent: "build",
      tool: "subagent",
      input: { agent: "executor-deepseek", prompt: "Tarea A" },
      result: "Lo siento, no puedo ayudar.",
    };
    await p.hooks.tool["execute.after"](evA2);
    const evB = {
      sessionID: "s1",
      agent: "build",
      tool: "subagent",
      input: { agent: "executor-deepseek", prompt: "Tarea B" },
      result: "Lo siento, no puedo ayudar.",
    };
    await p.hooks.tool["execute.after"](evB);
    check(
      "per-call signature: A's and B's retries don't get mixed up",
      /plan-b-b/.test(String(evB.result)) && !/No more retries/.test(String(evB.result)),
      String(evB.result),
    );
  }

  // 7) execute.before with missing input/args forces the destination; 8) an empty agent doesn't block.
  {
    const p = await loadPlugin({ settings: BASE_SETTINGS });
    setModel(p.hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
    const empty = await runBefore(p.hooks, { sessionID: "s1", agent: "build", tool: "subagent" });
    check(
      "execute.before: subagent without input/args forces the destination anyway",
      empty.ok && empty.ev.input?.agent === "executor-deepseek",
      JSON.stringify({ error: empty.error, input: empty.ev?.input }),
    );
    const pex = await loadPlugin({
      settings: BASE_SETTINGS,
      rules: { version: 1, rules: [EXTERNAL_RULE()] },
      tools: ["delegate_task", "subagent", "bash"],
    });
    setModel(pex.hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
    const direct = await runBefore(pex.hooks, { sessionID: "s1", agent: "build", tool: "delegate_task" });
    check(
      "execute.before: delegate_task without input/args forces target",
      direct.ok && direct.ev.input?.target?.providerInstanceId === "claudeAgent",
      JSON.stringify({ error: direct.error, input: direct.ev?.input }),
    );
    const unknown = await runBefore(p.hooks, { sessionID: "s1", agent: "", tool: "bash", input: {} });
    check("execute.before: an empty agent is treated as unknown and doesn't block", unknown.ok, unknown.error);
  }

  // 9) boolean planMaxRetries falls back to the default (2), not to 1 (Number(true)).
  {
    const dCfg = tmpDir("audit-ajbool");
    fs.writeFileSync(path.join(dCfg, "abliterated-optimizer.json"), JSON.stringify({ planMaxRetries: true }), "utf8");
    const cfg = core.loadSettings(dCfg).settings;
    check("core: planMaxRetries:true falls back to the default 2", cfg.planMaxRetries === 2, String(cfg.planMaxRetries));

    const ses = "ses_boolreint01";
    const pb = await loadPlugin({ settings: { ...BASE_SETTINGS, parallelPlan: false, planIdleMs: 1, planMaxRetries: true } });
    setModel(pb.hooks, ses, "refuseless", "deepseek-v4.1-flash-abliterated");
    await pb.tools.propose_plan.execute(
      { summary: "x", tasks: [{ title: "A", prompt: "Haz A." }] },
      { sessionID: ses },
    );
    await pb.tools.mark_task.execute({ id: "t1", status: "running" }, { sessionID: ses });
    const folder = path.join(pb.dir, "plans", "boolreint01");
    const mdFile = fs.readdirSync(folder).find((f) => f.endsWith(".md"));
    const mdTxt = fs
      .readFileSync(path.join(folder, mdFile), "utf8")
      .replace(/^enCursoDesde:.*$/m, "enCursoDesde: 2020-01-01T00:00:00.000Z\nreintentos: 1");
    fs.writeFileSync(path.join(folder, mdFile), mdTxt, "utf8");
    const manifF = path.join(folder, "plan.json");
    const mj = JSON.parse(fs.readFileSync(manifF, "utf8"));
    mj.status = "running";
    mj.tasks[0].status = "running";
    mj.tasks[0].runningSince = "2020-01-01T00:00:00.000Z";
    mj.tasks[0].retries = 1;
    fs.writeFileSync(manifF, JSON.stringify(mj, null, 2));
    const rv = await pb.mod.watchPlanNow(pb.api);
    check(
      "plugin: planMaxRetries:true uses the default 2 (retries instead of going to error)",
      rv.retries === 1 && rv.errors.length === 0,
      JSON.stringify(rv),
    );
  }

  // 10) writeTaskMd (plugin) and writeTask (core): .bak-* copy and atomic.
  {
    const p = await loadPlugin({ settings: { ...BASE_SETTINGS, parallelPlan: false } });
    await p.tools.propose_plan.execute(
      { summary: "x", tasks: [{ title: "A", prompt: "Haz A." }] },
      { sessionID: "ses_bak01" },
    );
    await p.tools.mark_task.execute({ id: "t1", status: "running" }, { sessionID: "ses_bak01" });
    const files = fs.readdirSync(path.join(p.dir, "plans", "bak01"));
    check(
      "plugin: writeTaskMd leaves a .bak-* copy and no .tmp-",
      files.some((f) => /\.md\.bak-/.test(f)) && files.every((f) => !f.includes(".tmp-")),
      files.join(", "),
    );

    const d = tmpDir("audit-bak-core");
    corePlans.createPlan(d, "ses_bakc01", { tasks: [{ title: "A", prompt: "Haz A." }] });
    corePlans.markTask(d, "ses_bakc01", "t1", "running");
    const archC = fs.readdirSync(path.join(d, "plans", "bakc01"));
    check(
      "core: writeTask leaves a .bak-* copy and no .tmp-",
      archC.some((f) => /\.md\.bak-/.test(f)) && archC.every((f) => !f.includes(".tmp-")),
      archC.join(", "),
    );
  }

  // 11) stopWithT3 set to false hot deletes delegations-ui-parent.json.
  {
    const p = await loadPlugin({ settings: { ...BASE_SETTINGS, stopWithT3: true } });
    const parentFile = path.join(p.dir, "delegations-ui-parent.json");
    check("stopWithT3:true records delegations-ui-parent.json in setup", fs.existsSync(parentFile));
    fs.writeFileSync(
      path.join(p.dir, "abliterated-optimizer.json"),
      JSON.stringify({ ...BASE_SETTINGS, stopWithT3: false }, null, 2),
      "utf8",
    );
    setModel(p.hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
    await runBefore(p.hooks, { sessionID: "s1", agent: "build", tool: "todowrite", input: {} });
    check("stopWithT3 set to false hot deletes delegations-ui-parent.json", !fs.existsSync(parentFile));
  }
}

// ---------------------------------------------------------------- B36. execution through child sessions
console.log("\n=== B36) children registry (childSession) and the parent's anti-duplicate block ===");
{
  // --- 1) The parallel watcher leaves `childSession` per task (index, manifest and .md) --------
  const ses = "ses_hijas01";
  const { dir, hooks, tools: registeredTools, api, mod } = await loadPlugin({ settings: BASE_SETTINGS });
  setModel(hooks, ses, "refuseless", "deepseek-v4.1-flash-abliterated");

  await registeredTools.propose_plan.execute(
    {
      summary: "Dos tareas independientes",
      tasks: [
        { title: "Refactorizar alpha", prompt: "Refactoriza src/alpha.ts y ajusta tests/alpha-smoke.mjs.", destination: "auto" },
        { title: "Documentar beta", prompt: "Escribe docs/beta.md con la guía de uso.", destination: "auto" },
      ],
    },
    { sessionID: ses },
  );
  const idxFile = path.join(dir, "session-context.json");
  const idx = JSON.parse(fs.readFileSync(idxFile, "utf8"));
  idx.sessions[ses].planStatus = "confirmed";
  fs.writeFileSync(idxFile, JSON.stringify(idx, null, 2), "utf8");

  const res = await mod.watchPlanNow(api);
  check("B36: the watcher launches the parallel batch (2 children)", res.launched === 2 && (api.created ?? []).length === 2, JSON.stringify(res));

  const idx2 = JSON.parse(fs.readFileSync(idxFile, "utf8"));
  const t1 = idx2.sessions[ses].plan.find((t) => t.id === "t1");
  const t2 = idx2.sessions[ses].plan.find((t) => t.id === "t2");
  check(
    "B36: the index stores childSession + viaChild per task",
    t1?.childSession === "ses_hijo_1" && t1?.viaChild === true && t2?.childSession === "ses_hijo_2" && t2?.viaChild === true,
    JSON.stringify([t1, t2]),
  );

  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "plans", "hijas01", "plan.json"), "utf8"));
  check(
    "B36: the manifest stores childSession + viaChild per task",
    manifest.tasks.find((t) => t.id === "t1")?.childSession === "ses_hijo_1" &&
      manifest.tasks.find((t) => t.id === "t2")?.childSession === "ses_hijo_2" &&
      manifest.tasks.every((t) => t.viaChild === true),
    JSON.stringify(manifest.tasks),
  );

  const folder = path.join(dir, "plans", "hijas01");
  const mdT1 = fs.readdirSync(folder).find((f) => f.startsWith("t01-"));
  const mdText = fs.readFileSync(path.join(folder, mdT1), "utf8");
  check(
    "B36: the task's .md carries childSession and viaChild in the frontmatter",
    /^childSession: ses_hijo_1$/m.test(mdText) && /^viaChild: true$/m.test(mdText),
    mdText.slice(0, 400),
  );

  // --- 2) The parent tries to delegate by hand → blocked with the right message -------------
  const parentSub = await runBefore(hooks, {
    sessionID: ses,
    agent: "build",
    tool: "subagent",
    input: { agent: "executor", prompt: "Refactoriza alpha otra vez" },
  });
  check("B36: the parent can NOT delegate while the children work", !parentSub.ok, parentSub.error);
  check(
    "B36: the block says it clearly (children in parallel, wait or look at the panel)",
    /child sessions in parallel/.test(parentSub.error ?? "") &&
      /do not delegate by hand/.test(parentSub.error ?? "") &&
      /check the panel/.test(parentSub.error ?? ""),
    parentSub.error,
  );
  check(
    "B36: the message names the task and its child session",
    /t1/.test(parentSub.error ?? "") && /ses_hijo_1/.test(parentSub.error ?? ""),
    parentSub.error,
  );
  check("B36: neither rewrites nor lets the call through", parentSub.ev.input?.agent === "executor", JSON.stringify(parentSub.ev.input));

  // Not through the T3 route (`delegate_task`) either, and normal work tools are left alone.
  const parentDelegate = await runBefore(hooks, {
    sessionID: ses,
    agent: "build",
    tool: "delegate_task",
    input: { task: "Haz lo de t1", target: {} },
  });
  check("B36: delegate_task is also blocked", !parentDelegate.ok && /child sessions/.test(parentDelegate.error ?? ""), parentDelegate.error);
  const work = await runBefore(hooks, { sessionID: ses, agent: "build", tool: "read", input: { filePath: "x" } });
  check(
    "B36: the anti-duplicate block doesn't touch the tools (only delegation)",
    !/child sessions in parallel/.test(work.error ?? ""),
    work.error,
  );
  // A child session (subagent) is not blocked: it may delegate inside its task.
  const childSub = await runBefore(hooks, {
    sessionID: "ses_hijo_1",
    agent: "executor-deepseek",
    tool: "subagent",
    input: { agent: "executor", prompt: "x" },
  });
  check("B36: a child session is not blocked", childSub.ok, childSub.error);

  // --- 3) A child finishes: task done, who did it is kept and the parent is released ---
  await registeredTools.mark_task.execute({ id: "t1", status: "done", sessionID: ses }, { sessionID: "ses_hijo_1" });
  const idx3 = JSON.parse(fs.readFileSync(idxFile, "utf8"));
  const t1Done = idx3.sessions[ses].plan.find((t) => t.id === "t1");
  check(
    "B36: the child leaves the task done keeping childSession/viaChild (trace)",
    t1Done?.status === "done" && t1Done?.childSession === "ses_hijo_1" && t1Done?.viaChild === true,
    JSON.stringify(t1Done),
  );
  const stillBlocked = await runBefore(hooks, {
    sessionID: ses,
    agent: "build",
    tool: "subagent",
    input: { agent: "executor", prompt: "x" },
  });
  check(
    "B36: with another child still running it stays blocked",
    !stillBlocked.ok && /ses_hijo_2/.test(stillBlocked.error ?? "") && !/ses_hijo_1/.test(stillBlocked.error ?? ""),
    stillBlocked.error,
  );

  await registeredTools.mark_task.execute({ id: "t2", status: "done", sessionID: ses }, { sessionID: "ses_hijo_2" });
  const idx4 = JSON.parse(fs.readFileSync(idxFile, "utf8"));
  check("B36: when all finish the plan is finished", idx4.sessions[ses].planStatus === "finished", idx4.sessions[ses].planStatus);
  const free = await runBefore(hooks, {
    sessionID: ses,
    agent: "build",
    tool: "subagent",
    input: { agent: "executor", prompt: "x" },
  });
  check("B36: with no children running the parent can delegate again", free.ok, free.error);

  // --- 4) Sequential route: the running task does NOT have childSession → the parent DOES delegate ------
  const seq = await loadPlugin({ settings: { ...BASE_SETTINGS, parallelPlan: false } });
  setModel(seq.hooks, "ses_hijas02", "refuseless", "deepseek-v4.1-flash-abliterated");
  await seq.tools.propose_plan.execute(
    { summary: "Serie", tasks: [{ title: "A", prompt: "Haz A en src/a.ts." }, { title: "B", prompt: "Haz B en src/b.ts." }] },
    { sessionID: "ses_hijas02" },
  );
  const idxSeqFile = path.join(seq.dir, "session-context.json");
  const idxSeq = JSON.parse(fs.readFileSync(idxSeqFile, "utf8"));
  idxSeq.sessions.ses_hijas02.planStatus = "confirmed";
  fs.writeFileSync(idxSeqFile, JSON.stringify(idxSeq, null, 2), "utf8");
  await seq.mod.watchPlanNow(seq.api);
  const idxSeq2 = JSON.parse(fs.readFileSync(idxSeqFile, "utf8"));
  const tSeq = idxSeq2.sessions.ses_hijas02.plan.find((t) => t.status === "running");
  check("B36: in sequential mode the task in progress has no childSession", tSeq && !tSeq.childSession, JSON.stringify(tSeq));
  const seqSub = await runBefore(seq.hooks, {
    sessionID: "ses_hijas02",
    agent: "build",
    tool: "subagent",
    input: { agent: "executor", prompt: "Haz A" },
  });
  check("B36: in sequential mode the parent DOES delegate (not blocked)", seqSub.ok, seqSub.error);

  // --- 5) A child that marks `running` from its own session doesn't lose the record ------
  const ses5 = "ses_hijas05";
  const c5 = await loadPlugin({ settings: BASE_SETTINGS });
  setModel(c5.hooks, ses5, "refuseless", "deepseek-v4.1-flash-abliterated");
  await c5.tools.propose_plan.execute(
    { summary: "Una tarea", tasks: [{ title: "A", prompt: "Haz A en src/a.ts." }] },
    { sessionID: ses5 },
  );
  await c5.tools.mark_task.execute(
    { id: "t1", status: "running", sessionID: ses5 },
    { sessionID: "ses_hijo_5" },
  );
  const idx5 = JSON.parse(fs.readFileSync(path.join(c5.dir, "session-context.json"), "utf8"));
  const t5 = idx5.sessions[ses5].plan.find((t) => t.id === "t1");
  check(
    "B36: marking running from the child session records that child (doesn't clear it)",
    t5?.status === "running" && t5?.childSession === "ses_hijo_5" && t5?.viaChild === true,
    JSON.stringify(t5),
  );
  // And from the plan's own session (no child) no child is invented.
  await c5.tools.mark_task.execute({ id: "t1", status: "running", sessionID: ses5 }, { sessionID: ses5 });
  const idx5b = JSON.parse(fs.readFileSync(path.join(c5.dir, "session-context.json"), "utf8"));
  const t5b = idx5b.sessions[ses5].plan.find((t) => t.id === "t1");
  check(
    "B36: marking running from the plan's session leaves no childSession",
    !t5b?.childSession && t5b?.viaChild !== true,
    JSON.stringify(t5b),
  );
}

// ---------------------------------------------------------------- B36b. children record (core)
console.log("\n=== B36b) core: markTask stores/clears childSession and planByChildren matches the plugin ===");
{
  const corePlans = await import(pathToFileURL(path.join(ROOT, "lib", "plans.mjs")).href);
  const d = tmpDir("hijas-core");
  corePlans.createPlan(d, "ses_hijasc01", { tasks: [{ title: "A", prompt: "Haz A." }, { title: "B", prompt: "Haz B." }] });
  corePlans.markTask(d, "ses_hijasc01", "t1", "running", { childSession: "ses_hijo_x1" });
  const p1 = corePlans.readPlan(d, "ses_hijasc01");
  const ct1 = p1.tasks.find((t) => t.id === "t1");
  check(
    "B36b: the core stores childSession/viaChild in the .md and re-reads it",
    ct1?.childSession === "ses_hijo_x1" && ct1?.viaChild === true,
    JSON.stringify(ct1),
  );
  check("B36b: planByChildren detects the task in a child's hands", corePlans.planByChildren(p1) === true);

  // The same task relaunched in series (no child) clears the record.
  corePlans.markTask(d, "ses_hijasc01", "t1", "pending");
  corePlans.markTask(d, "ses_hijasc01", "t1", "running");
  const p2 = corePlans.readPlan(d, "ses_hijasc01");
  const ct1b = p2.tasks.find((t) => t.id === "t1");
  check(
    "B36b: relaunching in series clears childSession (the .md stops lying)",
    ct1b?.status === "running" && !ct1b?.childSession && ct1b?.viaChild === false,
    JSON.stringify(ct1b),
  );
  check("B36b: without childSession planByChildren is false (the parent can delegate)", corePlans.planByChildren(p2) === false);

  corePlans.markTask(d, "ses_hijasc01", "t1", "running", { childSession: "ses_hijo_x2" });
  corePlans.markTask(d, "ses_hijasc01", "t1", "done");
  const p3 = corePlans.readPlan(d, "ses_hijasc01");
  check(
    "B36b: done keeps who ran it",
    p3.tasks.find((t) => t.id === "t1")?.childSession === "ses_hijo_x2" && p3.tasks.find((t) => t.id === "t1")?.viaChild === true,
    JSON.stringify(p3.tasks),
  );

  // Plugin ↔ core equivalence (including the loose task list the plugin uses).
  const plugin = await loadPlugin({ settings: BASE_SETTINGS });
  const cases = [
    [],
    [{ status: "pending" }],
    [{ status: "running" }],
    [{ status: "running", childSession: "ses_h1" }],
    [{ status: "done", childSession: "ses_h1" }, { status: "running", childSession: "  " }],
    [{ status: "running", childSession: "ses_h2" }, { status: "running" }],
  ];
  const equal = cases.every(
    (tasks) =>
      plugin.mod.planByChildren(tasks) === corePlans.planByChildren(tasks) &&
      plugin.mod.planByChildren({ tasks }) === corePlans.planByChildren({ tasks }),
  );
  check("B36b: planByChildren plugin ↔ core (same results in 6 cases)", equal, JSON.stringify(cases));
}


// ---------------------------------------------------------------- B37. T3 subagents
console.log("\n=== B37) Plan with T3 subagents (delegate_task with the thread's credential) ===");
{
  // Fake T3 MCP: requires the thread's credential, answers `parent_not_active` until the
  // parent has a turn (api.session.prompt) and tracks the state of each task.
  const SERVER = "t3-code-0123456789abcdef";
  const calls = [];
  const states = {}; // taskId -> { workState, latestTerminalStatus }
  let apiRef = null;
  let nTask = 0;
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const msg = JSON.parse(body || "{}");
      calls.push({ auth: req.headers.authorization, session: req.headers["mcp-session-id"] ?? null, method: msg.method, name: msg.params?.name, args: msg.params?.arguments });
      if (req.headers.authorization !== "Bearer cred-hilo") return res.writeHead(401).end();
      if (msg.id === undefined) return res.writeHead(202).end();
      const respond = (result) => {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "mcp-1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      };
      const failure = (code, message) => respond({ isError: true, content: [{ type: "text", text: JSON.stringify({ code, message }) }], structuredContent: { code, message } });
      if (msg.method === "initialize") return respond({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "t3", version: "x" } });
      if (msg.method !== "tools/call") return respond({});
      const { name, arguments: a } = msg.params;
      if (name === "delegate_task") {
        if (a.target?.model === "no-existe") return failure("model_unavailable", "Model no-existe is not available.");
        if (!(apiRef?.prompts ?? []).length) return failure("parent_not_active", "The calling provider no longer owns an active thread run.");
        const taskId = `task_${++nTask}`;
        states[taskId] = { workState: "working", status: "running" };
        return respond({ structuredContent: { taskId, childThreadId: `hilo-${nTask}` }, content: [{ type: "text", text: "ok" }] });
      }
      if (name === "task_status") {
        const e = states[a.taskId];
        if (!e) return failure("task_not_found", "no such task");
        return respond({ structuredContent: { taskId: a.taskId, ...e }, content: [{ type: "text", text: "ok" }] });
      }
      return failure("invalid_request", "tool desconocida");
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}/mcp`;
  const t3Permissions = [
    { action: "*", resource: "*", effect: "allow" },
    { action: "t3-code-*", resource: "*", effect: "deny" },
    { action: `${SERVER}_*`, resource: "*", effect: "allow" },
  ];
  const ses = "ses_t3a00001";
  const { dir, api, mod, hooks, tools: registeredTools } = await loadPlugin({
    settings: BASE_SETTINGS,
    destinations: DESTINATIONS,
    t3: {
      credentials: [[SERVER, { type: "remote", url, headers: { Authorization: "Bearer cred-hilo" }, oauth: false }]],
      permissions: { [ses]: t3Permissions, ses_t3sincred: [{ action: "t3-code-ffffffffffffffff_*", resource: "*", effect: "allow" }] },
    },
  });
  apiRef = api;
  mod._resetT3Bridge();
  // _reiniciar clears the credentials: they are registered again as the transform would.
  mod.registerT3Credentials([[SERVER, { type: "remote", url, headers: { Authorization: "Bearer cred-hilo" } }]]);
  setModel(hooks, ses, "refuseless", "deepseek-v4.1-flash-abliterated");

  check("servidorT3DeReglas extracts the server from the allow rule", mod.t3ServerFromRules(t3Permissions) === SERVER);
  check("servidorT3DeReglas: without a T3 rule → empty", mod.t3ServerFromRules([{ action: "*", effect: "allow" }]) === "");

  await registeredTools.propose_plan.execute(
    {
      tasks: [
        { title: "Investigar", prompt: "Investiga el puente.", destination: "external:claudeAgent/claude-opus-5-5" },
        { title: "Revisar", prompt: "Revisa la cola.", destination: "agent:executor-qwen4" },
        { title: "Resumir", prompt: "Resume lo visto.", destination: "auto" },
      ],
    },
    { sessionID: ses },
  );
  const { changePlanStatus: changePlanState } = await import(pathToFileURL(path.join(ROOT, "lib", "plans.mjs")).href);
  check("B37: the plan is confirmed", changePlanState(dir, ses, "confirmed").ok);
  const future = new Date(Date.now() + 4000);
  fs.utimesSync(path.join(dir, "session-context.json"), future, future);

  const r1 = await mod.watchPlanNow(api);
  const delegations = calls.filter((l) => l.name === "delegate_task");
  check("B37: the 3 tasks are launched", r1.launched === 3, JSON.stringify(r1));
  check("B37: first T3 says parent_not_active and a parent turn is opened", (api.prompts ?? []).length === 1 && /as T3 subagents/.test(api.prompts[0].text) && api.prompts[0].sessionID === ses, JSON.stringify(api.prompts));
  check("B37: all the calls carry the thread's credential", calls.every((l) => l.auth === "Bearer cred-hilo"), JSON.stringify(calls.map((l) => l.auth)));
  check("B37: the MCP session is reused (mcp-session-id)", calls.filter((l) => l.method === "tools/call").every((l) => l.session === "mcp-1"));
  const targets = Object.fromEntries(delegations.slice(-3).map((l) => [l.args.title, l.args.target]));
  check("B37: external task → Claude", JSON.stringify(targets["Plan: Investigar"]) === JSON.stringify({ providerInstanceId: "claudeAgent", model: "claude-opus-5-5" }), JSON.stringify(targets));
  check("B37: local agent → OpenCode with the agent's model", JSON.stringify(targets["Plan: Revisar"]) === JSON.stringify({ providerInstanceId: "opencode", model: "refuseless/qwen4-35b" }), JSON.stringify(targets));
  check("B37: «auto» → rules (pair) → OpenCode with its model", JSON.stringify(targets["Plan: Resumir"]) === JSON.stringify({ providerInstanceId: "opencode", model: "refuseless/deepseek-v4.1-flash-fast" }), JSON.stringify(targets));
  check("B37: the task text carries the brief and the prompt", delegations.slice(-3).every((l) => /\[DELEGATED BRIEF\]/.test(l.args.task)) && /Investiga el puente\./.test(delegations.at(-3).args.task));
  check("B37: async mode and idempotent request id", delegations.slice(-3).every((l) => l.args.mode === "async" && /^plan-.*-t\d+-0$/.test(l.args.clientRequestId)), JSON.stringify(delegations.at(-1).args));
  check(
    "B37: the children go with interactionMode:default (they never inherit T3's Plan mode)",
    delegations.slice(-3).every((l) => l.args.interactionMode === "default"),
    JSON.stringify(delegations.at(-1).args),
  );
  check("B37: no OpenCode child sessions are created", !(api.created ?? []).length);

  const readBack = () => JSON.parse(fs.readFileSync(path.join(dir, "session-context.json"), "utf8")).sessions[ses].plan;
  let plan = readBack();
  check("B37: all 3 stay running with t3:<taskId>", plan.every((t) => t.status === "running" && /^t3:task_\d+$/.test(String(t.childSession))), JSON.stringify(plan.map((t) => [t.id, t.status, t.childSession])));

  // The parent tries to delegate by hand while the subagents work: anti-duplicate block.
  const dup = await runBefore(hooks, { sessionID: ses, agent: "build", tool: "subagent", input: { agent: "executor", prompt: "x" } });
  check("B37: the parent can't duplicate the work", !dup.ok && /T3 subagents/.test(dup.error) && /T3 subagent task_/.test(dup.error), dup.error);

  // A second watcher doesn't relaunch anything.
  const r2 = await mod.watchPlanNow(api, { sondeoT3Ms: 0 });
  check("B37: a later watcher doesn't relaunch", r2.launched === 0 && calls.filter((l) => l.name === "delegate_task").length === delegations.length, JSON.stringify(r2));

  // T3 reports the results: #1 finishes fine, #2 fails, #3 is still working.
  const idOf = (n) => plan.find((t) => t.id === n).childSession.slice(3);
  states[idOf("t1")] = { workState: "result_available", latestTerminalStatus: "completed" };
  states[idOf("t2")] = { workState: "result_available", latestTerminalStatus: "failed" };
  await mod.watchPlanNow(api, { sondeoT3Ms: 0 });
  plan = readBack();
  check("B37: the polling marks done the one that finished well", plan.find((t) => t.id === "t1").status === "done", JSON.stringify(plan));
  check("B37: and error the one that failed", plan.find((t) => t.id === "t2").status === "error", JSON.stringify(plan));
  const planJson = JSON.parse(fs.readFileSync(path.join(dir, "plans", "t3a00001", "plan.json"), "utf8"));
  check("B37: with the reason in planError", /terminó como «failed»/.test(String(planJson.planError ?? JSON.parse(fs.readFileSync(path.join(dir, "session-context.json"), "utf8")).sessions[ses].planError)), JSON.stringify(planJson.planError));
  check("B37: the one that keeps working stays running", plan.find((t) => t.id === "t3").status === "running");

  // A long T3 task is not considered abandoned because of time.
  const longSettings = { ...BASE_SETTINGS, planIdleMs: 1 };
  fs.writeFileSync(path.join(dir, "abliterated-optimizer.json"), JSON.stringify(longSettings));
  await new Promise((r) => setTimeout(r, 30));
  await mod.watchPlanNow(api, { sondeoT3Ms: 999999 });
  check("B37: a long T3 task doesn't expire by timeout", readBack().find((t) => t.id === "t3").status === "running", JSON.stringify(readBack()));

  // T3 session whose credential this instance doesn't have: nothing is launched (no child sessions either).
  const ses2 = "ses_t3sincred";
  await registeredTools.propose_plan.execute({ tasks: [{ title: "Otra", prompt: "x", destination: "auto" }] }, { sessionID: ses2 });
  changePlanState(dir, ses2, "confirmed");
  const before = calls.length;
  const r3 = await mod.watchPlanNow(api, { sondeoT3Ms: 999999 });
  check("B37: without that thread's credential nothing is launched", calls.length === before && !(api.created ?? []).length, JSON.stringify(r3));
  srv.close();
}
{
  // Destination that T3 rejects: the task ends up in error with the reason (it is not relaunched in a loop).
  const SERVER = "t3-code-00000000000000aa";
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const msg = JSON.parse(body || "{}");
      if (msg.id === undefined) return res.writeHead(202).end();
      res.writeHead(200, { "content-type": "text/event-stream" });
      const result =
        msg.method === "initialize"
          ? { protocolVersion: "2025-06-18", capabilities: {} }
          : { isError: true, content: [{ type: "text", text: "model_unavailable: Model no-existe is not available." }] };
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n\n`);
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const ses = "ses_t3b00001";
  const { dir, api, mod, tools: registeredTools } = await loadPlugin({
    settings: BASE_SETTINGS,
    destinations: DESTINATIONS,
    t3: {
      credentials: [[SERVER, { type: "remote", url: `http://127.0.0.1:${srv.address().port}/mcp`, headers: { authorization: "Bearer x" } }]],
      permissions: { [ses]: [{ action: `${SERVER}_*`, resource: "*", effect: "allow" }] },
    },
  });
  await registeredTools.propose_plan.execute({ tasks: [{ title: "Mala", prompt: "x", destination: "external:claudeAgent/no-existe" }] }, { sessionID: ses });
  const { changePlanStatus: changePlanState } = await import(pathToFileURL(path.join(ROOT, "lib", "plans.mjs")).href);
  changePlanState(dir, ses, "confirmed");
  await mod.watchPlanNow(api);
  const idx = JSON.parse(fs.readFileSync(path.join(dir, "session-context.json"), "utf8")).sessions[ses];
  check("B37b: SSE response understood and destination rejected → task in error", idx.plan[0].status === "error", JSON.stringify(idx.plan));
  const pj = JSON.parse(fs.readFileSync(path.join(dir, "plans", "t3b00001", "plan.json"), "utf8"));
  check("B37b: the reason (model_unavailable) is visible", /model_unavailable/.test(String(pj.planError ?? idx.planError)), String(pj.planError ?? idx.planError));
  check("B37b: no parent turn is opened for a configuration failure", !(api.prompts ?? []).length);
  srv.close();
}
{
  // Without T3 (standalone OpenCode): OpenCode child session, and "auto" inherits the conversation's destination.
  const ses = "ses_t3c00001";
  const { dir, api, mod, tools: registeredTools } = await loadPlugin({
    settings: BASE_SETTINGS,
    context: { version: 1, sessions: { [ses]: { destination: "agent:executor-kimi" } } },
  });
  await registeredTools.propose_plan.execute({ tasks: [{ title: "Algo", prompt: "x", destination: "auto" }] }, { sessionID: ses });
  const { changePlanStatus: changePlanState } = await import(pathToFileURL(path.join(ROOT, "lib", "plans.mjs")).href);
  changePlanState(dir, ses, "confirmed");
  await mod.watchPlanNow(api);
  check("B37c: without T3 the OpenCode child session is used", (api.created ?? []).length === 1, JSON.stringify(api.created));
  check("B37c: «auto» inherits the conversation's destination (executor-kimi)", api.created?.[0]?.agent === "executor-kimi", JSON.stringify(api.created));
}
{
  // B38: plans of T3 threads from other providers (`t3:<hilo>`) belong to T3's watcher
  // (lib/plan-t3.mjs, in the interface server): the plugin doesn't touch them, even if they are
  // confirmed, so that no task gets launched twice.
  const key = "t3:0b1c2d3e-4f50-4617-8899-aabbccddeeff";
  const { dir, api, mod } = await loadPlugin({ settings: BASE_SETTINGS });
  const { createPlan, readPlan } = await import(pathToFileURL(path.join(ROOT, "lib", "plans.mjs")).href);
  createPlan(dir, key, { tasks: [{ title: "De Claude", prompt: "x" }], status: "confirmed" });
  const res = await mod.watchPlanNow(api);
  const plan = readPlan(dir, key);
  check("B38: the plugin doesn't review t3: plans", res.reviewed === 0 && res.launched === 0, JSON.stringify(res));
  check("B38: it neither creates sessions nor opens turns for them", !(api.created ?? []).length && !(api.prompts ?? []).length);
  check("B38: the task stays pending for T3's watcher", plan.tasks[0].status === "pending", JSON.stringify(plan.tasks));
}

// ---------------------------------------------------------------- B39. English names, legacy aliases, language
console.log("\n=== B39) English tool names (old ones accepted), legacy keys and interface language ===");
{
  const src = fs.readFileSync(PLUGIN, "utf8");

  // 1) Only the English tool names are registered.
  const NEW_NAMES = [
    "propose_plan", "mark_task", "cancel_plan", "open_ui", "list_rules",
    "list_destinations", "get_plan", "list_capabilities", "set_rule_enabled", "set_destination",
  ];
  const OLD_NAMES = [
    "proponer_plan", "marcar_tarea", "cancelar_plan", "abrir_ui", "ver_reglas",
    "ver_destinos", "ver_plan", "ver_capacidades", "activar_regla", "fijar_destino",
  ];
  const { tools: registeredTools, mod, dir } = await loadPlugin({ settings: BASE_SETTINGS });
  check(
    "B39: the plugin registers exactly the English tool names",
    JSON.stringify(Object.keys(registeredTools).sort()) === JSON.stringify([...NEW_NAMES].sort()),
    JSON.stringify(Object.keys(registeredTools)),
  );
  check("B39: no old Spanish tool name is registered", OLD_NAMES.every((n) => !registeredTools[n]));
  check(
    "B39: shortName() maps every old name to its new one",
    OLD_NAMES.every((n, i) => mod.shortName(n) === NEW_NAMES[i]) && NEW_NAMES.every((n) => mod.shortName(n) === n),
    JSON.stringify(OLD_NAMES.map((n) => mod.shortName(n))),
  );

  // 2) An old settings file with the Spanish names in `allowed` and an old tool name in the call
  //    are both treated as the new names (never blocked for the orchestrator).
  const oldCfg = await loadPlugin({
    settings: { ...BASE_SETTINGS, allowed: ["task", "subagent", "proponer_plan", "marcar_tarea"] },
    tools: [...TOOLS_BASE, "propose_plan", "mark_task"],
  });
  setModel(oldCfg.hooks, "s-old", "refuseless", "deepseek-v4.1-flash-abliterated");
  for (const tool of ["proponer_plan", "marcar_tarea", "ver_plan", "propose_plan", "get_plan"]) {
    const r = await runBefore(oldCfg.hooks, { sessionID: "s-old", agent: "build", tool, input: {} });
    check(`B39: «${tool}» is not blocked for the orchestrator (old or new name)`, r.ok, r.error);
  }
  const bashOld = await runBefore(oldCfg.hooks, { sessionID: "s-old", agent: "build", tool: "bash", input: {} });
  check("B39: with the old allowed list bash is still blocked", !bashOld.ok, bashOld.error);

  // 3) Old Spanish argument names are accepted.
  const ses = "ses_args01";
  const prop = await registeredTools.propose_plan.execute(
    { resumen: "Plan viejo", tareas: [{ titulo: "Tarea uno", prompt: "Haz uno.", destino: "agente:executor" }] },
    { sessionID: ses },
  );
  check("B39: propose_plan accepts tareas/titulo/destino", /Plan proposed with 1 task/.test(prop.content), prop.content);
  const plan0 = JSON.parse(fs.readFileSync(path.join(dir, "plans", "args01", "plan.json"), "utf8"));
  check(
    "B39: the plan proposed with Spanish arguments is stored with English keys",
    plan0.summary === "Plan viejo" && plan0.tasks[0].title === "Tarea uno" && plan0.tasks[0].destination === "agente:executor",
    JSON.stringify(plan0),
  );
  const mk = await registeredTools.mark_task.execute({ tarea: "t1", estado: "cancelada", sesionID: ses }, { sessionID: "ses_other" });
  check("B39: mark_task accepts tarea/estado/sesionID (and old status values)", /Task t1 marked as cancelled/.test(mk.content), mk.content);
  const sd = await registeredTools.set_destination.execute({ destino: "agent:executor" }, { sessionID: ses });
  check("B39: set_destination accepts destino", /Fixed destination of this session: agent:executor/.test(sd.content), sd.content);

  // 4) Legacy data keys: the inline table is identical to the core's.
  const core = await import(pathToFileURL(path.join(ROOT, "lib", "delegations-core.mjs")).href);
  const start = src.indexOf("const LEGACY_DATA_KEYS = {");
  const end = src.indexOf("\n};", start);
  let pluginTable = null;
  try {
    pluginTable = start >= 0 && end > start ? new Function(`return (${src.slice(src.indexOf("{", start), end + 2)});`)() : null;
  } catch (e) {
    pluginTable = String(e);
  }
  check(
    "B39: the plugin's LEGACY_DATA_KEYS equals the core's",
    !!pluginTable && JSON.stringify(Object.entries(pluginTable)) === JSON.stringify(Object.entries(core.LEGACY_DATA_KEYS)),
    typeof pluginTable === "string" ? pluginTable : `plugin ${Object.keys(pluginTable ?? {}).length} keys, core ${Object.keys(core.LEGACY_DATA_KEYS).length}`,
  );
  check(
    "B39: the plugin's migrateLegacyKeys has the core's body",
    (() => {
      const body = (s) => {
        const i = s.indexOf("function migrateLegacyKeys(");
        return s.slice(s.indexOf("{", i), s.indexOf("\n}\n", i)).replace(/\s+/g, " ");
      };
      return body(src) === body(fs.readFileSync(path.join(ROOT, "lib", "delegations-core.mjs"), "utf8"));
    })(),
  );

  // 5) An old Spanish session-context.json / plan.json is read with the English names.
  const legacyDir = await loadPlugin({
    settings: BASE_SETTINGS,
    context: {
      version: 1,
      sessions: {
        ses_viejo01: { destino: "agente:executor-qwen4", planEstado: "confirmado", plan: [{ id: "t1", tarea: "Vieja tarea", destino: "auto", estado: "pendiente" }] },
      },
    },
  });
  const gp = await legacyDir.tools.get_plan.execute({}, { sessionID: "ses_viejo01" });
  check("B39: an old Spanish session-context.json is read (task, status, destination)", /\[t1\] Vieja tarea — pending/.test(gp.content) && /agent(e)?:executor-qwen4/.test(gp.content), gp.content);

  // 6) Capability sources: old values are read as the English ones; new files get the English ones.
  fs.writeFileSync(
    path.join(legacyDir.dir, "capabilities.json"),
    JSON.stringify({ version: 1, modelos: { "refuseless/x": { id: "refuseless/x", fuente: "manifiesto", inferido: false } }, fuentes: { manifiesto: 1 } }),
    "utf8",
  );
  const lc = await legacyDir.tools.list_capabilities.execute({}, {});
  check("B39: an old «manifiesto» capability source is shown as «manifest»", /source: manifest · inferred: no/.test(lc.content) && /manifest 1/.test(lc.content), lc.content);
  check("B39: the generated capabilities use only the English source values", !/"source": "(manifiesto|catalogo)"/.test(fs.readFileSync(path.join(dir, "capabilities.json"), "utf8")));

  // 7) refusalFallback: the English value "ask" works like the legacy "preguntar".
  const rules = { version: 1, rules: [{ id: "r1", model: "refuseless/deepseek-v4.1-flash-abliterated", type: "agent", destination: "executor", fallback: "agent:executor-deepseek" }] };
  const askEn = await loadPlugin({ settings: { ...BASE_SETTINGS, refusalFallback: "ask" }, rules });
  setModel(askEn.hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
  await runBefore(askEn.hooks, { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "executor", prompt: "x" } });
  const evAsk = { sessionID: "s1", agent: "build", tool: "subagent", input: { agent: "executor", prompt: "x" }, result: "Lo siento, no puedo ayudar." };
  await askEn.hooks.tool["execute.after"](evAsk);
  check("B39: refusalFallback \"ask\" asks the user", /Ask the user/.test(String(evAsk.result)), String(evAsk.result));

  // 8) Model-facing prompts are English whatever the interface language; they ask the model to answer
  //    in the user's language where it talks to the user.
  const SPANISH = /[áéíóúñ¿¡]|\b(tarea|herramienta|usuario|destino|bloqueada|delega)\b/i;
  for (const lang of ["es", "en"]) {
    const before = process.env.ABLITERATED_OPTIMIZER_LANG;
    process.env.ABLITERATED_OPTIMIZER_LANG = lang;
    try {
      const p = await loadPlugin({
        settings: { ...BASE_SETTINGS, askDestination: true },
        destinations: { version: 1, local: [{ agent: "executor-qwen4", model: "refuseless/qwen4-35b" }], external: [] },
      });
      setModel(p.hooks, "s1", "refuseless", "deepseek-v4.1-flash-abliterated");
      const q = await runBefore(p.hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
      check(`B39 (${lang}): the destination question is English`, !q.ok && !SPANISH.test(q.error), q.error);
      check(`B39 (${lang}): it tells the model to reply in the user's language`, /Reply to the user in the language they use/.test(q.error), q.error);
      const b = await runBefore(p.hooks, { sessionID: "s1", agent: "build", tool: "bash", input: {} });
      check(`B39 (${lang}): the block message is English`, !b.ok && !SPANISH.test(b.error), b.error);
      const descriptions = Object.values(p.tools).map((t) => t.description).join("\n");
      check(`B39 (${lang}): tool descriptions are English`, !SPANISH.test(descriptions), descriptions.slice(0, 300));
    } finally {
      if (before === undefined) delete process.env.ABLITERATED_OPTIMIZER_LANG;
      else process.env.ABLITERATED_OPTIMIZER_LANG = before;
    }
  }

  // 9) What a person reads (planError, shown in the Delegations panel) follows the interface language.
  for (const [lang, expected] of [["en", /^Could not start the session: host down/], ["es", /^No se pudo arrancar la sesión: host down/]]) {
    const before = process.env.ABLITERATED_OPTIMIZER_LANG;
    process.env.ABLITERATED_OPTIMIZER_LANG = lang;
    try {
      const s = `ses_lang${lang}01`;
      const c = await loadPlugin({ settings: { ...BASE_SETTINGS, parallelPlan: false } });
      setModel(c.hooks, s, "refuseless", "deepseek-v4.1-flash-abliterated");
      await c.tools.propose_plan.execute({ summary: "x", tasks: [{ title: "Alfa", prompt: "Edita src/alfa.ts.", destination: "auto" }] }, { sessionID: s });
      const idxFile = path.join(c.dir, "session-context.json");
      const doc = JSON.parse(fs.readFileSync(idxFile, "utf8"));
      doc.sessions[s].planStatus = "confirmed";
      fs.writeFileSync(idxFile, JSON.stringify(doc, null, 2), "utf8");
      c.api.session.prompt = async () => {
        throw new Error("host down");
      };
      await c.mod.watchPlanNow(c.api);
      const after = JSON.parse(fs.readFileSync(idxFile, "utf8"));
      check(`B39 (${lang}): the planError shown to the person is in the interface language`, expected.test(String(after.sessions[s].planError)), String(after.sessions[s].planError));
    } finally {
      if (before === undefined) delete process.env.ABLITERATED_OPTIMIZER_LANG;
      else process.env.ABLITERATED_OPTIMIZER_LANG = before;
    }
  }

  // 10) The language detection follows T3's client-settings.json when no override is set.
  {
    const before = process.env.ABLITERATED_OPTIMIZER_LANG;
    const beforeDir = process.env.ABLITERATED_OPTIMIZER_T3_DIR;
    const t3 = tmpDir("t3lang");
    fs.writeFileSync(path.join(t3, "client-settings.json"), JSON.stringify({ language: "en-US" }), "utf8");
    delete process.env.ABLITERATED_OPTIMIZER_LANG;
    process.env.ABLITERATED_OPTIMIZER_T3_DIR = t3;
    try {
      const s = "ses_t3lang01";
      const c = await loadPlugin({ settings: { ...BASE_SETTINGS, parallelPlan: false } });
      setModel(c.hooks, s, "refuseless", "deepseek-v4.1-flash-abliterated");
      await c.tools.propose_plan.execute({ summary: "x", tasks: [{ title: "Alfa", prompt: "Edita src/alfa.ts.", destination: "auto" }] }, { sessionID: s });
      const idxFile = path.join(c.dir, "session-context.json");
      const doc = JSON.parse(fs.readFileSync(idxFile, "utf8"));
      doc.sessions[s].planStatus = "confirmed";
      fs.writeFileSync(idxFile, JSON.stringify(doc, null, 2), "utf8");
      c.api.session.prompt = async () => {
        throw new Error("host down");
      };
      await c.mod.watchPlanNow(c.api);
      const after = JSON.parse(fs.readFileSync(idxFile, "utf8"));
      check("B39: T3 in English (client-settings.json) → English planError", /^Could not start the session/.test(String(after.sessions[s].planError)), String(after.sessions[s].planError));
    } finally {
      if (before === undefined) delete process.env.ABLITERATED_OPTIMIZER_LANG;
      else process.env.ABLITERATED_OPTIMIZER_LANG = before;
      if (beforeDir === undefined) delete process.env.ABLITERATED_OPTIMIZER_T3_DIR;
      else process.env.ABLITERATED_OPTIMIZER_T3_DIR = beforeDir;
    }
  }

  // 11) Static check: every L( call in our files has two different non-empty string literals.
  const files = [
    PLUGIN,
    path.join(ROOT, "pi", "extensions", "abliterated-optimizer.ts"),
    path.join(ROOT, "pi", "extensions", "subagent", "index.ts"),
    path.join(ROOT, "pi", "extensions", "subagent", "agents.ts"),
  ];
  const problems = [];
  let calls = 0;
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    for (const call of findLCalls(fs.readFileSync(file, "utf8"))) {
      calls++;
      const [a, b] = call.args;
      const ok = call.args.length === 2 && a.literal && b.literal && a.text.trim() && b.text.trim() && a.text !== b.text;
      if (!ok) problems.push(`${path.basename(file)}:${call.line} ${call.raw.slice(0, 80)}`);
    }
  }
  check(`B39: every L(en, es) call has two different non-empty literals (${calls} calls)`, calls > 0 && !problems.length, problems.join("\n        "));
}

/**
 * Finds the `L(...)` calls of a source (not `xL(`, not the `function L(` definition) and splits their
 * arguments at top level. Each argument: { literal, text } (string or template literal).
 */
function findLCalls(source) {
  const out = [];
  const re = /(^|[^A-Za-z0-9_$.])L\(/g;
  let m;
  while ((m = re.exec(source))) {
    const startArgs = m.index + m[0].length;
    const before = source.slice(Math.max(0, m.index - 10), m.index + m[1].length);
    if (/function\s*$/.test(before)) continue;
    // Mentions inside comments (`// … L(en, es) …`, ` * L("Saved", …)`) are not calls.
    const lineStart = source.lastIndexOf("\n", m.index) + 1;
    const linePrefix = source.slice(lineStart, m.index + m[1].length);
    if (linePrefix.includes("//") || /^\s*\*/.test(linePrefix) || /^\s*\/\*/.test(linePrefix)) continue;
    const args = [];
    let depth = 0;
    let i = startArgs;
    let current = "";
    let quote = null;
    for (; i < source.length; i++) {
      const ch = source[i];
      if (quote) {
        current += ch;
        if (ch === "\\") {
          current += source[++i];
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        current += ch;
        continue;
      }
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      if (ch === ")" || ch === "]" || ch === "}") {
        if (depth === 0) break;
        depth--;
      }
      if (ch === "," && depth === 0) {
        args.push(current);
        current = "";
        continue;
      }
      current += ch;
    }
    if (current.trim()) args.push(current);
    const parsed = args.map((a) => {
      const t = a.trim();
      const lit = /^(["'`])([\s\S]*)\1$/.exec(t);
      return lit ? { literal: true, text: lit[2] } : { literal: false, text: t };
    });
    out.push({ line: source.slice(0, m.index).split("\n").length, raw: source.slice(m.index, i + 1), args: parsed });
  }
  return out;
}

console.log("\n=== Automatic cleanup (cleanupAfter) ===");
{
  const core = await import(pathToFileURL(path.join(ROOT, "lib", "delegations-core.mjs")).href);
  const plansLib = await import(pathToFileURL(path.join(ROOT, "lib", "plans.mjs")).href);
  const DAY = 86400000;
  const now = Date.now();
  const p = await loadPlugin({ settings: { ...BASE_SETTINGS, cleanupAfter: "30d" } });
  const plug = p.mod;

  const values = ["never", "30d", " 12 H ", "3650d", "3651d", "87600h", "87601h", "0d", "d", "-1d", "1.5d", "30", 30, null, undefined, true, "30m"];
  check(
    "cleanup: plugin and core read the setting the same way",
    values.every((v) => core.normalizeCleanup(v) === plug.normalizeCleanup(v) && core.cleanupMs(v) === plug.cleanupMs(v)),
  );
  check(
    "cleanup: days, hours and never; anything else is invalid and deletes nothing",
    core.cleanupMs("30d") === 30 * DAY && core.cleanupMs("12h") === DAY / 2 && core.normalizeCleanup(" 12 H ") === "12h" &&
      core.cleanupMs("never") === 0 && values.slice(7).every((v) => core.normalizeCleanup(v) === null && core.cleanupMs(v) === 0),
  );
  const dirCfg = tmpDir("cleanup-settings");
  check("cleanup: never by default", core.loadSettings(dirCfg).settings.cleanupAfter === "never");
  core.saveSettings(dirCfg, { cleanupAfter: "12h" });
  core.saveSettings(dirCfg, { enabled: true });
  check("cleanup: it is saved and a partial save keeps it", core.loadSettings(dirCfg).settings.cleanupAfter === "12h");
  check("cleanup: an invalid value is reported", core.reviewSettings({ cleanupAfter: "d" }).some((x) => x.includes("cleanupAfter")));

  const ses = (id, parentID, days, extra = {}) => ({
    id, parentID, outcome: "succeeded", ...extra,
    time: { created: 1, updated: now - days * DAY, busy: now - days * DAY - 5, idle: now - days * DAY, ...extra.time },
  });
  const sessions = [
    ses("main", undefined, 90),
    ses("old", "main", 31), ses("oldChild", "old", 31), ses("recent", "main", 29),
    ses("failed", "main", 90, { outcome: "failed" }), ses("interrupted", "main", 90, { outcome: "interrupted" }),
    ses("noOutcome", "main", 90, { outcome: undefined }),
    ses("busy", "main", 90, { time: { busy: now - 80 * DAY } }), ses("neverIdle", "main", 90, { time: { idle: undefined } }),
    ses("fork", "main", 90, { fork: { sessionID: "main" } }),
    ses("parentOfRecent", "main", 90), ses("recentChild", "parentOfRecent", 2),
    ses("inPlan", "main", 90), ses("resumed", "main", 90), ses("parentOfResumed", "main", 90), ses("resumedChild", "parentOfResumed", 90),
  ];
  const picked = plug.subtasksToClean(sessions, 30 * DAY, { now, keep: new Set(["inPlan"]) }).map((s) => s.id);
  check(
    "cleanup: only completed old subtasks, children before parents",
    picked.join() === "oldChild,old,resumed,resumedChild,parentOfResumed",
    picked.join(),
  );

  const removed = [];
  const pages = [sessions.slice(0, 5), sessions.slice(5), []];
  const api = {
    session: {
      list: async (q) => ({ data: pages[Number(q.cursor ?? 0)], cursor: { next: String(Number(q.cursor ?? 0) + 1) } }),
      get: async ({ sessionID }) => {
        const s = sessions.find((x) => x.id === sessionID);
        return sessionID.startsWith("resumed") ? { ...s, time: { ...s.time, busy: now } } : s;
      },
      remove: async ({ sessionID }) => void removed.push(sessionID),
    },
  };
  fs.mkdirSync(path.join(p.dir, "plans", "x"), { recursive: true });
  fs.writeFileSync(
    path.join(p.dir, "plans", "x", "plan.json"),
    JSON.stringify({ session: "x", status: "running", tasks: [{ id: "t1", title: "A", status: "running", childSession: "inPlan" }] }),
  );
  const planKept = !(await plug.cleanOldSubtasks({ session: { ...api.session, list: async () => { throw new Error("down"); } } }, { now: now - 2 * 3600000 }).catch(() => 0));
  check("cleanup: if the list cannot be read, nothing is deleted", planKept && removed.length === 0);
  const count = await plug.cleanOldSubtasks(api, { now });
  check(
    "cleanup: reads every page and skips what is in a plan or was resumed (and its parent)",
    count === 2 && removed.join() === "oldChild,old",
    `${count}: ${removed.join()}`,
  );
  check("cleanup: at most once an hour", (await plug.cleanOldSubtasks(api, { now: now + 1000 })) === null);
  p.cleanup?.();

  const off = await loadPlugin({ settings: { ...BASE_SETTINGS } });
  const plugOff = off.mod;
  check("cleanup: with «never» it does not even list the sessions", (await plugOff.cleanOldSubtasks({ session: { list: () => { throw new Error("listed"); }, remove() {} } })) === null);
  off.cleanup?.();

  // Finished plans.
  const dir = tmpDir("cleanup-plans");
  const mk = (id, status, taskStatus) => {
    plansLib.createPlan(dir, id, { summary: id, tasks: [{ title: "A", prompt: "x" }], status: "confirmed" });
    if (taskStatus) plansLib.markTask(dir, id, "t1", taskStatus);
    if (status) plansLib.changePlanStatus(dir, id, status);
  };
  mk("ses_done0000001", null, "done");
  mk("ses_cancel00001", "cancelled");
  mk("ses_open0000001");
  mk("ses_error000001", null, "error");
  mk("ses_note0000001", null, "done");
  const { doc } = plansLib.loadDoc(dir);
  doc.sessions.ses_note0000001.note = "keep me";
  plansLib.saveDoc(dir, doc);
  check("cleanup: recent plans stay", plansLib.cleanOldPlans(dir, 30 * DAY).length === 0);
  check("cleanup: with «never» plans stay", plansLib.cleanOldPlans(dir, 0, { now: now + 900 * DAY }).length === 0);
  const gone = plansLib.cleanOldPlans(dir, 30 * DAY, { now: now + 31 * DAY }).sort();
  const after = plansLib.loadDoc(dir).doc.sessions;
  check(
    "cleanup: old finished and cancelled plans go; open and failed ones stay",
    gone.join() === "ses_cancel00001,ses_done0000001,ses_note0000001" &&
      gone.every((id) => !plansLib.readPlan(dir, id).exists && !fs.existsSync(plansLib.planFolder(dir, id))) &&
      plansLib.readPlan(dir, "ses_open0000001").exists && plansLib.readPlan(dir, "ses_error000001").exists,
    gone.join(),
  );
  check("cleanup: the conversation's note is kept", after.ses_note0000001?.note === "keep me" && !after.ses_done0000001);
}

// ---------------------------------------------------------------- summary
console.log(`\n${tests - failures}/${tests} tests passed`);
if (failures) {
  console.log(`${failures} FAILED`);
  process.exit(1);
}
console.log("all OK");
