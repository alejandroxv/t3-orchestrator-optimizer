#!/usr/bin/env node
// t3/frontend-t3.mjs — integrates the delegations interface INSIDE T3 Code.
//
// T3 Code (desktop) can load its interface from a custom folder: menu
// View -> «Use Custom Frontend…» (and View -> «Restore Bundled Frontend» to go back).
// This script prepares that folder:
//
//   1. Copies the interface bundled with T3 (apps/server/dist/client inside resources/server.asar)
//      to <config>/t3-frontend. The .asar is read directly (format: pickle header + data),
//      with no dependencies and without modifying ANYTHING in the T3 installation.
//   2. Adds t3/delegations-t3.js (with the UI port and token already filled in) and loads it
//      from index.html. That script puts «Delegaciones» in the surface launcher of T3's
//      right panel and shows the full interface there (rules, settings, models,
//      conversations, destinations) with T3's theme colors.
//
// It is idempotent: a fingerprint (.delegations-t3.json) remembers which server.asar and which
// script the folder comes from; if nothing changed, it writes nothing. When T3 updates (the
// server.asar changes) or the token changes, it copies again, deletes the files that no longer exist
// and rewrites index.html LAST: T3 watches that file and reloads the window on its own.
//
// Usage:
//   node t3/frontend-t3.mjs                 syncs (the plugin also calls it)
//   node t3/frontend-t3.mjs --force         copies even if the fingerprint says it is up to date
//   node t3/frontend-t3.mjs --status        only reports (writes nothing)
//   options: --dir <config> --asar <server.asar> --destination <folder> --quiet --json
//   (the old Spanish flags --forzar, --estado and --destino are still accepted)

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

// ------------------------------------------------------------------ interface language
// Same rules as uiLanguage() in lib/delegations-core.mjs.

const LANGUAGE_ENV = "ABLITERATED_OPTIMIZER_LANG";

function pickLanguage(locale) {
  return /^(?:es|ca|eu|gl)(?:[-_]|$)/i.test(String(locale ?? "").trim()) ? "es" : "en";
}

let languageCache = { file: "", mtimeMs: -1, lang: "" };

let systemLocaleCache = null;

/**
 * Language of the operating system ("es-ES", "en-US"…), asked to the system itself: Windows
 * display language (registry), macOS AppleLanguages, then LC_ALL/LC_MESSAGES/LANG and Intl.
 * (Intl alone is not reliable: some runtimes always report en-US.) Cached per process.
 */
function systemLocale() {
  if (systemLocaleCache !== null) return systemLocaleCache;
  const tag = /([A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*)/;
  let found = "";
  try {
    if (process.platform === "win32") {
      for (const [key, value] of [
        ["HKCU\\Control Panel\\Desktop", "PreferredUILanguages"],
        ["HKCU\\Control Panel\\Desktop\\MuiCached", "MachinePreferredUILanguages"],
        ["HKCU\\Control Panel\\International", "LocaleName"],
      ]) {
        const r = spawnSync("reg", ["query", key, "/v", value], { encoding: "utf8", windowsHide: true, timeout: 5000 });
        const m = r.status === 0 ? new RegExp(`REG_(?:MULTI_)?SZ\\s+${tag.source}`).exec(r.stdout ?? "") : null;
        if (m) {
          found = m[1];
          break;
        }
      }
    } else if (process.platform === "darwin") {
      const r = spawnSync("defaults", ["read", "-g", "AppleLanguages"], { encoding: "utf8", timeout: 5000 });
      const m = r.status === 0 ? new RegExp(`\\(\\s*"?${tag.source}`).exec(r.stdout ?? "") : null;
      if (m) found = m[1];
    }
  } catch {
    // no system answer: the environment and Intl decide
  }
  if (!found) {
    const env = [process.env.LC_ALL, process.env.LC_MESSAGES, process.env.LANG].find((v) => v && !/^(C|POSIX)([._]|$)/i.test(v));
    if (env) found = env;
  }
  if (!found) {
    try {
      found = Intl.DateTimeFormat().resolvedOptions().locale || "";
    } catch {
      found = "";
    }
  }
  systemLocaleCache = found;
  return found;
}

function uiLanguage() {
  const forced = process.env[LANGUAGE_ENV];
  if (forced && String(forced).trim()) return pickLanguage(forced);
  const t3DirEnv = String(process.env.ABLITERATED_OPTIMIZER_T3_DIR ?? "").trim();
  const t3Dir = t3DirEnv ? path.resolve(t3DirEnv) : path.join(os.homedir(), ".t3", "userdata");
  const file = path.join(t3Dir, "client-settings.json");
  let mtimeMs = -2;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    // no T3 settings: fall back to the system locale
  }
  if (languageCache.file === file && languageCache.mtimeMs === mtimeMs && languageCache.lang) return languageCache.lang;
  let chosen = "";
  if (mtimeMs >= 0) {
    try {
      const doc = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
      const value = doc && typeof doc === "object" ? String(doc.language ?? "").trim() : "";
      if (value && value.toLowerCase() !== "auto") chosen = pickLanguage(value);
    } catch {
      // unreadable settings: fall back to the system locale
    }
  }
  if (!chosen) chosen = pickLanguage(systemLocale());
  languageCache = { file, mtimeMs, lang: chosen };
  return chosen;
}

/** Picks the text for the interface language: `L("Saved", "Guardado")`. */
function L(en, es) {
  return uiLanguage() === "es" ? es : en;
}


