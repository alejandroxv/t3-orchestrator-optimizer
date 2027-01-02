// lib/refuseless-models.mjs
//
// Core shared by install.mjs and refresh-models.mjs.
//
// Pulls Refuseless's REAL models from its API (/v1/models) and applies them to:
//   - OpenCode  -> <dir>/opencode.json or <dir>/opencode.jsonc (provider.refuseless.models)
//   - Pi        -> <dir>/models.json    (providers.refuseless.models)
//
// The API key is not written to the OpenCode config (it stays as {env:REFUSELESS_API_KEY}):
// it is resolved on the fly, in this order:
//   1. the --api-key argument
//   2. the REFUSELESS_API_KEY environment variable
//   3. credential that T3 Code / OpenCode already have stored (opencode.db, credential table)
//   4. OpenCode's auth.json
//   5. literal apiKey from Pi's models.json (if it isn't an $ENV reference)
// `persistApiKey` (used by install.mjs with --api-key/--set-key) leaves the key in auth.json and in
// Pi's models.json, and the installer also exports it as a user variable.
//
// The models this module manages are recorded in <dir>/.refuseless-models.json so
// they can be removed when Refuseless stops serving them, without touching the ones you added by hand.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { updateCapabilities } from "./capabilities.mjs";
import { computeDynamicPairs, L } from "./delegations-core.mjs";

export const REFUSELESS_BASE_URL = "https://api.refuseless.com/v1";
export const STATE_FILE = ".refuseless-models.json";
export const PROVIDER_ID = "refuseless";

// Keys of `provider.refuseless.models` that earlier versions created with a name that
// is not the model's real id. They are renamed to the true id on refresh (see applyOpencodeModels).
export const LEGACY_KEY_ALIASES = {
  "deepseek-v4.1-flash-1017-abliterated": "deepseek-v4.1-flash-abliterated",
};

// ------------------------------------------------------------------ utilidades

export function defaultOpencodeDir() {
  // OPENCODE_CONFIG_DIR wins (used by OpenCode for portable configs); otherwise XDG.
  if (process.env.OPENCODE_CONFIG_DIR) return path.resolve(process.env.OPENCODE_CONFIG_DIR);
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "opencode");
}

export function defaultPiDir() {
  return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

export function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  if (!raw.trim()) return fallback;
  return JSON.parse(raw);
}

// ------------------------------------------------------------------ JSONC (opencode.jsonc)

/**
 * Strips comments (`//` and `/* *\/`) and trailing commas from a JSONC, respecting strings.
 * It is not a complete parser: it is just enough to read `opencode.jsonc`, which is JSON with comments
 * and dangling commas. What is left must be valid JSON.
 */
export function stripJsonc(text) {
  const src = String(text ?? "").replace(/^\uFEFF/, "");
  let outside = "";
  let i = 0;
  let inString = false;
  while (i < src.length) {
    const c = src[i];
    if (inString) {
      outside += c;
      if (c === "\\") {
        outside += src[i + 1] ?? "";
        i += 2;
        continue;
      }
      if (c === '"') inString = false;
      i++;
      continue;
    }
    if (c === '"') {
      inString = true;
      outside += c;
      i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    outside += c;
    i++;
  }
  // Commas before } or ] (with spaces or line breaks in between).
  return outside.replace(/,(\s*[}\]])/g, "$1");
}

/** Parses JSONC. Throws with the same message as JSON.parse if there is no way. */
export function parseJsonc(text) {
  return JSON.parse(stripJsonc(text));
}

/**
 * OpenCode configuration file of a folder: `opencode.json` if it exists; otherwise
 * `opencode.jsonc` (OpenCode accepts both); if there is neither, `opencode.json`.
 */
export function opencodeConfigPath(dir) {
  const json = path.join(dir, "opencode.json");
  const jsonc = path.join(dir, "opencode.jsonc");
  if (fs.existsSync(json)) return json;
  if (fs.existsSync(jsonc)) return jsonc;
  return json;
}

/** Is that folder's config JSONC? (to rewrite it with a header comment). */
export function isJsonc(file) {
  return path.extname(file).toLowerCase() === ".jsonc";
}

