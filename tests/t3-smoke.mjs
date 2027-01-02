#!/usr/bin/env node
// Existing assertions check the Spanish interface texts; checks for English set it themselves.
process.env.ABLITERATED_OPTIMIZER_LANG ??= "es";
// tests/t3-smoke.mjs — integration of «Delegations» inside T3 Code, WITHOUT touching T3.
//
// Builds a fake server.asar in the same format as T3's (pickle header +
// data, with an «unpacked» file) and checks t3/frontend-t3.mjs: faithful copy, single
// injection into index.html, port/token substitution, fingerprint and idempotency, resync
// when T3 changes (pruning of old files) or the token changes, and detection of an active frontend. It also
// statically reviews the injected script, app.js's embedded mode and the plugin.
//
// Usage:  node tests/t3-smoke.mjs

import fs from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const t3 = await import(pathToFileURL(path.join(ROOT, "t3", "frontend-t3.mjs")).href);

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
const tmpDir = (e) => fs.mkdtempSync(path.join(os.tmpdir(), `delegar-t3-${e}-`));
const readText = (...p) => fs.readFileSync(path.join(...p), "utf8");

/**
 * Writes an .asar in the @electron/asar format. `files`: {"path/rel": content |
 * {unpacked: content}}. Returns the path.
 */
function createAsar(outFile, files) {
  const header = { files: {} };
  const chunks = [];
  let offset = 0;
  for (const [rel, value] of Object.entries(files)) {
    const parts = rel.split("/");
    let node = header;
    for (const p of parts.slice(0, -1)) node = node.files[p] ??= { files: {} };
    const title = parts.at(-1);
    if (value && typeof value === "object" && !Buffer.isBuffer(value)) {
      const data = Buffer.from(value.unpacked);
      node.files[title] = { size: data.length, unpacked: true };
      const abs = path.join(`${outFile}.unpacked`, ...parts);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, data);
    } else {
      const data = Buffer.from(value);
      node.files[title] = { size: data.length, offset: String(offset) };
      chunks.push(data);
      offset += data.length;
    }
  }
  const json = Buffer.from(JSON.stringify(header));
  const padding = (4 - (json.length % 4)) % 4;
  const pickle = Buffer.alloc(8 + json.length + padding);
  pickle.writeUInt32LE(4 + json.length + padding, 0);
  pickle.writeUInt32LE(json.length, 4);
  json.copy(pickle, 8);
  const size = Buffer.alloc(8);
  size.writeUInt32LE(4, 0);
  size.writeUInt32LE(pickle.length, 4);
  fs.writeFileSync(outFile, Buffer.concat([size, pickle, ...chunks]));
  return outFile;
}

const INDEX_T3 = `<!doctype html>\n<html>\n  <head>\n    <title>T3 Code (Beta)</title>\n    <script type="module" src="/assets/index-1.js"></script>\n  </head>\n  <body><div id="root"></div></body>\n</html>\n`;
const C = "apps/server/dist/client";
const binary = Buffer.from([0, 1, 2, 250, 251, 252, 0, 13, 10]);

function asarV1(path) {
  return createAsar(path, {
    "apps/server/dist/bin.mjs": "// servidor",
    [`${C}/index.html`]: INDEX_T3,
    [`${C}/assets/index-1.js`]: "console.log('v1')",
    [`${C}/assets/viejo-1.css`]: "body{}",
    [`${C}/favicon.ico`]: binary,
    [`${C}/assets/grande.wasm`]: { unpacked: "wasm-desempaquetado" },
    "node_modules/x/index.js": "module.exports = 1",
  });
}

// ------------------------------------------------------------------ asar reading

console.log("\n== .asar reading ==");
{
  const dir = tmpDir("lectura");
  const asar = asarV1(path.join(dir, "server.asar"));
  const { header: header } = t3.readAsarHeader(asar);
  const client = t3.asarNode(header, C);
  const rels = t3.filesUnder(client).map((f) => f.rel).sort();
  check("lists the files in the client folder", JSON.stringify(rels) ===
    JSON.stringify(["assets/grande.wasm", "assets/index-1.js", "assets/viejo-1.css", "favicon.ico", "index.html"]), rels.join(","));
  check("nonexistent node -> null", t3.asarNode(header, "no/existe") === null);
  fs.writeFileSync(path.join(dir, "roto.asar"), "esto no es un asar");
  let error = "";
  try {
    t3.readAsarHeader(path.join(dir, "roto.asar"));
  } catch (e) {
    error = e.message;
  }
  check("a file that is not an asar gives a clear error", /asar/.test(error), error);
}

// ------------------------------------------------------------------ index.html

console.log("\n== injection into index.html ==");
{
  const injected = t3.injectIntoIndex(INDEX_T3);
  check("adds the script before </head>", /<script defer src="\/delegations-t3\.js"><\/script>\n\s*<\/head>/.test(injected));
  check("is idempotent (does not duplicate)", t3.injectIntoIndex(injected) === injected);
  check("the rest of the index stays intact", injected.replace(/\s*<!-- delegations-t3 -->.*\n/, "\n") === INDEX_T3);
  let error = "";
  try {
    t3.injectIntoIndex("<html><body></body></html>");
  } catch (e) {
    error = e.message;
  }
  check("without </head> it fails instead of breaking the index", /head/.test(error), error);
}

// ------------------------------------------------------------------ script

console.log("\n== injected script ==");
{
  const s = t3.generateScript({ port: 7801, token: "a".repeat(32) });
  check("substitutes port and token", s.includes('Number("7801")') && s.includes(`"${"a".repeat(32)}"`));
  check("no placeholders remain", !/__DELEGACIONES_/.test(s));
  let syntax = true;
  try {
    new vm.Script(s);
  } catch {
    syntax = false;
  }
  check("the generated script is valid JavaScript", syntax);
  let rejects = 0;
  for (const bad of [{ port: 0, token: "a".repeat(32) }, { port: 7801, token: "x" }, { port: 7801, token: '"; alert(1); "' + "a".repeat(20) }]) {
    try {
      t3.generateScript(bad);
    } catch {
      rejects++;
    }
  }
  check("rejects an invalid port or token (nothing is injected without validation)", rejects === 3);
  const src = readText(ROOT, "t3", "delegations-t3.js");
  check("only acts in the desktop app (desktopBridge)", /if \(!window\.desktopBridge\) return;/.test(src));
  check("anchors to the launcher via data-surface-launcher-keys", src.includes("[data-surface-launcher-keys]"));
  check("only accepts messages from the loopback UI and its iframe", /e\.origin !== UI_ORIGIN \|\| e\.source !== iframe\.contentWindow/.test(src));
  check("sends the theme only targeting the UI (not '*')", /postMessage\(theme\(\), UI_ORIGIN\)/.test(src));
  check("does not write to the iframe before the UI loads", /if \(!frameReady\) return;/.test(src));
  check("respects text fields for the launcher key", /typing\(destination\)/.test(src));
}

// ------------------------------------------------------------------ synchronization

