#!/usr/bin/env node
// Existing assertions check the Spanish interface texts; checks for English set it themselves.
process.env.ABLITERATED_OPTIMIZER_LANG ??= "es";
// tests/pi-smoke.mjs — smoke test of the Pi extension, installing NOTHING.
//
// Simulated contract: pi-coding-agent 1.10.0
//   - `pi.on("tool_call", (event, ctx) => ({ block, reason }))`; `event` = { toolName, input }
//     and `input` is mutable (arguments are changed by mutating `event.input`).
//   - `pi.on("before_agent_start", (event, ctx) => ({ systemPrompt }))`.
//   - `ctx.model` = { provider, id }.
//   - The subagents tool is `subagent` with { agent, task, tasks, chain, ... }: it has NO
//     per-call `model` (the model comes from the subagent's .md).
//
// The extension is TypeScript: it is copied to a temporary folder and imported using Node's native
// type stripping (>=22.6). The `@earendil-works/pi-coding-agent` module is replaced by
// a mock inside the tmp's node_modules, so nothing needs to be installed.
//
// Covers: no delegations.json (pairs + classic marker), agent rule (and priority over
// pairs), respectedAgents, model rule (with and without per-call `model`, with fallback and with an
// agent whose .md sets the model), external rule with and without fallback, corrupt file,
// enabled:false, reload by mtime and deactivation in subagent processes.
//
// Usage:  node tests/pi-smoke.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const EXT = path.join(ROOT, "pi", "extensions", "abliterated-optimizer.ts");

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

function tmpDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `delegar-pi-${label}-`));
}

/** Mock of the @earendil-works/pi-coding-agent module (only what the extension uses). */
const MOCK_PI = `export function getAgentDir() {
  return process.env.PI_MOCK_AGENT_DIR || process.cwd();
}
export function parseFrontmatter(text) {
  return { frontmatter: {}, body: text };
}
`;

let counter = 0;

/**
 * Creates a temporary folder that mimics Pi's agent folder and loads the extension with a
 * fake `pi` that captures the hooks.
 *
 * @param {object} o
 * @param {object|string} [o.settings]  contents of abliterated-optimizer.json
 * @param {object|string} [o.rules]    contents of delegations.json
 * @param {object} [o.agents]           .md name -> { name, model }
 * @param {boolean} [o.subagentProcess]   simulates being inside a subagent (PI_ABLITERATED_OPTIMIZER_SUBAGENT=1)
 */
async function load({ settings, rules, agents: agents, subagentProcess: subagentProcess = false } = {}) {
  const dir = tmpDir("ext");
  const extDir = path.join(dir, "extensions");
  fs.mkdirSync(extDir, { recursive: true });
  fs.copyFileSync(EXT, path.join(extDir, "abliterated-optimizer.ts"));

  // The .ts is imported as ESM: package.json + node_modules with the mock.
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));
  const mockDir = path.join(dir, "node_modules", "@earendil-works", "pi-coding-agent");
  fs.mkdirSync(mockDir, { recursive: true });
  fs.writeFileSync(
    path.join(mockDir, "package.json"),
    JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "0.0.0-mock", type: "module", main: "index.js" }),
  );
  fs.writeFileSync(path.join(mockDir, "index.js"), MOCK_PI);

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
  if (agents) {
    const agentsDir = path.join(dir, "agents");
    fs.mkdirSync(agentsDir, { recursive: true });
    for (const [file, info] of Object.entries(agents)) {
      const lines = ["---", `name: ${info.name}`, "description: test"];
      if (info.model) lines.push(`model: ${info.model}`);
      lines.push("---", "", "Subagent prompt.");
      fs.writeFileSync(path.join(agentsDir, `${file}.md`), `${lines.join("\n")}\n`);
    }
  }

  process.env.PI_MOCK_AGENT_DIR = dir;
  if (subagentProcess) process.env.PI_ABLITERATED_OPTIMIZER_SUBAGENT = "1";
  else delete process.env.PI_ABLITERATED_OPTIMIZER_SUBAGENT;

  const hooks = {};
  const pi = {
    on: (title, fn) => {
      hooks[title] = fn;
      return () => {};
    },
    registerTool: () => {},
  };
  const url = `${pathToFileURL(path.join(extDir, "abliterated-optimizer.ts")).href}?v=${++counter}`;
  const mod = await import(url);
  mod.default(pi);
  return { dir, hooks, url };
}