/**
 * Reads the OpenCode config accepting JSON and JSONC.
 * @returns {{archivo:string, jsonc:boolean, datos:object, existe:boolean}}
 */
export function readOpencodeConfig(dir) {
  const file = opencodeConfigPath(dir);
  const jsonc = isJsonc(file);
  if (!fs.existsSync(file)) {
    return { file, jsonc, data: { $schema: "https://opencode.ai/config.json" }, exists: false };
  }
  const rawText = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  const data = jsonc ? parseJsonc(rawText) : JSON.parse(rawText);
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(L(`${file} does not contain a JSON object`, `${file} no contiene un objeto JSON`));
  }
  return { file, jsonc, data: data, exists: true };
}

/**
 * Writes the OpenCode config to the SAME file it was read from. If it is `.jsonc`, it is
 * rewritten as valid JSON with a warning header: since that loses the comments,
 * a `.bak-<timestamp>` copy of the original is left first. Returns whether it changed.
 */
export function saveOpencodeConfig(dir, data, { dryRun = false, log = () => {}, backup } = {}) {
  const file = opencodeConfigPath(dir);
  const jsonc = isJsonc(file);
  const content = jsonc
    ? `// opencode.jsonc rewritten by t3-orchestrator-optimizer (valid JSON; the original comments are in the .bak-* copy)\n${JSON.stringify(data, null, 2)}\n`
    : JSON.stringify(data, null, 2) + "\n";
  const changes =
    !fs.existsSync(file) || normLF(fs.readFileSync(file, "utf8")) !== normLF(content);
  if (changes && fs.existsSync(file) && !dryRun) {
    if (typeof backup === "function") {
      backup(file); // the installer deduplicates and honors --dry-run
    } else if (jsonc) {
      // Rewriting a .jsonc loses comments: the original is always saved.
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const copy = `${file}.bak-${stamp}`;
      if (!fs.existsSync(copy)) {
        fs.copyFileSync(file, copy);
        log(`backup ${copy}`);
      }
    }
  }
  return writeTextIfChanged(file, content, { dryRun, log });
}

const normLF = (t) => t.replace(/\r\n/g, "\n");

export function writeTextIfChanged(file, content, { dryRun = false, log = () => {} } = {}) {
  if (fs.existsSync(file) && normLF(fs.readFileSync(file, "utf8")) === normLF(content)) {
    log(L(`no changes ${file}`, `sin cambios ${file}`));
    return false;
  }
  if (dryRun) {
    log(L(`[dry-run] would write ${file}`, `[dry-run] escribiría ${file}`));
    return true;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
  log(L(`written ${file}`, `escrito ${file}`));
  return true;
}

export function writeJsonIfChanged(file, data, { dryRun = false, log = () => {} } = {}) {
  return writeTextIfChanged(file, JSON.stringify(data, null, 2) + "\n", { dryRun, log });
}

// ------------------------------------------------------------------ nombres

const BRANDS = {
  deepseek: "DeepSeek",
  minimax: "MiniMax",
  mistral: "Mistral",
  llama: "Llama",
  gemma: "Gemma",
  qwen: "Qwen",
  glm: "GLM",
  kimi: "Kimi",
  ergo: "Ergo",
  phi: "Phi",
};

// "qwen4-35b-abliterated" -> "Qwen4 35B Abliterated"
export function prettyName(id) {
  const tokens = String(id).split(/[-_\s]+/).filter(Boolean);
  const out = tokens.map((tok) => {
    const low = tok.toLowerCase();
    const brand = Object.keys(BRANDS).find((b) => low.startsWith(b));
    if (brand) return BRANDS[brand] + tok.slice(brand.length);
    if (/^v\d/i.test(tok)) return "V" + tok.slice(1);
    if (/^\d+[bBmM]$/.test(tok)) return tok.toUpperCase();
    if (/^[a-z]\d+(\.\d+)*$/i.test(tok)) return tok[0].toUpperCase() + tok.slice(1);
    if (/^\d+(\.\d+)*$/.test(tok)) return tok;
    return tok[0].toUpperCase() + tok.slice(1);
  });
  return out.join(" ");
}

// ------------------------------------------------------------------ API key

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

// Reads the Refuseless credential that T3 Code / OpenCode already have stored.
async function keyFromOpencodeDb() {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {
    return null; // Node without node:sqlite: this source is ignored
  }
  for (const dbPath of opencodeDbCandidates()) {
    if (!fs.existsSync(dbPath)) continue;
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const row = db
        .prepare(
          "select value from credential where integration_id = ? and active = 1 order by time_updated desc limit 1",
        )
        .get(PROVIDER_ID);
      if (!row?.value) continue;
      const parsed = JSON.parse(row.value);
      const key = parsed.key || parsed.apiKey || parsed.value;
      if (typeof key === "string" && key.trim()) {
        return { key: key.trim(), source: `opencode.db (${dbPath})` };
      }
    } catch {
      // locked database or different schema: try the next one
    } finally {
      try {
        db?.close();
      } catch {}
    }
  }
  return null;
}

