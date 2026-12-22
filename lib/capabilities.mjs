// lib/capabilities.mjs
//
// Discovers and stores model capabilities in <config>/capabilities.json.
//
// Sources, from lowest to highest priority (fields defined by a source override those of
// the lower ones; what a source doesn't define is kept from the lower one):
//
//   fallback    FALLBACK_MODELS bundled with the package (backup with no network or catalog)
//   manifest    T3 Code's ~/.t3/userdata/model-manifest.json (profiles, efforts, context)
//   catalog     models.dev catalog that OpenCode stores in opencode.db (kv models-dev:*:catalog)
//               -> entries resolved by the catalog are marked `inferred: true`
//   api         Refuseless's real models (/v1/models): pricing, reasoning_default, abliterated...
//
// That layer name is each entry's `source`. Older files wrote `manifiesto`/`catalogo`: they are read
// as `manifest`/`catalog` (normalizeCapabilitiesDoc).
//
// Guarantees:
//   * Atomic writes (temp file + rename) and a `.bak-<timestamp>` copy before overwriting.
//   * A corrupt `capabilities.json` is NEVER overwritten: an error is returned and the disk is left untouched.
//   * Offline-first: it can be built without network (catalog + manifest + fallback).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { L, migrateLegacyKeys } from "./delegations-core.mjs";

export const CAPABILITIES_FILE = "capabilities.json";
export const CAPABILITIES_VERSION = 1;

// Emergency list: only used if there is no credential, network, catalog or manifest.
// The source of truth is the API (/v1/models); this is the package's offline backup.
//
// FIX: earlier versions wrote `deepseek-v4.1-flash-1017-abliterated` here, which
// does NOT exist in Refuseless (the API answers 404 “Unknown model”); the real id is
// `deepseek-v4.1-flash-abliterated`. The old alias is still accepted when reading
// installed configurations (see LEGACY_MODEL_ALIASES in lib/delegations-core.mjs and applyOpencodeModels), but
// the list now only uses ids that the API really serves.
export const FALLBACK_MODELS = [
  { id: "glm-5.3-abliterated", vision: false, contextWindow: 1048576, maxTokens: 131072, efforts: ["low", "medium", "high", "xhigh", "max"] },
  { id: "glm-5.3-flash-abliterated", vision: true, contextWindow: 1048576, maxTokens: 131072, efforts: ["low", "medium", "high", "xhigh", "max"] },
  { id: "deepseek-v4.1-flash-abliterated", vision: true, contextWindow: 1048576, maxTokens: 131072, efforts: ["off", "low", "medium", "high", "xhigh", "max"] },
  { id: "deepseek-v4.1-flash-abliterated-fast", vision: true, contextWindow: 1048576, maxTokens: 131072, efforts: ["off", "low", "medium", "high", "xhigh", "max"] },
  { id: "deepseek-v4.1-flash-fast", vision: true, contextWindow: 1048576, maxTokens: 262144, efforts: ["off", "low", "high", "max"] },
  { id: "deepseek-v4.1-flash-1214", vision: true, contextWindow: 1048576, maxTokens: 131072, efforts: ["off", "low", "medium", "high", "xhigh", "max"] },
  { id: "minimax-m3.1-flash", vision: true, contextWindow: 1048576, maxTokens: 512000, efforts: ["low", "high", "max"] },
  { id: "kimi-k3.1-pro", vision: true, contextWindow: 1048576, maxTokens: 131072, efforts: ["low", "medium", "high", "xhigh", "max"] },
  { id: "kimi-k3.1-pro-abliterated", vision: true, contextWindow: 1048576, maxTokens: 131072, efforts: ["low", "high", "max"] },
  { id: "kimi-3.1-pro-fast", vision: true, contextWindow: 1048576, maxTokens: 131072, efforts: ["low", "high", "max"] },
  { id: "qwen4-35b", vision: true, contextWindow: 1048576, maxTokens: 66560, efforts: ["low", "high", "max"] },
  { id: "qwen4-35b-abliterated", vision: true, contextWindow: 1048576, maxTokens: 131072, efforts: ["off", "low", "medium", "high", "xhigh", "max"] },
  { id: "ergo-1.0", vision: true, contextWindow: 1048576, maxTokens: 131072, efforts: ["off", "low", "medium", "high", "xhigh", "max"] },
];

// ------------------------------------------------------------------ utilities

function numOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
}