/** Bump when the way of integrating changes (forces a resync). */
export const INTEGRATION_VERSION = 1;
export const SCRIPT_NAME = "delegations-t3.js";
export const FINGERPRINT_NAME = ".delegations-t3.json";
export const HTML_MARKER = "<!-- delegations-t3 -->";
const CLIENT_FOLDER = "apps/server/dist/client";
const LOCK = ".delegations-t3.lock";
const LOCK_EXPIRY_MS = 10 * 60 * 1000;

// ------------------------------------------------------------------ paths

export function defaultAsarPath() {
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(base, "Programs", "t3code", "resources", "server.asar");
  }
  if (process.platform === "darwin") {
    return "/Applications/T3 Code (Beta).app/Contents/Resources/server.asar";
  }
  return path.join(os.homedir(), ".local", "share", "t3code", "resources", "server.asar");
}

/** T3 desktop settings (where it stores customFrontend). */
export function t3DesktopSettingsPath() {
  const base = process.env.T3CODE_HOME || path.join(os.homedir(), ".t3");
  return path.join(base, "userdata", "desktop-settings.json");
}

// ------------------------------------------------------------------ reading the .asar
//
// Format (that of @electron/asar): [UInt32LE 4][UInt32LE headerSize] and, from byte 8, the
// header as a pickle: [UInt32LE payloadSize][UInt32LE jsonLength][JSON][padding to 4]. The data
// starts at 8 + headerSize; each file carries {size, offset (string, relative to the
// data)} or {unpacked:true} if it lives in <asar>.unpacked/.

export function readAsarHeader(asarPath) {
  const fd = fs.openSync(asarPath, "r");
  try {
    const hdr = Buffer.alloc(8);
    if (fs.readSync(fd, hdr, 0, 8, 0) !== 8) throw new Error(L("truncated asar", "asar truncado"));
    if (hdr.readUInt32LE(0) !== 4) throw new Error(L("does not look like an .asar (odd header)", "no parece un .asar (cabecera rara)"));
    const headerSize = hdr.readUInt32LE(4);
    if (headerSize < 8 || headerSize > 512 * 1024 * 1024) throw new Error(L("asar header out of range", "cabecera asar fuera de rango"));
    const pickle = Buffer.alloc(headerSize);
    if (fs.readSync(fd, pickle, 0, headerSize, 8) !== headerSize) throw new Error(L("truncated asar header", "cabecera asar truncada"));
    const jsonLength = pickle.readUInt32LE(4);
    if (8 + jsonLength > headerSize) throw new Error(L("inconsistent asar header", "cabecera asar inconsistente"));
    const header = JSON.parse(pickle.toString("utf8", 8, 8 + jsonLength));
    return { header, dataStart: 8 + headerSize };
  } finally {
    fs.closeSync(fd);
  }
}

/** Header node for a relative path ("a/b/c"), or null. */
export function asarNode(header, rel) {
  let node = header;
  for (const part of rel.split("/").filter(Boolean)) {
    if (!node || !node.files || !Object.prototype.hasOwnProperty.call(node.files, part)) return null;
    node = node.files[part];
  }
  return node;
}

/** Files under a folder node: [{rel, entry}] (rel with "/"). Ignores links. */
export function filesUnder(node, prefix = "") {
  const outside = [];
  for (const [entryName, child] of Object.entries(node?.files ?? {})) {
    if (entryName === "." || entryName === ".." || entryName.includes("/") || entryName.includes("\\")) continue;
    const rel = prefix ? `${prefix}/${entryName}` : entryName;
    if (child && child.files) outside.push(...filesUnder(child, rel));
    else if (child && !child.link) outside.push({ rel, entry: child });
  }
  return outside;
}

/** Contents of a file in the asar. `fd` is open on the .asar. */
function readAsarFile(fd, asarPath, dataStart, relInAsar, entry) {
  if (entry.unpacked) {
    return fs.readFileSync(path.join(`${asarPath}.unpacked`, ...relInAsar.split("/")));
  }
  const size = Number(entry.size);
  const fromPos = Number(entry.offset);
  if (!Number.isSafeInteger(size) || !Number.isSafeInteger(fromPos) || size < 0 || fromPos < 0) {
    throw new Error(L(`invalid asar entry: ${relInAsar}`, `entrada asar inválida: ${relInAsar}`));
  }
  const buf = Buffer.alloc(size);
  let bytesRead = 0;
  while (bytesRead < size) {
    const n = fs.readSync(fd, buf, bytesRead, size - bytesRead, dataStart + fromPos + bytesRead);
    if (n <= 0) throw new Error(L(`truncated asar while reading ${relInAsar}`, `asar truncado leyendo ${relInAsar}`));
    bytesRead += n;
  }
  return buf;
}

// ------------------------------------------------------------------ UI state

async function loadCore() {
  // Repo: ../lib; installed: <config>/t3/../lib. Same relative path in both cases.
  return import(pathToFileURL(path.join(HERE, "..", "lib", "delegations-core.mjs")).href);
}

/** {port, token} of the UI; creates it if missing, just like the server. */
export async function uiState(dir) {
  const core = await loadCore();
  let status = core.readUiState(dir);
  if (!status) {
    status = core.newUiState(core.UI_DEFAULT_PORT);
    core.saveUiState(dir, status);
  }
  return status;
}

// ------------------------------------------------------------------ generation

export function generateScript({ port, token }) {
  const template = fs.readFileSync(path.join(HERE, SCRIPT_NAME), "utf8");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(L("invalid port", "puerto inválido"));
  if (!/^[0-9a-f]{32}$/.test(token ?? "")) throw new Error(L("invalid token", "token inválido"));
  return template.replaceAll("__ABLITERATED_OPTIMIZER_PORT__", String(port)).replaceAll("__ABLITERATED_OPTIMIZER_TOKEN__", token);
}