function keyFromAuthJson(opencodeDir) {
  const files = [
    path.join(opencodeDir, "auth.json"),
    ...opencodeDataDirs().map((d) => path.join(d, "auth.json")),
  ];
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    try {
      const auth = readJson(file, {});
      const entry = auth?.[PROVIDER_ID];
      const key = typeof entry === "string" ? entry : entry?.key || entry?.apiKey;
      if (typeof key === "string" && key.trim()) return { key: key.trim(), source: `auth.json (${file})` };
    } catch {}
  }
  return null;
}

function keyFromPiModels(piDir) {
  const file = path.join(piDir, "models.json");
  if (!fs.existsSync(file)) return null;
  try {
    const cfg = readJson(file, {});
    const raw = cfg?.providers?.[PROVIDER_ID]?.apiKey;
    if (typeof raw === "string" && raw.trim() && !raw.trim().startsWith("$")) {
      return { key: raw.trim(), source: `models.json (${file})` };
    }
  } catch {}
  return null;
}

export async function resolveApiKey({ apiKey, opencodeDir, piDir } = {}) {
  if (typeof apiKey === "string" && apiKey.trim()) return { key: apiKey.trim(), source: "argumento --api-key" };

  const env = process.env.REFUSELESS_API_KEY;
  if (env && env.trim()) return { key: env.trim(), source: "variable REFUSELESS_API_KEY" };

  const fromDb = await keyFromOpencodeDb();
  if (fromDb) return fromDb;

  const fromAuth = keyFromAuthJson(opencodeDir || defaultOpencodeDir());
  if (fromAuth) return fromAuth;

  return keyFromPiModels(piDir || defaultPiDir());
}

/**
 * Saves the key where the runtime and this module read it (no environment variables):
 *   - OpenCode: `<dir>/auth.json` -> `{ refuseless: { type: "api", key } }` (OpenCode's
 *     credentials format; also read by `keyFromAuthJson`). `opencode.json` stays with
 *     `{env:REFUSELESS_API_KEY}`: if the variable is also persisted, everything lines up.
 *   - Pi: `<dir>/models.json` -> literal `providers.refuseless.apiKey` (Pi accepts literal
 *     keys; `applyPiModels` respects the value that is already there).
 *
 * Touches nothing else and makes a .bak-* copy of the files that change.
 * @returns {{ok:boolean, archivos:string[], error?:string}}
 */