const normLF = (t) => t.replace(/\r\n/g, "\n");

/** Content of the document without the `updatedAt` stamp (to detect real changes). */
function withoutStamp(doc) {
  if (!doc || typeof doc !== "object") return JSON.stringify(doc);
  const { updatedAt, ...rest } = doc;
  return JSON.stringify(rest);
}

function readJsonTolerant(file) {
  try {
    const rawText = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    if (!rawText.trim()) return null;
    return JSON.parse(rawText);
  } catch {
    return null;
  }
}

/** T3 Code data folder. `ABLITERATED_OPTIMIZER_T3_DIR` overrides it (tests and portability). */
export function resolveT3Dir() {
  const forced = process.env.ABLITERATED_OPTIMIZER_T3_DIR;
  if (forced && String(forced).trim()) return path.resolve(String(forced).trim());
  return path.join(os.homedir(), ".t3", "userdata");
}

function opencodeDataDirs() {
  const dirs = [];
  const push = (d) => {
    if (d && !dirs.includes(d)) dirs.push(d);
  };
  if (process.env.OPENCODE_DATA_DIR) push(process.env.OPENCODE_DATA_DIR);
  if (process.env.XDG_DATA_HOME) push(path.join(process.env.XDG_DATA_HOME, "opencode"));
  push(path.join(os.homedir(), ".local", "share", "opencode"));
  push(path.join(os.homedir(), ".opencode"));
  if (process.platform === "win32") {
    if (process.env.LOCALAPPDATA) push(path.join(process.env.LOCALAPPDATA, "opencode"));
    if (process.env.APPDATA) push(path.join(process.env.APPDATA, "opencode"));
  }
  return dirs;
}

export function opencodeDbCandidates() {
  return opencodeDataDirs().map((d) => path.join(d, "opencode.db"));
}

export function capabilitiesPath(dir) {
  return path.join(dir, CAPABILITIES_FILE);
}

// ------------------------------------------------------------------ catalog (opencode.db)

/**
 * Reads the models.dev catalog that OpenCode stores in `opencode.db` (kv table, key
 * `models-dev:*:catalog`, JSON value with `base` = gzip+base64 of an array of providers).
 * Returns `{ providers: [], db: null }` if there is no node:sqlite, no database or it fails.
 */
export async function readOpencodeCatalog({ dbPaths } = {}) {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {
    return { providers: [], db: null };
  }
  const routes = dbPaths || opencodeDbCandidates();
  for (const dbPath of routes) {
    if (!dbPath || !fs.existsSync(dbPath)) continue;
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const row = db
        .prepare("select key, value from kv where key like 'models-dev:%:catalog' order by key desc limit 1")
        .get();
      if (!row?.value) continue;
      const wrapper = JSON.parse(row.value);
      if (typeof wrapper?.base !== "string" || !wrapper.base) continue;
      const json = JSON.parse(zlib.gunzipSync(Buffer.from(wrapper.base, "base64")).toString("utf8"));
      if (!Array.isArray(json)) continue;
      return { providers: json, db: dbPath };
    } catch {
      // locked database, different schema or unreadable catalog: try the next one
    } finally {
      try {
        db?.close();
      } catch {}
    }
  }
  return { providers: [], db: null };
}