/** Simulated Pi context with a specific model. */
function ctxFor(dir, provider, id) {
  return { model: { provider, id }, cwd: dir, hasUI: false, mode: "tui" };
}

/** Runs the tool_call hook and returns { blocked, reason, input }. */
function toolCall(hooks, ctx, toolName, input = {}) {
  const event = { toolName, input, toolCallId: "t1" };
  const ret = hooks.tool_call(event, ctx);
  return { blocked: Boolean(ret?.block), reason: ret?.reason ?? "", input: event.input, ret };
}

const BASE_SETTINGS = {
  enabled: true,
  provider: "refuseless",
  mark: "abliterated",
  pairs: {
    "deepseek-v4.1-flash-1017-abliterated": "executor-deepseek",
    "deepseek-v4.1-flash-abliterated-fast": "executor-deepseek",
  },
};

// ---------------------------------------------------------------- P1. no rules
console.log("\n=== P1) Without delegations.json: pairs + marker (classic behavior) ===");
{
  const { dir, hooks } = await load({ settings: BASE_SETTINGS });
  const ctx = ctxFor(dir, "refuseless", "deepseek-v4.1-flash-1017-abliterated");

  const block = toolCall(hooks, ctx, "bash", { command: "ls" });
  check("bash is blocked", block.blocked, JSON.stringify(block.ret));
  check("the message points to executor-deepseek", /executor-deepseek/.test(block.reason), block.reason);

  const sub = toolCall(hooks, ctx, "subagent", { agent: "executor", task: "x" });
  check("subagent is not blocked", !sub.blocked);
  check("rewrites input.agent", sub.input.agent === "executor-deepseek", JSON.stringify(sub.input));

  const reviewer = toolCall(hooks, ctx, "subagent", { agent: "reviewer", task: "x" });
  check("classic: reviewer is not touched", reviewer.input.agent === "reviewer", JSON.stringify(reviewer.input));

  const tasks = toolCall(hooks, ctx, "subagent", { tasks: [{ agent: "executor", task: "a" }, { agent: "reviewer", task: "b" }] });
  check("rewrites tasks[].agent", tasks.input.tasks[0].agent === "executor-deepseek", JSON.stringify(tasks.input.tasks));
  check("does not touch foreign tasks[]", tasks.input.tasks[1].agent === "reviewer", JSON.stringify(tasks.input.tasks));

  const chain = toolCall(hooks, ctx, "subagent", { chain: [{ agent: "executor", task: "a" }] });
  check("rewrites chain[].agent", chain.input.chain[0].agent === "executor-deepseek", JSON.stringify(chain.input.chain));

  const allowed = toolCall(hooks, ctx, "todowrite", {});
  check("todowrite passes", !allowed.blocked);

  const mark = toolCall(hooks, ctxFor(dir, "refuseless", "glm-5.3-abliterated"), "read", { path: "a" });
  check("the marker uses the default subagent", mark.blocked && /"executor"/.test(mark.reason), mark.reason);

  const foreign = toolCall(hooks, ctxFor(dir, "anthropic", "claude-x"), "bash", {});
  check("another provider is not blocked", !foreign.blocked);

  const prompt = hooks.before_agent_start({ systemPrompt: "base" }, ctx);
  check("before_agent_start adds instructions", /executor-deepseek/.test(prompt?.systemPrompt ?? ""), prompt?.systemPrompt);
  check("the system prompt keeps the original", (prompt?.systemPrompt ?? "").startsWith("base"), prompt?.systemPrompt?.slice(0, 40));

  const noModel = toolCall(hooks, { cwd: dir }, "bash", {});
  check("without a model it does nothing", !noModel.blocked);
}

