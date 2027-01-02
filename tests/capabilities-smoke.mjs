#!/usr/bin/env node
// Existing assertions check the Spanish interface texts; checks for English set it themselves.
process.env.ABLITERATED_OPTIMIZER_LANG ??= "es";
// tests/capabilities-smoke.mjs — capability discovery and storage tests.
//
// Covers:
//   C) lib/capabilities.mjs: prioritized merge api > catalog > manifest > fallback,
//      `inferred:true` on catalog entries, atomic write + .bak-*, corrupt JSON left intact,
//      legacy `source` values (manifiesto/catalogo) and keys read as English.
//   D) fetchModels keeps pricing / reasoning_default / abliterated; refreshModels writes
//      the refuseless/* block from the API into capabilities.json.
//   E) Offline-first installer (no network): capabilities.json is populated from local sources.
//   F) Plugin mirror: setup() creates capabilities.json on first start and does not overwrite
//      corrupt JSON.
//
// Everything in temporary folders. Usage: node tests/capabilities-smoke.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PLUGIN = path.join(ROOT, "opencode", "plugins", "abliterated-optimizer.js");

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
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

const cap = await import(pathToFileURL(path.join(ROOT, "lib", "capabilities.mjs")).href);
const rm = await import(pathToFileURL(path.join(ROOT, "lib", "refuseless-models.mjs")).href);

// ---------------------------------------------------------------- fixtures locales

async function createCatalogDb(dir, providers) {
  const DatabaseSync = (await import("node:sqlite")).DatabaseSync;
  const dbPath = path.join(dir, "opencode.db");
  const db = new DatabaseSync(dbPath);
  db.exec("create table kv (key text primary key, value text not null)");
  const base = zlib.gzipSync(Buffer.from(JSON.stringify(providers), "utf8")).toString("base64");
  db.prepare("insert into kv (key, value) values (?, ?)").run(
    "models-dev:v7:catalog",
    JSON.stringify({ updatedAt: 1, version: "2.5.1", base }),
  );
  db.close();
  return dbPath;
}

const dirCat = tmpDir("cap-db");
const fakeCatalog = [
  {
    info: { id: "refuseless", name: "Refuseless" },
    models: [
      {
        id: "glm-5.3-abliterated",
        modelID: "glm-5.3-abliterated",
        name: "GLM 5.3 Abliterated",
        capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
        variants: [
          { id: "low", settings: { reasoningEffort: "low" } },
          { id: "high", settings: { reasoningEffort: "high" } },
        ],
        cost: [{ input: 0.9, output: 1.8, cache: { read: 0.1, write: 0 } }],
        limit: { context: 1048576, output: 131072 },
      },
      {
        id: "solo-catalogo",
        modelID: "solo-catalogo",
        name: "Solo Catálogo",
        capabilities: { tools: false, input: ["text"], output: ["text"] },
        variants: [],
        cost: [{ input: 0.02, output: 0.08, cache: { read: 0.002, write: 0 } }],
        limit: { context: 262144, output: 65536 },
      },
    ],
  },
  {
    info: { id: "otro-provider" },
    models: [{ id: "ajeno", modelID: "ajeno", capabilities: { tools: true, input: ["text"] } }],
  },
];
const dbPath = await createCatalogDb(dirCat, fakeCatalog);

const dirT3 = tmpDir("cap-t3");
fs.writeFileSync(
  path.join(dirT3, "model-manifest.json"),
  JSON.stringify({
    manifest: {
      providers: {
        claudeAgent: {
          profiles: {
            "opus-5-5": {
              capabilities: {
                optionDescriptors: [
                  { id: "effort", label: "Reasoning", type: "select", options: [{ id: "low" }, { id: "high" }] },
                ],
              },
              adapter: { claudeCode: { fixedContextWindowTokens: 1000000 } },
            },
          },
          models: [{ slug: "claude-opus-5-5", name: "Opus 5.5", status: "current", profile: "opus-5-5" }],
        },
      },
    },
  }),
);

const fakeApi = [
  {
    id: "glm-5.3-abliterated",
    vision: false,
    contextWindow: 1048576,
    maxTokens: 131072,
    efforts: ["low", "high"],
    reasoning_default: "low",
    abliterated: true,
    pricing: { currency: "USD", input_per_m: 1, cached_input_per_m: 0.15, output_per_m: 2 },
  },
];