console.log("\n== synchronization ==");
{
  const root = tmpDir("sync");
  const config = path.join(root, "config");
  fs.mkdirSync(config);
  fs.writeFileSync(path.join(config, "delegations-ui.json"), JSON.stringify({ port: 7999, token: "b".repeat(32) }));
  const asar = asarV1(path.join(root, "server.asar"));
  const destination = path.join(root, "frontend");
  const t3Settings = path.join(root, "desktop-settings.json");
  const opts = { dir: config, asar, destination, t3SettingsPath: t3Settings };

  const r1 = await t3.sync(opts);
  check("first synchronization ok and with changes", r1.ok && r1.changes, JSON.stringify(r1));
  check("copies packaged files", readText(destination, "assets", "index-1.js") === "console.log('v1')");
  check("copies binaries byte for byte", fs.readFileSync(path.join(destination, "favicon.ico")).equals(binary));
  check("copies unpacked files", readText(destination, "assets", "grande.wasm") === "wasm-desempaquetado");
  check("copies nothing outside the client folder", !fs.existsSync(path.join(destination, "bin.mjs")) && !fs.existsSync(path.join(destination, "node_modules")));
  check("index.html loads the script once", (readText(destination, "index.html").match(/delegations-t3\.js/g) ?? []).length === 1);
  const script = readText(destination, "delegations-t3.js");
  check("the script carries the port and token from delegations-ui.json", script.includes('Number("7999")') && script.includes("b".repeat(32)));
  check("leaves a fingerprint", fs.existsSync(path.join(destination, t3.FINGERPRINT_NAME)));
  check("without T3 configured, active = null", r1.active === null);
  check("does not leave the lock", !fs.existsSync(path.join(destination, ".delegations-t3.lock")));

  const mtimeIndex = fs.statSync(path.join(destination, "index.html")).mtimeMs;
  const r2 = await t3.sync(opts);
  check("second time: up to date, without writing", r2.ok && !r2.changes && r2.upToDate, JSON.stringify(r2));
  check("second time it does not rewrite index.html (T3 does not reload for nothing)", fs.statSync(path.join(destination, "index.html")).mtimeMs === mtimeIndex);

  const r3 = await t3.sync({ ...opts, force: true });
  check("--force copies again", r3.ok && r3.changes, JSON.stringify(r3));

  // T3 updates itself: files change and one disappears.
  createAsar(asar, {
    [`${C}/index.html`]: INDEX_T3.replace("index-1", "index-2"),
    [`${C}/assets/index-2.js`]: "console.log('v2')",
    [`${C}/favicon.ico`]: binary,
    [`${C}/assets/grande.wasm`]: { unpacked: "wasm-desempaquetado" },
  });
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(asar, future, future);
  const r4 = await t3.sync(opts);
  check("T3 updated -> it resynchronizes", r4.ok && r4.changes, JSON.stringify(r4));
  check("brings the new files", readText(destination, "assets", "index-2.js") === "console.log('v2')");
  check("prunes those T3 no longer ships", !fs.existsSync(path.join(destination, "assets", "index-1.js")) && !fs.existsSync(path.join(destination, "assets", "viejo-1.css")), `borrados=${r4.removed}`);
  check("new index with the injection", /index-2/.test(readText(destination, "index.html")) && /delegations-t3\.js/.test(readText(destination, "index.html")));
  check("keeps the script and the fingerprint when pruning", fs.existsSync(path.join(destination, "delegations-t3.js")) && fs.existsSync(path.join(destination, t3.FINGERPRINT_NAME)));

  // The token changes (--reset-token): the script is rewritten.
  fs.writeFileSync(path.join(config, "delegations-ui.json"), JSON.stringify({ port: 7999, token: "c".repeat(32) }));
  const r5 = await t3.sync(opts);
  check("token change -> script rewritten", r5.ok && r5.changes && readText(destination, "delegations-t3.js").includes("c".repeat(32)), JSON.stringify(r5));

  // Frontend active in T3.
  fs.writeFileSync(t3Settings, JSON.stringify({ customFrontend: { directory: destination.toUpperCase() } }));
  const active = t3.activeFrontend(destination, t3Settings);
  check("detects that T3 uses the folder", process.platform === "win32" ? active === true : active === false);
  fs.writeFileSync(t3Settings, JSON.stringify({ customFrontend: { directory: destination } }));
  check("detects that T3 uses the folder (same path)", t3.activeFrontend(destination, t3Settings) === true);
  fs.writeFileSync(t3Settings, JSON.stringify({ customFrontend: { server: "http://x", publicKey: "k" } }));
  check("a server frontend does not count as active", t3.activeFrontend(destination, t3Settings) === false);

  // Lock held by another synchronization in progress.
  fs.writeFileSync(path.join(destination, ".delegations-t3.lock"), "123");
  const r6 = await t3.sync({ ...opts, force: true });
  check("respects a synchronization in progress", r6.ok && !r6.changes && /en curso/.test(r6.reason ?? ""), JSON.stringify(r6));
  fs.rmSync(path.join(destination, ".delegations-t3.lock"));

  const r7 = await t3.sync({ ...opts, asar: path.join(root, "no-existe.asar") });
  check("without T3 installed: ok=false with a reason, without launching", !r7.ok && /no encuentro T3/.test(r7.reason), JSON.stringify(r7));
  fs.rmSync(root, { recursive: true, force: true });
}

// ------------------------------------------------------------------ automatic activation

console.log("\n== automatic activation in T3 ==");
{
  const root = tmpDir("activation");
  const config = path.join(root, "config");
  const userdata = path.join(root, "userdata");
  fs.mkdirSync(config);
  fs.mkdirSync(userdata);
  const settingsPath = path.join(userdata, "desktop-settings.json");
  const injected = path.join(config, "t3-frontend");
  const native = path.join(config, "t3-frontend-native");
  const legacy = path.join(config, "t3-frontend-nativo");
  const makeFrontend = (folder) => {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "index.html"), "<html></html>");
  };
  const writeSettings = (doc) => fs.writeFileSync(settingsPath, JSON.stringify(doc));
  const readSettings = () => JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  const opts = { dir: config, settingsPath, asar: path.join(root, "no-existe.asar") };
  const previousRunning = process.env.DELEGATIONS_T3_RUNNING;

  check("without T3 data it does nothing", t3.planActivation({ ...opts, settingsPath: path.join(root, "nada", "desktop-settings.json") }).code === "no-t3-data");
  check("nothing prepared yet: nothing to activate", t3.planActivation(opts).code === "not-built");
  makeFrontend(injected);
  const p1 = t3.planActivation(opts);
  check("a new install activates the injected panel", p1.action === "set" && p1.directory === injected, JSON.stringify(p1));

  // T3 open: nothing is written (T3 would overwrite it), the caller is told to wait.
  writeSettings({ mainWindowBounds: { x: 1, y: 2, width: 800, height: 600 } });
  process.env.DELEGATIONS_T3_RUNNING = "1";
  const pending = await t3.autoActivate(opts);
  check("with T3 open: pending, without writing", pending.status === "pending" && !("customFrontend" in readSettings()), JSON.stringify(pending));

  // T3 closed: it is written, keeping the rest of T3's settings.
  process.env.DELEGATIONS_T3_RUNNING = "0";
  const applied = await t3.autoActivate(opts);
  const after = readSettings();
  check("with T3 closed: applied", applied.status === "applied", JSON.stringify(applied));
  check("saves the real path of the folder as customFrontend", after.customFrontend?.directory === fs.realpathSync(injected), JSON.stringify(after));
  check("keeps T3's other settings", after.mainWindowBounds?.width === 800);
  check("leaves a backup of T3's settings", fs.existsSync(`${settingsPath}.delegations-bak`));
  check("records that it was activated", Boolean(t3.readAutoState(config)?.appliedAt));
  check("already active: nothing to do", (await t3.autoActivate(opts)).code === "active");

  // The user goes back to the bundled frontend: it is not activated again (only by hand).
  writeSettings({ mainWindowBounds: after.mainWindowBounds });
  check("respects Restore Bundled Frontend", (await t3.autoActivate(opts)).code === "restored");
  const forced = await t3.autoActivate({ ...opts, force: true });
  check("--activate activates it again", forced.status === "applied" && readSettings().customFrontend?.directory === fs.realpathSync(injected), JSON.stringify(forced));

  // Somebody else's frontend and dev servers are never replaced.
  writeSettings({ customFrontend: { directory: path.join(root, "otro") } });
  check("does not replace another custom frontend", t3.planActivation(opts).code === "other");
  writeSettings({ customFrontend: { server: "http://x", publicKey: "k" } });
  check("does not replace a development server", t3.planActivation(opts).code === "dev-server");
  fs.writeFileSync(settingsPath, "{roto");
  check("unreadable settings: does not touch them", t3.planActivation(opts).code === "unreadable" && fs.readFileSync(settingsPath, "utf8") === "{roto");

  // "frontendT3": false turns it off.
  writeSettings({});
  fs.rmSync(path.join(config, t3.AUTO_STATE_NAME), { force: true });
  fs.writeFileSync(path.join(config, "abliterated-optimizer.json"), JSON.stringify({ frontendT3: false }));
  check("frontendT3: false turns it off", (await t3.autoActivate(opts)).code === "disabled" && !("customFrontend" in readSettings()));
  fs.rmSync(path.join(config, "abliterated-optimizer.json"));

  // A freshly built native panel replaces our injected one.
  writeSettings({ customFrontend: { directory: injected } });
  makeFrontend(native);
  const pn = t3.planActivation({ ...opts, preferNative: true });
  check("after building the native panel it switches to it", pn.action === "set" && pn.directory === native, JSON.stringify(pn));
  check("without preferNative it keeps the current one of ours", t3.planActivation(opts).code === "active");

  // Old folder name (t3-frontend-nativo): it is renamed and T3 follows it.
  fs.rmSync(native, { recursive: true, force: true });
  makeFrontend(legacy);
  writeSettings({ customFrontend: { directory: legacy } });
  const pl = await t3.autoActivate(opts);
  check(
    "migrates the old t3-frontend-nativo folder",
    pl.status === "applied" && fs.existsSync(path.join(native, "index.html")) && !fs.existsSync(legacy) && readSettings().customFrontend?.directory === fs.realpathSync(native),
    JSON.stringify(pl),
  );

  // Uninstall: T3 goes back to its interface only if it uses one of our folders, and only when closed.
  process.env.DELEGATIONS_T3_RUNNING = "1";
  check("deactivate with T3 open: does not write", t3.deactivate(opts).status === "running" && "customFrontend" in readSettings());
  process.env.DELEGATIONS_T3_RUNNING = "0";
  check("deactivate with T3 closed: removes customFrontend", t3.deactivate(opts).status === "removed" && !("customFrontend" in readSettings()));
  writeSettings({ customFrontend: { directory: path.join(root, "otro") } });
  check("deactivate leaves somebody else's frontend", t3.deactivate(opts).status === "none" && readSettings().customFrontend?.directory === path.join(root, "otro"));

  // Waiting with T3 open: it asks once whether to restart T3 now.
  writeSettings({});
  fs.rmSync(path.join(config, t3.AUTO_STATE_NAME), { force: true });
  process.env.DELEGATIONS_T3_RUNNING = "1";
  let asked = 0;
  const declined = await t3.autoActivate({
    ...opts,
    wait: true,
    ask: true,
    askUser: () => {
      asked++;
      process.env.DELEGATIONS_T3_RUNNING = "0"; // the user closes T3 later by hand
      return false;
    },
  });
  check("asks whether to restart T3 and, with No, applies it when T3 closes", asked === 1 && declined.status === "applied" && !declined.relaunched, JSON.stringify(declined));
  check("the waiting lock is released", !fs.existsSync(path.join(config, ".t3-frontend-auto.lock")));
  writeSettings({});
  fs.rmSync(path.join(config, t3.AUTO_STATE_NAME), { force: true });
  process.env.DELEGATIONS_T3_RUNNING = "1";
  const accepted = await t3.autoActivate({
    ...opts,
    wait: true,
    ask: true,
    askUser: () => {
      process.env.DELEGATIONS_T3_RUNNING = "0";
      return true;
    },
  });
  // (the test asar has no T3 executable next to it: it tries to reopen it and cannot)
  check("with Yes it applies it and tries to reopen T3", accepted.status === "applied" && accepted.relaunched === false, JSON.stringify(accepted));

  // CLI: --activate with T3 closed writes it (T3CODE_HOME points at the test folder).
  writeSettings({});
  const cli = spawnSync(process.execPath, [path.join(ROOT, "t3", "frontend-t3.mjs"), "--activate", "--json", "--dir", config, "--asar", path.join(root, "no-existe.asar")], {
    encoding: "utf8",
    env: { ...process.env, T3CODE_HOME: root, DELEGATIONS_T3_RUNNING: "0" },
  });
  let cliResult = null;
  try {
    cliResult = JSON.parse(cli.stdout);
  } catch {}
  check(
    "CLI --activate with T3 closed: applied",
    cliResult?.activation?.status === "applied" && readSettings().customFrontend?.directory === fs.realpathSync(native),
    cli.stdout + cli.stderr,
  );

  if (previousRunning === undefined) delete process.env.DELEGATIONS_T3_RUNNING;
  else process.env.DELEGATIONS_T3_RUNNING = previousRunning;
  check("detecting T3 returns true/false/null", [true, false, null].includes(t3.t3DesktopRunning(path.join(root, "no-existe.asar"))));
  fs.rmSync(root, { recursive: true, force: true });
}