export function persistApiKey({
  key,
  opencodeDir,
  piDir,
  targets = { opencode: true, pi: true },
  dryRun = false,
  log = () => {},
} = {}) {
  if (typeof key !== "string" || !key.trim()) return { ok: false, files: [], error: L("empty key", "clave vacía") };
  const apiKeyValue = key.trim();
  const changedFiles = [];
  try {
    if (targets.opencode) {
      const authPath = path.join(opencodeDir || defaultOpencodeDir(), "auth.json");
      let auth = {};
      if (fs.existsSync(authPath)) {
        const rawText = fs.readFileSync(authPath, "utf8").replace(/^\uFEFF/, "");
        if (rawText.trim()) auth = JSON.parse(rawText);
        if (!auth || typeof auth !== "object" || Array.isArray(auth)) {
          throw new Error(L(`${authPath} is not a JSON object`, `${authPath} no es un objeto JSON`));
        }
      }
      const previous = auth[PROVIDER_ID];
      const entryObj =
        previous && typeof previous === "object" && !Array.isArray(previous)
          ? { ...previous, type: previous.type || "api", key: apiKeyValue }
          : { type: "api", key: apiKeyValue };
      auth[PROVIDER_ID] = entryObj;
      writeJsonIfChanged(authPath, auth, { dryRun, log });
      changedFiles.push(authPath);
    }
    if (targets.pi) {
      const modelsPath = path.join(piDir || defaultPiDir(), "models.json");
      const cfg = readJson(modelsPath, { $schema: "https://pi.dev/schemas/models.schema.json", providers: {} });
      cfg.$schema ||= "https://pi.dev/schemas/models.schema.json";
      cfg.providers ||= {};
      cfg.providers[PROVIDER_ID] ||= {};
      cfg.providers[PROVIDER_ID].apiKey = apiKeyValue;
      writeJsonIfChanged(modelsPath, cfg, { dryRun, log });
      changedFiles.push(modelsPath);
    }
    return { ok: true, files: changedFiles };
  } catch (err) {
    return { ok: false, files: changedFiles, error: err.message };
  }
}

/**
 * Checks the key against the API (`GET /models`). Without network it can't be verified: returns
 * `{ ok: false, red: true }` so the installer warns and carries on, instead of aborting.
 */
export async function verifyApiKey({ apiKey, baseUrl = REFUSELESS_BASE_URL, timeoutMs = 15000 } = {}) {
  try {
    const models = await fetchModels({ apiKey, baseUrl, timeoutMs, attempts: 2 });
    return { ok: true, models: models.length };
  } catch (err) {
    return { ok: false, rejected: Boolean(err?.rejected), error: err.message, red: !err?.rejected };
  }
}

// ------------------------------------------------------------------ API

export async function fetchModels({ apiKey, baseUrl = REFUSELESS_BASE_URL, timeoutMs = 20000, attempts = 3 } = {}) {
  const url = `${baseUrl.replace(/\/+$/, "")}/models`;
  const headers = { Accept: "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const total = Math.max(1, Number(attempts) || 1);
  let lastErr;
  for (let attempt = 1; attempt <= total; attempt++) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
      if (res.status === 401 || res.status === 403) {
        const err = new Error(
          L(
            `Refuseless rejected the credential (HTTP ${res.status}). Check the key.`,
            `Refuseless rechazó la credencial (HTTP ${res.status}). Revisa la clave.`,
          ),
        );
        err.rejected = true;
        throw err;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      const body = await res.json();
      const list = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : [];
      const models = list
        .filter((m) => m && typeof m.id === "string" && m.id.trim())
        .map((m) => ({
          id: m.id.trim(),
          vision: Boolean(m.vision),
          contextWindow: Number(m.context_length) || null,
          maxTokens: Number(m.max_output_tokens) || null,
          efforts: Array.isArray(m.reasoning_efforts) ? m.reasoning_efforts.map((e) => String(e).toLowerCase()) : [],
          // Metadata that used to be discarded: kept for capabilities.json.
          reasoning_default: typeof m.reasoning_default === "string" ? m.reasoning_default : null,
          abliterated: Boolean(m.abliterated),
          pricing: m.pricing && typeof m.pricing === "object" ? { ...m.pricing } : null,
        }));
      if (!models.length) throw new Error(L("the API returned an empty model list", "la API devolvió una lista de modelos vacía"));
      return models;
    } catch (err) {
      lastErr = err;
      // A rejected credential isn't fixed by retrying.
      if (err?.rejected) break;
      if (attempt < total) await sleep(700 * attempt);
    }
  }
  throw lastErr;
}

// ------------------------------------------------------------------ mapeos

const DEFAULT_CONTEXT = 1048576;
const DEFAULT_OUTPUT = 131072;

export function toOpencodeEntry(m, prev = {}) {
  const entry = {
    id: m.id,
    name: prev.name || prettyName(m.id),
    reasoning: m.efforts.length > 0,
    tool_call: true,
    limit: {
      context: m.contextWindow || DEFAULT_CONTEXT,
      output: m.maxTokens || DEFAULT_OUTPUT,
    },
  };
  if (m.vision) entry.attachment = true;
  return { ...prev, ...entry };
}