/** T3's index.html with the script load added (only once). */
export function injectIntoIndex(html) {
  if (html.includes(HTML_MARKER)) return html;
  const label = `${HTML_MARKER}<script defer src="/${SCRIPT_NAME}"></script>`;
  const i = html.lastIndexOf("</head>");
  if (i < 0) throw new Error(L("T3's index.html has no </head>: I do not know where to load the script", "index.html de T3 sin </head>: no sé dónde cargar el script"));
  return `${html.slice(0, i)}    ${label}\n  ${html.slice(i)}`;
}

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

function writeAtomic(destination, data) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const tmp = `${destination}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, destination);
}

function sameContent(filePath, data) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size !== data.length) return false;
    return fs.readFileSync(filePath).equals(data);
  } catch {
    return false;
  }
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^﻿/, ""));
  } catch {
    return null;
  }
}

/** Does T3 already have this folder as its custom frontend? true / false / null (unknown). */
export function activeFrontend(destination, settingsPath = t3DesktopSettingsPath()) {
  const settings = readJson(settingsPath);
  if (!settings) return null;
  const t3Dir = settings?.customFrontend?.directory;
  if (typeof t3Dir !== "string") return false;
  const norm = (p) => path.resolve(p).replace(/[\\/]+$/, "");
  const a = norm(t3Dir);
  const b = norm(destination);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function takeLock(destination) {
  const filePath = path.join(destination, LOCK);
  fs.mkdirSync(destination, { recursive: true });
  try {
    const st = fs.statSync(filePath);
    if (Date.now() - st.mtimeMs < LOCK_EXPIRY_MS) return null; // another process is syncing
    fs.rmSync(filePath, { force: true }); // orphaned lock
  } catch {}
  try {
    fs.writeFileSync(filePath, String(process.pid), { flag: "wx" });
    return () => fs.rmSync(filePath, { force: true });
  } catch {
    return null;
  }
}

/** Deletes files in `destination` that are not in `alive` (relative paths with "/") and empty folders. */
function prune(destination, alive, rel = "") {
  let deleted = 0;
  const folder = rel ? path.join(destination, ...rel.split("/")) : destination;
  for (const e of fs.readdirSync(folder, { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (!rel && (e.name === FINGERPRINT_NAME || e.name === LOCK)) continue;
    const abs = path.join(folder, e.name);
    if (e.isDirectory()) {
      deleted += prune(destination, alive, r);
      try {
        if (fs.readdirSync(abs).length === 0) fs.rmdirSync(abs);
      } catch {}
    } else if (!alive.has(r)) {
      fs.rmSync(abs, { force: true });
      deleted++;
    }
  }
  return deleted;
}

/**
 * When T3 Code is NOT installed, leaves a «waiting fingerprint» in the frontend folder
 * pointing at the nearest existing ancestor of server.asar (e.g. the folder that
 * will contain the T3 installation). The plugin decides whether to relaunch by comparing the size/mtime
 * of `fingerprint.asar.path`: this way it stops launching node every 5 min while T3 does not exist and
 * launches it again only when that folder changes (when T3 is installed or updated).
 */
function writeWaitFingerprint(folder, asar) {
  try {
    fs.mkdirSync(folder, { recursive: true });
  } catch {}
  let p = path.dirname(path.resolve(asar));
  while (p && !fs.existsSync(p)) {
    const parentDir = path.dirname(p);
    if (parentDir === p) break;
    p = parentDir;
  }
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    return;
  }
  const fingerprint = {
    version: INTEGRATION_VERSION,
    wait: true,
    asar: { path: p, size: st.size, mtimeMs: Math.trunc(st.mtimeMs) },
    reason: L(`T3 Code is not installed (${asar})`, `T3 Code no está instalado (${asar})`),
  };
  const filePath = path.join(folder, FINGERPRINT_NAME);
  if (JSON.stringify(readJson(filePath)) === JSON.stringify(fingerprint)) return;
  try {
    writeAtomic(filePath, JSON.stringify(fingerprint, null, 2) + "\n");
  } catch {}
}

/**
 * Syncs the frontend folder. Never leaves index.html half-written: it writes it last.
 * @returns {Promise<{ok:boolean, changes?:boolean, destination:string, asar:string, reason?:string,
 *   written?:number, removed?:number, active?:boolean|null, port?:number, wait?:boolean, upToDate?:boolean}>}
 */
export async function sync({
  dir,
  asar = defaultAsarPath(),
  destination,
  force = false,
  statusOnly = false,
  t3SettingsPath = t3DesktopSettingsPath(),
} = {}) {
  const config = path.resolve(dir ?? (await loadCore()).defaultDir());
  const folder = path.resolve(destination ?? path.join(config, "t3-frontend"));
  const base = { destination: folder, asar };
  if (!fs.existsSync(asar)) {
    if (!statusOnly) writeWaitFingerprint(folder, asar);
    return { ok: false, ...base, reason: L(`T3 Code not found (${asar})`, `no encuentro T3 Code (${asar})`), wait: true };
  }

  const ui = await uiState(config);
  const script = Buffer.from(generateScript(ui), "utf8");
  const st = fs.statSync(asar);
  const newFingerprint = {
    version: INTEGRATION_VERSION,
    asar: { path: asar, size: st.size, mtimeMs: Math.trunc(st.mtimeMs) },
    script: sha256(script),
  };
  const oldFingerprint = readJson(path.join(folder, FINGERPRINT_NAME));
  const upToDate =
    !force &&
    fs.existsSync(path.join(folder, "index.html")) &&
    JSON.stringify(oldFingerprint) === JSON.stringify(newFingerprint);
  const active = activeFrontend(folder, t3SettingsPath);
  // `alDia` is the old name of `upToDate`, kept for older callers.
  if (upToDate || statusOnly) return { ok: true, ...base, changes: false, upToDate, alDia: upToDate, active, port: ui.port };

  const release = takeLock(folder);
  if (!release) return { ok: true, ...base, changes: false, reason: L("another synchronization in progress", "otra sincronización en curso"), active };
  try {
    const { header, dataStart } = readAsarHeader(asar);
    const clientNode = asarNode(header, CLIENT_FOLDER);
    if (!clientNode?.files) throw new Error(L(`T3's server.asar does not include ${CLIENT_FOLDER}`, `el server.asar de T3 no trae ${CLIENT_FOLDER}`));
    const files = filesUnder(clientNode);
    const index = files.find((f) => f.rel === "index.html");
    if (!index) throw new Error(L("T3's interface does not include index.html", "la interfaz de T3 no trae index.html"));

    const alive = new Set([SCRIPT_NAME, "index.html"]);
    let written = 0;
    const fd = fs.openSync(asar, "r");
    let html;
    try {
      for (const f of files) {
        const data = readAsarFile(fd, asar, dataStart, `${CLIENT_FOLDER}/${f.rel}`, f.entry);
        if (f.rel === "index.html") {
          html = data.toString("utf8");
          continue;
        }
        if (f.rel === SCRIPT_NAME) continue; // (it should not exist in T3; ours takes precedence)
        alive.add(f.rel);
        const abs = path.join(folder, ...f.rel.split("/"));
        if (sameContent(abs, data)) continue;
        writeAtomic(abs, data);
        written++;
      }
    } finally {
      fs.closeSync(fd);
    }

    const scriptPath = path.join(folder, SCRIPT_NAME);
    if (!sameContent(scriptPath, script)) {
      writeAtomic(scriptPath, script);
      written++;
    }
    const deleted = prune(folder, alive);
    // index.html last: T3 reloads when it changes and by then everything else is already in place.
    const newIndex = Buffer.from(injectIntoIndex(html), "utf8");
    const indexPath = path.join(folder, "index.html");
    // If only the script changed, index.html is rewritten anyway so that T3 reloads.
    if (!sameContent(indexPath, newIndex) || written > 0) {
      writeAtomic(indexPath, newIndex);
      written++;
    }
    writeAtomic(path.join(folder, FINGERPRINT_NAME), JSON.stringify(newFingerprint, null, 2) + "\n");
    return { ok: true, ...base, changes: true, written, removed: deleted, active, port: ui.port };
  } catch (e) {
    return { ok: false, ...base, reason: String(e?.message ?? e), active };
  } finally {
    release();
  }
}