// ---------------------------------------------------------------- C) merge and storage
console.log("\n=== C) lib/capabilities.mjs: prioritized merge ===");
{
  const doc = await cap.buildCapabilities({
    t3Dir: dirT3,
    dbPaths: [dbPath],
    apiModels: fakeApi,
    now: new Date("2026-12-14T12:00:00.000Z"),
  });
  check("version 1", doc.version === 1, JSON.stringify(doc.version));
  const glm = doc.models["refuseless/glm-5.3-abliterated"];
  check("API wins over catalog (vision false from API)", glm?.vision === false, JSON.stringify(glm));
  check("API keeps pricing", glm?.pricing?.input_per_m === 1 && glm?.pricing?.output_per_m === 2, JSON.stringify(glm?.pricing));
  check("API keeps reasoning_default", glm?.reasoningDefault === "low", JSON.stringify(glm?.reasoningDefault));
  check("API keeps abliterated", glm?.abliterated === true, JSON.stringify(glm?.abliterated));
  check("API entry: source api and inferred false", glm?.source === "api" && glm?.inferred === false, JSON.stringify(glm));
  check("a field missing in API is filled from the catalog (tools)", glm?.tools === true, JSON.stringify(glm?.tools));

  const only = doc.models["refuseless/solo-catalogo"];
  check("catalog-only model exists", Boolean(only), Object.keys(doc.models).join(", "));
  check("catalog marks inferred:true", only?.inferred === true && only?.source === "catalog", JSON.stringify(only));
  check("catalog infers vision/tools/pricing", only?.vision === false && only?.tools === false && only?.pricing?.inputPerM === 0.02, JSON.stringify(only));

  const man = doc.models["claudeAgent/claude-opus-5-5"];
  check("T3 manifest contributes efforts/context", man?.source === "manifest" && man?.contextWindow === 1000000 && man?.efforts?.includes("high"), JSON.stringify(man));
  check("manifest is not marked inferred", man?.inferred === false, JSON.stringify(man));

  const fb = doc.models["refuseless/ergo-1.0"];
  check("fallback present", fb?.source === "fallback" && fb?.inferred === false, JSON.stringify(fb));
  check("foreign provider is left out of the map", !doc.models["otro-provider/ajeno"], Object.keys(doc.models).join(", "));
  check("sources recorded", doc.sources.api === 1 && doc.sources.catalog === 2 && doc.sources.manifest === 1, JSON.stringify(doc.sources));
}

console.log("\n=== C1b) offline rebuild keeps the api layer (without duplicating the prefix) ===");
{
  // The offline refresh (apiModels = null) must keep the `source: "api"` entries of a previous
  // capabilities.json WITHOUT a double prefix (`refuseless/refuseless/…`): the preserved
  // entries already come merged (id = "provider/model") and apiEntries puts the
  // `refuseless/` prefix back.
  const dir = tmpDir("cap-preserva");
  const doc = await cap.buildCapabilities({
    t3Dir: dirT3,
    dbPaths: [dbPath],
    apiModels: fakeApi,
    now: new Date("2026-12-14T12:00:00.000Z"),
  });
  const g = cap.saveCapabilities(dir, doc);
  check("previous file saved to preserve", g.ok, JSON.stringify(g));

  const doc2 = await cap.buildCapabilities({
    dir,
    t3Dir: dirT3,
    dbPaths: [dbPath],
    now: new Date("2026-12-14T13:00:00.000Z"),
  });
  const glm = doc2.models["refuseless/glm-5.3-abliterated"];
  check("the api entry is kept with its original key", glm?.source === "api" && glm?.inferred === false, JSON.stringify(glm));
  check("the api entry keeps its price", glm?.pricing?.input_per_m === 1 && glm?.pricing?.output_per_m === 2, JSON.stringify(glm?.pricing));
  check("the provider prefix is not duplicated", !doc2.models["refuseless/refuseless/glm-5.3-abliterated"], Object.keys(doc2.models).join(", "));
  check("the api layer count is still 1", doc2.sources.api === 1, JSON.stringify(doc2.sources));
  check("the other layers are still present", doc2.models["claudeAgent/claude-opus-5-5"]?.source === "manifest" && doc2.models["refuseless/ergo-1.0"]?.source === "fallback");
}

