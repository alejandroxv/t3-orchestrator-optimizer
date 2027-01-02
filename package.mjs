#!/usr/bin/env node
// package.mjs — generates a PORTABLE package to install on any PC.
//
// Output (in dist/ by default):
//   t3-orchestrator-optimizer-<version>/  folder ready to copy (with install.cmd / install.sh)
//   t3-orchestrator-optimizer-<version>.zip the same content compressed
//
// What goes in: exactly what `install.mjs` needs to install (install.mjs, package.json,
// LICENSE, README, lib/, ui/, mcp/, hooks/, t3/, opencode/, pi/, skills, agents, rules CLI,
// coordination, refresh-models.mjs and the one-click launchers).
//
// What NEVER goes in (user or machine data): tests/, docs/, dist/, .git/,
// node_modules/, *.bak-*, session-context.json, capabilities.json, destinations.json,
// the root delegations.json, delegations-ui.json, service.json, auth.json, *.exe.
//
// The ZIP is written with plain Node (zlib: deflate + CRC32), without relying on `zip`,
// `tar` or PowerShell. Afterwards the ZIP is re-read and checked entry by entry.
//
// Usage:
//   node package.mjs                 generates folder and ZIP in dist/
//   node package.mjs --no-zip        folder only
//   node package.mjs --out DIR       another output folder
//   node package.mjs --force         deletes the destination if it already exists
//   node package.mjs -h              help
//   (the old Spanish flags --sin-zip, --salida and --forzar are still accepted)

import fs from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));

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


// ------------------------------------------------------------------ what gets packaged

/** Files and folders of the repo that go into the portable package. */
export const INCLUDE = [
  "install.mjs",
  "package.json",
  "LICENSE",
  "README.md",
  "README.es.md",
  "REFERENCE.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "CHANGELOG.md",
  "COORDINATION.md",
  "install.cmd",
  "install.sh",
  "refresh-models.mjs",
  "delegations.mjs",
  "delegations.cmd",
  "delegations-ui.mjs",
  "coordination.mjs",
  "coordination.cmd",
  "lib",
  "mcp",
  "hooks",
  "opencode",
  "pi",
  "t3/frontend-t3.mjs",
  "t3/delegations-t3.js",
  "ui/server.mjs",
  "ui/public",
];

/**
 * Never included (even if inside an included folder): user data, backups,
 * generated binaries and development tooling.
 */
const EXCLUDED_NAMES = new Set([
  "node_modules",
  "dist",
  ".git",
  ".coordination",
  ".coordinacion",
  "docs",
  "tests",
  "t3-frontend",
  "t3-frontend-native",
  "native", // t3/native: tooling to build the native T3 panel, not needed to install
  "nativo", // its old name
  "public.generated.mjs", // regenerated by build-exe.mjs; the server reads ui/public if it is missing
  "session-context.json",
  "capabilities.json",
  "destinations.json",
  "delegations-ui.json",
  "delegations-ui-parent.json",
  "service.json",
  "auth.json",
  "refuseless-key-request.json",
  "t3-restart-request.json",
  "tools-catalog.json",
  ".refuseless-models.json",
  "autonomy.md",
]);

const EXCLUDED_PATTERNS = [
  /\.bak-/, // backups
  /\.tmp-\d+$/, // partial writes
  /\.exe$/i, // binaries (delegations.exe)
  /\.zip$/i,
  /\.log$/i,
  /~$/, // editor temp files
];

function isExcluded(itemName) {
  if (EXCLUDED_NAMES.has(itemName)) return true;
  return EXCLUDED_PATTERNS.some((re) => re.test(itemName));
}

/** Walks an INCLUDE entry and returns relative paths (with "/"). */
function collectFiles(rel, outDir = []) {
  const abs = path.join(ROOT_DIR, rel);
  if (!fs.existsSync(abs)) return outDir;
  const st = fs.statSync(abs);
  if (st.isDirectory()) {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      if (isExcluded(e.name)) continue;
      collectFiles(`${rel}/${e.name}`, outDir);
    }
    return outDir;
  }
  if (isExcluded(path.basename(rel))) return outDir;
  outDir.push(rel.replace(/\\/g, "/"));
  return outDir;
}

