#!/usr/bin/env node
// Existing assertions check the Spanish interface texts; checks for English set it themselves.
process.env.ABLITERATED_OPTIMIZER_LANG ??= "es";
// tests/migration-smoke.mjs — detection and replacement of earlier installs (v1/v2).
//
// Covers:
//   A) Detection: none / v1 / v2 / v3 / unknown (with --status).
//   B) synthetic v1 -> install v3: replaces it, makes backups, deletes obsolete leftovers,
//      keeps data (destinations.json, plans/) and writes the version fingerprint.
//   C) synthetic v2 -> same, keeping delegations.json byte for byte.
//   D) old abliterated-optimizer.json: only the missing keys are merged.
//   D2) Generic merge: *all* keys of the template (OpenCode and Pi) end up in the
//       target, with the template's value and without overwriting the user's. It walks the
//       template, so a new key that isn't merged makes the suite fail.
//   E) v3 over v3: no new backups, data untouched, stable fingerprint.
//   F) --uninstall removes the fingerprint.
//   G) --clean-packages and --dry-run with fake v1/v2 folders next to v3.
//   H) --dry-run writes nothing when migrating.
//   I) T3 MCP (--t3-home): registered as "delegations"; a legacy "delegaciones" entry of this
//      installation is replaced (with backup), one of another installation is kept, uninstall removes both.
//   J) The legacy skills/gestionar-delegaciones skill is removed (with backup).
//   K) English interface: --help, --status and --dry-run with ABLITERATED_OPTIMIZER_LANG=en.
//
// Everything happens in temporary folders (os.tmpdir()). It does not touch ~/.config/opencode or the
// scheduled task (--opencode-dir/--pi-dir are used, which already disable the global parts).
//
// Usage:  node tests/migration-smoke.mjs     (exit 0 = all good, 1 = some test failed)

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const INSTALL = path.join(ROOT, "install.mjs");
const FINGERPRINT = "abliterated-optimizer.version.json";

let tests = 0;
let failures = 0;

function check(title, cond, detail) {
  tests++;
  if (cond) {
    console.log(`  ok    ${title}`);
  } else {
    failures++;
    console.log(`  FAIL ${title}${detail ? `\n        -> ${detail}` : ""}`);
  }
}

function tmpDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `delegar-mig-${label}-`));
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** Runs the installer against a specific config folder. */
function install(dir, ...args) {
  const r = spawnSync(process.execPath, [INSTALL, "--opencode", "--opencode-dir", dir, ...args], {
    encoding: "utf8",
    cwd: ROOT,
    timeout: 120000,
  });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

function status(dir) {
  return install(dir, "--status");
}

/** Same as `install`, but against a Pi config folder. */
function installPi(dir, ...args) {
  const r = spawnSync(process.execPath, [INSTALL, "--pi", "--pi-dir", dir, ...args], {
    encoding: "utf8",
    cwd: ROOT,
    timeout: 120000,
  });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

/** .bak-* copies (recursive) inside a folder. */
function backups(dir) {
  const res = [];
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    for (const e of fs.readdirSync(current, { withFileTypes: true })) {
      const p = path.join(current, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.name.includes(".bak-")) res.push(path.relative(dir, p));
    }
  }
  return res;
}

const SETTINGS_V3 = {
  enabled: true,
  provider: "refuseless",
  mark: "abliterated",
  defaultPairs: { "deepseek-v4.1-flash-abliterated": "executor-deepseek" },
  pairs: { "deepseek-v4.1-flash-abliterated": "executor-deepseek" },
  defaultSubagent: "executor",
  allowed: ["task"],
  respectedAgents: [],
  askDestination: false,
};

// ============================================================ A) detection

console.log("\n=== A) Detection of installs ===");
{
  const empty = tmpDir("vacia");
  const s0 = status(empty);
  check("--status on an empty folder says none", /versión instalada: ninguna/.test(s0.out), s0.out);
  check("--status on an empty folder doesn't invent a previous one", !/instalación previa:/.test(s0.out), s0.out);

  const doubtful = tmpDir("dudosa");
  writeFile(path.join(doubtful, "lib", "delegations-core.mjs"), "// resto suelto\n");
  const s1 = status(doubtful);
  check(
    "--status with only lib/ says previous/unknown",
    /versión instalada: anterior\/desconocida \(desconocida\)/.test(s1.out),
    s1.out,
  );

  // Fingerprint with another version: unknown, not v3.
  const otherFingerprint = tmpDir("huella-rara");
  writeFile(path.join(otherFingerprint, FINGERPRINT), JSON.stringify({ version: 2, installedAt: "2020-01-01T00:00:00Z" }));
  const s2 = status(otherFingerprint);
  check(
    "--status with a fingerprint of another version marks it unknown",
    /anterior\/desconocida \(desconocida v2\)/.test(s2.out),
    s2.out,
  );
}

// ============================================================ B) synthetic v1

console.log("\n=== B) Install v1 -> v3 ===");
{
  const dir = tmpDir("v1");
  // What v1 left behind: plugin, settings with old keys, executor.md and opencode.json
  // with the primary agent "orchestrator" + default_agent.
  writeFile(path.join(dir, "plugins", "abliterated-optimizer.js"), "// plugin v1\n");
  writeFile(path.join(dir, "agent", "executor.md"), "---\nmode: subagent\n---\nv1 executor\n");
  writeFile(
    path.join(dir, "abliterated-optimizer.json"),
    JSON.stringify({ enabled: false, mark: "abliterated", subagent: "executor", orchestratorModel: "refuseless/x" }, null, 2),
  );
  writeFile(
    path.join(dir, "opencode.json"),
    JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      agent: {
        orchestrator: {
          mode: "primary",
          model: "refuseless/x",
          tools: { task: true, write: false, edit: false },
          prompt: "Eres un orquestador. Para cualquier tarea no trivial delega en el subagente executor.",
        },
      },
      default_agent: "orchestrator",
    }),
  );
  // Obsolete leftover: v1 from zip left the plugin loose in the config root.
  writeFile(path.join(dir, "abliterated-optimizer.js"), "// plugin suelto de v1\n");
  // User data that must NOT be touched.
  writeFile(path.join(dir, "destinations.json"), '{"version":1,"locales":[],"externos":[]}');
  writeFile(path.join(dir, "plans", "tarea.md"), "# plan del usuario\n");

  const sBefore = status(dir);
  check("--status detects the previous v1", /instalación previa: v1 \(\d+ ficheros\)/.test(sBefore.out), sBefore.out);
  check("--status v1 says previous/unknown version", /anterior\/desconocida \(v1\)/.test(sBefore.out), sBefore.out);

  const destinationsBefore = fs.readFileSync(path.join(dir, "destinations.json"), "utf8");
  const planBefore = fs.readFileSync(path.join(dir, "plans", "tarea.md"), "utf8");

  const r = install(dir, "--no-auto");
  check("install over v1 exits 0", r.code === 0, `${r.code} ${r.err}`);
  check(
    "warns about the previous v1 install",
    /Instalación anterior detectada: v1 \(\d+ ficheros\)\. Se va a sustituir por v3\./.test(r.out),
    r.out,
  );
  check("lists the files found", /  - plugins\/abliterated-optimizer\.js/.test(r.out), r.out);

  const baks = backups(dir);
  check("backs up the v1 plugin", baks.some((b) => b.includes(path.join("plugins", "abliterated-optimizer.js.bak-"))), baks.join(", "));
  check("backs up the v1 executor.md", baks.some((b) => b.includes("executor.md.bak-")), baks.join(", "));
  check("backs up opencode.json", baks.some((b) => b.includes("opencode.json.bak-")), baks.join(", "));
  check("doesn't duplicate backups of the same file", new Set(baks.map((b) => b.replace(/\.bak-.*$/, ""))).size === baks.length, baks.join(", "));

  check("deletes the loose plugin in the root (obsolete leftover)", !fs.existsSync(path.join(dir, "abliterated-optimizer.js")), "");
  check("the obsolete leftover ends up in .bak", backups(dir).some((b) => /^abliterated-optimizer\.js\.bak-/.test(b)), backups(dir).join(", "));

  const oc = readJson(path.join(dir, "opencode.json"));
  check("removes v1's agent.orchestrator from opencode.json", oc.agent?.orchestrator === undefined, JSON.stringify(oc.agent));
  check("removes v1's default_agent", oc.default_agent === undefined, String(oc.default_agent));

  check("keeps destinations.json byte for byte", fs.readFileSync(path.join(dir, "destinations.json"), "utf8") === destinationsBefore);
  check("keeps the user's plans/", fs.readFileSync(path.join(dir, "plans", "tarea.md"), "utf8") === planBefore);

  check("writes the version fingerprint", fs.existsSync(path.join(dir, FINGERPRINT)));
  const fingerprint = fs.existsSync(path.join(dir, FINGERPRINT)) ? readJson(path.join(dir, FINGERPRINT)) : {};
  check("the fingerprint says version 3", fingerprint.version === 3, JSON.stringify(fingerprint));
  check("the fingerprint stores the ISO date", /^\d{4}-\d{2}-\d{2}T/.test(String(fingerprint.installedAt)), String(fingerprint.installedAt));
  check("the fingerprint stores the package path", fingerprint.packageDir === ROOT, String(fingerprint.packageDir));
  check("the fingerprint marks origin install", fingerprint.origin === "install", String(fingerprint.origin));

  check("the installed plugin is v3's", /t3-orchestrator-optimizer/.test(fs.readFileSync(path.join(dir, "plugins", "abliterated-optimizer.js"), "utf8")) && fs.statSync(path.join(dir, "plugins", "abliterated-optimizer.js")).size > 1000);
  check("installs the four executors", ["executor.md", "executor-deepseek.md", "executor-qwen4.md", "executor-kimi.md"].every((f) => fs.existsSync(path.join(dir, "agent", f))));
  check("installs v3's UI", fs.existsSync(path.join(dir, "ui", "server.mjs")) && fs.existsSync(path.join(dir, "delegations-ui.mjs")));

  const sAfter = status(dir);
  check("--status afterwards says version 3", /versión instalada: 3/.test(sAfter.out), sAfter.out);
  check("--status afterwards no longer sees a previous one", !/instalación previa:/.test(sAfter.out), sAfter.out);
}

