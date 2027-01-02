// Existing assertions check the Spanish interface texts; checks for English set it themselves.
process.env.ABLITERATED_OPTIMIZER_LANG ??= "es";
// tests/t3-native-smoke.mjs — detection of T3 updates for the native panel
// (lib/t3-native.mjs): fingerprint, state, one notice per version and merging of translations.
// Everything in temporary folders; it never shows dialog boxes nor compiles.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t3-native-"));
// Fake T3 desktop settings (customFrontend) and no real notices.
process.env.T3CODE_HOME = path.join(tmp, "t3home");
process.env.ABLITERATED_OPTIMIZER_NO_T3_NOTICE = "1";
process.env.ABLITERATED_OPTIMIZER_NO_WINDOW = "1";

process.env.DELEGATIONS_T3_RUNNING = "0";
const m = await import("../lib/t3-native.mjs");

let ok = 0;
let failures = 0;
function check(title, condition, detail = "") {
  if (condition) {
    ok++;
    console.log(`  ok    ${title}`);
  } else {
    failures++;
    console.log(`  FAIL ${title}${detail ? ` — ${detail}` : ""}`);
  }
}

const dir = path.join(tmp, "config");
const destination = m.nativeDestination(dir);
fs.mkdirSync(destination, { recursive: true });
fs.writeFileSync(path.join(destination, "index.html"), "<!doctype html>");
const t3Settings = path.join(process.env.T3CODE_HOME, "userdata", "desktop-settings.json");
function activate(enabled) {
  fs.mkdirSync(path.dirname(t3Settings), { recursive: true });
  fs.writeFileSync(t3Settings, JSON.stringify(enabled ? { customFrontend: { directory: destination } } : {}));
}

console.log("\n=== t3-native: state ===");
{
  activate(false);
  let e = m.nativeState({ dir, t3Version: "0.1.18" });
  check("without Custom frontend there is nothing to rebuild", !e.active && !e.needsRebuild);

  activate(true);
  e = m.nativeState({ dir, t3Version: "0.1.18" });
  check("active and without fingerprint: soft notice (noFingerprint)", e.active && e.noFingerprint && !e.outdated && e.needsRebuild);
  check("finds the package with build.mjs", e.canRebuild && fs.existsSync(path.join(e.packageDir, "t3", "native", "build.mjs")));

  m.writeFingerprint(destination, { t3Version: "0.1.17", packageDir: e.packageDir });
  e = m.nativeState({ dir, t3Version: "0.1.18" });
  check("T3 changed version: outdated", e.outdated && e.builtVersion === "0.1.17" && /v0\.1\.18/.test(e.reason), e.reason);

  e = m.nativeState({ dir, t3Version: "0.1.17" });
  check("same version and same sources: up to date", !e.needsRebuild && !e.improvements, JSON.stringify(e));

  const fingerprint = m.readFingerprint(destination);
  fs.writeFileSync(path.join(destination, m.NATIVE_FINGERPRINT), JSON.stringify({ ...fingerprint, sources: "otro-hash" }));
  e = m.nativeState({ dir, t3Version: "0.1.17" });
  check("different panel sources: improvements (not urgent)", e.improvements && !e.outdated && e.needsRebuild);
  m.writeFingerprint(destination, { t3Version: "0.1.17", packageDir: e.packageDir });

  // T3 back on its own interface: only offered if the panel had been activated and is outdated.
  const auto = path.join(dir, "t3-frontend-auto.json");
  activate(false);
  check("never activated: an old build is not offered", !m.nativeState({ dir, t3Version: "0.1.18" }).needsRebuild);
  fs.writeFileSync(auto, JSON.stringify({ directory: destination, appliedAt: new Date().toISOString() }));
  e = m.nativeState({ dir, t3Version: "0.1.18" });
  check("restored after a T3 update: the rebuild is offered", !e.active && e.retired && e.outdated && e.needsRebuild, JSON.stringify(e));
  check("restored with the panel up to date: respected", !m.nativeState({ dir, t3Version: "0.1.17" }).needsRebuild);
  fs.writeFileSync(t3Settings, JSON.stringify({ customFrontend: { directory: tmp } }));
  check("with another custom frontend it is not offered", !m.nativeState({ dir, t3Version: "0.1.18" }).needsRebuild);
  fs.rmSync(auto);
  activate(true);

  // Builds made before 3.1 left the fingerprint with its Spanish name and keys.
  fs.rmSync(path.join(destination, m.NATIVE_FINGERPRINT));
  fs.writeFileSync(path.join(destination, ".delegaciones-nativo.json"), JSON.stringify({ version: 1, versionT3: "0.1.16", compilado: "2026-01-01T00:00:00Z" }));
  e = m.nativeState({ dir, t3Version: "0.1.18" });
  check("reads the fingerprint with its old name", e.builtVersion === "0.1.16" && e.outdated && !e.noFingerprint, JSON.stringify(e));
  fs.rmSync(path.join(destination, ".delegaciones-nativo.json"));
  m.writeFingerprint(destination, { t3Version: "0.1.17", packageDir: e.packageDir });
}

