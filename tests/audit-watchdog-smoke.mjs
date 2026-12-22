#!/usr/bin/env node
// Existing assertions check the Spanish interface texts; checks for English set it themselves.
process.env.ABLITERATED_OPTIMIZER_LANG ??= "es";
// tests/audit-watchdog-smoke.mjs — lightweight tests for two audit findings:
//   1. Reverse watchdog (--watch-parent): a pid REUSED by another process does not keep
//      the UI alive (the process identity is verified, not just that the pid exists).
//   2. T3 not installed: the frontend synchronization leaves a wait fingerprint that makes
//      the plugin not relaunch node every 5 min until T3 exists/changes.
//
// Usage:  node tests/audit-watchdog-smoke.mjs

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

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

const tmpDir = (label) => fs.mkdtempSync(path.join(os.tmpdir(), `delegar-${label}-`));

function createConfig() {
  const dir = tmpDir("aud");
  fs.writeFileSync(
    path.join(dir, "opencode.json"),
    JSON.stringify({ provider: { refuseless: { models: { "deepseek-v4.1-flash-fast": {} } } } }),
  );
  fs.mkdirSync(path.join(dir, "agents"), { recursive: true });
  return dir;
}

const freePort = async () => {
  const srv = http.createServer();
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const p = srv.address().port;
  await new Promise((resolve) => srv.close(resolve));
  return p;
};

const launcher = path.join(ROOT, "delegations-ui.mjs");

// ------------------------------------------------------------------ 1) pid reutilizado
console.log("\n=== Reverse watchdog: parent identity (reused pid) ===");
{
  // LIVE process that simulates having reused the dead server's pid.
  const impostor = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 300)); // so that it really starts

  // a) File with the impostor's pid but a `ts` EARLIER than its start: the pid exists, but
  //    it is not the process that wrote the file. The UI must shut down anyway.
  const dA = createConfig();
  fs.writeFileSync(
    path.join(dA, "delegations-ui-parent.json"),
    JSON.stringify({ pid: impostor.pid, ts: Date.now() - 60000 }),
  );
  const pA = await freePort();
  const proc = spawn(
    process.execPath,
    [launcher, "--watch-parent", "--no-open", "--port", String(pA), "--dir", dA],
    {
      stdio: "ignore",
      env: {
        ...process.env,
        ABLITERATED_OPTIMIZER_WATCHDOG_MARGIN_MS: "1500",
        ABLITERATED_OPTIMIZER_WATCHDOG_IDENTITY_MS: "0",
      },
    },
  );
  const code = await new Promise((resolve) => {
    const t = setTimeout(() => resolve("timeout"), 30000);
    proc.on("exit", (c) => {
      clearTimeout(t);
      resolve(c);
    });
  });
  check("live but reused pid (ts earlier than start) -> the UI shuts itself down", code === 0, String(code));

  // b) Same live pid, but `ts` later than the start (valid identity): the UI survives.
  const dB = createConfig();
  fs.writeFileSync(
    path.join(dB, "delegations-ui-parent.json"),
    JSON.stringify({ pid: impostor.pid, ts: Date.now() }),
  );
  const pB = await freePort();
  // The legacy Spanish flag (--vigilar-padre) is still accepted.
  const proc2 = spawn(
    process.execPath,
    [launcher, "--vigilar-padre", "--no-open", "--port", String(pB), "--dir", dB],
    {
      stdio: "ignore",
      env: {
        ...process.env,
        ABLITERATED_OPTIMIZER_WATCHDOG_MARGIN_MS: "1500",
        ABLITERATED_OPTIMIZER_WATCHDOG_IDENTITY_MS: "0",
      },
    },
  );
  await new Promise((r) => setTimeout(r, 3500));
  const alive = proc2.exitCode === null && proc2.signalCode === null;
  check("live pid with valid identity (ts later than start) -> the UI stays alive (legacy --vigilar-padre)", alive, `exit=${proc2.exitCode}`);
  try {
    proc2.kill();
  } catch {}
  try {
    impostor.kill();
  } catch {}
}