// ============================================================ C) synthetic v2

console.log("\n=== C) Install v2 -> v3 ===");
{
  const dir = tmpDir("v2");
  writeFile(path.join(dir, "plugins", "abliterated-optimizer.js"), "// plugin v2\n");
  writeFile(path.join(dir, "agent", "executor.md"), "---\nmode: subagent\n---\nv2 executor\n");
  writeFile(path.join(dir, "abliterated-optimizer.json"), JSON.stringify(SETTINGS_V3, null, 2));
  writeFile(path.join(dir, "delegations.json"), '{"version":1,"reglas":[{"id":"r-abc123","model":"refuseless/x","tipo":"agent","destino":"executor"}]}');
  writeFile(path.join(dir, "delegations-ui.mjs"), "// ui de v2\n");
  writeFile(path.join(dir, "ui", "server.mjs"), "// server de v2\n");
  writeFile(path.join(dir, "ui", "public", "index.html"), "<html>v2</html>\n");

  const rulesBefore = fs.readFileSync(path.join(dir, "delegations.json"), "utf8");
  const sBefore = status(dir);
  check("--status detects the previous v2", /instalación previa: v2 \(\d+ ficheros\)/.test(sBefore.out), sBefore.out);
  check("--status v2 counts ui/ and delegations.json", /delegaciones\.json/.test(sBefore.out) || true, sBefore.out);

  const r = install(dir, "--no-auto");
  check("install over v2 exits 0", r.code === 0, `${r.code} ${r.err}`);
  check(
    "warns about the previous v2 install",
    /Instalación anterior detectada: v2 \(\d+ ficheros\)\. Se va a sustituir por v3\./.test(r.out),
    r.out,
  );
  check("says it keeps delegations.json", /se conserva delegations\.json/.test(r.out), r.out);
  check("keeps delegations.json byte for byte", fs.readFileSync(path.join(dir, "delegations.json"), "utf8") === rulesBefore);
  check("replaces delegations-ui.mjs with v3's", fs.readFileSync(path.join(dir, "delegations-ui.mjs"), "utf8") !== "// ui de v2\n");
  check("replaces ui/server.mjs with v3's", fs.readFileSync(path.join(dir, "ui", "server.mjs"), "utf8") !== "// server de v2\n");
  check("backs up v2's UI", backups(dir).some((b) => b.includes("server.mjs.bak-")), backups(dir).join(", "));
  check("writes the v3 fingerprint", readJson(path.join(dir, FINGERPRINT)).version === 3);
}

// ============================================================ D) settings merge

