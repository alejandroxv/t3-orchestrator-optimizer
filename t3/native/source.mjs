// source.mjs — T3 Code's source without git: downloads the tag's .tar.gz from GitHub, extracts only
// what the build needs and applies surface.patch. build.mjs uses it when git is not installed.
// Node modules only (no `tar`, no `patch`).

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createGunzip } from "node:zlib";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { L } from "../../lib/delegations-core.mjs";

/** Left in the folders this module manages: only those are ever cleaned. */
export const SOURCE_MARK = ".delegations-source.json";
/** Kept between builds: what is expensive to recreate and what T3's .gitignore leaves out. */
const KEEP = new Set(["node_modules", ".env"]);

/** Is `cmd` installed and working? */
export function commandWorks(cmd) {
  const r = spawnSync(`${cmd} --version`, { shell: true, stdio: "ignore", windowsHide: true });
  return !r.error && r.status === 0;
}

/**
 * How to run the pnpm version T3 asks for: corepack if it is there (Node 25+ no longer ships it),
 * otherwise npx, which comes with npm. `pm` is "pnpm@X.Y.Z".
 */
export function pnpmRunner(pm, { works = commandWorks } = {}) {
  return works("corepack") ? { cmd: "corepack", prefix: [pm] } : { cmd: "npx", prefix: ["--yes", pm] };
}

/** Does a repository path pass the sparse-checkout patterns of build.mjs? (root files, folders and files) */
export function matchesPatterns(rel, patterns) {
  if (!rel.includes("/")) return patterns.includes("/*");
  return patterns.some((p) => {
    if (p.startsWith("!") || p === "/*") return false;
    const clean = p.slice(1);
    return clean.endsWith("/") ? rel.startsWith(clean) : rel === clean;
  });
}

// ------------------------------------------------------------------ tar

const cString = (b) => {
  const end = b.indexOf(0);
  return b.toString("utf8", 0, end < 0 ? b.length : end);
};

/** Records of a pax header ("<length> key=value\n"). The length counts bytes, not characters. */
function paxRecords(data) {
  const out = {};
  for (let i = 0; i < data.length; ) {
    const space = data.indexOf(0x20, i);
    const length = space < 0 ? 0 : Number(data.toString("utf8", i, space));
    if (!(length > 0)) break;
    const record = data.toString("utf8", space + 1, i + length - 1);
    const eq = record.indexOf("=");
    out[record.slice(0, eq)] = record.slice(eq + 1);
    i += length;
  }
  return out;
}

/** Entries {name, type, link, data} of a tar stream. `data` is null when `wanted(name)` is false. */
export async function* tarEntries(stream, wanted = () => true) {
  const it = stream[Symbol.asyncIterator]();
  let chunks = [];
  let size = 0;
  const take = async (n, keep = true) => {
    const parts = [];
    let missing = n;
    while (missing > 0) {
      if (!size) {
        const { value, done } = await it.next();
        if (done) throw new Error(L("the download is incomplete (truncated file)", "la descarga está incompleta (fichero cortado)"));
        if (!value.length) continue;
        chunks.push(value);
        size += value.length;
      }
      const head = chunks[0];
      const part = head.length > missing ? head.subarray(0, missing) : head;
      if (part.length === head.length) chunks.shift();
      else chunks[0] = head.subarray(part.length);
      size -= part.length;
      missing -= part.length;
      if (keep) parts.push(part);
    }
    return keep ? Buffer.concat(parts, n) : null;
  };
  let pax = {};
  for (;;) {
    const h = await take(512);
    if (h.every((x) => x === 0)) {
      // End of the archive: the rest is drained so that gunzip checks the CRC.
      chunks = [];
      while (!(await it.next()).done);
      return;
    }
    const length = parseInt(cString(h.subarray(124, 136)).trim() || "0", 8);
    if (!Number.isFinite(length)) throw new Error(L("unexpected tar header", "cabecera tar inesperada"));
    const padding = (512 - (length % 512)) % 512;
    const type = String.fromCharCode(h[156] || 0x30);
    if (type === "x" || type === "g") {
      const records = paxRecords(await take(length));
      await take(padding, false);
      if (type === "x") pax = records;
      continue;
    }
    const prefix = cString(h.subarray(345, 500));
    const own = cString(h.subarray(0, 100));
    const name = pax.path ?? (prefix ? `${prefix}/${own}` : own);
    const link = pax.linkpath ?? cString(h.subarray(157, 257));
    pax = {};
    const data = await take(length, type === "0" && wanted(name));
    await take(padding, false);
    yield { name, type, link, data };
  }
}