// ------------------------------------------------------------------ launcher help in both languages
console.log("\n=== delegations-ui.mjs --help in English and Spanish ===");
{
  const help = (lang) =>
    spawnSync(process.execPath, [launcher, "--help"], {
      encoding: "utf8",
      env: { ...process.env, ABLITERATED_OPTIMIZER_LANG: lang },
    });
  const en = help("en");
  check("--help (en) exit 0 and English", en.status === 0 && /--watch-parent/.test(en.stdout) && /\bUsage\b/i.test(en.stdout), en.stdout + en.stderr);
  check("--help (en) does not show the legacy flag", !/--vigilar-padre/.test(en.stdout), en.stdout);
  const es = help("es");
  check("--help (es) is Spanish", es.status === 0 && /\bUso\b/.test(es.stdout) && /--watch-parent/.test(es.stdout), es.stdout + es.stderr);
}

// ------------------------------------------------------------------ 2) T3 not installed
console.log("\n=== T3 frontend: T3 not installed -> wait fingerprint (no retry every 5 min) ===");
{
  const t3 = await import(pathToFileURL(path.join(ROOT, "t3", "frontend-t3.mjs")).href);
  const t3Root = tmpDir("t3espera-t3");
  const root = tmpDir("t3espera-ui");
  const config = path.join(root, "config");
  fs.mkdirSync(config);
  fs.writeFileSync(
    path.join(config, "delegations-ui.json"),
    JSON.stringify({ port: 7999, token: "d".repeat(32) }),
  );
  const destination = path.join(root, "frontend");
  // T3 "will be installed" at t3Root/Programs/t3code/resources/server.asar; t3Root is the existing ancestor.
  const asar = path.join(t3Root, "Programs", "t3code", "resources", "server.asar");

  const r1 = await t3.sync({ dir: config, asar, destination, t3SettingsPath: path.join(root, "no.json") });
  check("without T3: ok=false and espera=true", !r1.ok && r1.wait === true && /no encuentro T3/.test(r1.reason ?? ""), JSON.stringify(r1));
  const fingerprintPath = path.join(destination, t3.FINGERPRINT_NAME);
  check("leaves a wait fingerprint in the frontend folder", fs.existsSync(fingerprintPath));
  const fingerprint = JSON.parse(fs.readFileSync(fingerprintPath, "utf8"));
  check("the wait fingerprint points to an existing ancestor of the asar", fingerprint.wait === true && fs.existsSync(fingerprint.asar.path) && path.resolve(fingerprint.asar.path) === path.resolve(t3Root), JSON.stringify(fingerprint));

  // What the plugin does: statSync(huella.asar.ruta) and compare size/mtime -> it did NOT change.
  const st1 = fs.statSync(fingerprint.asar.path);
  const changed1 = st1.size !== fingerprint.asar.size || Math.trunc(st1.mtimeMs) !== fingerprint.asar.mtimeMs;
  check("the plugin sees no change while T3 does not exist (does not relaunch node)", changed1 === false, JSON.stringify({ size: st1.size, mtimeMs: st1.mtimeMs, fingerprint: fingerprint.asar }));

  // Second call without changes: it does not rewrite the fingerprint.
  const fingerprintMtime = fs.statSync(fingerprintPath).mtimeMs;
  await new Promise((r) => setTimeout(r, 30));
  const r2 = await t3.sync({ dir: config, asar, destination, t3SettingsPath: path.join(root, "no.json") });
  check("second call without changes: does not rewrite the fingerprint", r2.wait === true && fs.statSync(fingerprintPath).mtimeMs === fingerprintMtime);

  // T3 appears (Programs is created inside the root): the ancestor's mtime changes -> the plugin
  // launches the synchronization again.
  await new Promise((r) => setTimeout(r, 30));
  fs.mkdirSync(path.join(t3Root, "Programs"));
  const st2 = fs.statSync(fingerprint.asar.path);
  const changed2 = st2.size !== fingerprint.asar.size || Math.trunc(st2.mtimeMs) !== fingerprint.asar.mtimeMs;
  check("when the T3 folder appears the plugin detects a change and retries", changed2 === true, JSON.stringify({ before: fingerprint.asar, now: { size: st2.size, mtimeMs: Math.trunc(st2.mtimeMs) } }));

  // --status does not write the wait fingerprint.
  const target2 = path.join(root, "frontend2");
  await t3.sync({ dir: config, asar, destination: target2, statusOnly: true, t3SettingsPath: path.join(root, "no.json") });
  check("statusOnly does not create a wait fingerprint", !fs.existsSync(path.join(target2, t3.FINGERPRINT_NAME)));

  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(t3Root, { recursive: true, force: true });
}

console.log(`\n${testCount} tests, ${failures} failures`);
process.exit(failures ? 1 : 0);