console.log("\n=== t3-native: progress window ===");
{
  let started = null;
  const start = (exe, args) => ((started = { exe, args }), 1234);
  check("ABLITERATED_OPTIMIZER_NO_WINDOW=1: no window", m.openProgressWindow({ dir, start }) === false && started === null);
  delete process.env.ABLITERATED_OPTIMIZER_NO_WINDOW;
  const opened = m.openProgressWindow({ dir, start });
  if (process.platform === "win32") {
    const config = JSON.parse(fs.readFileSync(path.join(dir, m.WINDOW_NAME), "utf8"));
    check("Windows: starts the window with its configuration", opened && started.args.includes(path.join(dir, m.WINDOW_NAME)) && config.texts.steps.length === 5);
    check("the files the window needs exist", fs.existsSync(config.launcher) && fs.existsSync(started.args[started.args.indexOf("-File") + 1]));
    check("if it cannot be started it says so", m.openProgressWindow({ dir, start: () => null }) === false);
  } else check("other systems: no window", opened === false && started === null);
  process.env.ABLITERATED_OPTIMIZER_NO_WINDOW = "1";
  const ps1 = fs.readFileSync(new URL("../t3/native/progress-window.ps1", import.meta.url), "utf8");
  check("progress-window.ps1 is plain ASCII (PowerShell 5.1)", /^[\x00-\x7F]*$/.test(ps1));
}

console.log("\n=== t3-native: job ===");
{
  check("no job: null", m.readWork(dir) === null);
  m.writeWork(dir, { status: "running", start: new Date(Date.now() - 60 * 60 * 1000).toISOString() });
  check("a running job from an hour ago is considered dead", m.readWork(dir)?.status === "error");
  // Job files written before the move to English: Spanish keys and status values.
  fs.writeFileSync(
    path.join(dir, m.JOB_NAME),
    JSON.stringify({ estado: "en_curso", inicio: new Date(Date.now() - 60 * 60 * 1000).toISOString() }),
  );
  check("a legacy en_curso job from an hour ago is considered dead", m.readWork(dir)?.status === "error", JSON.stringify(m.readWork(dir)));
  fs.writeFileSync(path.join(dir, m.JOB_NAME), JSON.stringify({ estado: "en_curso", inicio: new Date().toISOString() }));
  check("a recent legacy en_curso job is read as running", m.readWork(dir)?.status === "running", JSON.stringify(m.readWork(dir)));
  m.writeWork(dir, { status: "running", start: new Date().toISOString(), pid: 2 ** 30 });
  check("a running job whose process no longer exists is considered dead", m.readWork(dir)?.status === "error");
  m.writeWork(dir, { status: "running", start: new Date().toISOString(), pid: process.pid });
  check("a running job whose process is alive is running", m.readWork(dir)?.status === "running");
  m.writeWork(dir, { status: "running", start: new Date().toISOString() });
  const r = m.launchRebuild({ dir });
  check("does not launch two rebuilds at once", !r.ok && /en marcha/.test(r.error), JSON.stringify(r));
  process.env.ABLITERATED_OPTIMIZER_LANG = "en";
  const rEn = m.launchRebuild({ dir });
  process.env.ABLITERATED_OPTIMIZER_LANG = "es";
  check("the same error in English", !rEn.ok && /already running/.test(rEn.error), JSON.stringify(rEn));
  fs.rmSync(path.join(dir, m.JOB_NAME), { force: true });
}