// ---------------------------------------------------------------- P2. agent rule
console.log("\n=== P2) Agent-type rule (wins over pairs) ===");
{
  const { dir, hooks } = await load({
    settings: { ...BASE_SETTINGS, pairs: { "glm-5.3-abliterated": "executor" } },
    rules: { version: 1, rules: [{ id: "r-a", model: "refuseless/glm-5.3-abliterated", type: "agent", destination: "executor-qwen4" }] },
  });
  const ctx = ctxFor(dir, "refuseless", "glm-5.3-abliterated");

  const block = toolCall(hooks, ctx, "bash", {});
  check("blocks", block.blocked, JSON.stringify(block.ret));
  check("the message points to the rule's destination", /executor-qwen4/.test(block.reason), block.reason);

  const sub = toolCall(hooks, ctx, "subagent", { agent: "executor", task: "x" });
  check("rewrites input.agent to the destination", sub.input.agent === "executor-qwen4", JSON.stringify(sub.input));
  check("does not add a model (it does not exist in the tool)", !("model" in sub.input), JSON.stringify(sub.input));

  const reviewer = toolCall(hooks, ctx, "subagent", { agent: "reviewer", task: "x" });
  check("with a rule reviewer is also rewritten", reviewer.input.agent === "executor-qwen4", JSON.stringify(reviewer.input));

  const already = toolCall(hooks, ctx, "subagent", { agent: "executor-qwen4", task: "x" });
  check("if it is already the destination nothing changes", already.input.agent === "executor-qwen4", JSON.stringify(already.input));

  const noKey = toolCall(hooks, ctx, "subagent", { task: "x" });
  check("without agent the key is not invented", !("agent" in noKey.input), JSON.stringify(noKey.input));

  const other = toolCall(hooks, ctxFor(dir, "refuseless", "kimi-k3.1-pro-abliterated"), "bash", {});
  check("a model with no rule or pair falls back to the marker", other.blocked && /"executor"/.test(other.reason), other.reason);
}

// ---------------------------------------------------------------- P3. respectedAgents
console.log("\n=== P3) respectedAgents ===");
{
  const { dir, hooks } = await load({
    settings: { ...BASE_SETTINGS, respectedAgents: ["reviewer"] },
    rules: { version: 1, rules: [{ id: "r-a", model: "refuseless/glm-5.3-abliterated", type: "agent", destination: "executor-qwen4" }] },
  });
  const ctx = ctxFor(dir, "refuseless", "glm-5.3-abliterated");
  const respected = toolCall(hooks, ctx, "subagent", { agent: "reviewer", task: "x" });
  check("reviewer is not rewritten", respected.input.agent === "reviewer", JSON.stringify(respected.input));
  const other = toolCall(hooks, ctx, "subagent", { agent: "build", task: "x" });
  check("the rest are rewritten", other.input.agent === "executor-qwen4", JSON.stringify(other.input));
}