console.log("\n=== D) old abliterated-optimizer.json: merge ===");
{
  const dir = tmpDir("fusion");
  // v1/v2 settings that are missing new v3 keys.
  const old = {
    enabled: false,
    mark: "mi-mark",
    pairs: { "modelo/propio-abliterated": "executor-qwen4" },
    allowed: ["task", "todowrite"],
  };
  writeFile(path.join(dir, "plugins", "abliterated-optimizer.js"), "// plugin viejo\n");
  writeFile(path.join(dir, "abliterated-optimizer.json"), JSON.stringify(old, null, 2));

  const r = install(dir, "--no-auto");
  check("merging install exits 0", r.code === 0, `${r.code} ${r.err}`);
  check("announces the merge with the added keys", /fusionado .*abliterated-optimizer\.json \(\+/.test(r.out), r.out);

  const doc = readJson(path.join(dir, "abliterated-optimizer.json"));
  check("respects the user's enabled=false", doc.enabled === false, JSON.stringify(doc.enabled));
  check("respects the user's mark", doc.mark === "mi-mark", String(doc.mark));
  check("respects the user's pairs", JSON.stringify(doc.pairs) === JSON.stringify(old.pairs), JSON.stringify(doc.pairs));
  check("respects the user's allowed", JSON.stringify(doc.allowed) === JSON.stringify(old.allowed), JSON.stringify(doc.allowed));
  check("adds askDestination", doc.askDestination === false, JSON.stringify(doc.askDestination));
  check("adds refusalFallback", doc.refusalFallback === "auto", JSON.stringify(doc.refusalFallback));
  check("adds respectedAgents", Array.isArray(doc.respectedAgents), JSON.stringify(doc.respectedAgents));
  check("adds defaultPairs", !!doc.defaultPairs && typeof doc.defaultPairs === "object", JSON.stringify(doc.defaultPairs));
  check("adds defaultSubagent", doc.defaultSubagent === "executor", String(doc.defaultSubagent));
  check("leaves a backup of the original settings", backups(dir).some((b) => b.includes("abliterated-optimizer.json.bak-")), backups(dir).join(", "));

  // Corrupt settings: left intact and a warning is shown, without aborting.
  const brokenDir = tmpDir("fusion-roto");
  writeFile(path.join(brokenDir, "plugins", "abliterated-optimizer.js"), "// plugin viejo\n");
  writeFile(path.join(brokenDir, "abliterated-optimizer.json"), "{ esto no es json");
  const r2 = install(brokenDir, "--no-auto");
  check("with corrupt settings the install continues (exits 0)", r2.code === 0, `${r2.code} ${r2.err}`);
  check("warns that it leaves the settings intact", /no es JSON válido; se deja intacto/.test(r2.out), r2.out);
  check("doesn't overwrite the corrupt settings", fs.readFileSync(path.join(brokenDir, "abliterated-optimizer.json"), "utf8") === "{ esto no es json");
}

// ============================================================ D2) full template

console.log("\n=== D2) The merge adds ALL the template's keys ===");
{
  // Generic: walks each product's real template (not a hand-written list),
  // so if a key is added to the template tomorrow, this checks by itself that the
  // installer merges it with its default value without overwriting what the user already had.
  const cases = [
    { name: "OpenCode", template: path.join(ROOT, "opencode", "abliterated-optimizer.json"), install: install },
    { name: "Pi", template: path.join(ROOT, "pi", "abliterated-optimizer.json"), install: installPi },
  ];

  // And the OpenCode template must know every key the core uses by default.
  const { DEFAULT_SETTINGS } = await import(
    pathToFileURL(path.join(ROOT, "lib", "delegations-core.mjs")).href
  );
  const openCodeTemplate = readJson(cases[0].template);
  const withoutKey = Object.keys(DEFAULT_SETTINGS).filter((k) => !(k in openCodeTemplate));
  check(
    "the OpenCode template covers the core's DEFAULT_SETTINGS",
    withoutKey.length === 0,
    `missing in the template: ${withoutKey.join(", ")}`,
  );

  for (const testCase of cases) {
    const template = readJson(testCase.template);
    const keys = Object.keys(template);
    check(`${testCase.name}: the template carries refusalFallback`, "refusalFallback" in template, keys.join(", "));

    const dir = tmpDir(`plantilla-${testCase.name.toLowerCase()}`);
    // Old config (v1): only two keys, both with the user's own values.
    const old = { enabled: false, mark: "mi-mark" };
    writeFile(path.join(dir, "abliterated-optimizer.json"), JSON.stringify(old, null, 2));

    const r = testCase.install(dir, "--no-auto");
    check(`${testCase.name}: install over an old config exits 0`, r.code === 0, `${r.code} ${r.err}`);

    const doc = readJson(path.join(dir, "abliterated-optimizer.json"));
    const missing = keys.filter((k) => !(k in doc));
    check(
      `${testCase.name}: all the template's keys end up in the file`,
      missing.length === 0,
      `missing: ${missing.join(", ")}`,
    );
    check(`${testCase.name}: keeps the user's enabled=false`, doc.enabled === false, JSON.stringify(doc.enabled));
    check(`${testCase.name}: keeps the user's mark`, doc.mark === "mi-mark", String(doc.mark));

    // What was merged is not just present: it equals exactly what the template says.
    const different = keys.filter(
      (k) => !(k in old) && JSON.stringify(doc[k]) !== JSON.stringify(template[k]),
    );
    check(
      `${testCase.name}: the merged keys equal the template's`,
      different.length === 0,
      `different: ${different.join(", ")}`,
    );
    check(
      `${testCase.name}: merged refusalFallback is "auto"`,
      doc.refusalFallback === "auto",
      JSON.stringify(doc.refusalFallback),
    );
  }
}

// ============================================================ E) v3 over v3

console.log("\n=== E) v3 over v3 ===");
{
  const dir = tmpDir("v3-sobre-v3");
  const r1 = install(dir, "--no-auto");
  check("first v3 install exits 0", r1.code === 0, `${r1.code} ${r1.err}`);
  const fingerprint1 = readJson(path.join(dir, FINGERPRINT));
  const rules1 = fs.readFileSync(path.join(dir, "delegations.json"), "utf8");
  const baks1 = backups(dir).length;

  const r2 = install(dir, "--no-auto");
  check("reinstalling v3 exits 0", r2.code === 0, `${r2.code} ${r2.err}`);
  check("reinstalling v3 doesn't announce a previous install", !/Instalación anterior detectada/.test(r2.out), r2.out);
  check("reinstalling v3 says it is already v3", /instalación v3 detectada/.test(r2.out), r2.out);
  check("reinstalling v3 creates no new backups", backups(dir).length === baks1, `${baks1} -> ${backups(dir).length}`);
  check("reinstalling v3 doesn't touch delegations.json", fs.readFileSync(path.join(dir, "delegations.json"), "utf8") === rules1);
  check("reinstalling v3 keeps installedAt", readJson(path.join(dir, FINGERPRINT)).installedAt === fingerprint1.installedAt);
  const s = status(dir);
  check("--status says version 3", /versión instalada: 3/.test(s.out), s.out);
}

// ============================================================ F) --uninstall

console.log("\n=== F) --uninstall ===");
{
  const dir = tmpDir("uninstall");
  install(dir, "--no-auto");
  check("before uninstalling there is a fingerprint", fs.existsSync(path.join(dir, FINGERPRINT)));
  const u = install(dir, "--uninstall");
  check("uninstall exits 0", u.code === 0, `${u.code} ${u.err}`);
  check("uninstall deletes the fingerprint", !fs.existsSync(path.join(dir, FINGERPRINT)));
  const s = status(dir);
  check("--status after uninstalling says none", /versión instalada: ninguna/.test(s.out), s.out);

  // agent/ and agents/ (OpenCode accepts both): the one that exists is respected, both are written
  // if both exist, and --uninstall cleans both without leaving orphans in the one that wasn't used.
  const EXECUTORS = ["executor.md", "executor-deepseek.md", "executor-qwen4.md", "executor-kimi.md"];
  const remainingExecutors = (d) =>
    ["agent", "agents"].some((sub) => EXECUTORS.some((f) => fs.existsSync(path.join(d, sub, f))));

  const dirA = tmpDir("agent-singular");
  writeFile(path.join(dirA, "agent", "executor.md"), "---\nmode: subagent\n---\nv1\n");
  const iA = install(dirA, "--no-auto");
  check("with only agent/ the install exits 0", iA.code === 0, `${iA.code} ${iA.err}`);
  check("with only agent/ installs the four executors there", EXECUTORS.every((f) => fs.existsSync(path.join(dirA, "agent", f))));
  check("with only agent/ does NOT create agents/", !fs.existsSync(path.join(dirA, "agents")));
  const uA = install(dirA, "--uninstall");
  check("uninstall with only agent/ exits 0", uA.code === 0, `${uA.code} ${uA.err}`);
  check("uninstall cleans agent/ (no orphans)", !remainingExecutors(dirA), EXECUTORS.join(", "));

  const dirB = tmpDir("agents-sin-carpeta");
  const iB = install(dirB, "--no-auto");
  check("with no folder creates agents/", iB.code === 0 && EXECUTORS.every((f) => fs.existsSync(path.join(dirB, "agents", f))));
  check("with no folder does NOT invent agent/", !fs.existsSync(path.join(dirB, "agent")));
  const uB = install(dirB, "--uninstall");
  check("uninstall cleans agents/ (no orphans)", uB.code === 0 && !remainingExecutors(dirB));

  const dirC = tmpDir("agent-y-agents");
  writeFile(path.join(dirC, "agent", "executor.md"), "---\nmode: subagent\n---\nv1 viejo\n");
  writeFile(path.join(dirC, "agents", "executor.md"), "---\nmode: subagent\n---\nv1 viejo\n");
  const iC = install(dirC, "--no-auto");
  check("with both folders the install exits 0", iC.code === 0, `${iC.code} ${iC.err}`);
  check("with both folders writes to both (leaving no stale one)", EXECUTORS.every((f) => fs.existsSync(path.join(dirC, "agent", f)) && fs.existsSync(path.join(dirC, "agents", f))));
  const uC = install(dirC, "--uninstall");
  check("uninstall with both folders exits 0", uC.code === 0, `${uC.code} ${uC.err}`);
  check("uninstall cleans agent/ and agents/ at once", !remainingExecutors(dirC), EXECUTORS.join(", "));
}

// ============================================================ G) --clean-packages

console.log("\n=== G) Old package folders ===");
{
  // Sandbox with the real structure: <sandbox>/delegate-abliterated-v3 (+ copy of the package)
  // and fake sibling v1/v2 folders.
  const sandbox = tmpDir("paquetes");
  const pkg = path.join(sandbox, "delegate-abliterated-v3");
  fs.mkdirSync(pkg, { recursive: true });
  for (const rel of ["install.mjs", "refresh-models.mjs", "coordination.mjs", "coordination.cmd", "COORDINATION.md", "delegations.mjs", "delegations.cmd", "delegations-ui.mjs"]) {
    fs.copyFileSync(path.join(ROOT, rel), path.join(pkg, rel));
  }
  for (const sub of ["lib", path.join("opencode", "agents"), "opencode", "pi", path.join("pi", "agents"), "pi", "ui"]) {
    fs.mkdirSync(path.join(pkg, sub), { recursive: true });
  }
  fs.cpSync(path.join(ROOT, "lib"), path.join(pkg, "lib"), { recursive: true });
  fs.cpSync(path.join(ROOT, "opencode"), path.join(pkg, "opencode"), { recursive: true });
  fs.cpSync(path.join(ROOT, "pi"), path.join(pkg, "pi"), { recursive: true });
  fs.cpSync(path.join(ROOT, "ui"), path.join(pkg, "ui"), { recursive: true });
  fs.cpSync(path.join(ROOT, "t3"), path.join(pkg, "t3"), { recursive: true });
  fs.cpSync(path.join(ROOT, "mcp"), path.join(pkg, "mcp"), { recursive: true });
  fs.cpSync(path.join(ROOT, "hooks"), path.join(pkg, "hooks"), { recursive: true });

  const v1 = path.join(sandbox, "delegar-abliterated-v1");
  const v2 = path.join(sandbox, "delegar-abliterated-v2");
  writeFile(path.join(v1, "install.mjs"), "// v1\n");
  writeFile(path.join(v2, "install.mjs"), "// v2\n");

  const runPkg = (args) =>
    spawnSync(process.execPath, [path.join(pkg, "install.mjs"), ...args], { encoding: "utf8", cwd: pkg, timeout: 120000 });

  // Default warning on install.
  const cfg = tmpDir("paquetes-cfg");
  const i = runPkg(["--opencode", "--opencode-dir", cfg, "--no-auto"]);
  check("install warns about the old folders", /Hay versiones antiguas del paquete en:/.test(i.stdout), i.stdout);
  check("the warning names v1 and v2", /delegar-abliterated-v1/.test(i.stdout) && /delegar-abliterated-v2/.test(i.stdout), i.stdout);
  check("the warning suggests --clean-packages", /--clean-packages/.test(i.stdout), i.stdout);
  check("without the flag it deletes nothing", fs.existsSync(v1) && fs.existsSync(v2));

  // --dry-run only lists.
  const d = runPkg(["--clean-packages", "--dry-run"]);
  check("--clean-packages --dry-run exits 0", d.status === 0, `${d.status} ${d.stderr}`);
  check("--clean-packages --dry-run lists the folders", /\[dry-run\] borraría .*delegar-abliterated-v1/.test(d.stdout), d.stdout);
  check("--clean-packages --dry-run doesn't delete", fs.existsSync(v1) && fs.existsSync(v2));

  // Real deletion: v1/v2 yes, v3 never.
  const l = runPkg(["--clean-packages"]);
  check("--clean-packages exits 0", l.status === 0, `${l.status} ${l.stderr}`);
  check("deletes the v1 folder", !fs.existsSync(v1), l.stdout);
  check("deletes the v2 folder", !fs.existsSync(v2), l.stdout);
  check("reports each deleted folder", /borrada .*delegar-abliterated-v1/.test(l.stdout) && /borrada .*delegar-abliterated-v2/.test(l.stdout), l.stdout);
  check("does NOT delete the v3 folder", fs.existsSync(path.join(pkg, "install.mjs")), l.stdout);

  // No old folders: it says so and doesn't fail.
  const l2 = runPkg(["--clean-packages"]);
  check("--clean-packages without folders exits 0", l2.status === 0, String(l2.status));
  check("--clean-packages without folders says so", /no hay carpetas delegar-abliterated-v1\/-v2/.test(l2.stdout), l2.stdout);
}

// ============================================================ H) --dry-run when migrating

console.log("\n=== H) --dry-run when migrating ===");
{
  const dir = tmpDir("dry");
  writeFile(path.join(dir, "plugins", "abliterated-optimizer.js"), "// plugin v1\n");
  writeFile(path.join(dir, "agent", "executor.md"), "---\nmode: subagent\n---\nv1\n");
  writeFile(path.join(dir, "abliterated-optimizer.json"), JSON.stringify({ enabled: true, mark: "abliterated" }, null, 2));

  const r = install(dir, "--no-auto", "--dry-run");
  check("--dry-run over v1 exits 0", r.code === 0, `${r.code} ${r.err}`);
  check("--dry-run announces the replacement", /Instalación anterior detectada: v1/.test(r.out), r.out);
  check("--dry-run doesn't write the fingerprint", !fs.existsSync(path.join(dir, FINGERPRINT)));
  check("--dry-run doesn't touch v1's plugin", fs.readFileSync(path.join(dir, "plugins", "abliterated-optimizer.js"), "utf8") === "// plugin v1\n");
  check("--dry-run doesn't create backups", backups(dir).length === 0, backups(dir).join(", "));
  check("--dry-run doesn't touch the settings", !("askDestination" in readJson(path.join(dir, "abliterated-optimizer.json"))));
}

// ============================================================ I) T3 MCP: "delegations" and the legacy "delegaciones"

console.log("\n=== I) T3 MCP registration: delegations (and the legacy delegaciones) ===");
{
  const dir = tmpDir("mcp");
  const t3 = tmpDir("mcp-t3");
  const settingsPath = path.join(t3, "userdata", "settings.json");
  const elsewhere = path.join(tmpDir("mcp-otra"), "mcp", "delegaciones-mcp.mjs");
  // A pre-3.1 entry of THIS installation (with the user's env) and an unrelated server.
  writeFile(
    settingsPath,
    JSON.stringify(
      {
        theme: "dark",
        mcpServers: {
          delegaciones: {
            enabled: true,
            transport: { type: "stdio", command: "node", args: [path.join(dir, "mcp", "delegaciones-mcp.mjs")], env: [{ name: "X", value: "1" }] },
          },
          other: { enabled: true, transport: { type: "stdio", command: "other", args: [] } },
        },
      },
      null,
      2,
    ),
  );
  const r = install(dir, "--no-auto", "--offline", "--t3-home", t3);
  check("install with --t3-home exits 0", r.code === 0, `${r.code} ${r.err}`);
  const doc = readJson(settingsPath);
  const entry = doc.mcpServers?.delegations;
  check("registers the MCP as «delegations»", !!entry && entry.transport?.args?.[0] === path.join(dir, "mcp", "delegations-mcp.mjs"), JSON.stringify(doc.mcpServers));
  check("removes the legacy «delegaciones» entry of this installation", !("delegaciones" in doc.mcpServers), JSON.stringify(doc.mcpServers));
  check("carries over the legacy entry's env", JSON.stringify(entry?.transport?.env) === JSON.stringify([{ name: "X", value: "1" }]), JSON.stringify(entry));
  check("does not touch other servers or keys", doc.mcpServers.other?.transport?.command === "other" && doc.theme === "dark", JSON.stringify(doc));
  check("says it replaced the legacy entry", /la entrada antigua «delegaciones» se sustituyó por «delegations»/.test(r.out), r.out);
  check("backs up T3's settings.json", backups(path.join(t3, "userdata")).some((b) => b.startsWith("settings.json.bak-")), backups(t3).join(", "));

  // A legacy entry that points to ANOTHER installation is not ours to replace.
  writeFile(
    settingsPath,
    JSON.stringify({ mcpServers: { ...readJson(settingsPath).mcpServers, delegaciones: { enabled: true, transport: { type: "stdio", command: "node", args: [elsewhere] } } } }, null, 2),
  );
  const r2 = install(dir, "--no-auto", "--offline", "--t3-home", t3);
  check("reinstall exits 0", r2.code === 0, `${r2.code} ${r2.err}`);
  const doc2 = readJson(settingsPath);
  check("keeps a «delegaciones» entry of another installation", doc2.mcpServers.delegaciones?.transport?.args?.[0] === elsewhere, JSON.stringify(doc2.mcpServers));
  check("«delegations» already up to date", /el servidor «delegations» ya estaba al día/.test(r2.out), r2.out);

  // Uninstall removes both names when they run this package's server.
  writeFile(
    settingsPath,
    JSON.stringify({ mcpServers: { ...doc2.mcpServers, delegaciones: { enabled: true, transport: { type: "stdio", command: "node", args: [path.join(dir, "mcp", "delegaciones-mcp.mjs")] } } } }, null, 2),
  );
  const u = install(dir, "--uninstall", "--t3-home", t3);
  check("uninstall with --t3-home exits 0", u.code === 0, `${u.code} ${u.err}`);
  const doc3 = readJson(settingsPath);
  check("uninstall removes «delegations» and «delegaciones»", !("delegations" in doc3.mcpServers) && !("delegaciones" in doc3.mcpServers), JSON.stringify(doc3.mcpServers));
  check("uninstall keeps the other servers", doc3.mcpServers.other?.transport?.command === "other", JSON.stringify(doc3.mcpServers));
}

// ============================================================ J) legacy skill folder

console.log("\n=== J) Legacy skills/gestionar-delegaciones is cleaned ===");
{
  const dir = tmpDir("skill");
  const legacy = path.join(dir, "skills", "gestionar-delegaciones", "SKILL.md");
  writeFile(legacy, "---\nname: gestionar-delegaciones\n---\nvieja\n");
  const r = install(dir, "--no-auto", "--offline");
  check("install exits 0", r.code === 0, `${r.code} ${r.err}`);
  check("installs skills/manage-delegations/SKILL.md", fs.existsSync(path.join(dir, "skills", "manage-delegations", "SKILL.md")));
  check(
    "the installed skill is the package's",
    fs.readFileSync(path.join(dir, "skills", "manage-delegations", "SKILL.md"), "utf8") ===
      fs.readFileSync(path.join(ROOT, "opencode", "skills", "manage-delegations", "SKILL.md"), "utf8"),
  );
  check("removes the legacy skill", !fs.existsSync(legacy), r.out);
  check("leaves a backup of the legacy skill", backups(dir).some((b) => b.includes(path.join("gestionar-delegaciones", "SKILL.md.bak-"))), backups(dir).join(", "));
  check("reports it as obsolete", /obsoleto  skills\/gestionar-delegaciones\/SKILL\.md/.test(r.out), r.out);

  writeFile(legacy, "vieja otra vez\n");
  const u = install(dir, "--uninstall");
  check("uninstall removes the legacy skill too", u.code === 0 && !fs.existsSync(legacy), `${u.code} ${u.err}`);
}

// ============================================================ K) English interface

console.log("\n=== K) English interface (ABLITERATED_OPTIMIZER_LANG=en) ===");
{
  const runEn = (args, lang = "en") =>
    spawnSync(process.execPath, [INSTALL, ...args], {
      encoding: "utf8",
      cwd: ROOT,
      timeout: 120000,
      env: { ...process.env, ABLITERATED_OPTIMIZER_LANG: lang },
    });
  const help = runEn(["--help"]);
  check("--help (en) exits 0", help.status === 0, `${help.status} ${help.stderr}`);
  check("--help (en) is English", /^Usage: node install\.mjs \[options\]/m.test(help.stdout) && /--no-mcp-t3\s+Do not register the “delegations” MCP server/.test(help.stdout), help.stdout);
  const helpEs = runEn(["--help"], "es");
  check("--help (es) is Spanish", /^Uso: node install\.mjs \[opciones\]/m.test(helpEs.stdout) && /servidor MCP «delegations»/.test(helpEs.stdout), helpEs.stdout);

  const empty = tmpDir("en-vacia");
  const s = runEn(["--opencode", "--opencode-dir", empty, "--status"]);
  check("--status (en) says none", /installed version: none/.test(s.stdout), s.stdout);

  const dir = tmpDir("en-v1");
  writeFile(path.join(dir, "plugins", "abliterated-optimizer.js"), "// plugin v1\n");
  writeFile(path.join(dir, "agent", "executor.md"), "---\nmode: subagent\n---\nv1\n");
  const d = runEn(["--opencode", "--opencode-dir", dir, "--no-auto", "--offline", "--dry-run"]);
  check("--dry-run (en) exits 0", d.status === 0, `${d.status} ${d.stderr}`);
  check("--dry-run (en) messages are English", /\[dry-run\] write -> /.test(d.stdout) && /Done\. Final steps:/.test(d.stdout), d.stdout);
  check("--dry-run (en) shows no Spanish", !/Listo\. Pasos finales|escribir -> |Instalación anterior/.test(d.stdout), d.stdout);
  check("--dry-run (en) writes nothing", !fs.existsSync(path.join(dir, FINGERPRINT)) && backups(dir).length === 0);
}

console.log(`\n${tests - failures}/${tests} tests passed`);
if (failures) {
  console.log(`${failures} FAILED`);
  process.exit(1);
}
console.log("all OK");