/** Sorted list of files to package. */
export function listFiles() {
  const seen = new Set();
  for (const rel of INCLUDE) {
    for (const f of collectFiles(rel)) seen.add(f);
  }
  return [...seen].sort();
}

// ------------------------------------------------------------------ minimal ZIP (zlib)

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Date/time in MS-DOS format (2 s resolution, since 1980). */
function dosDateTime(d = new Date()) {
  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time: dosTime, date: dosDate };
}

/**
 * Builds a ZIP in memory.
 * @param {{name:string, data:Buffer}[]} entries
 * @returns {Buffer}
 */
export function buildZip(entries) {
  const { time: dosTime, date: dosDate } = dosDateTime();
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const { name: itemName, data } of entries) {
    const nameBuf = Buffer.from(itemName, "utf8");
    const compressed = zlib.deflateRawSync(data, { level: 9 });
    // If compressing does not help, store as is (method 0).
    const useDeflate = compressed.length < data.length;
    const body = useDeflate ? compressed : data;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(data);

    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4); // version needed
    header.writeUInt16LE(0x0800, 6); // UTF-8 names
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(dosTime, 10);
    header.writeUInt16LE(dosDate, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(body.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(nameBuf.length, 26);
    header.writeUInt16LE(0, 28);

    localParts.push(header, nameBuf, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // internal attributes
    central.writeUInt32LE(0, 38); // external attributes
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += header.length + nameBuf.length + body.length;
  }

  const directory = Buffer.concat(centralParts);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(0, 4);
  endRecord.writeUInt16LE(0, 6);
  endRecord.writeUInt16LE(entries.length, 8);
  endRecord.writeUInt16LE(entries.length, 10);
  endRecord.writeUInt32LE(directory.length, 12);
  endRecord.writeUInt32LE(offset, 16);
  endRecord.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, directory, endRecord]);
}

/**
 * Re-reads a ZIP (our own: no encryption or ZIP64) and returns its entries.
 * Serves as verification: throws if anything is wrong.
 * @returns {{name:string, data:Buffer}[]}
 */
export function readZip(buf) {
  const endIdx = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (endIdx < 0) throw new Error(L("ZIP without a central directory (EOCD)", "ZIP sin directorio central (EOCD)"));
  const total = buf.readUInt16LE(endIdx + 10);
  let p = buf.readUInt32LE(endIdx + 16);
  const entries = [];
  for (let i = 0; i < total; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error(L(`central entry ${i} is corrupt`, `entrada central ${i} corrupta`));
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compLen = buf.readUInt32LE(p + 20);
    const rawLen = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const itemName = buf.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;

    if (buf.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(L(`corrupt local header: ${itemName}`, `cabecera local corrupta: ${itemName}`));
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLen + localExtraLen;
    const raw = buf.subarray(start, start + compLen);
    const data = method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw);
    if (data.length !== rawLen) throw new Error(L(`size mismatch in ${itemName}`, `tamaño distinto en ${itemName}`));
    if (crc32(data) !== crc) throw new Error(L(`CRC mismatch in ${itemName}`, `CRC distinto en ${itemName}`));
    entries.push({ name: itemName, data });
  }
  return entries;
}

// ------------------------------------------------------------------ packaging

function readVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"));
    if (typeof pkg.version === "string" && pkg.version.trim()) return pkg.version.trim();
  } catch {}
  return "0.0.0";
}

/**
 * Generates folder + ZIP.
 * @returns {{folder:string, zip:string|null, files:number, bytes:number, verified:boolean}}
 */
