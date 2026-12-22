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
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

// ------------------------------------------------------------------ interface language
// Same rules as uiLanguage() in lib/delegations-core.mjs.

const LANGUAGE_ENV = "ABLITERATED_OPTIMIZER_LANG";

function pickLanguage(locale) {
  return /^es(?:[-_]|$)/i.test(String(locale ?? "").trim()) ? "es" : "en";
}

let languageCache = { file: "", mtimeMs: -1, lang: "" };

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
  if (!chosen) {
    let locale = "";
    try {
      locale = Intl.DateTimeFormat().resolvedOptions().locale || "";
    } catch {
      locale = "";
    }
    chosen = pickLanguage(locale || process.env.LC_ALL || process.env.LANG || "");
  }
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

// ------------------------------------------------------------------ CLI

function help() {
  return L(
    `Usage: node t3/frontend-t3.mjs [options]

Prepares a copy of the T3 Code interface with “Delegations” built in. Activate it in T3 with
View -> Use Custom Frontend… choosing the folder this command prints (undo it with
View -> Restore Bundled Frontend).

  --dir <folder>          OpenCode configuration (default ~/.config/opencode)
  --asar <file>           T3's server.asar (default: user installation)
  --destination <folder>  where to leave the frontend (default <dir>/t3-frontend)
  --force                 copy even if it is already up to date
  --status                only report
  --quiet                 no output except errors
  --json                  JSON output
`,
    `Uso: node t3/frontend-t3.mjs [opciones]

Prepara una copia de la interfaz de T3 Code con «Delegaciones» integrado. Actívala en T3 con
View -> Use Custom Frontend… eligiendo la carpeta que imprime este comando (se deshace con
View -> Restore Bundled Frontend).

  --dir <carpeta>          configuración de OpenCode (defecto ~/.config/opencode)
  --asar <fichero>         server.asar de T3 (defecto: instalación de usuario)
  --destination <carpeta>  dónde dejar el frontend (defecto <dir>/t3-frontend)
  --force                  copiar aunque ya esté al día
  --status                 solo informar
  --quiet                  sin salida salvo errores
  --json                   salida en JSON
`,
  );
}

async function main(argv) {
  const opt = {};
  let quiet = false;
  let asJson = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dir") opt.dir = argv[++i];
    else if (a === "--asar") opt.asar = argv[++i];
    // (--destino, --forzar and --estado are the legacy Spanish aliases)
    else if (a === "--destination" || a === "--destino") opt.destination = argv[++i];
    else if (a === "--force" || a === "--forzar") opt.force = true;
    else if (a === "--status" || a === "--estado") opt.statusOnly = true;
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
  const r = await sync(opt);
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
  if (r.active === true) {
    lines.push(L("  T3 already uses this folder: it reloads by itself when index.html changes.", "  T3 ya usa esta carpeta: recarga sola al cambiar index.html."));
  } else {
    lines.push(L("  To activate it in T3 Code (only once):", "  Para activarlo en T3 Code (una sola vez):"));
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