console.log("\n=== C1c) legacy capabilities.json (Spanish keys and source values) ===");
{
  check("normalizeCapabilitySource maps the legacy values", cap.normalizeCapabilitySource("manifiesto") === "manifest" && cap.normalizeCapabilitySource("catalogo") === "catalog" && cap.normalizeCapabilitySource("api") === "api");
  const dir = tmpDir("cap-legacy");
  fs.writeFileSync(
    path.join(dir, "capabilities.json"),
    JSON.stringify({
      version: 1,
      actualizado: "2026-01-01T00:00:00.000Z",
      fuentes: { api: 0, catalog: 1, manifiesto: 1 },
      modelos: {
        "refuseless/viejo": { fuente: "catalogo", inferido: true, vision: false },
        "claudeAgent/viejo": { source: "manifiesto", inferred: false, sources: ["manifiesto", "fallback"] },
      },
    }),
    "utf8",
  );
  const r = cap.loadCapabilities(dir);
  const a = r.doc?.models?.["refuseless/viejo"];
  const b = r.doc?.models?.["claudeAgent/viejo"];
  check("legacy file: read without errors", r.exists && !r.corrupt && !!r.doc, JSON.stringify(r));
  check("legacy file: modelos/fuentes/actualizado -> models/sources/updatedAt", !!r.doc?.models && r.doc?.sources?.manifest === 1 && r.doc?.updatedAt === "2026-01-01T00:00:00.000Z", JSON.stringify(r.doc));
  check("legacy entry: fuente catalogo / inferido -> source catalog / inferred", a?.source === "catalog" && a?.inferred === true && !("fuente" in (a ?? {})) && !("inferido" in (a ?? {})), JSON.stringify(a));
  check("legacy entry: source manifiesto -> manifest (also in sources[])", b?.source === "manifest" && JSON.stringify(b?.sources) === '["manifest","fallback"]', JSON.stringify(b));
}

console.log("\n=== C2) atomic write, .bak-* and corrupt JSON ===");
{
  const dir = tmpDir("cap-write");
  const r1 = cap.saveCapabilities(dir, { version: 1, updatedAt: "a", models: {} });
  check("first write ok and without backup", r1.ok && r1.changed && !r1.backup, JSON.stringify(r1));
  const file = path.join(dir, "capabilities.json");
  check("file created", fs.existsSync(file));

  const r2 = cap.saveCapabilities(dir, { version: 1, updatedAt: "b", models: { x: { id: "x" } } });
  check("second write with .bak-* backup", r2.ok && r2.changed && Boolean(r2.backup) && fs.existsSync(r2.backup), JSON.stringify(r2));
  check("content updated", readJson(file).updatedAt === "b");

  const before = fs.readdirSync(dir).filter((f) => f.includes(".bak-")).length;
  const r3 = cap.saveCapabilities(dir, { version: 1, updatedAt: "c", models: { x: { id: "x" } } });
  check("only actualizado changes: writes without a new backup", r3.ok && r3.changed && !r3.backup && fs.readdirSync(dir).filter((f) => f.includes(".bak-")).length === before, JSON.stringify(r3));
  const r3b = cap.saveCapabilities(dir, { version: 1, updatedAt: "c", models: { x: { id: "x" } } });
  check("identical write neither changes nor duplicates a backup", r3b.ok && r3b.changed === false && fs.readdirSync(dir).filter((f) => f.includes(".bak-")).length === before, JSON.stringify(r3b));

  // Corrupt: never overwritten.
  fs.writeFileSync(file, "{ esto no es json", "utf8");
  const r4 = cap.saveCapabilities(dir, { version: 1, updatedAt: "c", models: {} });
  check("corrupt JSON returns an error", r4.ok === false && r4.corrupt === true, JSON.stringify(r4));
  check("corrupt JSON is left intact", fs.readFileSync(file, "utf8") === "{ esto no es json");

  const emptyDir = tmpDir("cap-vacio");
  fs.writeFileSync(path.join(emptyDir, "capabilities.json"), "   ", "utf8");
  const r5 = await cap.updateCapabilities({ dir: emptyDir, onlyIfMissing: true, t3Dir: dirT3, dbPaths: [dbPath] });
  check("soloSiFalta with corrupt JSON does not overwrite it", r5.ok === false && fs.readFileSync(path.join(emptyDir, "capabilities.json"), "utf8") === "   ", JSON.stringify(r5));
}