console.log("\n=== t3-native: notice with confirmation ===");
{
  const status = { outdated: true, canRebuild: true, t3Version: "0.1.18", reason: "T3 se actualizó", job: null };
  {
    // The dialog text follows the interface language.
    let shown = null;
    const dEn = path.join(tmp, "notice-en");
    fs.mkdirSync(dEn, { recursive: true });
    process.env.ABLITERATED_OPTIMIZER_LANG = "en";
    m.askIfNeeded({ dir: dEn, status, ask: (title, text) => ((shown = { title, text }), false), launch: () => ({ ok: true }) });
    process.env.ABLITERATED_OPTIMIZER_LANG = "es";
    check("dialog in English when the language is en", shown && /Rebuild the panel/.test(shown.text), JSON.stringify(shown));
  }
  let questions = 0;
  let launched = 0;
  const launch = () => {
    launched++;
    return { ok: true };
  };
  let r = m.askIfNeeded({ dir, status, ask: () => (questions++, false), launch: launch });
  check("«No»: does not rebuild", r.done === "rejected" && launched === 0 && questions === 1, JSON.stringify(r));
  r = m.askIfNeeded({ dir, status, ask: () => (questions++, true), launch: launch });
  check("does not ask again for the same version", questions === 1 && r.done === "nothing", JSON.stringify(r));

  r = m.askIfNeeded({ dir, status: { ...status, t3Version: "0.1.19" }, ask: () => (questions++, true), launch: launch });
  check("new version: asks again and with «Sí» rebuilds", questions === 2 && launched === 1 && r.done === "rebuilding");

  r = m.askIfNeeded({ dir, status: { ...status, t3Version: "0.1.20" }, ask: () => null, launch: launch });
  check("without a dialog box it does not spend the question", r.done === "nothing" && !fs.existsSync(path.join(dir, m.NOTICE_NAME)));

  r = m.askIfNeeded({ dir, status: { ...status, outdated: false }, ask: () => (questions++, true), launch: launch });
  check("up to date: neither asks nor rebuilds", r.done === "nothing" && questions === 2 && launched === 1);

  r = m.askIfNeeded({
    dir,
    status: { ...status, t3Version: "0.1.21", job: { status: "running" } },
    ask: () => (questions++, true),
    launch: launch,
  });
  check("with a rebuild in progress it does not ask", r.done === "nothing" && questions === 2);

  // Setting `autoRebuildPanel` (on by default): no question while T3 is using the panel.
  const dAuto = path.join(tmp, "auto");
  fs.mkdirSync(dAuto, { recursive: true });
  const settingsFile = path.join(dAuto, "abliterated-optimizer.json");
  const act = (version, extra = {}) => m.askIfNeeded({ dir: dAuto, status: { ...status, active: true, t3Version: version, ...extra }, ask: () => (questions++, false), launch });
  questions = 0;
  launched = 0;
  r = act("1.0.0");
  check("auto: rebuilds without asking", r.done === "rebuilding" && questions === 0 && launched === 1, JSON.stringify(r));
  r = act("1.0.0");
  check("auto: only once per version", r.done === "nothing" && launched === 1);
  r = act("1.0.1", { active: false });
  check("auto: with T3 back on its own interface it asks", r.done === "rejected" && questions === 1 && launched === 1);
  fs.writeFileSync(settingsFile, JSON.stringify({ autoRebuildPanel: false }));
  r = act("1.0.2");
  check("autoRebuildPanel false: asks", r.done === "rejected" && questions === 2 && launched === 1);
  fs.writeFileSync(settingsFile, "{ broken");
  r = act("1.0.3");
  check("unreadable settings: asks", r.done === "rejected" && questions === 3 && launched === 1);
  fs.writeFileSync(settingsFile, JSON.stringify({ autoRebuildPanel: false }));
  const core = await import("../lib/delegations-core.mjs");
  core.saveSettings(dAuto, { alwaysPlan: true });
  check("saving other settings keeps autoRebuildPanel", core.loadSettings(dAuto).settings.autoRebuildPanel === false);

  check("notifyInBackground respects ABLITERATED_OPTIMIZER_NO_T3_NOTICE", m.notifyInBackground(dir) === false);
}