// ------------------------------------------------------------------ automatic activation
//
// T3 keeps its desktop settings in memory: it reads desktop-settings.json ONCE when it starts and,
// while it runs, rewrites the whole file from memory (window bounds, etc.). A change written
// while T3 is open is therefore ignored and soon overwritten. So `customFrontend` is only written
// while T3 Code is CLOSED; if it is open, a small detached process waits until it closes, writes
// it, and the next time T3 starts it opens with the Delegations panel.
//
// Rules (planActivation): it never replaces a custom frontend that is not ours, nor a development
// server; it activates on its own only ONCE (t3-frontend-auto.json): if the user later goes back
// with View -> Restore Bundled Frontend, that choice is respected. `"frontendT3": false` in the
// settings turns everything off. `--activate` (by hand) ignores the "only once" rule.

export const AUTO_STATE_NAME = "t3-frontend-auto.json";
const AUTO_LOCK_NAME = ".t3-frontend-auto.lock";
/** Older names of our folders (the native one was called «t3-frontend-nativo»). */
const LEGACY_FOLDERS = ["t3-frontend-nativo"];
const WAIT_POLL_MS = 3000;
const WAIT_MAX_MS = 7 * 24 * 60 * 60 * 1000;

const samePath = (a, b) => {
  const norm = (p) => path.resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
};
const hasIndex = (folder) => {
  try {
    return fs.statSync(path.join(folder, "index.html")).isFile();
  } catch {
    return false;
  }
};

/** Our folders inside <config>. */
export function frontendFolders(dir) {
  return {
    injected: path.join(dir, "t3-frontend"),
    native: path.join(dir, "t3-frontend-native"),
    legacy: LEGACY_FOLDERS.map((n) => path.join(dir, n)),
  };
}

/** Is `directory` one of our frontend folders (current or legacy name)? */
export function isOurFolder(dir, directory) {
  const f = frontendFolders(dir);
  return [f.injected, f.native, ...f.legacy].some((p) => samePath(p, directory));
}

export function readAutoState(dir) {
  return readJson(path.join(dir, AUTO_STATE_NAME));
}

/** `"frontendT3": false` in abliterated-optimizer.json turns the T3 integration off. */
function frontendDisabled(dir) {
  return readJson(path.join(dir, "abliterated-optimizer.json"))?.frontendT3 === false;
}

/**
 * What would have to change in T3's desktop settings. Writes nothing.
 * @returns {{action:"none"|"set", reason:string, code:string, directory?:string, rename?:{from:string,to:string}, current:string|null}}
 */