export function toPiEntry(m, prev = {}) {
  const has = (...names) => {
    for (const n of names) if (m.efforts.includes(n)) return n;
    return null;
  };
  const entry = {
    id: m.id,
    name: prev.name || prettyName(m.id),
    contextWindow: m.contextWindow || DEFAULT_CONTEXT,
    maxTokens: m.maxTokens || DEFAULT_OUTPUT,
    reasoning: m.efforts.length > 0,
    thinkingLevelMap: {
      off: has("off"),
      minimal: has("minimal"),
      low: has("low"),
      medium: has("medium"),
      high: has("high"),
      max: has("max", "xhigh"),
    },
  };
  return { ...prev, ...entry };
}

// ------------------------------------------------------------------ application

function statePath(dir) {
  return path.join(dir, STATE_FILE);
}

function readState(dir) {
  try {
    const s = readJson(statePath(dir), {});
    return {
      keys: Array.isArray(s.keys) ? s.keys : [],
      ids: Array.isArray(s.ids) ? s.ids : [],
      updatedAt: typeof s.updatedAt === "string" ? s.updatedAt : null,
      source: typeof s.source === "string" ? s.source : null,
    };
  } catch {
    return { keys: [], ids: [], updatedAt: null, source: null };
  }
}

function writeState(dir, state, opts) {
  writeJsonIfChanged(statePath(dir), state, opts);
}

// Merges the API's models into opencode.json (or opencode.jsonc) keeping what you have
// puesto a mano.
export function applyOpencodeModels(dir, apiModels, { dryRun = false, log = () => {}, backup } = {}) {
  // Accepts opencode.json and opencode.jsonc (JSONC: comments and trailing commas are stripped).
  const readResult = readOpencodeConfig(dir);
  const config = readResult.data;
  const provider = (config.provider ??= {});
  const ref = (provider[PROVIDER_ID] ??= {});
  const models = (ref.models ??= {});

  const prevState = readState(dir);
  const apiIds = new Set(apiModels.map((m) => m.id));
  const apiById = new Map(apiModels.map((m) => [m.id, m]));

  // Migration of legacy aliases: earlier versions created `provider.models` keys
  // with a name that is NOT the model's id (e.g. `deepseek-v4.1-flash-1017-abliterated`
  // pointing at `deepseek-v4.1-flash-abliterated`). They are renamed to the real id so the name
  // doesn't mislead, WITHOUT losing the entry (if the real id already exists, the alias is dropped).
  const renamedKeys = [];
  for (const [oldKey, newKey] of Object.entries(LEGACY_KEY_ALIASES)) {
    const entryObj = models[oldKey];
    if (!entryObj || String(entryObj.id ?? "") !== newKey) continue;
    if (!models[newKey]) {
      models[newKey] = { ...entryObj, id: newKey, name: prettyName(newKey) };
      renamedKeys.push({ from: oldKey, a: newKey });
    } else {
      renamedKeys.push({ from: oldKey, a: newKey, merged: true });
    }
    delete models[oldKey];
  }

  // Removes only the models we added and whose id the API no longer serves.
  // Your own aliases that point at a live id are kept.
  const removed = [];
  for (const key of prevState.keys) {
    const entry = models[key];
    if (entry && !apiById.has(entry.id)) {
      delete models[key];
      removed.push(key);
    }
  }

  const managedKeys = [];
  const seenIds = new Set();

  for (const m of apiModels) {
    // If one of your entries already points at this id (alias), that one is updated and not duplicated.
    const existingKey = Object.keys(models).find((k) => models[k]?.id === m.id);
    if (existingKey) {
      models[existingKey] = toOpencodeEntry(m, models[existingKey]);
      managedKeys.push(existingKey);
      seenIds.add(m.id);
      continue;
    }
    const prev = models[m.id] ?? {};
    models[m.id] = toOpencodeEntry(m, prev);
    managedKeys.push(m.id);
    seenIds.add(m.id);
  }

  // Legacy aliases pointing at ids that no longer exist: respected, left untouched.
  ref.npm ||= "@ai-sdk/openai-compatible";
  ref.name ||= "Refuseless";
  ref.options ||= {};
  ref.options.baseURL ||= REFUSELESS_BASE_URL;
  ref.options.apiKey ||= "{env:REFUSELESS_API_KEY}";

  const changed = saveOpencodeConfig(dir, config, { dryRun, log, backup });
  writeState(
    dir,
    {
      updatedAt: new Date().toISOString(),
      source: REFUSELESS_BASE_URL,
      keys: managedKeys,
      ids: [...seenIds],
      removed,
    },
    { dryRun, log },
  );
  return { changed, path: readResult.file, count: apiModels.length, removed };
}

