// tests/t3-source-smoke.mjs — T3's source without git (t3/native/source.mjs): tar, cache and patch.
// No network: the archives are made here. Usage: node tests/t3-source-smoke.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import * as source from "../t3/native/source.mjs";
import { SPARSE_PATTERNS, PATCH_FILE } from "../t3/native/build.mjs";
import { mergeTranslations } from "../lib/t3-native.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t3-source-smoke-"));
let total = 0;
let failed = 0;
function check(name, ok, detail = "") {
  total++;
  if (!ok) failed++;
  console.log(ok ? `  ok    ${name}` : `  FAIL ${name}${detail ? `\n        ${detail}` : ""}`);
}
const rejects = async (fn) => {
  try {
    await fn();
    return "";
  } catch (e) {
    return String(e.message);
  }
};

// ------------------------------------------------------------------ tar writer for the tests
function header(name, size, type, link = "") {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0);
  h.write("0000644\0", 100);
  h.write(size.toString(8).padStart(11, "0") + "\0", 124);
  h.write(type, 156);
  h.write(link, 157);
  h.write("ustar\0", 257);
  return h;
}
const padded = (b) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);
function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let n = Buffer.byteLength(body);
  while (String(n).length + Buffer.byteLength(body) !== n) n = String(n).length + Buffer.byteLength(body);
  return Buffer.from(n + body);
}
function tar(entries) {
  const parts = [header("pax_global_header", 0, "g")];
  for (const { name, text = "", type = "0", link } of entries) {
    const data = Buffer.from(text);
    if (Buffer.byteLength(name) > 100) {
      const record = paxRecord("path", name);
      parts.push(header("x", record.length, "x"), padded(record));
    }
    parts.push(header(name, data.length, type, link), padded(data));
  }
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}

console.log("\n=== what is extracted ===");
for (const [rel, expected] of [
  ["package.json", true],
  ["apps/web/src/a.ts", true],
  ["apps/server/package.json", true],
  ["apps/server/src/index.ts", false],
  ["docs/x.md", false],
  ["packages/a/b.ts", true],
]) check(`${rel}: ${expected}`, source.matchesPatterns(rel, SPARSE_PATTERNS) === expected);

console.log("\n=== download, extraction and cache ===");
{
  const cache = path.join(tmp, "a", "t3code-archive");
  const long = `apps/web/src/${"carpeta-ñ/".repeat(14)}largo.ts`;
  const big = "x".repeat(200_000);
  let downloads = 0;
  const fetchArchive = async (url, target) => {
    downloads++;
    check("asks for the tag's archive", url.endsWith(`/tar.gz/refs/tags/${downloads === 1 ? "v1.0.0" : "v1.0.1"}`), url);
    fs.writeFileSync(target, tar([
      { name: "t3code-1/", type: "5" },
      { name: "t3code-1/package.json", text: "{}" },
      { name: "t3code-1/docs/no.md", text: big },
      { name: `t3code-1/${long}`, text: "largo" },
      { name: "t3code-1/apps/web/empty.ts" },
      { name: "t3code-1/apps/web/big.ts", text: big },
      ...(downloads === 1 ? [{ name: "t3code-1/apps/web/old.ts", text: "old" }] : []),
    ]));
  };
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  const log = console.log;
  const quiet = async (fn) => {
    console.log = () => {};
    try {
      return await fn();
    } finally {
      console.log = log;
    }
  };
  const prepare = (label) => source.prepareSource(cache, label, SPARSE_PATTERNS, { fetchArchive });
  await prepare("v1.0.0");
  const at = (rel) => path.join(cache, ...rel.split("/"));
  check("extracts long non-ASCII paths (pax)", fs.existsSync(at(long)) && fs.readFileSync(at(long), "utf8") === "largo");
  check("extracts empty and large files", fs.statSync(at("apps/web/empty.ts")).size === 0 && fs.readFileSync(at("apps/web/big.ts"), "utf8") === big);
  check("does not extract what the build does not need", !fs.existsSync(at("docs")));

  fs.mkdirSync(at("apps/web/node_modules/dep"), { recursive: true });
  fs.writeFileSync(at("apps/web/node_modules/dep/i.js"), "1");
  fs.writeFileSync(at(".env"), "A=1");
  fs.writeFileSync(at("package.json"), "changed");
  await quiet(() => prepare("v1.0.0"));
  check("same version: not downloaded again", downloads === 1, String(downloads));
  check("same version: the files are clean again", fs.readFileSync(at("package.json"), "utf8") === "{}");
  await prepare("v1.0.1");
  check("another version: files that no longer exist go away", !fs.existsSync(at("apps/web/old.ts")));
  check("node_modules and .env are kept", fs.existsSync(at("apps/web/node_modules/dep/i.js")) && fs.existsSync(at(".env")));
  check("only the last archive is kept", fs.readdirSync(path.dirname(cache)).filter((f) => f.endsWith(".tar.gz")).length === 1);

  const foreign = path.join(tmp, "foreign");
  fs.mkdirSync(foreign);
  fs.writeFileSync(path.join(foreign, "mine.txt"), "mine");
  const error = await rejects(() => source.prepareSource(foreign, "v1.0.0", SPARSE_PATTERNS, { fetchArchive }));
  check("a folder with other content is not touched", error.includes("--cache") && fs.readFileSync(path.join(foreign, "mine.txt"), "utf8") === "mine", error);
  check("an invalid version is rejected", Boolean(await rejects(() => prepare("../x"))));

  const cut = path.join(tmp, "cut");
  const whole = tar([{ name: "r/apps/web/a.ts", text: big }]);
  const broken = async (_url, target) => fs.writeFileSync(target, whole.subarray(0, whole.length - 60));
  check("a truncated archive fails", Boolean(await rejects(() => source.prepareSource(cut, "v1.0.0", SPARSE_PATTERNS, { fetchArchive: broken }))));
  check("a truncated archive is not reused", !fs.existsSync(`${cut}-source-v1.0.0.tar.gz`));

  const evil = path.join(tmp, "evil.tar.gz");
  fs.writeFileSync(evil, tar([{ name: "r/apps/web/../../../../out.txt", text: "x" }]));
  check("a path outside the folder is rejected", Boolean(await rejects(() => source.extractSource(evil, path.join(tmp, "evil"), SPARSE_PATTERNS))) && !fs.existsSync(path.join(tmp, "out.txt")));
}