/** Target of `rel` inside `root`; throws if it would end up outside. */
function inside(root, rel) {
  const target = path.resolve(root, rel);
  if (!target.startsWith(path.resolve(root) + path.sep)) throw new Error(L(`unsafe path in the archive: ${rel}`, `ruta no segura en el archivo: ${rel}`));
  return target;
}

/** Extracts a GitHub .tar.gz (everything hangs from one folder, which is dropped). Returns the file count. */
export async function extractSource(archive, root, patterns) {
  const rel = (name) => name.slice(name.indexOf("/") + 1);
  const wanted = (name) => Boolean(rel(name)) && matchesPatterns(rel(name), patterns);
  const gunzip = createGunzip();
  const input = fs.createReadStream(archive);
  input.on("error", (e) => gunzip.destroy(e));
  input.pipe(gunzip);
  let files = 0;
  try {
    for await (const e of tarEntries(gunzip, wanted)) {
      if (!wanted(e.name) || (e.type !== "0" && e.type !== "2")) continue;
      const target = inside(root, rel(e.name));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      // A link is written as git does on Windows: a text file with its target.
      if (e.type === "2" && process.platform !== "win32") {
        inside(root, path.join(path.dirname(rel(e.name)), e.link));
        fs.symlinkSync(e.link, target);
      } else fs.writeFileSync(target, e.type === "2" ? e.link : e.data);
      files++;
    }
  } finally {
    input.destroy();
  }
  return files;
}

// ------------------------------------------------------------------ download and cache

async function download(url, target) {
  const tmp = `${target}.tmp-${process.pid}`;
  try {
    const r = await fetch(url, { headers: { "user-agent": "node" } });
    if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
    await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(tmp));
    fs.renameSync(tmp, target);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw new Error(L(`download failed: ${url} (${e.cause?.message ?? e.message})`, `descarga fallida: ${url} (${e.cause?.message ?? e.message})`));
  }
}

/** Removes the previous source, keeping every node_modules (never entered: pnpm fills them with links). */
function cleanSource(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (KEEP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (!e.isDirectory()) fs.rmSync(p, { force: true });
    else {
      cleanSource(p);
      if (!fs.readdirSync(p).length) fs.rmdirSync(p);
    }
  }
}

/**
 * Leaves in `cache` the clean source of `label` (vX.Y.Z). The archive is kept next to it, so
 * rebuilding the same version does not download it again. A folder with other content is not touched.
 */
export async function prepareSource(cache, label, patterns, { repo = "pingdotgg/t3code", fetchArchive = download } = {}) {
  if (!/^v[\w.+-]+$/.test(label)) throw new Error(L(`invalid T3 version: ${label}`, `versión de T3 no válida: ${label}`));
  const mark = path.join(cache, SOURCE_MARK);
  if (fs.existsSync(cache) && fs.readdirSync(cache).length && !fs.existsSync(mark)) {
    throw new Error(
      L(
        `${cache} has content that is not ours: choose another folder with --cache (or install git if it is a clone)`,
        `${cache} tiene contenido que no es nuestro: elige otra carpeta con --cache (o instala git si es un clon)`,
      ),
    );
  }
  fs.mkdirSync(cache, { recursive: true });
  const archivePrefix = `${path.basename(cache)}-source-`;
  const archive = `${cache}-source-${label}.tar.gz`;
  if (!fs.existsSync(archive)) {
    const url = `https://codeload.github.com/${repo}/tar.gz/refs/tags/${label}`;
    console.log(L(`  git is not installed: downloading ${url} (about 150 MB)`, `  git no está instalado: descargando ${url} (unos 150 MB)`));
    await fetchArchive(url, archive);
  }
  cleanSource(cache);
  fs.writeFileSync(mark, `${JSON.stringify({ label })}\n`);
  let files;
  try {
    files = await extractSource(archive, cache, patterns);
  } catch (e) {
    // A broken archive must not be reused forever.
    fs.rmSync(archive, { force: true });
    throw e;
  }
  for (const f of fs.readdirSync(path.dirname(cache))) {
    if (f.startsWith(archivePrefix) && f.endsWith(".tar.gz") && f !== path.basename(archive)) fs.rmSync(path.join(path.dirname(cache), f), { force: true });
  }
  console.log(L(`  ${files} files extracted into ${cache}`, `  ${files} ficheros extraídos en ${cache}`));
}