export function applyPiModels(dir, apiModels, { dryRun = false, log = () => {} } = {}) {
  const modelsPath = path.join(dir, "models.json");
  const cfg = readJson(modelsPath, { $schema: "https://pi.dev/schemas/models.schema.json", providers: {} });
  cfg.$schema ||= "https://pi.dev/schemas/models.schema.json";
  cfg.providers ||= {};
  const ref = (cfg.providers[PROVIDER_ID] ??= {});
  const existing = Array.isArray(ref.models) ? ref.models : [];

  const prevState = readState(dir);
  const apiIds = new Set(apiModels.map((m) => m.id));

  const byId = new Map();
  for (const m of existing) if (m && typeof m.id === "string") byId.set(m.id, m);

  const removed = [];
  for (const id of prevState.ids) {
    if (!apiIds.has(id) && byId.has(id)) {
      byId.delete(id);
      removed.push(id);
    }
  }
  for (const m of apiModels) {
    byId.set(m.id, toPiEntry(m, byId.get(m.id) ?? {}));
  }

  ref.baseUrl ||= REFUSELESS_BASE_URL;
  ref.api ||= "openai-completions";
  ref.apiKey ||= "$REFUSELESS_API_KEY";
  // Stable order: the API's first, then yours.
  const ordered = [
    ...apiModels.map((m) => byId.get(m.id)).filter(Boolean),
    ...[...byId.values()].filter((m) => !apiIds.has(m.id)),
  ];
  ref.models = ordered;

  const changed = writeJsonIfChanged(modelsPath, cfg, { dryRun, log });
  writeState(
    dir,
    {
      updatedAt: new Date().toISOString(),
      source: REFUSELESS_BASE_URL,
      keys: apiModels.map((m) => m.id),
      ids: apiModels.map((m) => m.id),
      removed,
    },
    { dryRun, log },
  );
  return { changed, path: modelsPath, count: apiModels.length, removed };
}

// ------------------------------------------------------------------ automatic pairs
//
// Every time the models are refreshed, the abliterated -> normal twin pairs are recomputed
// for ALL detected models (including ones that show up in the future). They are written to
// the settings' `defaultPairs` (the plugin uses them if there are no `pairs`), without touching the user's
// explicit pairs or the existing agents.

const SETTINGS_FILE = "abliterated-optimizer.json";
/** Model of executor.md. */
const EXECUTOR_MODEL = "deepseek-v4.1-flash-fast";

/** Path of the plugin settings in a folder. */
export function optimizerSettingsPath(dir) {
  return path.join(dir, SETTINGS_FILE);
}

/** Automatically computed pairs (not mixed with the user's settings). */
export const AUTO_PAIRS_FILE = "pairs-auto.json";

export function autoPairsPath(dir) {
  return path.join(dir, AUTO_PAIRS_FILE);
}

/** `agents/*.md` agents of a folder with their frontmatter `model:`. */
function agentsWithModel(dir) {
  const output = {};
  for (const sub of ["agents", "agent"]) {
    let fileNames = [];
    try {
      fileNames = fs.readdirSync(path.join(dir, sub)).filter((f) => f.endsWith(".md"));
    } catch {
      continue;
    }
    for (const f of fileNames) {
      const fileName = f.replace(/\.md$/i, "");
      if (output[fileName]) continue;
      try {
        const src = fs.readFileSync(path.join(dir, sub, f), "utf8");
        const m = src.match(/^model:\s*(\S+)\s*$/m);
        if (m) output[fileName] = m[1];
      } catch {}
    }
  }
  return output;
}

/**
 * The text of an executor subagent with a model that exists: if its `refuseless/…` model is not in
 * `ids` (Refuseless removed it), the general executor's or, failing that, the first normal one.
 */