console.log("\n=== patch ===");
{
  const patch = [
    "diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts",
    "@@ -2,3 +2,4 @@ ctx", " two", "-three", "+THREE", "+new", " four",
    "@@ -6,2 +7,3 @@", " six", "+--- looks like a header", " seven", "",
  ].join("\n");
  const [{ hunks }] = source.parsePatch(patch);
  const text = "one\ntwo\nthree\nfour\nfive\nsix\nseven\n";
  const expected = "one\ntwo\nTHREE\nnew\nfour\nfive\nsix\n--- looks like a header\nseven\n";
  check("applies in place", source.applyHunks(text, hunks) === expected);
  check("applies when the code has moved", source.applyHunks(`a\nb\nc\n${text}`, hunks) === `a\nb\nc\n${expected}`);
  check("does not apply if the context changed", source.applyHunks(text.replace("four", "4"), hunks) === null);

  const root = path.join(tmp, "patch");
  fs.mkdirSync(root);
  const json = (o) => `${JSON.stringify(o, null, 2)}\n`;
  const both = `${patch}diff --git a/es.json b/es.json\n--- a/es.json\n+++ b/es.json\n@@ -1,3 +1,4 @@\n {\n-  "a": "1"\n+  "a": "1",\n+  "p": "panel"\n }\n`;
  const options = { isTranslation: (f) => f.endsWith(".json"), mergeTranslations };
  fs.writeFileSync(path.join(root, "a.ts"), text.replace("four", "4"));
  fs.writeFileSync(path.join(root, "es.json"), json({ a: "1", t3: "new" }));
  const bad = source.applyPatch(root, both, options);
  check("a conflict is reported and nothing is written", bad.conflicts.join() === "a.ts" && !fs.readFileSync(path.join(root, "es.json"), "utf8").includes("panel"), JSON.stringify(bad));
  fs.writeFileSync(path.join(root, "a.ts"), text);
  const good = source.applyPatch(root, both, options);
  check("translations that do not fit are merged by key", !good.conflicts.length && good.merged.join() === "es.json" &&
    JSON.stringify(JSON.parse(fs.readFileSync(path.join(root, "es.json"), "utf8"))) === JSON.stringify({ a: "1", t3: "new", p: "panel" }), JSON.stringify(good));

  // The real patch: every hunk, on the text it was made from.
  const real = source.parsePatch(fs.readFileSync(PATCH_FILE, "utf8"));
  check("reads the whole surface.patch", real.length >= 9 && real.every(({ hunks: hs }) => hs.length && hs.every((h) => source.applyHunks(h.before.join("\n"), [{ ...h, start: 1 }]) === h.after.join("\n"))));
}

console.log("\n=== pnpm ===");
check("with corepack, corepack", JSON.stringify(source.pnpmRunner("pnpm@1.2.3", { works: () => true })) === '{"cmd":"corepack","prefix":["pnpm@1.2.3"]}');
check("without corepack, npx", JSON.stringify(source.pnpmRunner("pnpm@1.2.3", { works: () => false })) === '{"cmd":"npx","prefix":["--yes","pnpm@1.2.3"]}');
check("a command that does not exist does not work", source.commandWorks("no-such-command-xyz") === false);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${total - failed}/${total} tests passed`);
if (failed) {
  console.log(`${failed} FAILED`);
  process.exit(1);
}