// ---------------------------------------------------------------- P4. model rule
console.log("\n=== P4) Model-type rule (no per-call `model` in Pi) ===");
{
  // 4a) Without fallback and without any agent with that model: it cannot be rewritten.
  const { dir, hooks } = await load({
    settings: BASE_SETTINGS,
    rules: {
      version: 1,
      rules: [{ id: "r-m", model: "refuseless/glm-5.3-flash-abliterated", type: "model", destination: "refuseless/deepseek-v4.1-flash-fast" }],
    },
  });
  const ctx = ctxFor(dir, "refuseless", "glm-5.3-flash-abliterated");
  const block = toolCall(hooks, ctx, "edit", {});
  check("blocks", block.blocked, JSON.stringify(block.ret));
  check("the message names the destination model", /refuseless\/deepseek-v4\.1-flash-fast/.test(block.reason), block.reason);
  check("the message explains that the model goes in the .md", /frontmatter/.test(block.reason), block.reason);

  const sub = toolCall(hooks, ctx, "subagent", { agent: "executor", task: "x" });
  check("does not change the agent (there is no local destination)", sub.input.agent === "executor", JSON.stringify(sub.input));
  check("does not add a model to the input", !("model" in sub.input), JSON.stringify(sub.input));

  // 4b) With fallback: it is used as the agent.
  const b = await load({
    settings: BASE_SETTINGS,
    rules: {
      version: 1,
      rules: [
        { id: "r-mf", model: "refuseless/glm-5.3-flash-abliterated", type: "model", destination: "refuseless/deepseek-v4.1-flash-fast", fallback: "executor-deepseek" },
      ],
    },
  });
  const ctxB = ctxFor(b.dir, "refuseless", "glm-5.3-flash-abliterated");
  const subB = toolCall(b.hooks, ctxB, "subagent", { agent: "executor", task: "x" });
  check("with fallback: rewrites to the fallback", subB.input.agent === "executor-deepseek", JSON.stringify(subB.input));
  const msgB = toolCall(b.hooks, ctxB, "bash", {});
  check("the message names the fallback", /executor-deepseek/.test(msgB.reason), msgB.reason);

  // 4c) Without fallback but with an agent whose .md sets that model: that agent is used.
  const c = await load({
    settings: BASE_SETTINGS,
    rules: {
      version: 1,
      rules: [{ id: "r-mc", model: "refuseless/glm-5.3-flash-abliterated", type: "model", destination: "refuseless/deepseek-v4.1-flash-fast" }],
    },
    agents: {
      "executor": { name: "executor" },
      "executor-rapido": { name: "executor-rapido", model: "refuseless/deepseek-v4.1-flash-fast" },
    },
  });
  const ctxC = ctxFor(c.dir, "refuseless", "glm-5.3-flash-abliterated");
  const subC = toolCall(c.hooks, ctxC, "subagent", { agent: "executor", task: "x" });
  check("finds the agent with that model", subC.input.agent === "executor-rapido", JSON.stringify(subC.input));
  const msgC = toolCall(c.hooks, ctxC, "bash", {});
  check("the message names that agent", /executor-rapido/.test(msgC.reason), msgC.reason);
}