export function executorForModels(src, ids) {
  const model = src.match(/^model:[ \t]*refuseless\/(\S+)[ \t]*$/m)?.[1];
  if (!model || !ids.length || ids.includes(model)) return src;
  const next = ids.includes(EXECUTOR_MODEL) ? EXECUTOR_MODEL : ids.find((id) => !/-abliterated/i.test(id));
  if (!next) return src;
  return src
    .replace(/^model:[ \t]*refuseless\/\S+/m, () => `model: refuseless/${next}`)
    .replace(`normal ${prettyName(model)}`, () => `normal ${prettyName(next)}`);
}

/** Applies executorForModels to the installed `executor*.md`. Returns the changed files. */
export function repairExecutors(dir, ids, { dryRun = false, log = () => {}, backup } = {}) {
  const changed = [];
  for (const sub of ["agents", "agent"]) {
    let names = [];
    try {
      names = fs.readdirSync(path.join(dir, sub)).filter((f) => /^executor[^.]*\.md$/i.test(f));
    } catch {
      continue;
    }
    for (const name of names) {
      const file = path.join(dir, sub, name);
      const src = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
      const text = executorForModels(src, ids);
      if (text === src) continue;
      if (!dryRun) backup?.(file);
      writeTextIfChanged(file, text, { dryRun, log });
      changed.push(file);
    }
  }
  return changed;
}

/**
 * Computes and saves `defaultPairs` for all the `*-abliterated` models in opencode.json.
 * Returns `{ ok, pairs, file, changed }`. Doesn't fail if there are no settings or models: it is skipped.
 */
export function recomputePairs(dir, { dryRun = false, log = () => {} } = {}) {
  const cfgPath = opencodeConfigPath(dir);
  if (!fs.existsSync(cfgPath)) return { ok: true, skipped: L("no opencode.json", "sin opencode.json"), pairs: {} };
  let config;
  try {
    config = isJsonc(cfgPath) ? parseJsonc(fs.readFileSync(cfgPath, "utf8")) : readJson(cfgPath, {});
  } catch {
    return { ok: false, error: L(`could not read ${cfgPath}`, `no se pudo leer ${cfgPath}`), pairs: {} };
  }
  const ref = config?.provider?.[PROVIDER_ID] ?? {};
  const models = Object.entries(ref.models ?? {}).map(([apiKeyValue, value]) => ({
    key: apiKeyValue,
    id: String(value?.id ?? apiKeyValue),
  }));
  if (!models.length) return { ok: true, skipped: L("no models", "sin modelos"), pairs: {} };

  const abliterated = models.filter((m) => /-abliterated/i.test(m.id) || /-abliterated/i.test(m.key));
  if (!abliterated.length) return { ok: true, skipped: L("no abliterated models", "sin abliterated"), pairs: {} };

  const available = models.map((m) => m.id);
  const prices = {};
  try {
    const caps = readJson(path.join(dir, "capabilities.json"), readJson(path.join(dir, "capabilities.json"), {}));
    for (const m of Object.values(caps?.models ?? {})) {
      const p = m?.pricing;
      const entryObj = p && typeof p === "object" ? Number(p.inputPerM ?? p.input_per_m ?? p.input) : Number.NaN;
      if (m?.id && Number.isFinite(entryObj)) prices[m.id] = entryObj;
    }
  } catch {}
  const agents = agentsWithModel(dir);

  // Same rule as lib/delegations-core.mjs (pickNormalTwin): exact twin, otherwise the
  // cheapest of the family and, failing that, the cheapest of all the normal ones.
  const pricesLower = {};
  for (const [k, v] of Object.entries(prices)) pricesLower[k.toLowerCase()] = v;
  const pairs = computeDynamicPairs({
    models: abliterated.map((m) => m.id),
    available: available,
    prices: pricesLower,
    agents: agents,
    fixedPairs: {},
  });
  if (!Object.keys(pairs).length) return { ok: true, skipped: L("no normal twin", "sin gemelo normal"), pairs: {} };

  const file = autoPairsPath(dir);
  const current = readJson(file, {});
  const previous = current?.pairs ?? {};
  const combined = { ...previous, ...pairs };
  if (JSON.stringify(combined) === JSON.stringify(previous)) {
    log(L(`pairs up to date in ${file}`, `parejas al día en ${file}`));
    return { ok: true, pairs: combined, file, changed: false };
  }
  const newKey = {
    generated: new Date().toISOString(),
    note:
      "Pairs computed when the models are refreshed (abliterated -> normal twin). They are regenerated " +
      "on their own; the pairs written in abliterated-optimizer.json take precedence over these.",
    pairs: combined,
  };
  if (!dryRun) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(newKey, null, 2) + "\n", "utf8");
  }
  log(
    `${dryRun ? "[dry-run] " : ""}` +
      L(`pairs recomputed in ${file} (${Object.keys(pairs).length})`, `parejas recalculadas en ${file} (${Object.keys(pairs).length})`),
  );
  return { ok: true, pairs: combined, file, changed: true };
}