// ------------------------------------------------------------------ UI and plugin

console.log("\n== embedded mode and plugin ==");
{
  const app = readText(ROOT, "ui", "public", "app.js");
  check("app.js: embedded mode only inside a frame", /get\("embed"\) === "1" && window\.parent !== window/.test(app));
  check("app.js: theme only from the parent and with t3code origin", /ev\.source !== window\.parent/.test(app) && /\^t3code\(-dev\)\?:\\\/\\\/app\$/.test(app));
  check("app.js: filters dangerous CSS values", /\[;\{\}<>\]/.test(app));
  const css = readText(ROOT, "ui", "public", "styles.css");
  check("styles.css: light and dark base can be forced via data-theme", /html\[data-theme="light"\]/.test(css) && /html\[data-theme="dark"\]/.test(css));
  const plugin = readText(ROOT, "opencode", "plugins", "abliterated-optimizer.js");
  check("plugin: does not launch scripts with opencode.exe (execPath)", !/process\.execPath \|\| "node"/.test(plugin) && /function nodeExecutable\(\)/.test(plugin));
  check("plugin: synchronizes T3's frontend on startup", /syncT3Frontend\("setup", \{ always: true \}\)/.test(plugin));
  check("plugin: resynchronizes if T3 updates", /syncT3Frontend\("execute\.before"\)/.test(plugin) && /function t3AsarChanged\(\)/.test(plugin));
  check("plugin: can be disabled (frontendT3:false)", /settings\(\)\.frontendT3 === false/.test(plugin));
}