// ---------------------------------------------------------------- D) fetchModels + refreshModels
console.log("\n=== D) fetchModels keeps metadata and refreshModels dumps refuseless/* ===");
{
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ ...fakeApi[0], object: "model", owned_by: "refuseless" }] }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const list = await rm.fetchModels({ apiKey: "k", baseUrl: `http://127.0.0.1:${port}/v1` });
    const m = list[0];
    check("fetchModels returns pricing", m?.pricing?.currency === "USD" && m?.pricing?.input_per_m === 1, JSON.stringify(m));
    check("fetchModels returns reasoning_default", m?.reasoning_default === "low", JSON.stringify(m));
    check("fetchModels returns abliterated", m?.abliterated === true, JSON.stringify(m));

    const dirOC = tmpDir("cap-oc");
    const agent = (name, model) => fs.writeFileSync(path.join(dirOC, "agents", `${name}.md`), `---\ndescription: uses the normal Qwen4 35B (x)\nmodel: ${model}\n---\nbody\n`);
    fs.mkdirSync(path.join(dirOC, "agents"));
    agent("executor-qwen4", "refuseless/qwen4-35b");
    agent("executor-claude", "anthropic/claude-x");
    agent("mine", "refuseless/qwen4-35b");
    const res = await rm.refreshModels({
      opencodeDir: dirOC,
      piDir: path.join(dirOC, "pi"),
      targets: { opencode: true, pi: false },
      apiKey: "k",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      t3Dir: dirT3,
    });
    check("refreshModels ok", res.ok === true, JSON.stringify(res));
    const agentText = (name) => fs.readFileSync(path.join(dirOC, "agents", `${name}.md`), "utf8");
    const modelOf = (name) => agentText(name).match(/^model: (.+)$/m)[1];
    check("without a normal model in the API the executor is left alone", modelOf("executor-qwen4") === "refuseless/qwen4-35b");
    const src = agentText("executor-qwen4");
    check("an executor whose model exists does not change", rm.executorForModels(src, ["qwen4-35b", "deepseek-v4.1-flash-fast"]) === src);
    check("with no list nothing changes", rm.executorForModels(src, []) === src);
    check("without the usual model, the first normal one", /^model: refuseless\/kimi-k3$/m.test(rm.executorForModels(src, ["kimi-k3-abliterated", "kimi-k3"])));
    const changed = rm.repairExecutors(dirOC, ["glm-5.3-abliterated", "deepseek-v4.1-flash-fast"]);
    check("the executor of a removed model moves to one that exists", changed.length === 1 && modelOf("executor-qwen4") === "refuseless/deepseek-v4.1-flash-fast", changed.join());
    check("its description no longer names the old model", !/Qwen4/.test(agentText("executor-qwen4")));
    check("other providers and the user's own agents are left alone", modelOf("executor-claude") === "anthropic/claude-x" && modelOf("mine") === "refuseless/qwen4-35b");
    const doc = readJson(path.join(dirOC, "capabilities.json"));
    const e = doc.models["refuseless/glm-5.3-abliterated"];
    check("capabilities.json has the refuseless/* block from the API", e?.source === "api" && e?.pricing?.output_per_m === 2 && e?.reasoningDefault === "low", JSON.stringify(e));
    check("refreshModels reports capabilities", res.results?.capabilities?.[dirOC]?.ok === true, JSON.stringify(res.results?.capabilities));
  } finally {
    server.close();
  }
}

// ---------------------------------------------------------------- E) instalador offline-first
console.log("\n=== E) install.mjs offline-first (no network) ===");
{
  const dirOC = tmpDir("cap-install-oc");
  const dirPi = tmpDir("cap-install-pi");
  const r = spawnSync(
    process.execPath,
    [
      path.join(ROOT, "install.mjs"),
      "--opencode",
      "--no-auto",
      "--opencode-dir",
      dirOC,
      "--pi-dir",
      dirPi,
      "--api-key",
      "dummy",
      "--base-url",
      "http://127.0.0.1:9/v1",
    ],
    {
      encoding: "utf8",
      env: { ...process.env, OPENCODE_DATA_DIR: dirCat, ABLITERATED_OPTIMIZER_T3_DIR: dirT3 },
    },
  );
  check("installer exits 0 even without the API", r.status === 0, `${r.status}\n${r.stdout}\n${r.stderr}`);
  const file = path.join(dirOC, "capabilities.json");
  check("installer creates capabilities.json", fs.existsSync(file), r.stdout);
  if (fs.existsSync(file)) {
    const doc = readJson(file);
    const e = doc.models["refuseless/glm-5.3-abliterated"];
    check("offline uses the catalog (inferred true)", e?.source === "catalog" && e?.inferred === true, JSON.stringify(e));
    check("offline includes manifest and fallback", Boolean(doc.models["claudeAgent/claude-opus-5-5"]) && Boolean(doc.models["refuseless/ergo-1.0"]), Object.keys(doc.models).join(", "));
    check("offline without an api layer", doc.sources.api === 0, JSON.stringify(doc.sources));
  }
  check("installer copies lib/capabilities.mjs", fs.existsSync(path.join(dirOC, "lib", "capabilities.mjs")));
}