export function planActivation({ dir, settingsPath = t3DesktopSettingsPath(), preferNative = false, force = false } = {}) {
  const f = frontendFolders(dir);
  const none = (code, reason, current = null) => ({ action: "none", code, reason, current });
  if (!fs.existsSync(path.dirname(settingsPath))) {
    return none("no-t3-data", L("T3 Code has not been opened yet on this computer", "T3 Code aún no se ha abierto en este equipo"));
  }
  let settings = {};
  if (fs.existsSync(settingsPath)) {
    settings = readJson(settingsPath);
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
      return none("unreadable", L(`unreadable T3 settings (${settingsPath})`, `ajustes de T3 ilegibles (${settingsPath})`));
    }
  }
  const cf = settings.customFrontend;
  if (cf && typeof cf === "object" && "server" in cf) {
    return none("dev-server", L("T3 uses a development server as its frontend: left as is", "T3 usa un servidor de desarrollo como frontend: no se toca"));
  }
  const current = typeof cf?.directory === "string" ? cf.directory : null;
  const set = (directory, code, reason, extra = {}) => ({ action: "set", code, reason, directory, current, ...extra });
  const best = hasIndex(f.native) ? f.native : !preferNative && hasIndex(f.injected) ? f.injected : null;

  if (current) {
    const legacy = f.legacy.find((p) => samePath(p, current));
    if (legacy) {
      if (hasIndex(f.native)) return set(f.native, "legacy", L("T3 points at the old folder name", "T3 apunta al nombre antiguo de la carpeta"));
      if (hasIndex(legacy) && !fs.existsSync(f.native)) {
        return set(f.native, "legacy", L("T3 points at the old folder name", "T3 apunta al nombre antiguo de la carpeta"), {
          rename: { from: legacy, to: f.native },
        });
      }
      return none("active", L("T3 already uses the Delegations panel", "T3 ya usa el panel Delegaciones"), current);
    }
    if (samePath(current, f.native) || samePath(current, f.injected)) {
      if (preferNative && samePath(current, f.injected) && hasIndex(f.native)) {
        return set(f.native, "native", L("the native panel was built", "se compiló el panel nativo"));
      }
      return none("active", L("T3 already uses the Delegations panel", "T3 ya usa el panel Delegaciones"), current);
    }
    if (!force) {
      return none("other", L(`T3 uses another custom frontend (${current}): left as is`, `T3 usa otro frontend personalizado (${current}): no se toca`), current);
    }
  } else if (!force && !preferNative && readAutoState(dir)?.appliedAt) {
    return none(
      "restored",
      L(
        "you went back to T3's original interface: it is not activated again (use --activate)",
        "volviste a la interfaz original de T3: no se vuelve a activar (usa --activate)",
      ),
    );
  }
  if (!best) return none("not-built", L("there is no Delegations frontend prepared yet", "aún no hay un frontend de Delegaciones preparado"), current);
  return set(best, "new", L("T3 does not use the Delegations panel yet", "T3 aún no usa el panel Delegaciones"));
}