// ------------------------------------------------------------------ full refresh

/**
 * Resolves the key, downloads the models and applies them to the given destinations.
 * @returns {{ok:boolean, error?:string, keySource?:string, models?:string[], results?:object}}
 */
export async function refreshModels({
  opencodeDir,
  piDir,
  targets = { opencode: true, pi: true },
  apiKey,
  baseUrl = REFUSELESS_BASE_URL,
  t3Dir,
  capabilities: capabilitiesDoc = true,
  dryRun = false,
  log = () => {},
  backup,
} = {}) {
  const ocDir = opencodeDir || defaultOpencodeDir();
  const pDir = piDir || defaultPiDir();

  const resolved = await resolveApiKey({ apiKey, opencodeDir: ocDir, piDir: pDir });
  if (!resolved) {
    return {
      ok: false,
      error: L(
        "no Refuseless credential found (neither --api-key, nor REFUSELESS_API_KEY, nor the one saved in T3 Code/OpenCode)",
        "no encontré ninguna credencial de Refuseless (ni --api-key, ni REFUSELESS_API_KEY, ni la guardada en T3 Code/OpenCode)",
      ),
    };
  }

  let models;
  try {
    models = await fetchModels({ apiKey: resolved.key, baseUrl });
  } catch (err) {
    return { ok: false, error: err.message, keySource: resolved.source };
  }

  const results = {};
  if (targets.opencode) {
    try {
      results.opencode = applyOpencodeModels(ocDir, models, { dryRun, log, backup });
    } catch (err) {
      results.opencode = { error: err.message };
    }
  }
  if (targets.pi) {
    try {
      results.pi = applyPiModels(pDir, models, { dryRun, log });
    } catch (err) {
      results.pi = { error: err.message };
    }
  }

  // capabilities.json: refuseless/* block from the API + offline catalog/manifest/fallback.
  if (capabilitiesDoc) {
    const dirs = [];
    if (targets.opencode) dirs.push(ocDir);
    if (targets.pi) dirs.push(pDir);
    results.capabilities = {};
    for (const dir of dirs) {
      try {
        results.capabilities[dir] = await updateCapabilities({
          dir,
          opencodeDir: ocDir,
          t3Dir,
          apiModels: models,
          dryRun,
          log,
        });
      } catch (err) {
        results.capabilities[dir] = { ok: false, error: err.message };
      }
    }
  }

  // Abliterated -> normal twin pairs: ALWAYS recomputed when the model list changes,
  // so a new (or just announced) model gets a pair without touching code or settings by hand.
  results.pairResults = {};
  for (const [label, dir] of [
    ["opencode", targets.opencode ? ocDir : null],
    ["pi", targets.pi ? pDir : null],
  ]) {
    if (!dir) continue;
    try {
      repairExecutors(dir, models.map((m) => m.id), { dryRun, log, backup });
    } catch (err) {
      log(L(`warning: could not update the executors: ${err.message}`, `aviso: no se pudieron actualizar los ejecutores: ${err.message}`));
    }
    try {
      results.pairResults[label] = recomputePairs(dir, { dryRun, log });
    } catch (err) {
      results.pairResults[label] = { ok: false, error: err.message };
    }
  }

  return { ok: true, keySource: resolved.source, models: models.map((m) => m.id), apiModels: models, results };
}

export function readRefreshState(dir) {
  return readState(dir);
}