// ------------------------------------------------------------------ patch

/** Files of a unified diff (only changes to existing text files): [{file, hunks: [{start, before, after, added}]}] */
export function parsePatch(text) {
  const files = [];
  let hunk = null;
  let left = 0;
  let right = 0;
  for (const line of text.split("\n")) {
    if (hunk && (left > 0 || right > 0)) {
      const sign = line[0] ?? " ";
      const body = line.slice(1);
      if (sign === "\\") continue;
      if (sign !== "+") {
        hunk.before.push(body);
        left--;
      }
      if (sign !== "-") {
        hunk.after.push(body);
        right--;
      }
      if (sign === "+") hunk.added.push(body);
      continue;
    }
    const at = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (at) {
      hunk = { start: Number(at[1]), before: [], after: [], added: [] };
      left = Number(at[2] ?? 1);
      right = Number(at[3] ?? 1);
      files.at(-1).hunks.push(hunk);
    } else if (line.startsWith("diff --git ")) {
      const m = /^diff --git a\/(\S+) b\/(\S+)$/.exec(line);
      if (!m || m[1] !== m[2]) throw new Error(`unsupported patch: ${line}`);
      files.push({ file: m[1], hunks: [] });
      hunk = null;
    } else if (/^(new file|deleted file|rename|copy|GIT binary)/.test(line)) throw new Error(`unsupported patch: ${line}`);
  }
  return files;
}

/**
 * Applies the hunks of one file, like `git apply`: the context must match exactly, though it may have
 * moved (the nearest place is used). Returns the text or null if some hunk does not fit.
 */
export function applyHunks(text, hunks) {
  const lines = text.split("\n");
  let offset = 0;
  let floor = 0;
  for (const h of hunks) {
    const fits = (at) => at >= floor && at + h.before.length <= lines.length && h.before.every((l, i) => lines[at + i] === l);
    const expected = h.start - 1 + offset;
    let found = -1;
    for (let d = 0; d <= lines.length && found < 0; d++) {
      if (fits(expected - d)) found = expected - d;
      else if (fits(expected + d)) found = expected + d;
    }
    if (found < 0) return null;
    lines.splice(found, h.before.length, ...h.after);
    offset = found - (h.start - 1) + h.after.length - h.before.length;
    floor = found + h.after.length;
  }
  return lines.join("\n");
}

/**
 * Applies the patch on `root`. Translations that do not fit are merged by key (`mergeTranslations`).
 * All or nothing: with any other conflict nothing is written. Returns {conflicts, merged}.
 */
export function applyPatch(root, patchText, { isTranslation = () => false, mergeTranslations } = {}) {
  const output = [];
  const conflicts = [];
  const merged = [];
  for (const { file, hunks } of parsePatch(patchText.replace(/\r\n/g, "\n"))) {
    const target = inside(root, file);
    const text = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : null;
    let result = text === null ? null : applyHunks(text, hunks);
    if (result === null && text !== null && isTranslation(file)) {
      const added = hunks.flatMap((h) => h.added).join("\n").replace(/,\s*$/, "");
      result = mergeTranslations(text, `{${added}}`);
      if (result !== null) merged.push(file);
    }
    if (result === null) conflicts.push(file);
    else output.push([target, result]);
  }
  if (!conflicts.length) for (const [target, text] of output) fs.writeFileSync(target, text);
  return { conflicts, merged };
}