// ---------------------------------------------------------------- P5. external rule
console.log("\n=== P5) External-type rule (there is no delegate_task in Pi) ===");
{
  // 5a) With fallback.
  const a = await load({
    settings: BASE_SETTINGS,
    rules: {
      version: 1,
      rules: [{ id: "r-e", model: "refuseless/kimi-k3.1-pro-abliterated", type: "external", destination: "claudeAgent/", fallback: "executor-qwen4" }],
    },
  });
  const ctxA = ctxFor(a.dir, "refuseless", "kimi-k3.1-pro-abliterated");
  const block = toolCall(a.hooks, ctxA, "bash", {});
  check("blocks", block.blocked, JSON.stringify(block.ret));
  check("the message names the external destination", /claudeAgent\//.test(block.reason), block.reason);
  check("the message mentions delegate_task as nonexistent", /delegate_task/.test(block.reason), block.reason);
  check("the message offers plan B", /executor-qwen4/.test(block.reason), block.reason);

  const sub = toolCall(a.hooks, ctxA, "subagent", { agent: "executor", task: "x" });
  check("uses the fallback as the agent", sub.input.agent === "executor-qwen4", JSON.stringify(sub.input));
  check("does not invent target/providerInstanceId", !("target" in sub.input), JSON.stringify(sub.input));
  check("does not add a model", !("model" in sub.input), JSON.stringify(sub.input));

  // 5b) Without fallback: the fallback subagent is used (the model is never left without a route).
  const b = await load({
    settings: { ...BASE_SETTINGS, defaultSubagent: "executor-deepseek" },
    rules: {
      version: 1,
      rules: [{ id: "r-e2", model: "refuseless/kimi-k3.1-pro-abliterated", type: "external", destination: "claudeAgent/" }],
    },
  });
  const ctxB = ctxFor(b.dir, "refuseless", "kimi-k3.1-pro-abliterated");
  const subB = toolCall(b.hooks, ctxB, "subagent", { agent: "executor", task: "x" });
  check("without fallback rewrites to the fallback subagent", subB.input.agent === "executor-deepseek", JSON.stringify(subB.input));
  const msgB = toolCall(b.hooks, ctxB, "bash", {});
  check("still blocks", msgB.blocked, JSON.stringify(msgB.ret));
  check("the message names the fallback subagent", /reserve subagent/.test(msgB.reason), msgB.reason);
  check("the message names the fallback agent", /executor-deepseek/.test(msgB.reason), msgB.reason);
}

// ---------------------------------------------------------------- P5b. defaultPairs
console.log("\n=== P5b) defaultPairs when the file has no pairs ===");
{
  const a = await load({
    settings: { enabled: true, provider: "refuseless", mark: "abliterated", defaultPairs: { "qwen4-35b-abliterated": "executor-qwen4" } },
  });
  const ctx = ctxFor(a.dir, "refuseless", "qwen4-35b-abliterated");
  const sub = toolCall(a.hooks, ctx, "subagent", { agent: "executor", task: "x" });
  check("applies the pair from defaultPairs", sub.input.agent === "executor-qwen4", JSON.stringify(sub.input));

  const b = await load({ settings: { enabled: true, provider: "refuseless", mark: "abliterated" } });
  const ctxB = ctxFor(b.dir, "refuseless", "kimi-k3.1-pro-abliterated");
  const subB = toolCall(b.hooks, ctxB, "subagent", { agent: "executor", task: "x" });
  check("without pairs or defaultPairs uses DEFAULT_PAIRS", subB.input.agent === "executor-kimi", JSON.stringify(subB.input));
}

// ---------------------------------------------------------------- P6. corrupt
console.log("\n=== P6) corrupt delegations.json ===");
{
  const { dir, hooks } = await load({ settings: BASE_SETTINGS, rules: "{ this is not json" });
  const ctx = ctxFor(dir, "refuseless", "deepseek-v4.1-flash-1017-abliterated");
  const r = toolCall(hooks, ctx, "bash", {});
  check("behaves like pairs+marker", r.blocked && /executor-deepseek/.test(r.reason), r.reason);
  const sub = toolCall(hooks, ctx, "subagent", { agent: "executor", task: "x" });
  check("the pairs keep working", sub.input.agent === "executor-deepseek", JSON.stringify(sub.input));
}

// ---------------------------------------------------------------- P7. enabled:false
console.log("\n=== P7) enabled:false ===");
{
  const { dir, hooks } = await load({
    settings: { enabled: false },
    rules: { version: 1, rules: [{ id: "r-1", model: "refuseless/x-abliterated", type: "agent", destination: "executor" }] },
  });
  const r = toolCall(hooks, ctxFor(dir, "refuseless", "x-abliterated"), "bash", {});
  check("also disables the rules", !r.blocked, JSON.stringify(r.ret));
}

// ---------------------------------------------------------------- P8. subagent process
console.log("\n=== P8) inside a subagent (PI_ABLITERATED_OPTIMIZER_SUBAGENT=1) ===");
{
  const { hooks } = await load({ settings: BASE_SETTINGS, subagentProcess: true });
  check("the extension registers no hooks", !hooks.tool_call && !hooks.before_agent_start, JSON.stringify(Object.keys(hooks)));
  delete process.env.PI_ABLITERATED_OPTIMIZER_SUBAGENT;
}

// ---------------------------------------------------------------- P9. mtime
console.log("\n=== P9) reload by mtime ===");
{
  const { dir, hooks } = await load({
    settings: BASE_SETTINGS,
    rules: {
      version: 1,
      rules: [{ id: "r-off", model: "refuseless/glm-5.3-abliterated", type: "agent", destination: "executor-qwen4", enabled: false }],
    },
  });
  const ctx = ctxFor(dir, "refuseless", "glm-5.3-abliterated");
  const before = toolCall(hooks, ctx, "bash", {});
  check("disabled rule: falls back to the marker", /"executor"/.test(before.reason), before.reason);

  fs.writeFileSync(
    path.join(dir, "delegations.json"),
    JSON.stringify({ version: 1, rules: [{ id: "r-n", model: "refuseless/glm-5.3-abliterated", type: "agent", destination: "executor-qwen4" }] }),
  );
  const future = new Date(Date.now() + 2000);
  fs.utimesSync(path.join(dir, "delegations.json"), future, future);
  const after = toolCall(hooks, ctx, "bash", {});
  check("the new rule is applied without restarting", /executor-qwen4/.test(after.reason), after.reason);
}

// ---------------------------------------------------------------- P10. language
console.log("\n=== P10) model-facing text is English in any language; legacy keys still read ===");
{
  const prevLang = process.env.ABLITERATED_OPTIMIZER_LANG;
  for (const lang of ["es", "en"]) {
    process.env.ABLITERATED_OPTIMIZER_LANG = lang;
    const a = await load({
      settings: BASE_SETTINGS,
      rules: {
        version: 1,
        rules: [{ id: "r-x", model: "refuseless/kimi-k3.1-pro-abliterated", type: "external", destination: "claudeAgent/" }],
      },
    });
    const ctx = ctxFor(a.dir, "refuseless", "kimi-k3.1-pro-abliterated");
    const block = toolCall(a.hooks, ctx, "bash", {});
    check(`[${lang}] the block message is English`, /^Tool "bash" blocked: this session uses the model/.test(block.reason), block.reason);
    check(`[${lang}] the block message has no Spanish`, !/[áéíóúñ¿¡]|Herramienta|Delega |subagente/.test(block.reason), block.reason);
    const ret = a.hooks.before_agent_start({ systemPrompt: "BASE" }, ctx);
    const sp = String(ret?.systemPrompt ?? "");
    check(`[${lang}] the system prompt is English`, /\[Automatic delegation active\]/.test(sp) && /Delegate all research/.test(sp), sp);
    check(`[${lang}] the system prompt asks to reply in the user's language`, /Reply to the user in the language they use\./.test(sp), sp);
    check(`[${lang}] the system prompt has no Spanish`, !/[áéíóúñ¿¡]|Delegación|Delega |subagente/.test(sp), sp);
  }
  if (prevLang === undefined) delete process.env.ABLITERATED_OPTIMIZER_LANG;
  else process.env.ABLITERATED_OPTIMIZER_LANG = prevLang;

  // Old Spanish settings and rule keys are still read.
  const legacy = await load({
    settings: { enabled: true, proveedor: "refuseless", marca: "abliterated", pares: { "qwen4-35b-abliterated": "executor-qwen4" }, respetarAgentes: ["reviewer"] },
  });
  const ctxL = ctxFor(legacy.dir, "refuseless", "qwen4-35b-abliterated");
  const subL = toolCall(legacy.hooks, ctxL, "subagent", { agent: "executor", task: "x" });
  check("legacy `pares` is applied", subL.input.agent === "executor-qwen4", JSON.stringify(subL.input));
  const subR = toolCall(legacy.hooks, ctxL, "subagent", { agent: "reviewer", task: "x" });
  check("legacy `respetarAgentes` is respected", subR.input.agent === "reviewer", JSON.stringify(subR.input));
  const legacyRule = await load({
    settings: BASE_SETTINGS,
    rules: { version: 1, rules: [{ id: "r-l", model: "refuseless/glm-5.3-abliterated", tipo: "agente", destino: "executor-qwen4" }] },
  });
  const ctxR = ctxFor(legacyRule.dir, "refuseless", "glm-5.3-abliterated");
  const blockR = toolCall(legacyRule.hooks, ctxR, "bash", {});
  check("legacy rule keys (tipo/destino, type agente) are read", blockR.blocked && /executor-qwen4/.test(blockR.reason), blockR.reason);
}

// ---------------------------------------------------------------- summary
console.log(`\n${testCount - failures}/${testCount} tests passed`);
if (failures) {
  console.log(`${failures} FAILED`);
  process.exit(1);
}
console.log("all OK");