function catalogEntries(providers, { targetProviders } = {}) {
  const output = {};
  for (const p of providers || []) {
    const pid = String(p?.info?.id ?? p?.id ?? "").trim();
    if (!pid) continue;
    if (targetProviders && !targetProviders.has(pid)) continue;
    const models = Array.isArray(p.models) ? p.models : Object.values(p.models || {});
    for (const m of models) {
      if (!m || typeof m !== "object") continue;
      const mid = String(m.modelID ?? m.id ?? "").trim();
      if (!mid) continue;
      const cap = m.capabilities || {};
      const input = Array.isArray(cap.input) ? cap.input.map((x) => String(x).toLowerCase()) : [];
      const variants = Array.isArray(m.variants) ? m.variants : [];
      const efforts = [];
      for (const v of variants) {
        const rawEntry = v?.settings?.reasoningEffort ?? v?.settings?.reasoning_effort ?? v?.id;
        if (typeof rawEntry !== "string" || !rawEntry.trim()) continue;
        const e = rawEntry.trim().toLowerCase();
        const norm = e === "none" ? "off" : e;
        if (!efforts.includes(norm)) efforts.push(norm);
      }
      const cost = Array.isArray(m.cost) ? m.cost[0] : m.cost;
      const pricing =
        cost && typeof cost === "object"
          ? {
              currency: typeof cost.currency === "string" ? cost.currency : "USD",
              inputPerM: numOrNull(cost.input),
              cachedInputPerM: numOrNull(cost.cache?.read),
              outputPerM: numOrNull(cost.output),
            }
          : undefined;

      const entry = {
        provider: pid,
        model: mid,
        name: typeof m.name === "string" && m.name ? m.name : mid,
        abliterated: /abliterated/i.test(mid),
        source: "catalog",
        inferred: true,
      };
      if (input.length) entry.vision = input.includes("image") || input.includes("vision");
      if (variants.length || cap.reasoning === true) entry.reasoning = true;
      else if (m.capabilities) entry.reasoning = false;
      if (typeof cap.tools === "boolean") entry.tools = cap.tools;
      if (efforts.length) entry.efforts = efforts;
      const ctx = numOrNull(m.limit?.context);
      if (ctx !== null) entry.contextWindow = ctx;
      const out = numOrNull(m.limit?.output);
      if (out !== null) entry.maxTokens = out;
      if (pricing) entry.pricing = pricing;
      output[`${pid}/${mid}`] = entry;
    }
  }
  return output;
}

// ------------------------------------------------------------------ T3 manifest

export function readT3Manifest(t3Dir = resolveT3Dir()) {
  return readJsonTolerant(path.join(t3Dir, "model-manifest.json"));
}

function manifestEntries(manifest) {
  const output = {};
  const provs = manifest?.manifest?.providers ?? manifest?.providers ?? {};
  if (!provs || typeof provs !== "object") return output;
  for (const [pid, prov] of Object.entries(provs)) {
    if (!prov || typeof prov !== "object") continue;
    const profiles = prov.profiles && typeof prov.profiles === "object" ? prov.profiles : {};
    const models = Array.isArray(prov.models) ? prov.models : [];
    for (const m of models) {
      if (!m || typeof m !== "object") continue;
      if (m.status && String(m.status).toLowerCase() !== "current") continue;
      const slug = String(m.slug ?? "").trim();
      if (!slug) continue;
      const aliases = Array.isArray(m.aliases) ? m.aliases.map(String).filter(Boolean) : [];
      const prof =
        (m.profile && profiles[m.profile]) ||
        profiles[slug] ||
        (aliases[0] && profiles[aliases[0]]) ||
        {};
      const caps = prof.capabilities || m.capabilities || {};
      const descriptors = Array.isArray(caps.optionDescriptors) ? caps.optionDescriptors : [];
      const efforts = [];
      let reasoning;
      for (const d of descriptors) {
        if (!d || typeof d !== "object") continue;
        if (d.id === "effort" && Array.isArray(d.options)) {
          for (const o of d.options) {
            const id = String(o?.id ?? o ?? "").trim().toLowerCase();
            if (id && !efforts.includes(id)) efforts.push(id);
          }
          if (efforts.length) reasoning = true;
        }
        if (d.id === "thinking") reasoning = true;
      }
      const adapter = prof.adapter || m.adapter || {};
      const cc = adapter.claudeCode || adapter.codex || {};
      const fixedCtx = numOrNull(cc.fixedContextWindowTokens);
      const entry = {
        provider: pid,
        model: slug,
        name: typeof m.name === "string" && m.name ? m.name : slug,
        abliterated: /abliterated/i.test(slug),
        source: "manifest",
        inferred: false,
      };
      if (aliases.length) entry.aliases = aliases;
      if (efforts.length) entry.efforts = efforts;
      if (reasoning !== undefined) entry.reasoning = reasoning;
      if (fixedCtx !== null) entry.contextWindow = fixedCtx;
      if (m.capabilities && typeof m.capabilities === "object") {
        if (Array.isArray(m.capabilities.input)) {
          entry.vision = m.capabilities.input.map((x) => String(x).toLowerCase()).includes("image");
        }
        if (typeof m.capabilities.tools === "boolean") entry.tools = m.capabilities.tools;
      }
      output[`${pid}/${slug}`] = entry;
    }
  }
  return output;
}

// ------------------------------------------------------------------ fallback and API