// ---------------------------------------------------------------- F) plugin mirror
console.log("\n=== F) plugin: offline-first first start ===");
{
  const dir = tmpDir("cap-plugin");
  fs.mkdirSync(path.join(dir, "plugins"), { recursive: true });
  fs.copyFileSync(PLUGIN, path.join(dir, "plugins", "abliterated-optimizer.js"));
  const hooks = { session: {}, tool: {} };
  const api = {
    session: { hook: (n, fn) => (hooks.session[n] = fn), prompt: async () => ({ ok: true }) },
    tool: {
      hook: (n, fn) => (hooks.tool[n] = fn),
      list: async () => ["subagent", "bash"],
      transform: async (cb) =>
        cb({ list: () => [], get: () => undefined, namespace: () => {}, add: () => {}, update: () => {}, remove: () => {} }),
    },
    agent: { list: async () => [] },
  };
  const prevOpen = process.env.OPENCODE_DATA_DIR;
  const prevT3 = process.env.ABLITERATED_OPTIMIZER_T3_DIR;
  process.env.OPENCODE_DATA_DIR = dirCat;
  process.env.ABLITERATED_OPTIMIZER_T3_DIR = dirT3;
  try {
    const mod = await import(pathToFileURL(path.join(dir, "plugins", "abliterated-optimizer.js")).href + `?t=${Date.now()}`);
    await mod.default.setup(api);
    const file = path.join(dir, "capabilities.json");
    check("setup creates capabilities.json", fs.existsSync(file));
    if (fs.existsSync(file)) {
      const doc = readJson(file);
      const e = doc.models["refuseless/solo-catalogo"];
      check("mirror marks the catalog's entries inferred true", e?.source === "catalog" && e?.inferred === true, JSON.stringify(e));
      check("mirror includes manifest and fallback", Boolean(doc.models["claudeAgent/claude-opus-5-5"]) && Boolean(doc.models["refuseless/ergo-1.0"]), Object.keys(doc.models).join(", "));
    }

    // Second start with corrupt JSON: it is not overwritten.
    const dir2 = tmpDir("cap-plugin-corrupt");
    fs.mkdirSync(path.join(dir2, "plugins"), { recursive: true });
    fs.copyFileSync(PLUGIN, path.join(dir2, "plugins", "abliterated-optimizer.js"));
    fs.writeFileSync(path.join(dir2, "capabilities.json"), "{ roto", "utf8");
    const mod2 = await import(pathToFileURL(path.join(dir2, "plugins", "abliterated-optimizer.js")).href + `?t=${Date.now()}`);
    await mod2.default.setup(api);
    check("plugin does not overwrite a corrupt capabilities.json", fs.readFileSync(path.join(dir2, "capabilities.json"), "utf8") === "{ roto");
  } finally {
    if (prevOpen === undefined) delete process.env.OPENCODE_DATA_DIR;
    else process.env.OPENCODE_DATA_DIR = prevOpen;
    if (prevT3 === undefined) delete process.env.ABLITERATED_OPTIMIZER_T3_DIR;
    else process.env.ABLITERATED_OPTIMIZER_T3_DIR = prevT3;
  }
}