console.log("\n=== native surface (t3/native) ===");
{
  const native = await import(pathToFileURL(path.join(ROOT, "t3", "native", "build.mjs")).href);
  const patch = fs.readFileSync(native.PATCH_FILE, "utf8");
  const touched = [...patch.matchAll(/^diff --git a\/(\S+)/gm)].map((m) => m[1]);
  for (const f of [
    "apps/web/src/rightPanelStore.ts",
    "apps/web/src/components/RightPanelTabs.tsx",
    "apps/web/src/components/chat/RightPanelSurfaceContent.tsx",
    "apps/web/src/i18n/translations/es.json",
  ]) {
    check(`patch: touches ${f}`, touched.includes(f));
  }
  check("patch: does not include the panel (it goes separately)", !touched.includes(native.PANEL_IN_T3));
  check("patch: no CRLF line endings (git apply would reject them)", !patch.includes("\r"));
  check("patch: kind «delegations» in the store", /^\+\s+"delegations",$/m.test(patch));
  check("patch: desktop only (isElectron)", /onAddDelegations=\{isElectron \?/.test(patch));
  check("patch: en/es translations of the native panel", patch.includes('"e5317fd87cb0e827"') && patch.includes('"fb3c6d46bf7a8bfb"'));
  check("patch: no keys from the old iframe panel", !patch.includes("65ecde262d976036") && !patch.includes("eb0b4f90324212f0"));
  // The panel uses <T> (the key is the JSX hash of the text) and m(msg()) (MESSAGE_TREE hash): the
  // catalog needs BOTH forms of each string. These were the JSX keys that were missing —
  // which is why the panel showed in English even when T3 was in Spanish (gt-react fell back to the source text).
  for (const [key, esText] of [
    ["7b97568b446da3d6", "Delegaciones"],
    ["d2c31a25ceadc039", "Reglas de delegación para agentes y modelos."],
    ["8a135e63b19b5636", "Ajustes"],
    ["14a81d1b1e9c5968", "Plan B ante rechazo"],
    ["94493230e3966179", "Actualizado"],
    ["a87212dee280b4c9", "Ninguno"],
  ]) {
    check(`patch: JSX key ${key} with its es («${esText}»)`, patch.includes(`"${key}": "${esText}"`));
  }
  // And for the panel's new fields (fallback subagent, pairs, protected agents,
  // allowed tools): each new key has its entry in en.json and in es.json.
  for (const [key, esText] of [
    ["f65eefb69ab3fb59", "Subagente de reserva"],
    ["cd0ca59c7100b03c", "Parejas: modelo abliterated → su subagente"],
    ["8d8a69c294c19f34", "Añadir pareja"],
    ["ba828832ef7169f5", "Agentes que no se tocan"],
    ["c23e0824a5893cb9", "Herramientas que el modelo puede usar él mismo"],
    ["d7f51d62ad05ca05", "Herramienta permitida"],
  ]) {
    check(`patch: key of the new fields ${key} with its es`, patch.includes(`"${key}": "${esText}"`));
  }
  // General invariant: every key added to en.json is also added to es.json.
  const addedKeys = (language) => {
    const startIdx = patch.indexOf(`diff --git a/apps/web/src/i18n/translations/${language}.json`);
    const endIdx = patch.indexOf("\ndiff --git", startIdx + 10);
    const section = patch.slice(startIdx, endIdx === -1 ? patch.length : endIdx);
    return new Set([...section.matchAll(/^\+\s+"([0-9a-f]{16})":/gm)].map((m) => m[1]));
  };
  const enKeys = addedKeys("en");
  const esKeys = addedKeys("es");
  check(
    "patch: same keys in en.json and es.json (none is left untranslated)",
    enKeys.size >= 71 && enKeys.size === esKeys.size && [...enKeys].every((k) => esKeys.has(k)),
    `en=${enKeys.size} es=${esKeys.size}`,
  );
  const panel = fs.readFileSync(native.PANEL, "utf8");
  // The web interface only appears as a URL to show and in an informational check of whether it
  // responds (a single XHR to /t3/session): the panel works the same with the interface closed.
  check(
    "panel: native, no iframe and not depending on the web server",
    !/<iframe/.test(panel) &&
      (panel.match(/new XMLHttpRequest\(\)/g) ?? []).length === 1 &&
      (panel.match(/127\.0\.0\.1/g) ?? []).length === 2 &&
      panel.includes("function checkUiAlive("),
  );
  check("panel: reads through T3's RPC (projectEnvironment.readFile)", panel.includes("projectEnvironment.readFile"));
  check("panel: writes through T3's RPC (projectEnvironment.writeFile)", panel.includes("projectEnvironment.writeFile"));
  check("panel: discovers the folder with filesystem.browse", panel.includes("filesystemEnvironment.browse"));
  check("panel: registers the folder as a project (projectEnvironment.create)", panel.includes("projectEnvironment.create"));
  check("panel: no dependencies on the UI server (not even its own fetch)", !/\bfetch\(/.test(panel));
  check(
    "panel: manages the configuration files",
    ["delegations.json", "abliterated-optimizer.json", "destinations.json", "tools-catalog.json", "delegations-ui.json", "plans/"].every((f) => panel.includes(f)),
  );
  check("panel: native T3 components", panel.includes("../ui/button") && panel.includes("../ui/switch") && panel.includes("../ui/spinner") && panel.includes("../ui/checkbox"));
  // Language: the panel does NOT use GT's hashed i18n (T/msg/m) for its texts — it had its keys
  // in the wrong format and fell back to English even though the es catalog had the keys. Now it
  // has its own es/en map and picks the language from T3's active locale (useLocale); English
  // is the fallback. So «if T3 is in Spanish, the panel is always in Spanish», without hashes.
  check(
    "panel: own language handling, no GT T/msg/m, with gt-react's useLocale",
    panel.includes("from \"gt-react\"") && panel.includes("useLocale") && !/<T>/.test(panel) && !/\bmsg\(/.test(panel) && !/\bm\(/.test(panel),
  );
  check("panel: own es/en maps (TEXTS_ES/TEXTS_EN)", panel.includes("const TEXTS_ES") && panel.includes("const TEXTS_EN"));
  const mapKeys = (startMarker, endMarker) => {
    const startIdx = panel.indexOf(startMarker);
    const endIdx = panel.indexOf(endMarker, startIdx + 1);
    return new Set([...panel.slice(startIdx, endIdx).matchAll(/^\s{2}([A-Za-z][A-Za-z0-9]*):/gm)].map((m) => m[1]));
  };
  const esPanelKeys = mapKeys("const TEXTS_ES", "const TEXTS_EN");
  const enPanelKeys = mapKeys("const TEXTS_EN", "// ------------------------------------------------------------------ data");
  check(
    "panel: same es/en key set (none is left untranslated)",
    esPanelKeys.size >= 70 && esPanelKeys.size === enPanelKeys.size && [...esPanelKeys].every((k) => enPanelKeys.has(k)),
    `es=${esPanelKeys.size} en=${enPanelKeys.size}`,
  );
  check(
    "panel: real Spanish texts (the switch labels, not hashes)",
    [
      "Delegación activada",
      "Pedir un destino por conversación",
      "Planificar antes de ejecutar",
      "Ejecutar las tareas del plan en paralelo",
      "Arrancar la interfaz web automáticamente",
      "Abrir un navegador al arrancar la interfaz web",
      "Apagar la interfaz web con OpenCode",
      "Plan B ante rechazo",
      "Guardar ajustes",
      "Habilitar escritura",
    ].every((s) => panel.includes(s)),
  );
  check("panel: English fallback present", ["Delegation enabled", "Save settings", "Enable writing"].every((s) => panel.includes(s)));
  // Tabs: like the web version, sections in tabs (only the active one) instead of one long
  // scrolling column.
  const TAB_IDS = ["rules", "settings", "destinations", "plans", "web", "writing"];
  check(
    "panel: the 6 tabs (Rules/Settings/Destinations/Plans/Web interface/Enable writing)",
    panel.includes("TABS") && TAB_IDS.every((id) => panel.includes(`"${id}"`)),
  );
  check("panel: accessible tab bar (tablist/tab/tabpanel)", panel.includes("role=\"tablist\"") && panel.includes("role=\"tab\"") && panel.includes("role=\"tabpanel\""));
  check("panel: only the active tab is rendered", panel.includes("sections[tab]") && panel.includes("aria-selected={active}"));
  check("panel: keyboard navigation between tabs", panel.includes("onTabKeyDown") && panel.includes("ArrowRight") && panel.includes("tabIndex={active ? 0 : -1}"));
  // Same Settings fields as the web tab (ui/public): fallback subagent, pairs,
  // protected agents and allowed tools (fixed internals + manual chips + catalog).
  check(
    "panel: the web's Settings fields (defaultSubagent, pairs, respectedAgents, allowed)",
    ["defaultSubagent", "pairRows", "respectedAgents", "allowed", "allowedChips"].every((s) => panel.includes(`"${s}"`) || panel.includes(s)),
  );
  // The Settings switches save themselves on change (same write as the button):
  // before, they only changed a local draft and it looked as if they had been turned off without being saved.
  check(
    "panel: the Settings switches save themselves on change",
    panel.includes("changeSettingAndSave") &&
      panel.includes("savingSettingsRef") &&
      ["enabled", "askDestination", "alwaysPlan", "parallelPlan", "autoUi", "openUi", "stopWithT3"].every((k) =>
        panel.includes(`changeSettingAndSave("${k}", value)`),
      ) &&
      panel.includes("se guardan solos al cambiarlos") &&
      /const saveSettings = useCallback\(\s*async \(extra\?: Record<string, unknown>\)/.test(panel),
  );
  check(
    "panel: factory internals (new names, old ones still recognised) and factory pairs (like the core)",
    panel.includes("INTERNAL_ALLOWED") && panel.includes("FACTORY_PAIRS") &&
      ["propose_plan", "get_plan", "mark_task", "cancel_plan", "list_destinations", "open_ui", "list_rules", "list_capabilities", "set_rule_enabled", "set_destination"]
        .every((n) => /const INTERNAL_ALLOWED = \[[^\]]*/.exec(panel)?.[0].includes(`"${n}"`)) &&
      ["proponer_plan", "ver_plan", "marcar_tarea", "cancelar_plan", "ver_destinos", "abrir_ui", "ver_reglas", "ver_capacidades", "activar_regla", "fijar_destino"]
        .every((n) => /const LEGACY_INTERNAL_ALLOWED = \[[^\]]*/.exec(panel)?.[0].includes(`"${n}"`)) &&
      panel.includes("const INTERNAL_TOOL_NAMES = new Set([...INTERNAL_ALLOWED, ...LEGACY_INTERNAL_ALLOWED]);") &&
      panel.includes("!INTERNAL_TOOL_NAMES.has(v)") &&
      panel.includes("qwen4-35b-abliterated"),
  );
  // Plans stop being read-only: a draft is visible and confirmable/cancellable
  // (rewrites plan.json, the .md files and the session-context.json index, like the web interface).
  check(
    "panel: plans can be confirmed/cancelled (draft visible and actionable)",
    panel.includes("changePlanStatus") && panel.includes("confirmPlan") && panel.includes("cancelPlan") &&
      panel.includes("setStatusInFrontmatter") && panel.includes("planStatus") && panel.includes("session-context.json"),
  );
  // Operational plans as on the web: review each plan's detail and its tasks (instructions
  // read from the .md files), edit tasks (add/edit/remove and change destination with the catalog)
  // and save to the same files (plans/<ses>/*.md, plan.json and session-context.json).
  check(
    "panel: plans can be reviewed (instructions read from each task's .md)",
    panel.includes("readMd(") && panel.includes("prompt: wasRead.body") && panel.includes("task.prompt.trim()") &&
      panel.includes("showDetails") && panel.includes("hideDetails"),
  );
  check(
    "panel: plans can be edited (add, edit and remove tasks) and go back to draft",
    ["openPlanDraft", "editDraftTask", "addDraftTask", "removeDraftTask", "saveEditedPlan", "composePlanMd", "planSlug"].every(
      (s) => panel.includes(s),
    ) && /status: "draft",\s*confirmedAt: null/.test(panel),
  );
  check(
    "panel: each task has a destination selector with the catalog (auto, agent:, external:)",
    panel.includes("destinationOptionsPanel") && panel.includes("agent:${agent}") && panel.includes("external:${provider}/${model}") &&
      panel.includes("taskDestination") && panel.includes("<select") && panel.includes("<textarea"),
  );
  check(
    "panel: the controlled .md keys include the canonical ones (an old value must not override an edit)",
    ["title", "destination", "fallback", "status", "order", "titulo", "estado"].every((k) =>
      new RegExp(`const TASK_MD_FIELDS = \\[[^\\]]*"${k}"`).test(panel)),
  );
  check(
    "panel: plan status labels are keyed by the canonical states and the legacy context «completo» reads as full",
    /PLAN_STATUS_KEY: Record<string, string> = \{\s*draft: "planStatusDraft",/.test(panel) &&
      /return v === "full" \|\| v === "completo";/.test(panel),
  );
  check(
    "panel: editing keeps unknown keys (.md frontmatter and plan.json)",
    panel.includes("TASK_MD_FIELDS") && panel.includes("...extra") && panel.includes("...plan,"),
  );
  check(
    "panel: writes the .md files, the manifest and the index (same files as the web)",
    panel.includes("plans/${name}/t${") && panel.includes("plans/${name}/plan.json") &&
      panel.includes("session-context.json") && panel.includes('planStatus: "draft"'),
  );
  check(
    "panel: plans are sorted (draft first, open, closed last and date desc)",
    /function sortPlans\(plans: Plan\[\]\): Plan\[\]/.test(panel) &&
      /if \(status === "draft"\) return 0;/.test(panel) &&
      /status === "finished" \|\| status === "cancelled" \? 2 : 1/.test(panel) &&
      /text\(b\.createdAt\)\.localeCompare\(text\(a\.createdAt\)\)/.test(panel) &&
      /sortPlans\(readResults\.filter/.test(panel),
  );
  check(
    "panel: finished/cancelled plans are hidden by default with a filter to show them",
    /function isPlanClosed\(plan: Plan \| null \| undefined\): boolean/.test(panel) &&
      /const closedPlans = status\.plans\.filter\(\(p\) => isPlanClosed\(p\)\);/.test(panel) &&
      /const visiblePlans = showClosedPlans[\s\S]*?status\.plans\.filter\(\(p\) => !isPlanClosed\(p\)\);/.test(panel) &&
      /visiblePlans\.map\(\(plan, index\)/.test(panel) &&
      /showClosedPlans/.test(panel) && /setShowClosedPlans/.test(panel) &&
      /closedPlans\.length > 0/.test(panel) && /noOpenPlans/.test(panel),
  );
  check(
    "panel: in Conversations, conversations with a finished/cancelled plan are hidden by default with a filter",
    /convShowClosed \|\| !isPlanClosed\(planOfThread\(h\)\)/.test(panel) &&
      /closedThreads\.length > 0/.test(panel) && /setConvShowClosed/.test(panel) &&
      /showClosedConversations/.test(panel) && /planOfThread\(h\)/.test(panel),
  );
  check(
    "panel: each plan's state is shown with an i18n label (draft/confirmed/running/finished/cancelled)",
    /PLAN_STATUS_KEY\[\w+\]/.test(panel) &&
      /PLAN_STATUS_KEY: Record<string, string>/.test(panel) &&
      ["planStatusDraft", "planStatusConfirmed", "planStatusRunning", "planStatusFinished", "planStatusCancelled"]
        .every((key) => panel.includes(key + ":")),
  );
  check(
    "panel: es/en texts for plan editing",
    ["showDetails", "hideDetails", "editTasks", "savePlan", "addTask", "removeTask", "planSavedOk", "planEmpty"].every(
      (key) => panel.includes(`  ${key}: "`),
    ) && panel.includes("Show details") && panel.includes("Save plan") && panel.includes("Add task"),
  );
  // Plans reflect the real state: session-context.json is the plugin's primary source
  // and, if its .md exists, it takes precedence over plan.json (like the core's readPlan).
  check(
    "panel: the state and the tasks come from the session-context.json index (same criterion as the core)",
    panel.includes('readCfg("session-context.json")') && panel.includes("PANEL_PLAN_STATUSES") &&
      panel.includes("entry.planStatus") && panel.includes("mdIndex.ok && mdIndex.exists"),
  );
  check(
    "panel: a plan can be reopened (back to draft, and the pending tasks too)",
    panel.includes("reopenPlan") && /action: "confirm" \| "cancel" \| "reopen"/.test(panel) &&
      panel.includes('action === "reopen" ? "draft"') && panel.includes('changePlanStatus(name, "reopen")'),
  );
  check(
    "panel: reopening also resets tasks in error and clears stamp/retries (like the core and the plugin)",
    panel.includes('taskStatus === "pending" || taskStatus === "running" || taskStatus === "error"') &&
      panel.includes('action === "reopen" ? ["runningSince", "enCursoDesde", "retries"] : []') &&
      panel.includes("delete rest.runningSince;") && panel.includes("delete rest.retries;"),
  );
  // Parallel path: the watchdog leaves `running + childSession` per task. The panel reads it (.md, index
  // and plan.json) and renders it, so it is visible that work is in progress and nothing gets duplicated.
  check(
    "panel: reads the task's childSession/viaChild (type, .md and merge with the manifest)",
    /childSession\?: unknown;/.test(panel) &&
      /viaChild\?: unknown;/.test(panel) &&
      /childSession: text\(wasRead\.fields\.childSession\) \|\| text\(task\.childSession\)/.test(panel) &&
      /mergedTask\.childSession = text\(wasRead\.fields\.childSession\) \|\| null/.test(panel) &&
      panel.includes("wasRead.fields.viaChild === \"true\""),
  );
  check(
    "panel: renders «Running in the child session <short id>» next to the task (Plans and Conversations)",
    /function childLabel\(task: PlanTask/.test(panel) &&
      /function shortSessionPanel\(/.test(panel) &&
      /planRunningInChild/.test(panel) &&
      (panel.match(/childLabel\(task, t\)/g) ?? []).length >= 2,
  );
  check(
    "panel: es/en texts for the child-session path",
    panel.includes('  planRunningInChild: "') && panel.includes('  planRunByChild: "') &&
      panel.includes("Running in the child session") && panel.includes("Run by the child session"),
  );
  check(
    "panel: editing/reopening the plan discards the child session (does not carry over an old run)",
    panel.includes('"childSession",') &&
      panel.includes('stripFrontmatter.push("childSession", "viaChild")') &&
      panel.includes("delete rest.childSession;") &&
      panel.includes("delete rest.viaChild;"),
  );
  check(
    "panel: does not allow confirming an empty plan (like the core's setPlanStatus)",
    /if \(action === "confirm" && previousTasks\.length === 0\)/.test(panel),
  );
  check(
    "panel: on confirm/cancel, the index is rebuilt from the real tasks (not from the old index)",
    panel.includes("const indexPlan = newTasks.map") && panel.includes("planError: undefined"),
  );
  check(
    "panel: changing a conversation's destination (session-context.json -> sessions[id].destination)",
    panel.includes("conversationDestination") && panel.includes("saveConvSessionDestination") &&
      panel.includes("validateSessionDestination"),
  );
  check(
    "panel: the planner selector (Plans tab) writes planDestination, NOT the conversation's destination",
    panel.includes("saveSessionDestination(planSessionId") &&
      panel.includes("sessions[sessionId] = { ...previous, planDestination: value") &&
      !panel.includes("sessions[sessionId] = { ...previous, destination: value") &&
      panel.includes("text(sessionCtx.planDestination)"),
  );
  check(
    "panel: the task editor also changes Plan B and does not duplicate destination options",
    panel.includes("planBAutomatic") && panel.includes('editDraftTask(i, "fallback"') && panel.includes("byValue.has(current)"),
  );
  check(
    "panel: saves with a .bak- copy before overwriting (like the core)",
    panel.includes("writeWithBackup") && panel.includes(".bak-"),
  );
  // Findings of the native panel (t3/native): settings with validation + backup, orphans,
  // plan states from the .md files and notice/restart when the token is regenerated.
  check(
    "panel: saveSettings validates (checkSettingsPanel) and makes a .bak- copy before writing",
    panel.includes("function checkSettingsPanel(") &&
      /const problems = checkSettingsPanel\(merged, t\);/.test(panel) &&
      /const succeeded = await writeWithBackup\(\s*"abliterated-optimizer\.json",/.test(panel) &&
      !/writeFile\(\s*"abliterated-optimizer\.json"/.test(panel),
  );
  check(
    "panel: invalid settings are not saved (notice with the problems and nothing is written)",
    /if \(problems\.length\) \{\s*setNotice\(\{ type: "error", text: `\$\{t\("fixAndSaveAgain"\)\} \$\{problems\.join\("; "\)\}` \}\);\s*return false;\s*\}/.test(panel),
  );
  check(
    "panel: saveSettings returns whether it wrote (the switches need to tell)",
    /async \(extra\?: Record<string, unknown>\): Promise<boolean>/.test(panel) &&
      /return succeeded;/.test(panel) &&
      /return false;/.test(panel),
  );
  check(
    "panel: a switch that is not saved GOES BACK to the file's value (it does not stay rendered as changed)",
    /saveSettings\(\{ \[key\]: value \}\)\.then\(\(succeeded\) => \{/.test(panel) &&
      /delete copy\[key\];/.test(panel) &&
      !/if \(savingSettingsRef\.current \|\| busy\) return;\s*\n\s*setSettingsDraft/.test(panel),
  );
  check(
    "panel: with a save in flight it warns and the click is not silently lost",
    panel.includes('setNotice({ type: "error", text: t("settingsSaveInProgress") })') &&
      panel.includes("settingsSaveInProgress:") &&
      panel.includes("settingsUnreadable:"),
  );
  check(
    "panel: the switches are disabled while saving (savingSetting)",
    panel.includes("const [savingSetting, setSavingSetting] = useState(false)") &&
      panel.includes("setSavingSetting(true)") &&
      panel.includes("setSavingSetting(false)") &&
      (panel.match(/isDisabled=\{!canWrite \|\| busy \|\| savingSetting\}/g) ?? []).length >= 8,
  );
  check(
    "panel: orphan .md files are listed (no deletion: T3's RPC has no delete)",
    panel.includes("function listOrphanMd(") &&
      panel.includes("listOrphanMd(") &&
      panel.includes("orphans?: string[]") &&
      panel.includes("plan.orphans.join") &&
      panel.includes("removedOrphans") &&
      panel.includes("planOrphans") &&
      panel.includes("no permite borrar ficheros") &&
      !/projectEnvironment\.(delete|remove)/.test(panel),
  );
  check(
    "panel: setPlanStatus takes the state from the .md files (source of truth), not from plan.json",
    /const manifestTasks = Array\.isArray\(plan\.tasks\)/.test(panel) &&
      /const previousTasks: Array<Record<string, unknown>> = await Promise\.all\(/.test(panel) &&
      /const mdStatus = text\(wasRead\.fields\.status\);/.test(panel) &&
      /if \(mdStatus && PANEL_TASK_STATUSES\.has\(mdStatus\)\) mergedTask\.status = mdStatus;/.test(panel) &&
      /readMd\(mdReading\.content\)/.test(panel),
  );
  check(
    "panel: regenerating the token and changing the port only write delegations-ui.json (the interface restarts by itself)",
    !panel.includes("function apagarUiLegada(") &&
      !panel.includes("/api/apagar") &&
      panel.includes("const savePort = useCallback(") &&
      /portNumber < 1024 \|\| portNumber > 65535/.test(panel) &&
      panel.includes("tokenRegeneratedNotice:") &&
      panel.includes("portSaved:") &&
      panel.includes("Token regenerado."),
  );
  check(
    "panel: delegations-ui.json with `port` (and accepts the old key `puerto`)",
    panel.includes("{ port: portNumber, token }") &&
      panel.includes("{ port, token: newToken() }") &&
      panel.includes("typeof ui?.[\"puerto\"] === \"number\"") &&
      panel.includes("savedPort(status.uiState)"),
  );
  check(
    "panel: Web interface tab with the full URL (token), copy/open and whether it responds (/t3/session)",
    panel.includes("const uiUrl = uiPort === null") &&
      panel.includes("?t=${uiToken}") &&
      panel.includes("writeTextToClipboard(url)") &&
      panel.includes("shell.openExternal(url)") &&
      panel.includes("/t3/session`") &&
      !panel.includes("/t3/sesion"),
  );
  check(
    "panel: «T3 panel» tab reads the native panel's files and asks for the rebuild after confirming",
    panel.includes('{ id: "t3", key: "tabT3" }') &&
      ["t3-native-state.json", "t3-native-work.json", "t3-native-request.json", "t3-native-rebuild.log", ".delegations-native.json"].every((f) => panel.includes(f)) &&
      panel.includes("confirmingRebuild ? (") &&
      /status: "pending",\s*confirmed: true,/.test(panel) &&
      panel.includes("tabT3:") &&
      (panel.match(/t3ConfirmText:/g) ?? []).length === 2,
  );
  check(
    "panel: the Refuseless key goes in a password field and is written without a backup",
    panel.includes('type="password"') && panel.includes("writeFile(KEY_REQUEST_FILE") && !panel.includes("writeWithBackup(KEY_REQUEST_FILE") &&
      panel.includes('"refuseless-key-request.json"') && !panel.includes('"auth.json"'),
  );
  {
    const { SETUP_PROVIDERS } = await import("../lib/setup.mjs");
    const html = fs.readFileSync(path.join(ROOT, "ui", "public", "index.html"), "utf8");
    check(
      "initial setup: shown while there is no key, with the same providers in the panel, the web and the terminal",
      panel.includes('keyStored === false && setupStep !== "later"') &&
        panel.includes(`const SETUP_PROVIDERS = [${SETUP_PROVIDERS.map((p) => `{ value: "${p.id}", label: "${p.name}" }`).join(", ")}];`) &&
        html.match(/<select id="setup-provider"[\s\S]*?<\/select>/)[0].match(/<option/g).length === SETUP_PROVIDERS.length &&
        SETUP_PROVIDERS.every((p) => html.includes(`<option value="${p.id}">${p.name}</option>`)),
    );
  }
  check(
    "panel: T3 is only restarted from the button of the question",
    panel.includes('if (request.restart === true) setRestartStep("ask");') && (panel.match(/void restartT3\(\)/g) ?? []).length === 1 &&
      panel.includes('"t3-restart-request.json"'),
  );
  check("panel: does not truncate the plan list to 12", /const MAX_PLANS = (\d+);/.test(panel) && Number(panel.match(/const MAX_PLANS = (\d+);/)[1]) >= 100);
  check("panel: reads tools-catalog.json through T3's RPC (no fetch)", panel.includes("readCfg(\"tools-catalog.json\")") && !/\bfetch\(/.test(panel));
  check(
    "panel: keeps unknown keys when saving (base = file on disk + draft + extra)",
    /const merged: Record<string, unknown> = \{ \.\.\.base, \.\.\.\(settingsDraft \?\? \{\}\), \.\.\.\(extra \?\? \{\}\) \};/.test(panel) &&
      panel.includes('readFromConfig(environmentId, status.configDir, "abliterated-optimizer.json")'),
  );
  check(
    "panel: the switches save their key without losing the others (changeSettingAndSave -> extra)",
    /changeSettingAndSave = useCallback\([\s\S]*?saveSettings\(\{ \[key\]: value \}\)/.test(panel) &&
      panel.includes('changeSettingAndSave("alwaysPlan", value)'),
  );
  check(
    "panel: legacy Spanish settings keys are migrated to the canonical ones when read",
    panel.includes("rawSettings = migrateLegacySettingsKeys(parsed.value as Record<string, unknown>);") &&
      /"planParalelo": "parallelPlan"/.test(panel) &&
      !/changeDraft\("(proveedor|marca|subagenteDefecto|respaldoRechazo|permitidas|respetarAgentes)"/.test(panel),
  );
  check("panel: pairs are normalized on save (only rows with model and agent)", /if \(model && agent\) pairs\[model\] = agent;/.test(panel));

  // --- Parity with the web: gaps closed (rule CRUD, selects, catalog, capabilities, conversations)
  check(
    "panel: 9 tabs (adds Catalog, Capabilities and Conversations like the web)",
    ["catalog", "capabilities", "conversations"].every((id) => TAB_IDS.includes(id) || panel.includes(`id: "${id}"`)) &&
      panel.includes("tabCatalog") && panel.includes("tabCapabilities") && panel.includes("tabConversations"),
  );
  check(
    "panel: dropdowns with T3's native Select component (not just a bare <select>)",
    panel.includes('from "../ui/select"') && panel.includes("SelectTrigger") && panel.includes("SelectItem") &&
      panel.includes("function Dropdown(") && panel.includes("<Dropdown"),
  );
  check(
    "panel: Settings uses Dropdown for refusalFallback with the web's options",
    panel.includes('value={effectiveFallback}') && panel.includes("fallbackOptions") &&
      panel.includes("Automático: reintentar con el gemelo abliterado") && panel.includes("Preguntar antes de reintentar") &&
      panel.includes("No hacer nada"),
  );
  check(
    "panel: Settings has the automatic cleanup (never, days, hours) and validates it before saving",
    panel.includes('t("cleanupNever")') && panel.includes('t("cleanupDays")') && panel.includes('t("cleanupHours")') &&
      panel.includes('changeDraft("cleanupAfter"') && panel.includes('problems.push(t("cleanupInvalid"))'),
  );
  check(
    "panel: Settings uses Dropdown for defaultSubagent and pairs (model and agent) with the catalog",
    panel.includes("value={defaultReserve}") && panel.includes("agentOptions(defaultReserve)") &&
      panel.includes("pairModelOptions(row.model)") && panel.includes("agentOptions(row.agent)") &&
      panel.includes("chooseAgent") && panel.includes("Agentes que no se tocan"),
  );
  check(
    "panel: the rule editor picks model, «Delegate to» (type|destination) and Plan B with Dropdown, with «Other» to type by hand",
    panel.includes("conversationModelOptions()") && panel.includes("delegateToOptions()") &&
      panel.includes("`external|${e.provider}/${e.model}`") && panel.includes("`${m.provider}/${m.model}`") && panel.includes('claudeagent: "Claude Code"') &&
      panel.includes("withAutomatic(") && panel.includes("OTHER_PANEL") &&
      panel.includes("planBOptions(editingRule.fallback)") &&
      panel.includes('list="deleg-list-destinations"') && panel.includes("planBOptions(") &&
      panel.includes("value: `agent|${a.value}`") && !panel.includes("`agente|"),
  );
  check(
    "panel: agents (and the plans' .md files) are listed with projects.listEntries, not filesystem.browse (it only gives folders)",
    panel.includes("projectEnvironment.listEntries") && panel.includes("listConfigFiles(environmentId, configDir, sub)") &&
      !panel.includes("partialPath: `${configDir}/${sub}/`") && !panel.includes("partialPath: `${configDir}/plans/${name}/`"),
  );
  check(
    "panel: warns if the T3 server version is not the compiled panel's (APP_VERSION)",
    panel.includes('import { APP_VERSION } from "../../branding"') && panel.includes("useServerConfigs()") &&
      panel.includes("serverVersion") && panel.includes('t("t3UpdatedBanner")'),
  );
  check(
    "panel: Settings with help texts, datalists and undo of unsaved changes",
    ["settingsIntro", "enabledHelp", "planningHelp", "planParallelHelp", "askDestinationHelp", "fallbackHelp",
      "brandHelp", "subagentHelp", "providerHelp", "pairsHelp", "respectHelp", "toolsHelp", "discardChanges"].every(
      (k) => panel.includes(`  ${k}: "`),
    ) &&
      panel.includes('id="deleg-list-models"') && panel.includes('id="deleg-list-agents"') &&
      panel.includes('id="deleg-list-destinations"') && panel.includes("changesDiscarded"),
  );
  check(
    "panel: Rules with create/edit/delete (CRUD on delegations.json)",
    ["openNewRule", "openEditRule", "saveRulePanel", "deleteRulePanel", "validateRulePanel", "newRuleId"].every(
      (s) => panel.includes(s),
    ) && panel.includes('writeWithBackup("delegations.json"'),
  );
  check(
    "panel: Rules with type and context select, suggestions and preview (like the web)",
    panel.includes("ruleTypeOptions") && panel.includes("contextOptions") && panel.includes("useProfile") &&
      panel.includes("changeModelOnly") && panel.includes("goToProvider") && panel.includes("preview") &&
      panel.includes("suggestion") && panel.includes("normalizePlanBPanel") && panel.includes("planBOfPanel"),
  );
  check(
    "panel: Rules shows the effective Plan B (explicit or abliterated twin), note and default rows",
    panel.includes("abliteratedTwinPanel") && panel.includes("planBAuto") && panel.includes("planBRule") &&
      panel.includes("defaultPairs") && panel.includes("replacedByYourRule") && panel.includes("changeInSettings") &&
      panel.includes("defaultLabel"),
  );
  check(
    "panel: Rules with Check, Export and Import (same {version, rules} format)",
    panel.includes("checkRules") && panel.includes("exportRulesPanel") && panel.includes("importRulesPanel") &&
      panel.includes("invalidFile") && panel.includes("nothingImported"),
  );
  check(
    "panel: Destinations with refresh from T3 (its live provider list) and agents/",
    panel.includes("refreshDestinationsPanel") && panel.includes("t3ModelsPanel(useAtomValue(primaryServerProvidersAtom))") &&
      panel.includes("refreshFromT3") && panel.includes("destinationsCorruptKept"),
  );
  check(
    "panel: Destinations shows count, manual/T3 origin, label and notice if it does not exist",
    panel.includes("destinationsMissing") && panel.includes("originT3") && panel.includes("t(\"manual\")") &&
      panel.includes("localAgents") && panel.includes("externalProviders"),
  );
  check(
    "panel: Catalog tab reads opencode.json and agents/ (models and subagents with their model)",
    panel.includes("readCatalogPanel") && panel.includes("opencode.json") && panel.includes("opencode.jsonc") &&
      panel.includes("readAgentFrontmatter") && panel.includes("catalogDesc") && panel.includes("noModels") &&
      panel.includes("noAgents"),
  );
  check(
    "panel: Capabilities tab reads capabilities.json and shows vision/reasoning/tools/price/source/inferred",
    panel.includes("capabilities.json") && panel.includes("capabilitiesPricePanel") && panel.includes("columnVision") &&
      panel.includes("columnReasoning") && panel.includes("columnTools") && panel.includes("columnPrice") &&
      panel.includes("columnSource") && panel.includes("columnInferred") && panel.includes("capabilitiesCorrupt"),
  );
  check(
    "panel: Capabilities can be refreshed with local sources (keeps api/catalog; writes source «manifest», reads the old «manifiesto»/«catalogo»)",
    panel.includes("refreshCapabilitiesPanel") && panel.includes("currentSource === \"api\"") &&
      panel.includes("capabilitiesRefreshed") && panel.includes('source: "manifest",') && !panel.includes('source: "manifiesto"') &&
      panel.includes('if (v === "manifiesto") return "manifest";') && panel.includes('if (v === "catalogo") return "catalog";') &&
      panel.includes("normalizeCapabilitySource(m.source)"),
  );
  check(
    "panel: Conversations tab with project, list, branch, destination and task plan",
    panel.includes("useProjects") && panel.includes("useVisibleThreadShells") && panel.includes("conversationsDesc") &&
      panel.includes("rootThreads") && panel.includes("selectedBranches") && panel.includes("sessionIdOfThread") &&
      panel.includes("saveConvSessionDestination") && panel.includes("sessionDestination") && panel.includes("taskPlan") &&
      panel.includes("branchNoSession") && panel.includes("costUnavailable"),
  );
  check(
    "panel: es/en i18n for the new gaps (same keys and real texts)",
    ["Nueva regla", "Catálogo", "Capacidades", "Conversaciones", "Refrescar desde T3", "Visión", "Inferido",
      "Plan de tareas", "Destino de la sesión", "Deshacer cambios sin guardar", "Elegir agente…"].every((s) => panel.includes(s)) &&
      ["New rule", "Catalog", "Capabilities", "Conversations", "Refresh from T3", "Vision", "Inferred",
        "Task plan", "Session destination", "Discard unsaved changes", "Choose agent…"].every((s) => panel.includes(s)),
  );
  // --- i18n of the panel: both maps complete, no hard-coded Spanish outside TEXTS_ES
  const objectLiteralAfter = (marker) => {
    const startIdx = panel.indexOf(marker);
    const open = panel.indexOf("{", startIdx);
    const close = panel.indexOf("\n};", open);
    return vm.runInNewContext(`(${panel.slice(open, close + 2)})`);
  };
  const textsEs = objectLiteralAfter("const TEXTS_ES: Record<string, string> = ");
  check(
    "panel: «New rule» without write access offers to enable it, never without confirmation",
    panel.includes("onClick={canWrite ? openNewRule : () => setAskingWritingForRule(true)}") &&
      panel.includes("onClick={() => void enableWritingAndCreateRule()}") &&
      panel.includes("if (!(await enableWriting()) || !mounted.current) return;"),
  );
  const textsEn = objectLiteralAfter("const TEXTS_EN: Record<string, string> = ");
  const esKeysAll = Object.keys(textsEs);
  const enKeysAll = Object.keys(textsEn);
  check(
    "panel: TEXTS_ES and TEXTS_EN have exactly the same keys",
    esKeysAll.length === enKeysAll.length && esKeysAll.every((k) => k in textsEn) && enKeysAll.every((k) => k in textsEs),
    `only es: ${esKeysAll.filter((k) => !(k in textsEn)).join(",")} · only en: ${enKeysAll.filter((k) => !(k in textsEs)).join(",")}`,
  );
  const emptyTexts = [...Object.entries(textsEs), ...Object.entries(textsEn)].filter(([, v]) => typeof v !== "string" || !v.trim());
  check("panel: no empty text in TEXTS_ES/TEXTS_EN", emptyTexts.length === 0, emptyTexts.map(([k]) => k).join(","));
  const placeholdersOf = (s) => [...String(s).matchAll(/\{([A-Za-z]+)\}/g)].map((m) => m[1]).sort().join(",");
  const placeholderMismatch = esKeysAll.filter((k) => placeholdersOf(textsEs[k]) !== placeholdersOf(textsEn[k]));
  check("panel: es/en texts use the same {placeholders}", placeholderMismatch.length === 0, placeholderMismatch.join(","));
  const spanishPlaceholders = [...Object.values(textsEs), ...Object.values(textsEn)]
    .flatMap((s) => [...String(s).matchAll(/\{([A-Za-z]+)\}/g)].map((m) => m[1]))
    .filter((p) => /^(agente|puerto|nueva|vieja|valor|clave|nombre|destino|tipo|modelo)$/.test(p));
  check("panel: text placeholders are English ({agent}, {port}, {new}, {old}…)", spanishPlaceholders.length === 0, spanishPlaceholders.join(","));
  const spanishKeys = esKeysAll.filter((k) =>
    /^(ninguno|nueva|agentes|entrada|salida|si|cancelar|destinoPlanAyuda|t3Actualizado)$/.test(k) || /[A-Z]?(Ayuda|Actualizado)$/.test(k));
  check("panel: TEXTS keys are English", spanishKeys.length === 0, spanishKeys.join(","));
  const usedKeys = [...new Set([...panel.matchAll(/\bt\("([A-Za-z0-9]+)"\)/g)].map((m) => m[1]))];
  const tabKeys = [...panel.matchAll(/\{ id: "[a-z0-9]+", key: "([A-Za-z0-9]+)" \}/g)].map((m) => m[1]);
  const statusKeys = [...panel.matchAll(/:\s*"(planStatus[A-Za-z]+)"/g)].map((m) => m[1]);
  const missingKeys = [...usedKeys, ...tabKeys, ...statusKeys].filter((k) => !(k in textsEs) || !(k in textsEn));
  check(
    "panel: every t(\"key\") / tab / plan status key exists in both maps",
    usedKeys.length >= 150 && tabKeys.length === 10 && missingKeys.length === 0,
    `used=${usedKeys.length} tabs=${tabKeys.length} missing=${missingKeys.join(",")}`,
  );

  // Language selection of the panel (T3's locale -> es/en) evaluated from its own source.
  const fnSource = (name) => {
    const startIdx = panel.indexOf(`function ${name}(`);
    return panel.slice(startIdx, panel.indexOf("\n}\n", startIdx) + 2);
  };
  const i18nSrc = [fnSource("pickLanguage"), fnSource("panelText"), fnSource("fill")]
    .join("\n")
    .replace(/\(locale: string\): PanelLanguage/, "(locale)")
    .replace(/\(language: PanelLanguage, key: string\): string/, "(language, key)")
    .replace(/\(template: string, vars: Record<string, string \| number>\): string/, "(template, vars)")
    .replace(/name: string\)/, "name)");
  const i18n = vm.runInNewContext(`${i18nSrc}; ({ pickLanguage, panelText, fill })`, { TEXTS_ES: textsEs, TEXTS_EN: textsEn });
  check(
    "panel: language follows T3's locale (any es variant, ca, eu, gl -> es; en-US, fr, est, empty -> en)",
    ["es", "es-ES", "es-MX", "es-419", "ES-ar", "es_CO", "ca-ES", "ca-ES-valencia", "eu", "gl-ES"].every((v) => i18n.pickLanguage(v) === "es") &&
      ["en-US", "fr", "est", "esu", "cat", ""].every((v) => i18n.pickLanguage(v) === "en"),
  );
  check(
    "panel: English texts with language en (and Spanish with es)",
    i18n.panelText("en", "cancel") === "Cancel" && i18n.panelText("es", "cancel") === "Cancelar" &&
      i18n.panelText("en", "none") === "None" && i18n.panelText("es", "none") === "Ninguno" &&
      i18n.panelText("en", "untitled") === "(untitled)",
  );
  check(
    "panel: built messages are filled in the panel's language (en: «must be true/false», es: «debe ser true/false»)",
    i18n.fill(i18n.panelText("en", "mustBeBoolean"), { key: "enabled" }) === "enabled must be true/false" &&
      i18n.fill(i18n.panelText("es", "mustBeBoolean"), { key: "enabled" }) === "enabled debe ser true/false" &&
      i18n.fill(i18n.panelText("en", "invalidAgentName"), { key: "pairs", model: "m$1" }) === 'pairs["m$1"] is not a valid agent name' &&
      i18n.panelText("en", "portSaved").replace("{port}", "7802").includes("restarts on 7802"),
  );

  // Strict but fair scan: outside the TEXTS_ES block there is no accented letter, ¿ or ¡ (code,
  // strings or comments), and no string literal carries Spanish UI words. Exempt: the LEGACY_*
  // tables and the other legacy maps (their keys are the old Spanish names by definition) and a
  // short allow-list of data values the other modules still write or read.
  const tokenizeTs = (source) => {
    const strings = [];
    let i = 0;
    let last = "";
    const regexAllowedAfter = /[(,=:[!&|?{};+\-*%<>~^]|^$/;
    while (i < source.length) {
      const c = source[i];
      const n = source[i + 1];
      if (c === "/" && n === "/") { i = source.indexOf("\n", i); if (i < 0) break; continue; }
      if (c === "/" && n === "*") { i = source.indexOf("*/", i + 2) + 2; continue; }
      if (c === '"' || c === "'" || c === "`") {
        let j = i + 1;
        let value = "";
        let depth = 0;
        while (j < source.length) {
          const d = source[j];
          if (d === "\\") { value += source.slice(j, j + 2); j += 2; continue; }
          if (c === "`" && d === "$" && source[j + 1] === "{") { depth++; value += "${"; j += 2; continue; }
          if (c === "`" && depth > 0 && d === "}") { depth--; value += "}"; j++; continue; }
          if (d === c && depth === 0) break;
          value += d;
          j++;
        }
        strings.push({ value, line: source.slice(0, i).split("\n").length });
        i = j + 1;
        last = c;
        continue;
      }
      if (c === "/" && (regexAllowedAfter.test(last) || /\b(return|typeof|case)\s*$/.test(source.slice(Math.max(0, i - 8), i)))) {
        let j = i + 1;
        let inClass = false;
        while (j < source.length && source[j] !== "\n") {
          const d = source[j];
          if (d === "\\") { j += 2; continue; }
          if (d === "[") inClass = true;
          else if (d === "]") inClass = false;
          else if (d === "/" && !inClass) break;
          j++;
        }
        i = j + 1;
        last = "/";
        continue;
      }
      if (!/\s/.test(c)) last = c;
      i++;
    }
    return strings;
  };
  const esStart = panel.indexOf("const TEXTS_ES: Record<string, string> = ");
  const esEnd = panel.indexOf("\n};", esStart) + 3;
  const outsideEs = panel.slice(0, esStart) + "\n".repeat(panel.slice(esStart, esEnd).split("\n").length - 1) + panel.slice(esEnd);
  const accented = outsideEs
    .split("\n")
    .map((line, index) => ({ line, n: index + 1 }))
    .filter(({ line }) => /[áéíóúüñÁÉÍÓÚÜÑ¿¡]/.test(line));
  check(
    "panel: no accented Spanish text (or ¿ ¡) outside TEXTS_ES",
    accented.length === 0,
    accented.slice(0, 5).map(({ line, n }) => `${n}: ${line.trim().slice(0, 90)}`).join(" | "),
  );
  // Blank out the legacy tables: their entries are the old Spanish names on purpose.
  const legacyBlock = /^const (LEGACY_[A-Z_]+|PLAN_STATUS_KEY|TASK_MD_FIELDS)\b[^\n]*(?:\n(?!\S)[^\n]*)*\n[\]}];?$/gm;
  const withoutLegacy = outsideEs.replace(legacyBlock, (block) => "\n".repeat(block.split("\n").length - 1))
    .replace(/^const (LEGACY_[A-Z_]+|PLAN_STATUS_KEY|TASK_MD_FIELDS)\b[^\n]*;$/gm, "");
  const SPANISH_WORDS =
    /\b(debe|deben|regla|reglas|destino|destinos|vac[ií]o|objeto|lista|guardar|guardado|cancelar|confirmar|reabrir|sesi[oó]n|sesiones|tarea|tareas|ninguno|ninguna|t[ií]tulo|ajustes|planes|agente|agentes|modelo|proveedor|fichero|carpeta|nombre|valor|clave|puerto|pedido|nueva|nuevo|sin|para|una|los|las|del|que|est[aá]|aqu[ií]|delegaciones|Delegaciones|cargando|listo|comprobando|explicito|otro)\b/;
  // Data values that other modules write/read and keep (documented next to their use in the panel).
  const ALLOWED_SPANISH_LITERALS = new Set([
    "puerto", // legacy key of delegations-ui.json, read as ui["puerto"]
    "completo", // legacy value of a rule's context
    "lanzando", // `t3:lanzando`, the launching marker of lib/plan-t3.mjs
    "rechazado", "caducado", // legacy request statuses (now rejected/expired)
    "preguntar", // legacy refusalFallback value (now "ask")
    "tarea", // fallback .md slug, same as slug() in lib/plans.mjs
    "manifiesto", "catalogo", // legacy capability sources, mapped to manifest/catalog
    "enCursoDesde", // legacy frontmatter key stripped on reopen
  ]);
  const spanishLiterals = tokenizeTs(withoutLegacy).filter(
    ({ value }) => SPANISH_WORDS.test(value) && !ALLOWED_SPANISH_LITERALS.has(value) && !/^(refusalFallback must be|refusalFallback debe)/.test(value),
  );
  check(
    "panel: no hard-coded Spanish UI string outside TEXTS_ES (string literal scan)",
    spanishLiterals.length === 0,
    spanishLiterals.slice(0, 6).map(({ value, line }) => `${line}: ${value.slice(0, 70)}`).join(" | "),
  );
  check(
    "panel: the string-literal scan really sees the panel's strings (sanity)",
    tokenizeTs(withoutLegacy).some(({ value }) => value === "delegations.json") &&
      tokenizeTs('const a = "sin título"; const r = /["\']x/; const b = `regla ${x}`;').map(({ value }) => value).join("|") === "sin título|regla ${x}",
  );

  // Legacy Spanish keys of our own files: the panel carries an inline copy of the core's table.
  const core = await import(pathToFileURL(path.join(ROOT, "lib", "delegations-core.mjs")).href);
  const panelLegacy = objectLiteralAfter("const LEGACY_DATA_KEYS: Record<string, string> = ");
  const coreLegacy = core.LEGACY_DATA_KEYS;
  const legacyDiff = [
    ...Object.keys(coreLegacy).filter((k) => panelLegacy[k] !== coreLegacy[k]),
    ...Object.keys(panelLegacy).filter((k) => !(k in coreLegacy)),
  ];
  check(
    "panel: inline LEGACY_DATA_KEYS is identical to lib/delegations-core.mjs's",
    Object.keys(panelLegacy).length === Object.keys(coreLegacy).length && legacyDiff.length === 0,
    `panel=${Object.keys(panelLegacy).length} core=${Object.keys(coreLegacy).length} diff=${legacyDiff.slice(0, 10).join(",")}`,
  );
  const migrateSrc = panel.slice(panel.indexOf("function migrateLegacyKeys("), panel.indexOf("\n}\n", panel.indexOf("function migrateLegacyKeys(")) + 2)
    .replace(/: Record<string, string> = LEGACY_DATA_KEYS/, " = LEGACY_DATA_KEYS")
    .replace(/\((value|v): unknown/g, "($1")
    .replace(/\): unknown \{/, ") {")
    .replace(/ as Record<string, unknown>/g, "")
    .replace(/: Record<string, unknown> = \{\}/, " = {}")
    .replace(/ as string\)/g, ")");
  const panelMigrate = vm.runInNewContext(`${migrateSrc}; migrateLegacyKeys`, { LEGACY_DATA_KEYS: panelLegacy });
  const legacySample = {
    sesion: "ses_1",
    tareas: [{ titulo: "x", estado: "pendiente", destino: "auto" }],
    estado: "borrador",
    status: "draft",
    sesiones: { ses_1: { planDestino: "agent:a", ultimoPromptEn: "t" } },
  };
  check(
    "panel: its migrateLegacyKeys behaves like the core's (rename only when the English key is missing)",
    JSON.stringify(panelMigrate(legacySample)) === JSON.stringify(core.migrateLegacyKeys(legacySample)) &&
      JSON.stringify(panelMigrate(legacySample)).includes('"tasks":[{"title":"x","status":"pendiente","destination":"auto"}]') &&
      !JSON.stringify(panelMigrate(legacySample)).includes("borrador"),
    JSON.stringify(panelMigrate(legacySample)),
  );
  check(
    "panel: legacy keys are migrated for our own files (plans, .md frontmatter, session-context, capabilities, destinations, UI and T3 state)",
    panel.includes("function parseOwnJson(") &&
      (panel.match(/parseOwnJson\(/g) ?? []).length >= 15 &&
      panel.includes("return { fields: migrateLegacyKeys(fields) as Record<string, string>") &&
      !/parseOwnJson\((rules|settings)\.content\)/.test(panel) &&
      /const parsed = parseJson\(rules\.content\);/.test(panel) &&
      /settings\.exists \? parseJson\(settings\.content\)/.test(panel),
  );
  check(
    "panel: Plan B and destinations are written with agent:/model:/external: and legacy prefixes are read",
    panel.includes("? `agent:${rest}` : null") && panel.includes("RE_AGENT_DESTINATION.test(v) ? `agent:${v}` : null") &&
      panel.includes("/^(agent|model|external|agente|modelo|externo):(.+)$/i") &&
      panel.includes('{ agente: "agent", modelo: "model", externo: "external" }') &&
      !/`agente:\$\{/.test(panel),
  );
  check(
    "panel: setStatusInFrontmatter writes `status:` (a legacy `estado:` line is rewritten)",
    panel.includes("const statusLine = `status: ${status}`;") && panel.includes("/^(status|estado):/") && !panel.includes("`estado: ${status}`"),
  );
  check("build: cache outside the repo", !path.resolve(native.defaultCacheDir()).startsWith(ROOT));
  check(
    "build: T3's version is given explicitly (its package.json may lag behind the tag)",
    /APP_VERSION: version/.test(fs.readFileSync(path.join(ROOT, "t3", "native", "build.mjs"), "utf8")),
  );
  check("build: compiles the minimum (sparse)", native.SPARSE_PATTERNS.includes("/apps/web/") && native.SPARSE_PATTERNS[1] === "!/*/");
  const t3Version = native.installedVersion(path.join(os.tmpdir(), "no-existe.asar"));
  check("build: without T3 installed, version null (does not launch)", t3Version === null);
}

console.log(`\n${testCount - failures}/${testCount} tests passed`);
if (failures) {
  console.log(`${failures} FAILED`);
  process.exit(1);
}
console.log("all OK");