function fallbackEntries(list = FALLBACK_MODELS) {
  const output = {};
  for (const m of list || []) {
    if (!m || typeof m.id !== "string" || !m.id.trim()) continue;
    const id = m.id.trim();
    const efforts = Array.isArray(m.efforts) ? m.efforts.map((e) => String(e).toLowerCase()) : [];
    output[`refuseless/${id}`] = {
      provider: "refuseless",
      model: id,
      name: id,
      vision: Boolean(m.vision),
      reasoning: efforts.length > 0,
      tools: true,
      efforts,
      contextWindow: m.contextWindow ?? null,
      maxTokens: m.maxTokens ?? null,
      pricing: null,
      reasoningDefault: null,
      abliterated: /abliterated/i.test(id),
      source: "fallback",
      inferred: false,
    };
  }
  return output;
}

function apiEntries(apiModels = []) {
  const output = {};
  for (const m of apiModels || []) {
    if (!m || typeof m.id !== "string" || !m.id.trim()) continue;
    const id = m.id.trim();
    const efforts = Array.isArray(m.efforts) ? m.efforts.map((e) => String(e).toLowerCase()) : [];
    const def = typeof m.reasoning_default === "string" ? m.reasoning_default : null;
    output[`refuseless/${id}`] = {
      provider: "refuseless",
      model: id,
      name: id,
      vision: Boolean(m.vision),
      reasoning: efforts.length > 0 || Boolean(def && !["off", "none"].includes(def.toLowerCase())),
      tools: true,
      efforts,
      contextWindow: m.contextWindow ?? null,
      maxTokens: m.maxTokens ?? null,
      pricing: m.pricing && typeof m.pricing === "object" ? { ...m.pricing } : null,
      reasoningDefault: def,
      abliterated: Boolean(m.abliterated) || /abliterated/i.test(id),
      source: "api",
      inferred: false,
    };
  }
  return output;
}

// ------------------------------------------------------------------ merge

/**
 * Merges the layers with priority `api > catalog > manifest > fallback`. Each field
 * defined by a higher layer overrides the lower one; `source` is the highest-priority layer
 * that contributed the entry and `inferred` is true when the catalog resolves it.
 */
export function mergeCapabilities({ apiModels = [], catalog = {}, manifest = {}, fallback = FALLBACK_MODELS } = {}) {
  const layers = [
    fallbackEntries(fallback),
    manifest && typeof manifest === "object" ? manifest : {},
    catalog && typeof catalog === "object" ? catalog : {},
    apiEntries(apiModels),
  ];
  const keys = new Set();
  for (const layer of layers) for (const k of Object.keys(layer)) keys.add(k);

  const layerNames = ["fallback", "manifest", "catalog", "api"];
  const models = {};
  for (const key of [...keys].sort()) {
    const accumulated = {};
    const sources = [];
    let source = "fallback";
    for (let i = 0; i < layers.length; i++) {
      const e = layers[i][key];
      if (!e) continue;
      sources.push(layerNames[i]);
      source = layerNames[i];
      for (const [k, v] of Object.entries(e)) {
        if (k === "source" || k === "inferred") continue;
        if (v !== undefined) accumulated[k] = v;
      }
    }
    models[key] = {
      id: key,
      ...accumulated,
      source,
      inferred: source === "catalog",
      sources,
    };
  }
  return models;
}

function countSources(layers) {
  const output = {};
  for (const [sourceName, map] of Object.entries(layers)) {
    output[sourceName] = Object.keys(map || {}).length;
  }
  return output;
}

/**
 * Builds the full document without touching disk. If `apiModels` is null, it keeps the
 * entries marked `source: "api"` from an existing valid capabilities.json (so as not to
 * degrade the map when rebuilding offline).
 */