export function packageArchive({ output: outDir = path.join(ROOT_DIR, "dist"), noZip = false, force = false, log = console.log } = {}) {
  const version = readVersion();
  const itemName = `t3-orchestrator-optimizer-${version}`;
  const folder = path.join(outDir, itemName);
  const zip = path.join(outDir, `${itemName}.zip`);

  if (fs.existsSync(folder)) {
    if (!force) throw new Error(L(`${folder} already exists (use --force to redo it)`, `${folder} ya existe (usa --force para rehacerla)`));
    fs.rmSync(folder, { recursive: true, force: true });
  }
  if (fs.existsSync(zip)) {
    if (!force) throw new Error(L(`${zip} already exists (use --force to redo it)`, `${zip} ya existe (usa --force para rehacerlo)`));
    fs.rmSync(zip, { force: true });
  }

  const files = listFiles();
  let bytes = 0;
  const entries = [];
  for (const rel of files) {
    const abs = path.join(ROOT_DIR, ...rel.split("/"));
    const data = fs.readFileSync(abs);
    // Unix launchers must stay executable (chmod +x), also inside the ZIP.
    const destination = path.join(folder, ...rel.split("/"));
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, data);
    if (rel.endsWith(".sh")) {
      try {
        fs.chmodSync(destination, 0o755);
      } catch {}
    }
    entries.push({ name: rel, data });
    bytes += data.length;
  }
  const kb = (bytes / 1024).toFixed(1);
  log(L(`  ${files.length} files (${kb} KB) -> ${folder}`, `  ${files.length} ficheros (${kb} KB) -> ${folder}`));

  // Warning if a path from THIS machine slips in (package privacy).
  const homeDir = os.homedir();
  for (const { name: rel, data } of entries) {
    if (!/\.(mjs|js|json|md|cmd|sh|ts|tsx|txt)$/i.test(rel)) continue;
    const text = data.toString("utf8");
    if (text.includes(homeDir)) {
      log(L(`  warning: ${rel} contains this machine's path (${homeDir})`, `  aviso: ${rel} contiene la ruta de esta máquina (${homeDir})`));
    }
    if (/\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/i.test(text) && rel !== "LICENSE") {
      // Not a failure: it may be an example. Only warns about non-example email addresses.
      const emails = text.match(/\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/gi) ?? [];
      const realOnes = emails.filter((c) => !/(ejemplo|example|tu-?correo|user@|test@)/i.test(c));
      const list = [...new Set(realOnes)].join(", ");
      if (realOnes.length) log(L(`  warning: ${rel} contains email address(es): ${list}`, `  aviso: ${rel} contiene correo(s): ${list}`));
    }
  }

  let zipSize = null;
  if (!noZip) {
    // Inside the ZIP the folder is prefixed: extracting does not scatter the files.
    const zipEntries = entries.map((e) => ({ name: `${itemName}/${e.name}`, data: e.data }));
    const buf = buildZip(zipEntries);
    fs.writeFileSync(zip, buf);
    // Real verification: the ZIP is re-read and names and bytes are compared.
    const readEntries = readZip(buf);
    if (readEntries.length !== zipEntries.length) {
      throw new Error(
        L(
          `the ZIP has ${readEntries.length} entries and ${zipEntries.length} were expected`,
          `el ZIP tiene ${readEntries.length} entradas y se esperaban ${zipEntries.length}`,
        ),
      );
    }
    for (const original of zipEntries) {
      const readEntry = readEntries.find((e) => e.name === original.name);
      if (!readEntry) throw new Error(L(`the ZIP does not contain ${original.name}`, `el ZIP no contiene ${original.name}`));
      if (!readEntry.data.equals(original.data)) throw new Error(L(`the ZIP differs in ${original.name}`, `el ZIP difiere en ${original.name}`));
    }
    zipSize = buf.length;
    const zipKb = (zipSize / 1024).toFixed(1);
    log(L(`  ZIP verified: ${zipKb} KB -> ${zip}`, `  ZIP verificado: ${zipKb} KB -> ${zip}`));
  }

  // With --no-zip there is no .zip: the hash is that of install.mjs.
  const hashed = noZip ? path.join(folder, "install.mjs") : zip;
  const sha = crypto.createHash("sha256").update(fs.readFileSync(hashed)).digest("hex");
  log(`  sha256(${path.basename(hashed)}): ${sha}`);
  return { folder, zip: noZip ? null : zip, files: files.length, bytes, verified: !noZip };
}