console.log("\n=== t3-native: settings backup ===");
{
  const d = path.join(tmp, "settings");
  fs.mkdirSync(d, { recursive: true });
  const file = (n) => path.join(d, n);
  const put = (n, doc, ageMs = 0) => {
    fs.writeFileSync(file(n), typeof doc === "string" ? doc : JSON.stringify(doc));
    const t = new Date(Date.now() - ageMs);
    fs.utimesSync(file(n), t, t);
  };
  const rulesNow = () => JSON.parse(fs.readFileSync(file("delegations.json"), "utf8")).rules;
  check("nothing to back up: no folder", m.backupSettings(d).folder === null && !fs.existsSync(file("backups")));

  put("delegations.json", { version: 1, rules: [] }, 60_000);
  put("abliterated-optimizer.json", { enabled: true, alwaysPlan: true }, 60_000);
  put("delegaciones.json", {
    version: 1,
    reglas: [{ id: "r-old", modelo: "refuseless/qwen4-35b-abliterated", tipo: "externo", destino: "claudeAgent/claude-opus-5-5", contexto: "brief", respaldo: "agente:ejecutor-qwen4", habilitada: true }],
  }, 30_000);
  const b = m.backupSettings(d);
  check("backs up the settings, old names included", ["delegations.json", "abliterated-optimizer.json", "delegaciones.json"].every((f) => fs.existsSync(path.join(b.folder, f))));

  fs.rmSync(file("abliterated-optimizer.json"));
  let r = m.restoreSettings(d, b);
  check("a missing file is restored", r.restored.join() === "abliterated-optimizer.json" && JSON.parse(fs.readFileSync(file("abliterated-optimizer.json"), "utf8")).alwaysPlan === true);
  check("rules saved by the old panel after the migration are recovered", r.rules.join() === "r-old" && rulesNow()[0]?.destination === "claudeAgent/claude-opus-5-5" && rulesNow()[0]?.type === "external", JSON.stringify(rulesNow()));
  r = m.restoreSettings(d, b);
  check("doing it again changes nothing", !r.restored.length && !r.rules.length && rulesNow().length === 1);

  put("delegations.json", { version: 1, rules: [] });
  r = m.restoreSettings(d, b);
  check("rules deleted by the user do not come back", !r.rules.length && !r.restored.length && rulesNow().length === 0);
  put("abliterated-optimizer.json", { enabled: false });
  m.restoreSettings(d, b);
  check("settings changed during the build are kept", JSON.parse(fs.readFileSync(file("abliterated-optimizer.json"), "utf8")).enabled === false);
  put("abliterated-optimizer.json", "{ broken");
  r = m.restoreSettings(d, b);
  check("a broken file is restored", r.restored.join() === "abliterated-optimizer.json");

  put("destinos.json", { version: 1, fuente: "t3", locales: [], externos: [] });
  r = m.restoreSettings(d, b);
  check("destinations with only their old name are recovered, once", r.restored.join() === "destinations.json" && !m.restoreSettings(d, b).restored.length);

  for (let i = 0; i < 12; i++) m.backupSettings(d, { now: new Date(Date.now() + i * 1000) });
  fs.mkdirSync(file("backups/mine"));
  m.backupSettings(d, { now: new Date(Date.now() + 60_000) });
  const names = fs.readdirSync(file("backups"));
  check("keeps the last 10 copies and nothing else is deleted", names.filter((n) => n.startsWith("t3-rebuild-")).length === 10 && names.includes("mine"), names.join());
}

console.log("\n=== t3-native: translation merge ===");
{
  const t3 = '{\n  "a": "A",\n  "b": ["B", ["x"]]\n}\n';
  const panel = '{\n  "a": "A",\n  "p1": "Panel",\n  "p2": ["P", ["y"]]\n}\n';
  const f = m.mergeTranslations(t3, panel);
  const obj = f ? JSON.parse(f) : null;
  check("adds the panel's keys and keeps T3's", obj && obj.a === "A" && obj.b[0] === "B" && obj.p1 === "Panel" && obj.p2[1][0] === "y");
  check("keeps T3's text as-is at the beginning", f?.startsWith('{\n  "a": "A",\n  "b": ["B", ["x"]]'));
  check("without new keys returns the same JSON", JSON.stringify(JSON.parse(m.mergeTranslations(t3, t3))) === JSON.stringify(JSON.parse(t3)));
  check("broken JSON: null", m.mergeTranslations("{", panel) === null);
}