export async function buildCapabilities({
  dir,
  opencodeDir,
  t3Dir = resolveT3Dir(),
  apiModels = null,
  dbPaths,
  fallback = FALLBACK_MODELS,
  now: now = new Date(),
} = {}) {
  const catalog = await readOpencodeCatalog({ dbPaths });
  const manifestRaw = readT3Manifest(t3Dir);
  const t3Providers = Object.keys(manifestRaw?.manifest?.providers ?? manifestRaw?.providers ?? {});
  const target = new Set(["refuseless", ...t3Providers]);
  const catalogMap = catalogEntries(catalog.providers, { targetProviders: target });
  const manifestMap = manifestEntries(manifestRaw);

  let api = apiModels;
  if (api === null && dir) {
    const previous = loadCapabilities(dir);
    if (previous.exists && !previous.corrupt && previous.doc?.models) {
      // The preserved entries already come merged (id = "provider/model"); they are turned back into the
      // raw format that apiEntries expects (id without provider, reasoning_default, ...) so that
      // the `refuseless/` prefix is not duplicated when rebuilding offline.
      api = Object.values(previous.doc.models)
        .filter((m) => m?.source === "api")
        .map((m) => ({
          id: m.model || String(m.id ?? "").replace(/^refuseless\//, ""),
          vision: m.vision,
          contextWindow: m.contextWindow,
          maxTokens: m.maxTokens,
          efforts: m.efforts,
          reasoning_default: m.reasoningDefault ?? null,
          abliterated: m.abliterated,
          pricing: m.pricing ?? null,
        }));
    }
  }

  const models = mergeCapabilities({
    apiModels: Array.isArray(api) ? api : [],
    catalog: catalogMap,
    manifest: manifestMap,
    fallback,
  });

  return {
    version: CAPABILITIES_VERSION,
    updatedAt: (now instanceof Date ? now : new Date(now)).toISOString(),
    sources: {
      ...countSources({
        api: apiEntries(Array.isArray(api) ? api : []),
        catalog: catalogMap,
        manifest: manifestMap,
        fallback: fallbackEntries(fallback),
      }),
      catalogDb: catalog.db ?? null,
      manifestFile: manifestRaw ? path.join(t3Dir, "model-manifest.json") : null,
    },
    models,
  };
}

// ------------------------------------------------------------------ reading / writing

/** Capability `source` value in English: older files wrote `manifiesto` / `catalogo`. */
export function normalizeCapabilitySource(value) {
  const v = String(value ?? "");
  return v === "manifiesto" ? "manifest" : v === "catalogo" ? "catalog" : v;
}

/**
 * Compatibility with old capabilities.json files: `modelos`/`fuentes`/`inferido`/`manifiesto`
 * become `models`/`sources`/`inferred`/`manifest` (plus the shared legacy key table), and the
 * `source` values `manifiesto`/`catalogo` become `manifest`/`catalog`. Doesn't overwrite the new keys
 * if already present.
 */
export function normalizeCapabilitiesDoc(doc) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return doc;
  const out = migrateLegacyKeys(doc);
  out.updatedAt = out.updatedAt ?? out["actualizado"];
  delete out["actualizado"];
  out.models = out.models ?? out["modelos"];
  out.sources = out.sources ?? out["fuentes"];
  delete out["modelos"];
  delete out["fuentes"];
  if (out.models && typeof out.models === "object" && !Array.isArray(out.models)) {
    const entries = {};
    for (const [id, m] of Object.entries(out.models)) {
      if (!m || typeof m !== "object" || Array.isArray(m)) {
        entries[id] = m;
        continue;
      }
      const e = { ...m };
      if (e.inferred === undefined && e["inferido"] !== undefined) e.inferred = e["inferido"];
      delete e["inferido"];
      if (e.source === undefined && e["fuente"] !== undefined) e.source = e["fuente"];
      delete e["fuente"];
      if (e.source !== undefined) e.source = normalizeCapabilitySource(e.source);
      if (Array.isArray(e.sources)) e.sources = e.sources.map(normalizeCapabilitySource);
      entries[id] = e;
    }
    out.models = entries;
  }
  if (out.sources && typeof out.sources === "object" && !Array.isArray(out.sources)) {
    const s = { ...out.sources };
    s.manifest = s.manifest ?? s["manifiesto"];
    delete s["manifiesto"];
    s.catalogDb = s.catalogDb ?? s["catalogoDb"];
    delete s["catalogoDb"];
    s.manifestFile = s.manifestFile ?? s["manifiestoArchivo"];
    delete s["manifiestoArchivo"];
    out.sources = s;
  }
  return out;
}

/** Reads capabilities.json without throwing: `{ exists, file, doc, corrupt, error }`. */
export function loadCapabilities(dir) {
  const file = capabilitiesPath(dir);
  if (!fs.existsSync(file)) return { exists: false, file, doc: null, corrupt: false, error: null };
  let rawText;
  try {
    rawText = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  } catch (err) {
    return { exists: true, file, doc: null, corrupt: false, error: L(`cannot be read: ${err.message}`, `no se puede leer: ${err.message}`) };
  }
  if (!rawText.trim()) {
    return { exists: true, file, doc: null, corrupt: true, error: L(`${file} is empty`, `${file} está vacío`) };
  }
  try {
    const doc = JSON.parse(rawText);
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      return { exists: true, file, doc: null, corrupt: true, error: L(`${file} does not contain a JSON object`, `${file} no contiene un objeto JSON`) };
    }
    return { exists: true, file, doc: normalizeCapabilitiesDoc(doc), corrupt: false, error: null };
  } catch (err) {
    return {
      exists: true,
      file,
      doc: null,
      corrupt: true,
      error: L(`${file} is not valid JSON (${err.message})`, `${file} no es JSON válido (${err.message})`),
    };
  }
}

