// lib/archive.mjs — downloads and extracts GitHub's .tar.gz archives with Node modules only (no `tar`).
// Used by the native panel build without git (t3/native/source.mjs) and by the updates (updates.mjs).

import fs from "node:fs";
import path from "node:path";
import { createGunzip } from "node:zlib";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { L } from "./delegations-core.mjs";

/** Downloads `url` into `target` (complete or not at all). */
export async function download(url, target) {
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
export function inside(root, rel) {
  const target = path.resolve(root, rel);
  if (!target.startsWith(path.resolve(root) + path.sep)) throw new Error(L(`unsafe path in the archive: ${rel}`, `ruta no segura en el archivo: ${rel}`));
  return target;
}

/**
 * Extracts into `root` the files of a GitHub .tar.gz that pass `wanted(path)`. Everything in it hangs
 * from one folder, which is dropped. Returns the file count.
 */
export async function extractArchive(archive, root, wanted = () => true) {
  const rel = (name) => name.slice(name.indexOf("/") + 1);
  const passes = (name) => Boolean(rel(name)) && wanted(rel(name));
  const gunzip = createGunzip();
  const input = fs.createReadStream(archive);
  input.on("error", (e) => gunzip.destroy(e));
  input.pipe(gunzip);
  let files = 0;
  try {
    for await (const e of tarEntries(gunzip, passes)) {
      if (!passes(e.name) || (e.type !== "0" && e.type !== "2")) continue;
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