console.log("\n=== t3-native: request from the T3 panel ===");
{
  const d = path.join(tmp, "request");
  fs.mkdirSync(d, { recursive: true });
  const requestPath = path.join(d, m.REQUEST_NAME);
  const readRequest = () => JSON.parse(fs.readFileSync(requestPath, "utf8"));
  let launches = 0;
  const launch = () => (launches++, { ok: true });
  check("without a request it does nothing", m.handleRequest(d, { launch: launch }) === null && launches === 0);

  fs.writeFileSync(requestPath, JSON.stringify({ status: "pending", requested: new Date().toISOString() }));
  let r = m.handleRequest(d, { launch: launch });
  check("without confirmed:true it is rejected and does not rebuild", r.status === "rejected" && launches === 0 && readRequest().status === "rejected");

  fs.writeFileSync(requestPath, JSON.stringify({ status: "pending", confirmed: true, requested: new Date(Date.now() - 11 * 60_000).toISOString() }));
  r = m.handleRequest(d, { launch: launch });
  check("a request older than 10 min expires", r.status === "expired" && launches === 0);

  fs.writeFileSync(requestPath, JSON.stringify({ status: "pending", confirmed: true, requested: new Date().toISOString() }));
  r = m.handleRequest(d, { launch: launch });
  check("confirmed and recent request: launches and is marked", r.status === "launched" && launches === 1 && readRequest().status === "launched" && readRequest().handled);
  check("a handled request is not repeated", m.handleRequest(d, { launch: launch }) === null && launches === 1);

  // A request written by an older panel (Spanish keys and status) is still honoured.
  fs.writeFileSync(requestPath, JSON.stringify({ estado: "pendiente", confirmado: true, pedido: new Date().toISOString() }));
  r = m.handleRequest(d, { launch: launch });
  check("legacy pendiente request with Spanish keys: launches", r?.status === "launched" && launches === 2, JSON.stringify(r));

  fs.writeFileSync(requestPath, JSON.stringify({ status: "pending", confirmed: true, requested: new Date().toISOString() }));
  r = m.handleRequest(d, { launch: () => ({ ok: false, error: "ya hay una reconstrucción en marcha" }) });
  check("if it cannot be launched it stays in error with the reason", r.status === "error" && /en marcha/.test(readRequest().error));

  activate(true);
  check("publishState writes the snapshot the first time", m.publishState(dir, { t3Version: "0.1.17" }) === true);
  const snapshot = JSON.parse(fs.readFileSync(path.join(dir, m.STATE_NAME), "utf8"));
  check("the snapshot carries versions and whether a rebuild is needed", snapshot.t3Version === "0.1.17" && snapshot.builtVersion === "0.1.17" && snapshot.needsRebuild === false && snapshot.updatedAt);
  check("without changes it does not rewrite", m.publishState(dir, { t3Version: "0.1.17" }) === false);
  check("with a new T3 it rewrites it", m.publishState(dir, { t3Version: "0.1.30" }) === true &&
    JSON.parse(fs.readFileSync(path.join(dir, m.STATE_NAME), "utf8")).outdated === true);
}