/**
 * Saves capabilities.json: `.bak-<timestamp>` backup, atomic write, and a corrupt JSON
 * is never overwritten. Returns `{ ok, changed, file, backup?, corrupt?, error? }`.
 */
export function saveCapabilities(dir, doc, { dryRun = false, log = () => {} } = {}) {
  const file = capabilitiesPath(dir);
  const content = JSON.stringify(doc, null, 2) + "\n";

  let backup = null;
  if (fs.existsSync(file)) {
    let rawText;
    try {
      rawText = fs.readFileSync(file, "utf8");
    } catch (err) {
      return { ok: false, changed: false, file, error: L(`cannot read ${file}: ${err.message}`, `no se puede leer ${file}: ${err.message}`) };
    }
    let previous;
    try {
      previous = JSON.parse(rawText.replace(/^\uFEFF/, ""));
      if (!previous || typeof previous !== "object" || Array.isArray(previous)) throw new Error(L("not a JSON object", "no es un objeto JSON"));
    } catch (err) {
      const error = L(`${file} is not valid JSON (${err.message}); it is not overwritten`, `${file} no es JSON válido (${err.message}); no se pisa`);
      log(error);
      return { ok: false, changed: false, corrupt: true, file, error };
    }
    if (normLF(rawText) === normLF(content)) {
      log(L(`no changes ${file}`, `sin cambios ${file}`));
      return { ok: true, changed: false, file };
    }
    if (dryRun) {
      log(L(`[dry-run] would write ${file}`, `[dry-run] escribiría ${file}`));
      return { ok: true, changed: true, dryRun: true, file };
    }
    // If only the `updatedAt` stamp changes, no .bak-* copy is needed (reinstalling/refreshing
    // without real changes must not fill the backups folder).
    if (withoutStamp(previous) !== withoutStamp(doc)) {
      let dest = `${file}.bak-${stamp()}`;
      for (let i = 1; fs.existsSync(dest); i++) dest = `${file}.bak-${stamp()}-${i}`;
      fs.copyFileSync(file, dest);
      backup = dest;
    }
  } else if (dryRun) {
    log(L(`[dry-run] would write ${file}`, `[dry-run] escribiría ${file}`));
    return { ok: true, changed: true, dryRun: true, file };
  }

  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${CAPABILITIES_FILE}.tmp-${process.pid}-${Date.now()}`);
  fs.writeFileSync(tmp, content, "utf8");
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    return { ok: false, changed: false, file, error: L(`could not write ${file}: ${err.message}`, `no se pudo escribir ${file}: ${err.message}`) };
  }
  log(L(`written ${file}`, `escrito ${file}`));
  return { ok: true, changed: true, file, backup };
}

/**
 * Builds and saves capabilities.json. With `onlyIfMissing: true` it does nothing if a valid one
 * already exists (offline-first first run); if it is corrupt it returns an error and does NOT overwrite it.
 */
export async function updateCapabilities({
  dir,
  opencodeDir,
  t3Dir = resolveT3Dir(),
  apiModels = null,
  dbPaths,
  fallback = FALLBACK_MODELS,
  onlyIfMissing: onlyIfMissing = false,
  dryRun = false,
  log = () => {},
} = {}) {
  if (!dir) return { ok: false, error: L("the configuration folder is missing", "falta la carpeta de configuración") };
  if (onlyIfMissing) {
    const status = loadCapabilities(dir);
    if (status.exists) {
      if (status.corrupt) {
        log(status.error);
        return { ok: false, changed: false, corrupt: true, file: status.file, error: status.error };
      }
      return { ok: true, changed: false, skipped: true, file: status.file };
    }
  }
  const doc = await buildCapabilities({ dir, opencodeDir, t3Dir, apiModels, dbPaths, fallback });
  return saveCapabilities(dir, doc, { dryRun, log });
}