// ---------------------------------------------------------------- H) name migration
console.log("\n=== H) legacy name migration (ES -> EN) ===");
{
  const core = await import(pathToFileURL(path.join(ROOT, "lib", "delegations-core.mjs")).href);
  const dirM = tmpDir("migrar-nombres");
  // Old installation: files with Spanish names.
  fs.writeFileSync(path.join(dirM, "delegaciones.json"), JSON.stringify({ version: 1, rules: [] }), "utf8");
  fs.writeFileSync(path.join(dirM, "delegar-abliterated.json"), JSON.stringify({ enabled: true }), "utf8");
  fs.writeFileSync(path.join(dirM, "contexto-sesion.json"), JSON.stringify({ version: 1, sessions: {} }), "utf8");
  fs.writeFileSync(path.join(dirM, "capacidades.json"), JSON.stringify({ version: 1 }), "utf8");
  fs.mkdirSync(path.join(dirM, "planes"), { recursive: true });

  const done = core.migrateLegacyNames(dirM);
  check("migrates the legacy files", done.length >= 4, JSON.stringify(done));
  check("new delegations.json", fs.existsSync(path.join(dirM, "delegations.json")));
  check("new abliterated-optimizer.json", fs.existsSync(path.join(dirM, "abliterated-optimizer.json")));
  check("new session-context.json", fs.existsSync(path.join(dirM, "session-context.json")));
  check("new capabilities.json", fs.existsSync(path.join(dirM, "capabilities.json")));
  check("new plans/", fs.existsSync(path.join(dirM, "plans")));
  check("the old names are gone", !fs.existsSync(path.join(dirM, "delegaciones.json")) && !fs.existsSync(path.join(dirM, "planes")));

  // It does not overwrite the new name if it already exists.
  const dirN = tmpDir("migrar-nopis");
  fs.writeFileSync(path.join(dirN, "delegations.json"), JSON.stringify({ version: 1, rules: [{ id: "nuevo" }] }), "utf8");
  fs.writeFileSync(path.join(dirN, "delegaciones.json"), JSON.stringify({ version: 1, rules: [{ id: "viejo" }] }), "utf8");
  core.migrateLegacyNames(dirN);
  const docN = JSON.parse(fs.readFileSync(path.join(dirN, "delegations.json"), "utf8"));
  check("does not overwrite an existing new name", docN.rules?.[0]?.id === "nuevo", JSON.stringify(docN));

  // Legacy keys in delegations.json: they are read and written in English.
  const dirK = tmpDir("migrar-claves");
  fs.writeFileSync(
    path.join(dirK, "delegations.json"),
    JSON.stringify({ version: 1, rules: [{ id: "r-1", model: "refuseless/x-abliterated", type: "agente", destination: "executor", enabled: false }] }),
    "utf8",
  );
  const readBack = core.load(dirK);
  check("reads a rule with Spanish keys", readBack.doc.rules[0].model === "refuseless/x-abliterated" && readBack.doc.rules[0].type === "agent", JSON.stringify(readBack.doc.rules[0]));
  check("respects habilitada:false from the old format", readBack.doc.rules[0].enabled === false);
  core.save(dirK, readBack.doc);
  const written = JSON.parse(fs.readFileSync(path.join(dirK, "delegations.json"), "utf8"));
  check("writes the rule in English", written.rules[0].model === "refuseless/x-abliterated" && written.rules[0].type === "agent" && !("reglas" in written), JSON.stringify(written));

  // Settings with legacy keys.
  const dirA = tmpDir("migrar-ajustes");
  fs.writeFileSync(
    path.join(dirA, "abliterated-optimizer.json"),
    JSON.stringify({ enabled: true, provider: "refuseless", mark: "abliterated", askDestination: true, parallelPlan: false }),
    "utf8",
  );
  const settings = core.loadSettings(dirA).settings;
  check("reads settings with Spanish keys", settings.provider === "refuseless" && settings.mark === "abliterated" && settings.askDestination === true && settings.parallelPlan === false, JSON.stringify({ provider: settings.provider, mark: settings.mark, ask: settings.askDestination, par: settings.parallelPlan }));
  core.saveSettings(dirA, { alwaysPlan: true });
  const writtenSettings = JSON.parse(fs.readFileSync(path.join(dirA, "abliterated-optimizer.json"), "utf8"));
  check("writes the settings in English", writtenSettings.alwaysPlan === true && writtenSettings.provider === "refuseless" && !("proveedor" in writtenSettings), JSON.stringify(writtenSettings));
}

console.log(`\n${testCount - failures}/${testCount} tests ok${failures ? `, ${failures} FAILED` : ""}`);
process.exit(failures ? 1 : 0);