/** Is T3 Code (desktop) running? true / false / null (cannot be known). */
export function t3DesktopRunning(asar = defaultAsarPath()) {
  const forced = process.env.DELEGATIONS_T3_RUNNING;
  if (forced === "0") return false;
  if (forced === "1") return true;
  try {
    if (process.platform === "win32") {
      let names = [];
      try {
        names = fs
          .readdirSync(path.dirname(path.dirname(asar)))
          .filter((n) => /^T3.*\.exe$/i.test(n));
      } catch {}
      if (!names.length) names = ["T3 Code (Beta).exe", "T3 Code.exe"];
      const r = spawnSync("tasklist", ["/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true, timeout: 15000 });
      if (r.status !== 0 || typeof r.stdout !== "string") return null;
      const images = new Set(r.stdout.split(/\r?\n/).map((l) => (l.match(/^"([^"]+)"/)?.[1] ?? "").toLowerCase()));
      return names.some((n) => images.has(n.toLowerCase()));
    }
    const pattern = process.platform === "darwin" ? "/T3 Code[^/]*\\.app/Contents/MacOS/" : "[tT]3[ -]?[cC]ode";
    const r = spawnSync("pgrep", ["-f", pattern], { encoding: "utf8", timeout: 15000 });
    if (r.status === 0) return true;
    if (r.status === 1) return false;
    return null;
  } catch {
    return null;
  }
}

/** Writes the plan into T3's desktop settings (call it only with T3 closed). */
export function applyActivation(plan, { dir, settingsPath = t3DesktopSettingsPath() } = {}) {
  if (plan.rename) fs.renameSync(plan.rename.from, plan.rename.to);
  // T3 compares the saved folder with its real path: the same is saved.
  const directory = fs.realpathSync(plan.directory);
  let settings = {};
  if (fs.existsSync(settingsPath)) {
    settings = readJson(settingsPath);
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error(L("unreadable T3 settings", "ajustes de T3 ilegibles"));
    const backup = `${settingsPath}.delegations-bak`;
    if (!fs.existsSync(backup)) fs.copyFileSync(settingsPath, backup);
  }
  settings.customFrontend = { directory };
  writeAtomic(settingsPath, JSON.stringify(settings));
  writeAtomic(path.join(dir, AUTO_STATE_NAME), JSON.stringify({ directory, appliedAt: new Date().toISOString() }, null, 2) + "\n");
  return directory;
}

/** Removes our frontend from T3's settings (T3 goes back to its interface). Only with T3 closed. */
export function deactivate({ dir, settingsPath = t3DesktopSettingsPath(), asar = defaultAsarPath() } = {}) {
  const settings = readJson(settingsPath);
  const current = settings?.customFrontend?.directory;
  if (typeof current !== "string" || !isOurFolder(dir, current)) return { status: "none" };
  if (t3DesktopRunning(asar) !== false) return { status: "running", current };
  delete settings.customFrontend;
  writeAtomic(settingsPath, JSON.stringify(settings));
  return { status: "removed", current };
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

/** Launches a detached process that waits for T3 to close and then activates the panel. */
export function spawnWaiter({
  dir,
  script = fileURLToPath(import.meta.url),
  force = false,
  preferNative = false,
  settingsPath = t3DesktopSettingsPath(),
  asar = defaultAsarPath(),
} = {}) {
  // The settings file and the asar go as arguments: on Windows the waiter does not inherit this
  // environment (T3CODE_HOME…), see below.
  const args = [script, "--quiet", force ? "--activate" : "--auto-activate", "--wait", "--dir", dir, "--t3-settings", settingsPath, "--asar", asar];
  if (preferNative) args.push("--prefer-native");
  if (process.platform === "win32") {
    const pid = spawnOutsideJob(process.execPath, args);
    if (pid) return pid;
  }
  const child = spawn(process.execPath, args, { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => {});
  child.unref();
  return child.pid;
}

/**
 * Windows: when T3 Code closes, it kills every process started inside it, even detached ones
 * (they share its job object), so a waiter launched from the plugin or from a terminal inside T3
 * would die exactly when it is needed. Win32_Process.Create (WMI) starts the process from the WMI
 * service, outside that job. Returns the pid, or null if it could not (the caller falls back).
 */
export function spawnOutsideJob(exe, args) {
  const quote = (a) => `"${String(a).replace(/"/g, '\\"')}"`;
  const commandLine = [exe, ...args].map(quote).join(" ").replace(/'/g, "''");
  const ps =
    "$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0}; " +
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine='${commandLine}'; ProcessStartupInformation=$si}; ` +
    "if ($r.ReturnValue -eq 0) { [Console]::Out.Write($r.ProcessId) }";
  try {
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(ps, "utf16le").toString("base64")], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 30000,
    });
    const pid = Number.parseInt(String(r.stdout ?? "").trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Activates the Delegations panel in T3 if it is not active yet.
 * @returns {Promise<{status:"none"|"applied"|"pending"|"waiting"|"error", reason?:string, code?:string, directory?:string}>}
 *   none: nothing to do (see code/reason) · applied: written (T3 was closed) · pending: T3 is open
 *   (without `wait`) · waiting: another process is already waiting for T3 to close
 */
export async function autoActivate({
  dir,
  asar = defaultAsarPath(),
  settingsPath = t3DesktopSettingsPath(),
  preferNative = false,
  force = false,
  wait = false,
  ask = wait && process.env.DELEGATIONS_NO_ASK !== "1",
  askUser,
} = {}) {
  dir = path.resolve(dir ?? (await loadCore()).defaultDir());
  if (!force && frontendDisabled(dir)) return { status: "none", code: "disabled", reason: L("disabled (frontendT3: false)", "desactivado (frontendT3: false)") };
  const plan = () => planActivation({ dir, settingsPath, preferNative, force });
  let p = plan();
  if (p.action === "none") return { status: "none", code: p.code, reason: p.reason };
  const apply = (q) => {
    try {
      return { status: "applied", code: q.code, reason: q.reason, directory: applyActivation(q, { dir, settingsPath }) };
    } catch (e) {
      return { status: "error", reason: String(e?.message ?? e) };
    }
  };
  if (t3DesktopRunning(asar) === false) return apply(p);
  if (!wait) return { status: "pending", code: p.code, reason: p.reason, directory: p.directory };

  // Waits (only one process at a time) until T3 closes.
  const lock = path.join(dir, AUTO_LOCK_NAME);
  const owner = Number.parseInt(readText(lock), 10);
  let lockAge = Infinity;
  try {
    lockAge = Date.now() - fs.statSync(lock).mtimeMs;
  } catch {}
  if (Number.isInteger(owner) && owner !== process.pid && lockAge < WAIT_MAX_MS && pidAlive(owner)) return { status: "waiting" };
  try {
    fs.writeFileSync(lock, String(process.pid));
  } catch {}
  try {
    // Asks (once) whether to restart T3 now; otherwise it is applied when the user closes T3.
    let restartUntil = 0;
    if (ask && !readAutoState(dir)?.declinedAt) {
      const answer = await askRestart(askUser);
      if (answer === true) {
        restartUntil = Date.now() + RESTART_WINDOW_MS;
        closeT3(asar);
      } else if (answer === false) {
        const state = readAutoState(dir) ?? {};
        writeAtomic(path.join(dir, AUTO_STATE_NAME), JSON.stringify({ ...state, declinedAt: new Date().toISOString() }, null, 2) + "\n");
      }
    }
    const end = Date.now() + WAIT_MAX_MS;
    let unknown = 0;
    while (Date.now() < end) {
      await new Promise((r) => setTimeout(r, WAIT_POLL_MS));
      const running = t3DesktopRunning(asar);
      if (running === null && ++unknown >= 20) return { status: "error", reason: L("cannot tell whether T3 is open", "no sé si T3 está abierto") };
      // Uninstalled meanwhile (this script was deleted) or turned off: it stops waiting.
      if (!fs.existsSync(fileURLToPath(import.meta.url)) || (!force && frontendDisabled(dir))) return { status: "none", code: "cancelled" };
      if (running !== false) continue;
      // T3 closed: the plan is recomputed (the user may have chosen something meanwhile).
      p = plan();
      const result = p.action === "none" ? { status: "none", code: p.code, reason: p.reason } : apply(p);
      // T3 was closed because the user said yes: it is opened again (only if that was recent,
      // so a later close by hand does not reopen it).
      if (restartUntil && Date.now() < restartUntil) result.relaunched = launchT3(asar);
      return result;
    }
    return { status: "error", reason: L("T3 was not closed in 7 days", "T3 no se cerró en 7 días") };
  } finally {
    if (Number.parseInt(readText(lock), 10) === process.pid) fs.rmSync(lock, { force: true });
  }
}

const RESTART_WINDOW_MS = 5 * 60 * 1000;

/** Yes/No dialog: restart T3 now? true / false / null (no dialog possible). */
async function askRestart(askUser) {
  let ask = askUser;
  if (!ask) {
    try {
      ask = (await import(pathToFileURL(path.join(HERE, "..", "lib", "t3-native.mjs")).href)).askUser;
    } catch {
      return null;
    }
  }
  return ask(
    L("Delegations · restart T3 Code", "Delegaciones · reiniciar T3 Code"),
    L(
      "The Delegations panel is ready, but T3 Code only loads it when it starts.\n\n" +
        "Restart T3 Code now to apply it? It closes and opens again by itself. Conversations that are working right now will be interrupted.\n\n" +
        "If you choose No, it is applied the next time you close T3 Code.",
      "El panel Delegaciones está listo, pero T3 Code solo lo carga al arrancar.\n\n" +
        "¿Reiniciar T3 Code ahora para aplicarlo? Se cierra y se vuelve a abrir solo. Las conversaciones que estén trabajando en este momento se interrumpirán.\n\n" +
        "Si eliges No, se aplicará la próxima vez que cierres T3 Code.",
    ),
  );
}

/** The T3 executable or app bundle next to its server.asar. */
function t3App(asar) {
  const resources = path.dirname(asar);
  if (process.platform === "win32") {
    const installDir = path.dirname(resources);
    try {
      const exe = fs.readdirSync(installDir).find((n) => /^T3.*\.exe$/i.test(n) && !/uninstall/i.test(n));
      return exe ? path.join(installDir, exe) : null;
    } catch {
      return null;
    }
  }
  if (process.platform === "darwin") return path.dirname(path.dirname(resources)); // …/T3 Code.app
  return null;
}

/** Asks T3 to close the normal way (as if its window were closed). Never forces it. */
function closeT3(asar) {
  const app = t3App(asar);
  if (!app) return false;
  try {
    if (process.platform === "win32") {
      const ps =
        `Get-Process | Where-Object { $_.Path -eq '${app.replace(/'/g, "''")}' -and $_.MainWindowHandle -ne 0 } | ` +
        "ForEach-Object { [void]$_.CloseMainWindow() }";
      return spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true, timeout: 30000 }).status === 0;
    }
    const name = path.basename(app, ".app").replace(/"/g, '\\"');
    return spawnSync("osascript", ["-e", `tell application "${name}" to quit`], { timeout: 30000 }).status === 0;
  } catch {
    return false;
  }
}

/** Opens T3 Code again. */
function launchT3(asar) {
  const app = t3App(asar);
  if (!app) return false;
  try {
    const child =
      process.platform === "win32"
        ? spawn(app, [], { detached: true, stdio: "ignore" })
        : spawn("open", [app], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function readText(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

/** Human message for the result of autoActivate (installer and CLI). */
export function activationMessage(r) {
  switch (r.status) {
    case "applied":
      return L(
        `The Delegations panel is activated in T3 Code (${r.directory}): it will be there the next time you open T3.`,
        `Panel Delegaciones activado en T3 Code (${r.directory}): estará ahí la próxima vez que abras T3.`,
      );
    case "pending":
    case "waiting":
      return L(
        "T3 Code is open: a window asks whether to restart it now to load the Delegations panel. If you say no, it is activated when you close T3.",
        "T3 Code está abierto: una ventana te pregunta si quieres reiniciarlo ahora para cargar el panel Delegaciones. Si dices que no, se activa cuando cierres T3.",
      );
    case "error":
      return L(`The panel could not be activated: ${r.reason}`, `No se pudo activar el panel: ${r.reason}`);
    default:
      return r.code === "active" ? L("T3 already uses the Delegations panel.", "T3 ya usa el panel Delegaciones.") : L(`Not activated: ${r.reason}.`, `No se activa: ${r.reason}.`);
  }
}

// ------------------------------------------------------------------ CLI

function help() {
  return L(
    `Usage: node t3/frontend-t3.mjs [options]

Prepares a copy of the T3 Code interface with “Delegations” built in. With --activate it also
tells T3 to use it (View -> Use Custom Frontend… does the same by hand; undo it with
View -> Restore Bundled Frontend). T3 only reads that choice when it starts: if it is open, the
change is applied when you close it.

  --dir <folder>          OpenCode configuration (default ~/.config/opencode)
  --asar <file>           T3's server.asar (default: user installation)
  --destination <folder>  where to leave the frontend (default <dir>/t3-frontend)
  --force                 copy even if it is already up to date
  --status                only report
  --activate              make T3 open with the Delegations panel
  --auto-activate         the same, but only if it was never activated before (the plugin uses it)
  --prefer-native         activate the native panel (t3-frontend-native) if it is built
  --wait                  if T3 is open, wait here until it closes
  --t3-settings <file>    T3's desktop-settings.json (default ~/.t3/userdata)
  --deactivate            T3 goes back to its original interface (with T3 closed)
  --quiet                 no output except errors
  --json                  JSON output
`,
    `Uso: node t3/frontend-t3.mjs [opciones]

Prepara una copia de la interfaz de T3 Code con «Delegaciones» integrado. Con --activate además
le dice a T3 que la use (View -> Use Custom Frontend… hace lo mismo a mano; se deshace con
View -> Restore Bundled Frontend). T3 solo lee esa elección al arrancar: si está abierto, el
cambio se aplica cuando lo cierres.

  --dir <carpeta>          configuración de OpenCode (defecto ~/.config/opencode)
  --asar <fichero>         server.asar de T3 (defecto: instalación de usuario)
  --destination <carpeta>  dónde dejar el frontend (defecto <dir>/t3-frontend)
  --force                  copiar aunque ya esté al día
  --status                 solo informar
  --activate               que T3 abra con el panel Delegaciones
  --auto-activate          lo mismo, pero solo si nunca se activó antes (lo usa el plugin)
  --prefer-native          activar el panel nativo (t3-frontend-native) si está compilado
  --wait                   si T3 está abierto, esperar aquí a que se cierre
  --t3-settings <fichero>  desktop-settings.json de T3 (defecto ~/.t3/userdata)
  --deactivate             T3 vuelve a su interfaz original (con T3 cerrado)
  --quiet                  sin salida salvo errores
  --json                   salida en JSON
`,
  );
}

async function main(argv) {
  const opt = {};
  let quiet = false;
  let asJson = false;
  let activation = null; // "auto" | "force"
  let wait = false;
  let preferNative = false;
  let off = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dir") opt.dir = argv[++i];
    else if (a === "--asar") opt.asar = argv[++i];
    // (--destino, --forzar and --estado are the legacy Spanish aliases)
    else if (a === "--destination" || a === "--destino") opt.destination = argv[++i];
    else if (a === "--force" || a === "--forzar") opt.force = true;
    else if (a === "--status" || a === "--estado") opt.statusOnly = true;
    else if (a === "--activate") activation = "force";
    else if (a === "--auto-activate") activation ??= "auto";
    else if (a === "--prefer-native") preferNative = true;
    else if (a === "--t3-settings") opt.t3SettingsPath = argv[++i];
    else if (a === "--wait") wait = true;
    else if (a === "--deactivate") off = true;
    else if (a === "--quiet") quiet = true;
    else if (a === "--json") asJson = true;
    else if (a === "-h" || a === "--help") {
      process.stdout.write(help());
      return 0;
    } else {
      process.stderr.write(`${L(`unknown option: ${a}`, `opción desconocida: ${a}`)}\n\n${help()}`);
      return 2;
    }
  }
  const dir = path.resolve(opt.dir ?? (await loadCore()).defaultDir());
  if (off) {
    const d = deactivate({ dir, ...(opt.asar ? { asar: opt.asar } : {}), ...(opt.t3SettingsPath ? { settingsPath: opt.t3SettingsPath } : {}) });
    if (asJson) process.stdout.write(JSON.stringify(d, null, 2) + "\n");
    else if (!quiet || d.status === "running") {
      const text = {
        removed: L("T3 Code will open with its original interface.", "T3 Code abrirá con su interfaz original."),
        running: L("Close T3 Code first and run this again.", "Cierra T3 Code primero y vuelve a ejecutar esto."),
        none: L("T3 does not use the Delegations panel: nothing to do.", "T3 no usa el panel Delegaciones: nada que hacer."),
      }[d.status];
      process.stdout.write(text + "\n");
    }
    return d.status === "running" ? 1 : 0;
  }
  const r = await sync({ ...opt, dir });
  if (activation && !opt.statusOnly) {
    const force = activation === "force";
    const where = { ...(opt.asar ? { asar: opt.asar } : {}), ...(opt.t3SettingsPath ? { settingsPath: opt.t3SettingsPath } : {}) };
    const a = await autoActivate({ dir, ...where, preferNative, force, wait });
    if (a.status === "pending") a.waiterPid = spawnWaiter({ dir, force, preferNative, ...where });
    r.activation = a;
  }
  if (asJson) {
    process.stdout.write(JSON.stringify(r, null, 2) + "\n");
    return r.ok ? 0 : 1;
  }
  if (!r.ok) {
    process.stderr.write(`[delegations-t3] error: ${r.reason}\n`);
    return 1;
  }
  if (quiet) return 0;
  const lines = [];
  if (r.changes) {
    lines.push(
      L(
        `T3 frontend with Delegations prepared (${r.written} files written, ${r.removed} deleted).`,
        `Frontend de T3 con Delegaciones preparado (${r.written} ficheros escritos, ${r.removed} borrados).`,
      ),
    );
  } else {
    lines.push(
      r.reason
        ? L(`No changes: ${r.reason}.`, `Sin cambios: ${r.reason}.`)
        : L("The T3 frontend with Delegations was already up to date.", "El frontend de T3 con Delegaciones ya estaba al día."),
    );
  }
  lines.push(L(`  folder: ${r.destination}`, `  carpeta: ${r.destination}`));
  if (r.activation && r.activation.code !== "active") {
    lines.push(`  ${activationMessage(r.activation)}`);
  } else if (r.active === true || r.activation?.code === "active") {
    lines.push(L("  T3 already uses this folder: it reloads by itself when index.html changes.", "  T3 ya usa esta carpeta: recarga sola al cambiar index.html."));
  } else {
    lines.push(L("  To activate it in T3 Code: run this again with --activate, or", "  Para activarlo en T3 Code: vuelve a ejecutar esto con --activate, o"));
    lines.push(L("    View -> Use Custom Frontend…  and choose the folder above.", "    View -> Use Custom Frontend…  y elige la carpeta de arriba."));
    lines.push(L("  To undo it: View -> Restore Bundled Frontend.", "  Para deshacerlo: View -> Restore Bundled Frontend."));
  }
  process.stdout.write(lines.join("\n") + "\n");
  return 0;
}

const isMain = (() => {
  try {
    return path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();
if (isMain) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`[delegations-t3] error: ${e?.stack ?? e}\n`);
      process.exit(1);
    },
  );
}