// ------------------------------------------------------------------ CLI

/** Flags: canonical English names and their legacy Spanish aliases. */
const FLAG_ALIASES = { "--no-zip": "--no-zip", "--out": "--out", "--force": "--force", "--sin-zip": "--no-zip", "--salida": "--out", "--forzar": "--force" };

function helpText() {
  return L(
    `Usage: node package.mjs [options]

Generates in dist/ the portable folder t3-orchestrator-optimizer-<version>/ and its .zip, with everything
needed to install on a clean PC (install.mjs, lib/, ui/, mcp/, hooks/, t3/, opencode/,
pi/, install.cmd / install.sh launchers, LICENSE...). It does not include tests, user data
or paths of this machine.

  --no-zip         Folder only (no .zip)
  --out DIR        Output folder (default: dist/)
  --force          Deletes the destination if it already exists
  -h, --help       This help
`,
    `Uso: node package.mjs [opciones]

Genera en dist/ la carpeta portable t3-orchestrator-optimizer-<version>/ y su .zip, con todo lo
necesario para instalar en un PC limpio (install.mjs, lib/, ui/, mcp/, hooks/, t3/, opencode/,
pi/, lanzadores install.cmd / install.sh, LICENSE...). No incluye tests, datos del usuario
ni rutas de esta máquina.

  --no-zip         Solo la carpeta (sin .zip)
  --out DIR        Carpeta de salida (defecto: dist/)
  --force          Borra el destino si ya existe
  -h, --help       Esta ayuda
`,
  );
}

async function main(argv) {
  // Legacy Spanish flags are mapped to their English names first.
  const args = (argv ?? []).map((a) => FLAG_ALIASES[a] ?? a);
  const opt = (n) => {
    const i = args.indexOf(n);
    return i >= 0 ? args[i + 1] : undefined;
  };
  if (args.includes("-h") || args.includes("--help")) {
    process.stdout.write(helpText());
    return 0;
  }
  for (const a of args) {
    if (a.startsWith("-") && !["--no-zip", "--out", "--force", "-h", "--help"].includes(a)) {
      process.stderr.write(`${L(`unknown option: ${a}`, `opción desconocida: ${a}`)}\n\n${helpText()}`);
      return 2;
    }
  }
  const outDir = opt("--out") ? path.resolve(opt("--out")) : path.join(ROOT_DIR, "dist");
  try {
    console.log(L(`Packaging t3-orchestrator-optimizer ${readVersion()}...`, `Empaquetando t3-orchestrator-optimizer ${readVersion()}...`));
    const r = packageArchive({
      output: outDir,
      noZip: args.includes("--no-zip"),
      force: args.includes("--force"),
    });
    const zipLine = r.zip ? `\n  zip:     ${r.zip}` : "";
    console.log(L(`\nDone:\n  folder:  ${r.folder}${zipLine}`, `\nListo:\n  carpeta: ${r.folder}${zipLine}`));
    console.log(
      L(
        "  To install on another PC: unzip the ZIP and run install.cmd (Windows) or ./install.sh.",
        "  Instalar en otro PC: descomprime el ZIP y ejecuta install.cmd (Windows) o ./install.sh.",
      ),
    );
    return 0;
  } catch (err) {
    console.error(`error: ${err.message}`);
    return 1;
  }
}

const isMain = (() => {
  try {
    return path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();
if (isMain) {
  main(process.argv.slice(2)).then((c) => process.exit(c));
}