console.log("\n=== Refuseless key from the T3 panel ===");
{
  const k = await import("../lib/refuseless-key.mjs");
  const core = await import("../lib/delegations-core.mjs");
  const KEY = "rk-secret-123";
  const before = { env: process.env.REFUSELESS_API_KEY, data: process.env.XDG_DATA_HOME };
  delete process.env.REFUSELESS_API_KEY;
  process.env.XDG_DATA_HOME = path.join(tmp, "data");
  const d = path.join(tmp, "key");
  fs.mkdirSync(d, { recursive: true });
  const file = path.join(d, k.KEY_REQUEST_NAME);
  const raw = () => fs.readFileSync(file, "utf8");
  const ask = (extra = {}) => fs.writeFileSync(file, JSON.stringify({ status: "pending", requested: new Date().toISOString(), key: KEY, ...extra }));

  check("without a request it does nothing", k.handleKeyRequest(d) === null);
  ask();
  let seen = null;
  let r = k.handleKeyRequest(d, { save: async (_dir, key) => ((seen = key), { ok: true, verified: true, models: 12 }) });
  check("the key leaves the file before it is checked", r.status === "running" && seen === null && !raw().includes(KEY) && JSON.parse(raw()).status === "running");
  await r.done;
  check("result with the models and without the key", seen === KEY && JSON.parse(raw()).status === "ok" && JSON.parse(raw()).models === 12 && !raw().includes(KEY), raw());
  check("a handled request is not repeated", k.handleKeyRequest(d) === null);
  ask();
  await k.handleKeyRequest(d, {
    save: async () => {
      throw new Error("boom");
    },
  }).done;
  check("a failure is reported", JSON.parse(raw()).status === "error" && JSON.parse(raw()).error === "boom");
  ask({ requested: new Date(Date.now() - 6 * 60_000).toISOString() });
  let ran = false;
  r = k.handleKeyRequest(d, { save: () => (ran = true) });
  check("an old request expires and loses its key", r.status === "expired" && !ran && !raw().includes(KEY));
  check("no backups nor temporary files with the key", fs.readdirSync(d).join() === k.KEY_REQUEST_NAME);

  const calls = [];
  const run = async (_pkg, args, opts) => (calls.push({ args, opts }), { code: 0, output: "  12 modelos desde la API (clave: x)" });
  let s = await k.saveRefuselessKey(d, ` ${KEY} `, { run, packageDir: "pkg" });
  check("saves and refreshes with the new key", s.ok && s.verified && s.models === 12 && calls.length === 2 && calls[0].opts.input.trim() === KEY && calls[1].opts.env.REFUSELESS_API_KEY === KEY);
  check("without T3 open there is nothing to restart", s.restart === false);
  check("the key is never an argument", calls.every((c) => !c.args.some((a) => a.includes(KEY))) && calls[0].args.slice(-2).join(" ") === "--set-key -");
  check("a folder that is not the default one is passed to the installer", calls[0].args.includes("--opencode-dir") && calls[0].args.includes(d));
  s = await k.saveRefuselessKey(d, KEY, { run: async () => ({ code: 1, output: `x\nerror: rejected ${KEY}\n` }), packageDir: "pkg" });
  check("a rejected key gives the reason, without the key", !s.ok && s.error === "rejected ***", JSON.stringify(s));
  s = await k.saveRefuselessKey(d, KEY, { run: async (_p, a) => ({ code: a.includes("--refresh") ? 1 : 0, output: "" }), packageDir: "pkg" });
  check("without network it is saved but not verified", s.ok && s.verified === false && s.models === null);
  delete process.env.REFUSELESS_API_KEY;

  // For real: the installer reads the key from stdin, with a server that plays Refuseless.
  const api = http.createServer((req, res) => {
    res.writeHead(req.headers.authorization === `Bearer ${KEY}` ? 200 : 401, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "deepseek-v4.1-flash-fast" }] }));
  });
  await new Promise((done) => api.listen(0, "127.0.0.1", done));
  const install = fileURLToPath(new URL("../install.mjs", import.meta.url));
  const real = (key) =>
    new Promise((done) => {
      const args = [install, "--opencode", "--opencode-dir", d, "--base-url", `http://127.0.0.1:${api.address().port}/v1`, "--set-key", "-"];
      const child = spawn(process.execPath, args, { stdio: ["pipe", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (c) => (out += c));
      child.stderr.on("data", (c) => (out += c));
      child.on("close", (code) => done({ code, out }));
      child.stdin.end(`${key}\n`);
    });
  // This computer's own OpenCode may hold a credential: only then is there one already.
  const elsewhere = core.refuselessKeyStored(path.join(tmp, "nothing"));
  check("no key stored yet", core.refuselessKeyStored(d) === elsewhere);
  let out = await real("wrong");
  check("install.mjs --set-key - rejects a wrong key and saves nothing", out.code === 1 && /HTTP 401/.test(out.out) && !fs.existsSync(path.join(d, "auth.json")), out.out);
  out = await real(KEY);
  check("install.mjs --set-key - saves a good one", out.code === 0 && JSON.parse(fs.readFileSync(path.join(d, "auth.json"), "utf8")).refuseless.key === KEY && !out.out.includes(KEY), out.out);
  check("now there is a key stored", core.refuselessKeyStored(d) === true);
  api.close();
  if (before.env !== undefined) process.env.REFUSELESS_API_KEY = before.env;
  if (before.data === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = before.data;
}

console.log("\n=== restart of T3 ===");
{
  const t = await import("../lib/restart-t3.mjs");
  const d = path.join(tmp, "restart");
  fs.mkdirSync(d, { recursive: true });
  const file = path.join(d, t.RESTART_REQUEST_NAME);
  const ask = (extra) => fs.writeFileSync(file, JSON.stringify({ status: "pending", confirmed: true, requested: new Date().toISOString(), ...extra }));
  const status = () => JSON.parse(fs.readFileSync(file, "utf8")).status;
  let n = 0;
  const restart = () => (n++, { ok: status() === "launched" });
  check("without a request it does nothing", t.handleRestartRequest(d, { restart }) === null);
  ask({ confirmed: false });
  t.handleRestartRequest(d, { restart });
  check("without the user's yes it does not restart", n === 0 && status() === "expired");
  ask({ requested: new Date(Date.now() - 61_000).toISOString() });
  t.handleRestartRequest(d, { restart });
  check("an old request does not restart", n === 0 && status() === "expired");
  ask();
  check("it is marked before restarting, and only once", t.handleRestartRequest(d, { restart }).status === "launched" && n === 1 && t.handleRestartRequest(d, { restart }) === null && n === 1);
  ask();
  check("a failure is reported", t.handleRestartRequest(d, { restart: () => ({ ok: false, error: "x" }) }).error === "x" && status() === "error");
  check("without T3 installed it says so", t.restartT3({ app: null }).ok === false);
  check("with T3 closed it is not offered", t.canRestart() === false);
}

console.log("\n=== initial setup in the terminal ===");
{
  const { askLine, initialSetup } = await import("../lib/setup.mjs");
  const run = async (answers, { verify = async () => ({ ok: true }) } = {}) => {
    const asked = [];
    const saved = [];
    const lines = [];
    const r = await initialSetup({
      verify,
      save: async (key) => (saved.push(key), true),
      ask: async (question, opts) => (asked.push({ question, secret: opts?.secret === true }), answers.shift() ?? null),
      log: (l) => lines.push(l),
    });
    return { r, asked, saved, text: lines.join("\n") };
  };
  let s = await run(["", " rk-1 "]);
  check("asks for the provider and then for its key, hidden", s.asked.length === 2 && !s.asked[0].secret && s.asked[1].secret && /Refuseless/.test(s.asked[1].question) && /1\) Refuseless/.test(s.text));
  check("saves the key", s.r.provider === "refuseless" && s.r.saved && s.saved.join() === "rk-1" && !s.text.includes("rk-1"));
  s = await run(["7", "refuseless", ""]);
  check("repeats an unknown provider; without a key it is left for later", s.asked.length === 3 && !s.r.saved && s.saved.length === 0 && /--set-key/.test(s.text));
  s = await run(["1", "bad", "good"], { verify: async (key) => (key === "bad" ? { ok: false, rejected: true, error: "rejected" } : { ok: true }) });
  check("a rejected key is asked again and not saved", s.saved.join() === "good" && /rejected/.test(s.text));
  s = await run(["1", "a", "b", "c", "d"], { verify: async () => ({ ok: false, rejected: true, error: "rejected" }) });
  check("gives up after three rejected keys", s.asked.length === 4 && s.saved.length === 0);
  s = await run(["1", "k"], { verify: async () => ({ ok: false, rejected: false, red: true, error: "no network" }) });
  check("without network it is saved", s.saved.join() === "k");
  s = await run([]);
  check("closed input: nothing is saved", s.r.provider === null && s.saved.length === 0);

  const input = new PassThrough();
  const output = new PassThrough();
  let shown = "";
  output.on("data", (c) => (shown += c));
  const answer = askLine("Key: ", { secret: true, input, output });
  input.write("rk-hidden\r");
  check("a secret line is read and not shown", (await answer) === "rk-hidden" && shown.startsWith("Key: ") && !shown.includes("rk-hidden"), shown);
  const closed = askLine("? ", { input: new PassThrough().end(), output });
  check("the end of the input is not an answer", (await closed) === null);
}

console.log("\n=== opencode.db credential ===");
{
  const core = await import("../lib/delegations-core.mjs");
  const sqlite = process.getBuiltinModule?.("node:sqlite");
  const keep = { env: process.env.REFUSELESS_API_KEY, data: process.env.OPENCODE_DATA_DIR };
  delete process.env.REFUSELESS_API_KEY;
  process.env.OPENCODE_DATA_DIR = path.join(tmp, "ocdata");
  fs.mkdirSync(process.env.OPENCODE_DATA_DIR, { recursive: true });
  if (sqlite) {
    const db = new sqlite.DatabaseSync(path.join(process.env.OPENCODE_DATA_DIR, "opencode.db"));
    db.exec("create table credential (integration_id text, value text, active int, time_updated int); insert into credential values ('refuseless', '{}', 1, 1)");
    db.close();
    check("a credential in opencode.db counts as a key", core.refuselessKeyStored(path.join(tmp, "nothing")) === true);
  }
  if (keep.env !== undefined) process.env.REFUSELESS_API_KEY = keep.env;
  if (keep.data === undefined) delete process.env.OPENCODE_DATA_DIR;
  else process.env.OPENCODE_DATA_DIR = keep.data;
}

console.log("\n=== web interface: watches the T3 panel's files ===");
{
  globalThis.__ABLITERATED_OPTIMIZER_NO_AUTOSTART__ = true;
  const { start, relaunchArgs } = await import("../ui/server.mjs");
  check(
    "relaunch removes --port and --reset-token and does not open the browser",
    JSON.stringify(relaunchArgs(["ui.mjs", "--dir", "X", "--port", "9000", "--reset-token", "--port=1", "--idle-timeout", "120"])) ===
      JSON.stringify(["ui.mjs", "--dir", "X", "--idle-timeout", "120", "--no-open"]),
  );
  const d = path.join(tmp, "server");
  fs.mkdirSync(d, { recursive: true });
  let restarts = [];
  let launches = 0;
  let t3Restarts = 0;
  const s = await start({
    dir: d,
    port: 0,
    idleMin: 0,
    exitOnClose: false,
    t3Watchdog: false,
    watchFiles: { intervalMs: 40, restart: (e) => restarts.push(e), launch: () => (launches++, { ok: true }), saveKey: async () => ({ ok: true, verified: true, models: 3, restart: true }), restartT3: () => (t3Restarts++, { ok: true }), publish: false },
  });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const uiPath = path.join(d, "delegations-ui.json");
  fs.writeFileSync(path.join(d, m.REQUEST_NAME), JSON.stringify({ status: "pending", confirmed: true, requested: new Date().toISOString() }));
  await sleep(200);
  check("handles the panel's rebuild request", launches === 1 && JSON.parse(fs.readFileSync(path.join(d, m.REQUEST_NAME), "utf8")).status === "launched");
  const keyFile = path.join(d, "refuseless-key-request.json");
  fs.writeFileSync(keyFile, JSON.stringify({ status: "pending", requested: new Date().toISOString(), key: "rk-secret" }));
  await sleep(200);
  check("handles the key typed in the panel", JSON.parse(fs.readFileSync(keyFile, "utf8")).status === "ok" && !fs.readFileSync(keyFile, "utf8").includes("rk-secret"));
  check("the result says that T3 can be restarted, and nothing is restarted yet", JSON.parse(fs.readFileSync(keyFile, "utf8")).restart === true && t3Restarts === 0);
  fs.writeFileSync(path.join(d, "t3-restart-request.json"), JSON.stringify({ status: "pending", confirmed: true, requested: new Date().toISOString() }));
  await sleep(200);
  check("with the user's yes, T3 is restarted once", t3Restarts === 1);
  check("without port/token changes it does not restart", restarts.length === 0);
  const current = JSON.parse(fs.readFileSync(uiPath, "utf8"));
  fs.writeFileSync(uiPath, JSON.stringify({ port: s.port + 1, token: current.token }));
  await sleep(200);
  check("port changed from outside: restarts with the new one", restarts.length === 1 && restarts[0].port === s.port + 1, JSON.stringify(restarts));
  await sleep(150);
  check("after asking for the restart it stops watching", restarts.length === 1);
  await new Promise((r) => s.server.close(r));

  const s2 = await start({
    dir: d,
    port: 0,
    idleMin: 0,
    exitOnClose: false,
    vigiaT3: false,
    watchFiles: { intervalMs: 40, restart: (e) => restarts.push(e), publish: false },
  });
  const a2 = JSON.parse(fs.readFileSync(uiPath, "utf8"));
  fs.writeFileSync(uiPath, JSON.stringify({ port: a2.port, token: "e".repeat(32) }));
  await sleep(200);
  check("token regenerated from outside: restarts", restarts.length === 2 && restarts[1].token === "e".repeat(32));
  await new Promise((r) => s2.server.close(r));

  const s3 = await start({ dir: d, port: 0, idleMin: 0, exitOnClose: false, t3Watchdog: false });
  fs.writeFileSync(uiPath, JSON.stringify({ port: s3.port + 2, token: "e".repeat(32) }));
  await sleep(150);
  check("used as a library (without watchFiles) it does not watch", s3.server.listening && restarts.length === 2);
  await new Promise((r) => s3.server.close(r));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${ok}/${ok + failures} tests passed`);
if (failures) {
  console.log("there are failures");
  process.exit(1);
}
console.log("all OK");
