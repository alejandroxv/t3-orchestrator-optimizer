// source.mjs — T3 Code's source without git: downloads the tag's .tar.gz from GitHub, extracts only
// what the build needs and applies surface.patch. build.mjs uses it when git is not installed.
// Node modules only (no `tar`, no `patch`).

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { download, extractArchive, inside } from "../../lib/archive.mjs";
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

// ------------------------------------------------------------------ download and cache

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
    files = await extractArchive(archive, cache, (rel) => matchesPatterns(rel, patterns));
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
