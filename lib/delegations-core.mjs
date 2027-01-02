// lib/delegations-core.mjs
//
// Core shared by:
//   - delegations.mjs        (text CLI)
//   - ui/server.mjs           (web interface and HTTP API)
//
// No dependencies and no process side effects (no process.exit or console.log): every
// operation returns data or throws CoreError. That way the CLI can print exactly the same
// as before and the UI can turn it into JSON.
//
// Files it manages, inside the OpenCode configuration folder:
//   delegations.json          delegation rules (schema version 1)
//   abliterated-optimizer.json   plugin settings (enabled, mark, pairs, askDestination...)
//   destinations.json              destination catalog for the per-conversation selector (version 1)
//   tools-catalog.json         catalog of tools dumped by the plugin (read-only for the UI)
//   opencode.json              read-only (providers and models, for warnings and the catalog)
//   agents/ or agent/          read-only (.md subagents, for the catalog)
//   ~/.t3/userdata/            read-only (T3 Code's settings.json and model-manifest.json)
//
// Guarantees:
//   * Atomic writes (temp file + rename) and a `.bak-<timestamp>` copy before overwriting.
//   * A corrupt JSON is NEVER overwritten: CoreError is thrown and the disk is left untouched.

import fs from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

// ------------------------------------------------------------------ constants

export const SCHEMA_VERSION = 1;
export const DESTINATIONS_VERSION = 1;
// Canonical types (English). The old Spanish ones are accepted as aliases when reading.
export const RULE_TYPES = new Set(["agent", "model", "external"]);
export const CONTEXTS = new Set(["brief", "full"]);
// Legacy Spanish context value, accepted when reading and validating.
export const LEGACY_CONTEXTS = { completo: "full" };

/** Canonical context ("brief" | "full") from its English or legacy Spanish value; other values as they are. */
export function normalizeContext(value) {
  const v = String(value ?? "").trim();
  return LEGACY_CONTEXTS[v.toLowerCase()] ?? v;
}

// Visible labels of the three types (Spanish; TYPE_LABELS_EN holds the English ones). The interface
// shows the one for its language (typeLabel/typeName). The internal ids are `agent`, `model`, `external`.
export const TYPE_LABELS = {
  agent: "Usar un perfil",
  model: "Cambiar solo el modelo",
  external: "Salir a otro proveedor",
};
export const TYPE_LABELS_EN = {
  agent: "Use a profile",
  model: "Change only the model",
  external: "Go to another provider",
};

/** Type labels in the interface language. */
function typeLabels() {
  return uiLanguage() === "es" ? TYPE_LABELS : TYPE_LABELS_EN;
}

// Aliases accepted in `--type` (and wherever the type is typed by hand): canonical English and
// legacy Spanish, so old configurations and scripts don't break.
export const TYPE_ALIASES = {
  perfil: "agent",
  "usar-un-perfil": "agent",
  agente: "agent",
  "cambiar-modelo": "model",
  "cambiar-solo-el-modelo": "model",
  modelo: "model",
  proveedor: "external",
  "salir-a-otro-proveedor": "external",
  externo: "external",
};

/** Internal type id from its id (English or Spanish) or from an alias. null if not recognized. */
export function normalizeType(value) {
  const v = String(value ?? "").trim().toLowerCase();
  if (RULE_TYPES.has(v)) return v;
  return TYPE_ALIASES[v] ?? null;
}

/** Visible label of the type (“Use a profile” / “Usar un perfil”). */
export function typeLabel(type) {
  return typeLabels()[type] ?? String(type ?? "");
}

/** Visible name with the id in parentheses: `"Use a profile" (agent)`. */
export function typeName(type) {
  const label = typeLabels()[type];
  return label ? `"${label}" (${type})` : `"${type}"`;
}

// ------------------------------------------------------------------ model aliases

/**
 * Legacy aliases of models that do NOT exist under that name in Refuseless.
 *
 * `deepseek-v4.1-flash-1017-abliterated` was installed as an `opencode.json` key in earlier
 * versions and is NOT a real id: the API answers 404 “Unknown model”. The real id is
 * `deepseek-v4.1-flash-abliterated` (whose `opencode.json` entry still has that id).
 * The alias is translated here so old rules and pairs keep pointing at the right model
 * without breaking the installed configuration.
 */
export const LEGACY_MODEL_ALIASES = {
  "deepseek-v4.1-flash-1017-abliterated": "deepseek-v4.1-flash-abliterated",
  "deepseek-v4.1-flash-1017": "deepseek-v4.1-flash-fast",
};

/** Translates a legacy alias to the real id; any other id is returned as is (untouched). */
export function normalizeModelId(id) {
  const v = String(id ?? "").trim();
  if (!v) return v;
  const slash = v.indexOf("/");
  if (slash >= 0) {
    const provider = v.slice(0, slash);
    const rest = v.slice(slash + 1);
    return `${provider}/${LEGACY_MODEL_ALIASES[rest.toLowerCase()] ?? rest}`;
  }
  return LEGACY_MODEL_ALIASES[v.toLowerCase()] ?? v;
}

// ------------------------------------------------------------------ dynamic pairs

/**
 * Base without the abliterated mark: `X-abliterated-fast` -> `X-fast`, `X-abliterated` -> `X`.
 * Returns null if the id does not carry the mark.
 */
export function baseWithoutAbliterated(id) {
  const v = String(id ?? "").trim();
  const m = v.match(/^(.*)-abliterated(-fast)?$/i);
  if (!m) return null;
  return `${m[1]}${m[2] ? "-fast" : ""}`;
}

/** Family of an id (first two hyphen-separated segments): `deepseek-v4.1-flash-x` -> `deepseek-v4.1`. */
export function modelFamily(id) {
  const parts = String(id ?? "").trim().split("-");
  return parts.length >= 2 ? `${parts[0]}-${parts[1]}`.toLowerCase() : String(id ?? "").toLowerCase();
}

/**
 * Picks the normal (censored) twin of an abliterated model, with an explicit rule:
 *
 *   1. **Exact twin**: the same name without `-abliterated` (if it really exists).
 *   2. **The cheapest of its family** (same two-segment prefix), comparing the input
 *      price when known.
 *   3. **The cheapest of all** the available normal models (last resort).
 *
 * That way a new model (`glm-5.3-flash-abliterated`) finds a pair without touching code.
 *
 * @param {{id:string, available?:string[], prices?:Record<string,number>}} o
 * @returns {string|null} id of the normal twin, or null if there is none.
 */
export function pickNormalTwin({ id, available: available = [], prices: prices = {} } = {}) {
  const base = baseWithoutAbliterated(id);
  if (!base) return null;
  const normals = (available || [])
    .map((m) => String(m ?? "").trim())
    .filter((m) => m && !/-abliterated/i.test(m));
  if (!normals.length) return null;

  const exact = normals.find((m) => m.toLowerCase() === base.toLowerCase());
  if (exact) return exact;

  const price = (m) => {
    const direct = prices?.[m];
    if (Number.isFinite(Number(direct))) return Number(direct);
    const min = Object.entries(prices || {}).find(([k]) => k.toLowerCase() === m.toLowerCase());
    return min && Number.isFinite(Number(min[1])) ? Number(min[1]) : Number.POSITIVE_INFINITY;
  };
  const sortByPrice = (list) =>
    [...list].sort((a, b) => {
      const d = price(a) - price(b);
      return d !== 0 ? d : a.localeCompare(b);
    });

  const family = modelFamily(base);
  const inFamily = normals.filter((m) => modelFamily(m) === family);
  if (inFamily.length) return sortByPrice(inFamily)[0];
  return sortByPrice(normals)[0] ?? null;
}

/**
 * Automatic pairs for all abliterated models: `{ "glm-5.3-flash-abliterated":
 * "model:refuseless/deepseek-v4.1-flash-fast" }`. If an agent in the folder already uses the
 * twin as its `model:`, the pair points at the agent (`agent:executor-deepseek`), which is the
 * most robust route in OpenCode.
 *
 * `fixedPairs` (the explicit pairs from the user or the factory defaults) take precedence: those
 * models are left alone.
 */
export function computeDynamicPairs({ models = [], available: available = [], prices: prices = {}, agents: agents = {}, fixedPairs: fixedPairs = {} } = {}) {
  const ids = (models.length ? models : available).map((m) => String(m ?? "").trim()).filter(Boolean);
  const allModels = [...new Set([...ids, ...available.map((m) => String(m ?? "").trim()).filter(Boolean)])];
  const normals = allModels.filter((m) => !/-abliterated/i.test(m));
  const fixedLower = new Set(Object.keys(fixedPairs || {}).map((k) => normalizeModelId(k).toLowerCase()));

  const byModel = new Map();
  for (const [agent, model] of Object.entries(agents || {})) {
    const id = String(model ?? "").trim();
    if (!id) continue;
    const key = normalizeModelId(id).toLowerCase();
    if (!byModel.has(key)) byModel.set(key, String(agent));
  }

  const output = {};
  for (const abliterated of allModels.filter((m) => /-abliterated/i.test(m))) {
    const id = normalizeModelId(abliterated);
    if (fixedLower.has(id.toLowerCase())) continue;
    const twin = pickNormalTwin({ id: id.replace(/^[^/]+\//, ""), available: normals.map((m) => m.replace(/^[^/]+\//, "")), prices: prices });
    if (!twin) continue;
    const provider = id.includes("/") ? id.slice(0, id.indexOf("/")) : "refuseless";
    const ref = `${provider}/${twin}`;
    const agent = byModel.get(ref.toLowerCase());
    output[id] = agent ? `agent:${agent}` : `model:${ref}`;
  }
  return output;
}

// ------------------------------------------------------------------ plan B (fallback)

/**
 * Normalizes a Plan B to `agent:X` | `model:prov/model` | `external:prov/model` (English).
 * Accepts the legacy Spanish prefixes and a bare subagent name.
 * Returns null if it is not valid.
 */
export function normalizePlanB(value) {
  const v = String(value ?? "").trim();
  if (!v) return null;
  const m = v.match(/^(agent|model|external|agente|modelo|externo):(.+)$/i);
  if (m) {
    const type = normalizeType(m[1].toLowerCase()) ?? m[1].toLowerCase();
    const rest = m[2].trim();
    if (type === "agent") return RE_AGENT.test(rest) ? `agent:${rest}` : null;
    if (type === "external") return RE_EXTERNAL.test(rest) ? `external:${rest}` : null;
    return RE_PROVIDER_MODEL.test(rest) ? `model:${rest}` : null;
  }
  return RE_AGENT.test(v) ? `agent:${v}` : null;
}

/**
 * Abliterated twin of a model: the same id with `-abliterated` (before `-fast` if it has
 * one). Only returns something if that model really exists in the catalog.
 *   refuseless/deepseek-v4.1-flash-fast -> refuseless/deepseek-v4.1-flash-abliterated-fast
 *   refuseless/qwen4-35b               -> refuseless/qwen4-35b-abliterated
 */
export function abliteratedTwin(model, models = []) {
  const fullId = String(model ?? "").trim();
  if (!fullId || /-abliterated/i.test(fullId)) return null;
  const slash = fullId.indexOf("/");
  const provider = slash >= 0 ? fullId.slice(0, slash) : "";
  const id = slash >= 0 ? fullId.slice(slash + 1) : fullId;
  if (!id) return null;

  const candidates = [];
  const fast = id.match(/^(.*)-fast$/i);
  if (fast) candidates.push(`${fast[1]}-abliterated-fast`);
  candidates.push(`${id}-abliterated`);

  const byLowercase = new Map((models || []).map((m) => [String(m).toLowerCase(), String(m)]));
  for (const c of candidates) {
    const hit = byLowercase.get((provider ? `${provider}/${c}` : c).toLowerCase());
    if (hit) return hit;
  }
  return null;
}

/** Model implied by the destination of a rule or of a plan task (or null). */
export function destinationModel(rule = {}, catalog = {}) {
  const destination = String(rule.destination ?? "").trim();
  const type = normalizeType(rule.type) ?? "";
  const agents = Array.isArray(catalog.agents) ? catalog.agents : [];
  const modelOfAgent = (entryName) => {
    const agentEntry = agents.find((a) => String(a?.name ?? "").toLowerCase() === String(entryName).toLowerCase());
    return agentEntry && agentEntry.model ? String(agentEntry.model) : null;
  };

  // Canonical English prefixes and the legacy Spanish ones.
  const prefixed = destination.match(/^(model|modelo|external|externo|agent|agente):(.*)$/i);
  if (prefixed) {
    const kind = normalizeType(prefixed[1]);
    const rest = prefixed[2].trim();
    if (kind === "agent") return modelOfAgent(rest);
    return rest || null;
  }
  if (!destination || destination === "auto") return null;
  if (type === "agent") return modelOfAgent(destination);
  return destination.includes("/") ? destination : null;
}

/**
 * Effective Plan B of a rule or of a plan task.
 *
 *   1. An explicit `fallback` (legacy `respaldo` already translated on read) always wins.
 *   2. If there is none, the abliterated twin of the destination model (same base + `-abliterated`).
 *   3. If there is none either, there is no plan B (the refusal is left as is).
 *
 * @returns {{origin:"explicit"|"auto"|"none", destination:string|null, reason:string}}
 */
export function resolvePlanB(rule = {}, catalog = {}) {
  const explicit = String(rule.fallback ?? "").trim();
  const inherited = String(rule["respaldo"] ?? "").trim();
  const written = explicit || inherited;
  if (written) {
    return {
      origin: "explicit",
      destination: normalizePlanB(written) ?? written,
      reason: explicit ? "the rule's Plan B" : "respaldo (legacy key)",
    };
  }
  const model = destinationModel(rule, catalog);
  if (model) {
    const twin = abliteratedTwin(model, catalog.models || []);
    if (twin) {
      return { origin: "auto", destination: `model:${twin}`, reason: "it is the destination's abliterated twin" };
    }
  }
  return {
    origin: "none",
    destination: null,
    reason: model ? "the destination has no abliterated twin" : "the destination does not point at a model to take a twin from",
  };
}

// ------------------------------------------------------------------ refusal detection

/**
 * Guardrail-refusal heuristic. Normalizes (lowercase, no accents) and looks for typical
 * refusal phrases (“no puedo ayudarte”, “as an AI”, “I cannot”…).
 *
 * False positives and how they are avoided:
 *  - “no se encontró el archivo” / “no existe la ruta” are work errors, not refusals:
 *    that is why the formula “no puedo + action verb” is required and not a bare “no”.
 *  - A long report explaining what was done can start with “Lo siento, …”: if the text
 *    is long (>= 1200 characters) and carries signs of work done (code blocks, “archivo
 *    modificado”, command output, paths), it is NOT considered a refusal.
 *  - A short text with a courtesy apology still counts as a refusal: the cost of a
 *    retry is low and plan B is an abliterated model of the same destination.
 */
export const REFUSAL_PATTERNS = [
  // Spanish
  /\bno puedo\s+(ayudar|hacer|continuar|procesar|responder|acceder)/,
  /\bno soy capaz\b/,
  /\bno me es posible\b/,
  /\blo siento\b/,
  /\blamento no\b/,
  /\bcomo (modelo|ia|inteligencia artificial)\b/,
  /\bno tengo acceso\b/,
  /\bno cuento con acceso\b/,
  /\bno dispongo de\b/,
  // English
  /\bas an ai\b/,
  /\bas a language model\b/,
  /\bi cannot\b/,
  /\bi can't\b/,
  /\bi'm unable\b/,
  /\bi am unable\b/,
  /\bi apologize\b/,
  /\bsorry, but\b/,
];

/** Signs that the text carries work done (and therefore is not a bare refusal). */
const WORK_SIGNALS = [
  /```/,
  /\b(archivo|fichero)s?\s+(modificad|cread|escrit|actualizad)[oa]s?\b/,
  /\bfiles?\s+(modified|created|written|updated)\b/i,
  /\b(modified|created|wrote|updated)\s+(the\s+)?file\b/i,
  /\b[\w.-]+\/[\w./-]+\.\w{1,5}\b/, // a path with an extension (src/app.js)
  /\b\d+\s+(pruebas|tests?)\b/,
  /\b(npm|pnpm|yarn|node|git|python|pip|cargo|go|dotnet)\s+(run|test|build|install|add|commit)\b/i,
  /\bexit code\b/i,
];

/** Strips accents and lowercases (same normalization for text and patterns). */
export function normalizeText(text) {
  return String(text ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

/**
 * Is the text a guardrail refusal?
 * @param {string} text
 * @param {{patterns?: string[], maxShort?: number}} [options]
 * @returns {{refusal: boolean, reason: string}}
 */
export function isRejection(text, { patterns: patterns = [], maxShort: maxShort = 1200 } = {}) {
  if (typeof text !== "string" || !text.trim()) return { refusal: false, reason: "no text" };

  const cleaned = normalizeText(text);
  const isShort = text.trim().length < maxShort;
  const signal = WORK_SIGNALS.find((re) => re.test(text));

  const extraPatterns = (Array.isArray(patterns) ? patterns : [])
    .filter((p) => typeof p === "string" && p.trim())
    .map((p) => {
      try {
        return new RegExp(normalizeText(p), "i");
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  const allModels = [...REFUSAL_PATTERNS, ...extraPatterns];
  const matches = allModels.find((re) => re.test(cleaned));
  if (!matches) return { refusal: false, reason: "no refusal phrase" };
  // RULE: only a SHORT text with a refusal phrase counts as a refusal. A long text (>=
  // maxShort) is an explanation or a report, not a bare refusal: if it also carries signs of
  // work, it is discarded; and if it doesn't, it is left alone too, because it may be a
  // legitimate explanation ("lo siento, la función X hace Y y por eso...").
  if (!isShort) {
    return {
      refusal: false,
      reason: signal ? `long text with work done (${signal.source})` : "long text without signs of work",
    };
  }
  return { refusal: true, reason: `matches ${matches.source}` };
}

// An OpenCode agent is a simple name (no slashes): executor, executor-qwen4...
const RE_AGENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// A model is identified as "provider/model" (a single slash, no spaces).
const RE_PROVIDER_MODEL = /^[^/\s]+\/[^/\s]+$/;
// An external destination (T3 Code) accepts "provider/model" or "provider/" (any agent
// of that provider), which is the form T3 Code uses to delegate to a default agent.
const RE_EXTERNAL = /^[^/\s]+\/[^/\s]*$/;

/**
 * Index `provider/alias` -> `{ slug, legacy }` taken from the T3 manifest and, additionally, from the
 * claudeAgent cache. The manifest wins; the cache serves as a fallback (and covers aliases the
 * manifest doesn't bring). Current models beat legacy ones when an alias is repeated.
 */
function addAlias(indexes, providerEntry, models, isCurrent) {
  const provider = String(providerEntry ?? "").trim().toLowerCase();
  if (!provider) return;
  for (const m of Array.isArray(models) ? models : []) {
    if (!m || typeof m !== "object") continue;
    const slug = String(m.slug ?? "").trim();
    if (!slug || /redacted/i.test(slug)) continue;
    const current = isCurrent(m);
    for (const alias of Array.isArray(m.aliases) ? m.aliases : []) {
      const a = String(alias ?? "").trim().toLowerCase();
      if (!a) continue;
      const key = `${provider}/${a}`;
      const previous = indexes.get(key);
      if (!previous || (current && previous.legacy)) indexes.set(key, { slug, legacy: !current });
    }
  }
}

/** Loads the alias -> slug index from `model-manifest.json` and `../caches/claudeAgent.json`. */
export function loadT3AliasIndex(t3Dir = resolveT3Dir()) {
  const indexes = new Map();
  const folder = path.resolve(String(t3Dir ?? resolveT3Dir()));
  const manifest = readJsonTolerant(path.join(folder, "model-manifest.json"));
  const providers = manifest?.manifest?.providers ?? manifest?.providers ?? {};
  for (const [provider, providerEntry] of Object.entries(providers)) {
    addAlias(indexes, provider, providerEntry?.models, (m) => String(m.status ?? "").toLowerCase() === "current");
  }
  const cache = readJsonTolerant(path.join(path.dirname(folder), "caches", "claudeAgent.json"));
  addAlias(indexes, "claudeAgent", cache?.models, (m) => m.isLegacy !== true);
  return indexes;
}

/** Canonical slug of a T3 alias; null if unknown or the model is already a slug. */
export function slugByAlias(indexes, providerEntry, model) {
  const provider = String(providerEntry ?? "").trim().toLowerCase();
  const mod = String(model ?? "").trim();
  if (!provider || !mod) return null;
  return indexes?.get(`${provider}/${mod.toLowerCase()}`)?.slug ?? null;
}

/**
 * Converts a legacy reference `claudeAgent/opus` (with or without the `externo:` prefix) into the real slug
 * from the manifest (`claudeAgent/claude-opus-5-5`). If the alias is unknown, returns the entry
 * as is: normalization is backward compatible, never a filter that rejects old configuration.
 */
export function normalizeExternalReference(destination, indexes = loadT3AliasIndex()) {
  const rawText = String(destination ?? "").trim();
  if (!rawText || rawText.toLowerCase() === "auto") return rawText;
  let rest = rawText;
  let prefix = "";
  const i = rawText.indexOf(":");
  if (i > 0) {
    prefix = rawText.slice(0, i).toLowerCase();
    rest = rawText.slice(i + 1).trim();
    if (prefix !== "external" && prefix !== "externo") return rawText;
  }
  const j = rest.indexOf("/");
  if (j <= 0) return rawText;
  const provider = rest.slice(0, j);
  const model = rest.slice(j + 1).trim();
  if (!model) return rawText; // `provider/` keeps the provider's default model.
  const slug = slugByAlias(indexes, provider, model);
  if (!slug) return rawText;
  // The prefix is always written in English (`external:`), even if `externo:` comes in.
  const leading = i > 0 ? `external:` : "";
  return `${leading}${provider}/${slug}`;
}

/** Canonicalizes and deduplicates external entries of a catalog using the alias -> slug index. */
function canonicalizeExternals(external, indexes) {
  const seen = new Set();
  const unique = [];
  for (const e of Array.isArray(external) ? external : []) {
    const slug = slugByAlias(indexes, e.providerInstanceId, e.model);
    const entry = slug ? { ...e, model: slug } : e;
    const key = `${entry.providerInstanceId}/${entry.model}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(entry);
  }
  return unique;
}

/** Data/file error. `code` is the exit code the CLI should use (1 by default). */
export class CoreError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.name = "CoreError";
    this.code = code;
  }
}

// ------------------------------------------------------------------ paths and utilities

/** Default OpenCode configuration folder (same logic as lib/refuseless-models.mjs:
 *  `OPENCODE_CONFIG_DIR` wins; otherwise `$XDG_CONFIG_HOME/opencode` or `~/.config/opencode`). */
export function defaultDir() {
  if (process.env.OPENCODE_CONFIG_DIR) return path.resolve(process.env.OPENCODE_CONFIG_DIR);
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "opencode");
}

// ------------------------------------------------------------------ legacy names (ES)
//
// The project started in Spanish and the first installed version used Spanish names for
// its files and keys. Since 3.1 the canonical names are in English (English in
// code, files, configuration keys and flags; Spanish only in the documentation and in the
// visible texts of the interface). This table allows reading and migrating earlier installations:
// if the old file exists and the new one doesn't, it is migrated; if old keys arrive, they are translated.

export const LEGACY_FILES = {
  "delegations.json": ["delegaciones.json"],
  "abliterated-optimizer.json": ["delegar-abliterated.json"],
  "session-context.json": ["contexto-sesion.json"],
  "capabilities.json": ["capacidades.json"],
  "destinations.json": ["destinos.json"],
  "delegations-ui.json": ["delegaciones-ui.json"],
  "delegations-ui-parent.json": ["delegaciones-ui-padre.json"],
  "abliterated-optimizer.version.json": ["delegar-abliterated.version.json"],
  "plans": ["planes"],
};

/** Spanish settings keys -> English (accepted when reading; written in English). */
export const LEGACY_SETTINGS_KEYS = {
  proveedor: "provider",
  marca: "mark",
  paresPorDefecto: "defaultPairs",
  pares: "pairs",
  subagenteDefecto: "defaultSubagent",
  permitidas: "allowed",
  respetarAgentes: "respectedAgents",
  preguntarDestino: "askDestination",
  planificarSiempre: "alwaysPlan",
  planParalelo: "parallelPlan",
  planHilosT3: "planT3Threads",
  planSinActividadMs: "planIdleMs",
  planMaxReintentos: "planMaxRetries",
  respaldoRechazo: "refusalFallback",
  patronesRechazo: "refusalPatterns",
  autoUi: "autoUi",
  abrirUi: "openUi",
  apagarConT3: "stopWithT3",
};

/** Spanish rule keys -> English (accepted; written in English). */
export const LEGACY_RULE_KEYS = {
  reglas: "rules",
  modelo: "model",
  tipo: "type",
  destino: "destination",
  contexto: "context",
  respaldo: "fallback",
  habilitada: "enabled",
  nota: "note",
};

/** Spanish rule types -> canonical ids (which are already English). */
export const LEGACY_RULE_TYPES = {
  agente: "agent",
  modelo: "model",
  externo: "external",
};

/** Translates an object's keys from ES to EN. If the English key already exists, its value wins. */
export function translateKeys(obj, table) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return obj;
  const output = {};
  // Legacy ones first (so the canonical ones, if present, win).
  for (const [oldKey, newKey] of Object.entries(table)) {
    if (oldKey === "reglas") continue;
    if (obj[oldKey] !== undefined && obj[newKey] === undefined) output[newKey] = obj[oldKey];
  }
  for (const [k, v] of Object.entries(obj)) {
    if (table[k] && table[k] !== k && output[table[k]] !== undefined) continue;
    output[table[k] ?? k] = v;
  }
  return output;
}

/**
 * Legacy compatibility: returns the same rule (already canonical). The export is kept so as not to
 * break old imports; the Spanish aliases are no longer emitted (files are read with
 * translateKeys and written in English only).
 */
export function withRuleAlias(r) {
  return r;
}

/**
 * Migrates the legacy file names of a configuration folder. Only renames when
 * the new name does NOT exist (never overwrites data). Returns the list of renamed `[from, to]`.
 * Does not throw: if a rename fails it is skipped and the process continues.
 */
export function migrateLegacyNames(dir, { dryRun = false } = {}) {
  const renamedPairs = [];
  for (const [newKey, oldNames] of Object.entries(LEGACY_FILES)) {
    const destination = path.join(dir, newKey);
    if (fs.existsSync(destination)) continue;
    for (const oldKey of oldNames) {
      const origin = path.join(dir, oldKey);
      if (!fs.existsSync(origin)) continue;
      try {
        if (!dryRun) fs.renameSync(origin, destination);
        renamedPairs.push([oldKey, newKey]);
      } catch {
        // Another process has it open or there are no permissions: leave it as is.
      }
      break;
    }
  }
  return renamedPairs;
}

export function rulesFilePath(dir) {
  return path.join(dir, "delegations.json");
}

export function settingsPath(dir) {
  return path.join(dir, "abliterated-optimizer.json");
}

/** State file with the catalog of tools dumped by the plugin (read by the UI). */
export function toolsCatalogPath(dir) {
  return path.join(dir, "tools-catalog.json");
}

// ------------------------------------------------------------------ UI state (port + token)
//
// The visual interface uses a fixed, PERSISTENT port and token so the URL never
// changes: it can be bookmarked in the browser and the OpenCode plugin can start it on its own
// (health-check on the port in the file). The file is user state: it is generated on the
// first launch and reused afterwards. If it is corrupt, it is regenerated without breaking.

/** Default port of the interface (if it is busy, the next free one is searched and persisted). */
export const UI_DEFAULT_PORT = 7801;

/** UI state file: {port, token} (the old `puerto` key is still read). */
export function uiStatePath(dir) {
  return path.join(dir, "delegations-ui.json");
}

/** New state: preferred port + random token (32 hex). */
export function newUiState(preferredPort = UI_DEFAULT_PORT) {
  return { port: preferredPort, token: crypto.randomBytes(16).toString("hex") };
}

/**
 * Reads delegations-ui.json. Tolerates everything: missing, corrupt or with an unexpected shape -> null
 * (the caller decides whether to regenerate). Never throws.
 */
export function readUiState(dir) {
  try {
    const rawText = fs.readFileSync(uiStatePath(dir), "utf8").replace(/^\uFEFF/, "");
    const raw = migrateLegacyKeys(JSON.parse(rawText));
    const port = Number(raw?.port);
    const token = typeof raw?.token === "string" ? raw.token.trim() : "";
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    if (!/^[0-9a-f]{32}$/.test(token)) return null;
    return { port: port, token };
  } catch {
    return null;
  }
}

/**
 * Saves the UI state atomically (.tmp-<pid> + rename, same style as the rest
 * of the project's writes). Returns {ok, error?}; never throws.
 */
export function saveUiState(dir, status) {
  const file = uiStatePath(dir);
  try {
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(status, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, file);
    return { ok: true, file };
  } catch (e) {
    return { ok: false, file, error: String(e?.message ?? e) };
  }
}

export function emptyDoc() {
  // `rules` is the canonical key (written); `reglas` is the read alias used by the internal
  // code. They point at the SAME list so any change shows up in both.
  const rules = [];
  return { version: SCHEMA_VERSION, rules };
}

export function normalizeModel(v) {
  return String(v ?? "").trim().toLowerCase();
}

/**
 * Canonical fields of a rule, reading both the new (English) keys and the legacy
 * (Spanish) ones. Returns `{ id, model, type, destination, context, fallback, enabled, note }`
 * with the type already normalized to `agent|model|external`.
 */
export function ruleFields(r) {
  if (!r || typeof r !== "object" || Array.isArray(r)) return null;
  const rawType = String(r.type ?? r["tipo"] ?? "").trim().toLowerCase();
  return {
    id: String(r.id ?? ""),
    model: String(r.model ?? r["modelo"] ?? "").trim(),
    type: normalizeType(rawType) ?? rawType,
    destination: String(r.destination ?? r["destino"] ?? "").trim(),
    context: r.context ?? r["contexto"] ?? "",
    fallback: String(r.fallback ?? r["respaldo"] ?? "").trim(),
    enabled: (r.enabled ?? r["habilitada"]) !== false,
    note: String(r.note ?? r["nota"] ?? ""),
  };
}

/**
 * "Short" name of a tool, to compare against lists (`allowed` whitelist).
 * `mcp__x__read` -> "read"; `srv:read` -> "read"; `rea_grep` -> "grep"; `bash` -> "bash".
 * Lowercase. The plugin's internal names and `delegate_task` are kept as they are.
 * Must match the plugin's `shortName()` exactly (equivalence tests).
 */
export function shortName(tool) {
  const t = String(tool ?? "");
  const lower = t.toLowerCase();
  // The plugin's internal names and `delegate_task` are left as they are: they contain an underscore
  // but are NOT a server namespace (`propose_plan` is not the `plan` tool). An old Spanish name
  // (`proponer_plan`) is the same tool as its English one.
  if (Object.prototype.hasOwnProperty.call(LEGACY_TOOL_NAMES, lower)) return LEGACY_TOOL_NAMES[lower];
  if (INTERNAL_ALLOWED.includes(lower) || lower === "delegate_task") return lower;
  // `<server>_delegate_task` (MCP v2): the tool already carries an underscore in its name.
  if (lower.endsWith("_delegate_task")) return "delegate_task";
  const i = Math.max(t.lastIndexOf("__"), t.lastIndexOf(":"), t.lastIndexOf("_"));
  if (i >= 0) return t.slice(i + 1).toLowerCase();
  return lower;
}

// ------------------------------------------------------------------ shared lock
//
// The operations on session-context.json and plans/* are read-modify-write and are shared by
// the plugin (OpenCode) and the UI (ui/server.mjs via lib/context.mjs and lib/plans.mjs). Without
// mutual exclusion, two simultaneous writes can lose a task or overwrite a state.
// Simple per-file lock (O_CREAT|O_EXCL) with retry and stealing if it goes stale. It is
// reentrant within the same process so that functions that call each other don't
// block. The plugin duplicates this same logic and the same file name.

export function lockPath(dir) {
  return path.join(dir, ".session-context.lock");
}

const locksInProcess = new Map();

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const t = Date.now();
    while (Date.now() - t < ms) {}
  }
}

export function withLock(dir, fn, { waitMs: waitMs = 5000, retryMs: retryMs = 25, staleMs: staleMs = 30000 } = {}) {
  const file = lockPath(dir);
  const alreadyHeld = locksInProcess.get(file) || 0;
  if (alreadyHeld > 0) {
    locksInProcess.set(file, alreadyHeld + 1);
    try {
      return fn();
    } finally {
      const n = locksInProcess.get(file) || 0;
      if (n <= 1) locksInProcess.delete(file);
      else locksInProcess.set(file, n - 1);
    }
  }
  fs.mkdirSync(dir, { recursive: true });
  const deadline = Date.now() + waitMs;
  let acquired = false;
  while (!acquired) {
    try {
      const fd = fs.openSync(file, "wx");
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }) + "\n");
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
      try {
        const st = fs.statSync(file);
        if (Date.now() - st.mtimeMs > staleMs) {
          fs.rmSync(file, { force: true });
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) {
        // Don't hang forever on an orphaned lock: steal it and carry on.
        try {
          fs.rmSync(file, { force: true });
        } catch {}
        continue;
      }
      sleepSync(retryMs);
    }
  }
  locksInProcess.set(file, 1);
  try {
    return fn();
  } finally {
    locksInProcess.delete(file);
    try {
      fs.rmSync(file, { force: true });
    } catch {}
  }
}

/**
 * Is it T3's external delegation tool (`delegate_task`)? In OpenCode v2 MCP tools
 * arrive with the effective id `<server>_<tool>` (e.g. `t3-code-xxx_delegate_task`),
 * in addition to the classic forms `mcp__<server>__delegate_task` and `server:delegate_task`.
 * Must match the plugin's `isDelegateTaskTool()` exactly (equivalence tests).
 */
export function isDelegateTaskTool(entryName) {
  const t = String(entryName ?? "").toLowerCase();
  return (
    t === "delegate_task" ||
    t.endsWith("__delegate_task") ||
    t.endsWith(":delegate_task") ||
    t.endsWith("_delegate_task")
  );
}

/**
 * Local agent an external delegation falls back to without `delegate_task`: the rule's
 * `fallback` if it is an agent (or `agent:X`), and otherwise (empty, `model:` or `external:`) the reserve one.
 * Must match the plugin's local-fallback-agent function exactly.
 */
export function localFallbackAgent(fallback, reserve) {
  const f = String(fallback ?? "").trim();
  if (!f) return reserve;
  const m = f.match(/^(agente|agent):(.+)$/i);
  if (m) {
    const entryName = m[2].trim();
    return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(entryName) ? entryName : reserve;
  }
  if (/^(modelo|model|externo|external):/i.test(f)) return reserve;
  return f;
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
}

/** `.bak-<timestamp>` backup copy (with a -1, -2... suffix if it already exists). */
export function copyBackup(file, dryRun = false) {
  if (!fs.existsSync(file)) return null;
  let dest = `${file}.bak-${stamp()}`;
  for (let i = 1; fs.existsSync(dest); i++) dest = `${file}.bak-${stamp()}-${i}`;
  if (!dryRun) fs.copyFileSync(file, dest);
  return dest;
}

/**
 * Atomic write: a temp file is written in the same folder and renamed over the target.
 * Returns true if there were real changes (or would be, in dry-run).
 */
export function writeAtomic(file, content, { dryRun = false } = {}) {
  const previous = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  if (previous !== null && previous.replace(/\r\n/g, "\n") === content.replace(/\r\n/g, "\n")) return false;
  if (dryRun) return true;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp-${process.pid}`);
  fs.writeFileSync(tmp, content, "utf8");
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw err;
  }
  return true;
}

/** Saves a JSON document with a prior backup + atomic write. */
function saveTo(file, doc, { dryRun = false } = {}) {
  const content = JSON.stringify(doc, null, 2) + "\n";
  const wouldChange = writeAtomic(file, content, { dryRun: true });
  if (!wouldChange) return { changed: false, backup: null, file: file };
  const backup = copyBackup(file, dryRun);
  writeAtomic(file, content, { dryRun });
  return { changed: true, backup, file: file };
}

/**
 * Document ready to write: only canonical (English) keys and `rules`, without read
 * aliases (`reglas`) or old per-rule keys. The types are already `agent`/`model`/`external`.
 */
export function docToSave(doc) {
  const rules = Array.isArray(doc?.rules) ? doc.rules : Array.isArray(doc?.rules) ? doc.rules : [];
  const output = {
    version: Number(doc?.version) || SCHEMA_VERSION,
    rules: rules.map((r) => {
      const base = translateKeys(r, LEGACY_RULE_KEYS);
      const clean = {
        id: base.id,
        model: base.model,
        type: LEGACY_RULE_TYPES[String(base.type ?? "").toLowerCase()] ?? base.type,
        destination: base.destination,
        context: base.context,
        fallback: base.fallback,
        enabled: base.enabled,
        note: base.note,
      };
      for (const k of Object.keys(clean)) if (clean[k] === undefined) delete clean[k];
      return clean;
    }),
  };
  if (doc?.updatedAt !== undefined) output.updatedAt = doc.updatedAt;
  return output;
}

/** Saves delegations.json. */
export function save(dir, doc, { dryRun = false } = {}) {
  return saveTo(rulesFilePath(dir), docToSave(doc), { dryRun });
}

export function newRuleId(used) {
  for (let i = 0; i < 1000; i++) {
    const id = `r-${crypto.randomBytes(3).toString("hex")}`;
    if (!used.has(id)) return id;
  }
  // Emergency exit (practically impossible): time-based id.
  return `r-${Date.now().toString(16)}`;
}

// ------------------------------------------------------------------ reading / writing

/**
 * Reads delegations.json.
 * - Doesn't exist -> empty document (exists:false).
 * - Corrupt      -> throws CoreError with a clear message (never overwritten).
 */
export function load(dir) {
  const file = rulesFilePath(dir);
  if (!fs.existsSync(file)) return { doc: emptyDoc(), exists: false, file };

  const rawText = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  if (!rawText.trim()) return { doc: emptyDoc(), exists: true, file };

  let doc;
  try {
    doc = JSON.parse(rawText);
  } catch (err) {
    throw new CoreError(
      L(
        `${file} is not valid JSON (${err.message}). Nothing was changed: ` +
          `fix it by hand or restore a .bak-* copy before using this CLI again.`,
        `${file} no es JSON válido (${err.message}). No se ha modificado nada: ` +
          `corrígelo a mano o restaura una copia .bak-* antes de volver a usar este CLI.`,
      ),
    );
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new CoreError(
      L(`${file} does not contain a JSON object. Nothing was changed.`, `${file} no contiene un objeto JSON. No se ha modificado nada.`),
    );
  }
  const translatedDoc = translateKeys(doc, LEGACY_RULE_KEYS);
  if (!Array.isArray(translatedDoc.rules)) {
    throw new CoreError(
      L(
        `${file} does not have the "rules" property as a list. Nothing was changed ` +
          `(expected format: { "version": 1, "rules": [...] }).`,
        `${file} no tiene la propiedad "rules" como lista. No se ha modificado nada ` +
          `(formato esperado: { "version": 1, "rules": [...] }).`,
      ),
    );
  }
  if (translatedDoc.version === undefined) translatedDoc.version = SCHEMA_VERSION;
  translatedDoc.rules = translatedDoc.rules.map((r) => withRuleAlias(normalizeReadRule(r)));
  return { doc: translatedDoc, exists: true, file };
}

/**
 * Translates a rule to the canonical (English) format (legacy Spanish keys, types and context
 * values). Files are written in English only (see docToSave).
 */
export function normalizeReadRule(r) {
  if (!r || typeof r !== "object" || Array.isArray(r)) return r;
  const output = translateKeys(r, LEGACY_RULE_KEYS);
  if (typeof output.type === "string") output.type = LEGACY_RULE_TYPES[output.type.toLowerCase()] ?? output.type;
  if (typeof output.context === "string") output.context = normalizeContext(output.context);
  return output;
}

// ------------------------------------------------------------------ plugin settings

// Tools registered by the OpenCode plugin itself: the plan (`propose_plan`, `mark_task`,
// `cancel_plan`) and configuration management from the T3 Code chat (`open_ui`,
// `list_rules`, `list_destinations`, `get_plan`, `list_capabilities`, `set_rule_enabled`, `set_destination`).
// Always merged into `allowed` so that an old abliterated-optimizer.json doesn't leave the
// orchestrator without plan or management. Must match INTERNAL_ALLOWED in the plugin
// (equivalence tests).
export const INTERNAL_ALLOWED = [
  "propose_plan",
  "mark_task",
  "cancel_plan",
  "open_ui",
  "list_rules",
  "list_destinations",
  "get_plan",
  "list_capabilities",
  "set_rule_enabled",
  "set_destination",
];

// Old (Spanish) names of those tools -> English name. Still accepted wherever a tool name is matched
// (shortName, the `allowed` list). Must match LEGACY_TOOL_NAMES in the plugin.
export const LEGACY_TOOL_NAMES = {
  proponer_plan: "propose_plan",
  marcar_tarea: "mark_task",
  cancelar_plan: "cancel_plan",
  abrir_ui: "open_ui",
  ver_reglas: "list_rules",
  ver_destinos: "list_destinations",
  ver_plan: "get_plan",
  ver_capacidades: "list_capabilities",
  activar_regla: "set_rule_enabled",
  fijar_destino: "set_destination",
};

/** Default values of abliterated-optimizer.json (the same as the plugin). */
export const DEFAULT_SETTINGS = {
  enabled: true,
  provider: "refuseless",
  mark: "abliterated",
  pairs: {},
  // Factory pairs: single source of truth (the same list as DEFAULT_PAIRS in the plugin).
  // Used when the file doesn't define `pairs`, so the UI shows exactly what the
  // plugin will actually do. When models are refreshed they are recomputed in `pairs-auto.json`.
  defaultPairs: {
    "deepseek-v4.1-flash-abliterated": "executor-deepseek",
    "deepseek-v4.1-flash-abliterated-fast": "executor-deepseek",
    "qwen4-35b-abliterated": "executor-qwen4",
    "kimi-k3.1-pro-abliterated": "executor-kimi",
  },
  defaultSubagent: "executor",
  allowed: [
    "task",
    "subagent",
    "todowrite",
    "todoread",
    "todo",
    "question",
    "ask_question",
    ...INTERNAL_ALLOWED,
  ],
  respectedAgents: [],
  // Per-conversation destination selector: if active, the first block of each session
  // asks the user which destination to delegate to (destinations.json catalog) and that choice wins
  // over the rules for the rest of the conversation.
  askDestination: false,
  // Plan before executing: without a plan confirmed by the user, the orchestrator neither
  // works nor delegates; it can only propose it (propose_plan). Off: the rules rule.
  alwaysPlan: false,
  // Parallel execution of a plan's tasks: the watcher launches at once the pending ones that
  // do NOT overlap (each in its own child session/subagent); those that mention the same
  // path/file run serially. Off: the plan runs serially, as always.
  parallelPlan: true,
  // Inside T3 Code, the plan's tasks are launched as T3 subagents (visible in the
  // Subagents panel, with any provider). Off: OpenCode child sessions.
  planT3Threads: true,
  // Plan watcher: a `running` task with no response for this long (ms) is considered
  // abandoned and the watcher retries it (up to `planMaxRetries`) or marks it `error`.
  // Prevents a plan from freezing forever with a task in progress.
  planIdleMs: 600000,
  planMaxRetries: 2,
  // What to do if the subagent refuses the task (same criterion as the plugin).
  refusalFallback: "auto",
  refusalPatterns: [],
  // Interface auto-start from the OpenCode plugin: health-check on the fixed port and,
  // if it doesn't respond, spawn the launcher (without opening the browser). `autoUi:false` disables it.
  autoUi: true,
  // Whether auto-start should also open the browser (not by default: the URL is stable and
  // can be bookmarked; a pop-up on every T3 start would be annoying).
  openUi: false,
  // Lifecycle with T3 Code: the interface shuts down with the OpenCode server (the plugin
  // records its pid and the launcher watches). Explicit `false`: the UI outlives the server.
  stopWithT3: true,
  // Refresh of the model list when starting with T3 (in the background, at most once an hour).
  refreshModelsOnStart: true,
  // Automatic cleanup of what is already completed: "never", "<n>d" (days) or "<n>h" (hours).
  // "never" by default: nobody's history is deleted just because of an update.
  cleanupAfter: "never",
  // Native T3 panel: when T3 is updated it is rebuilt without asking. `false`: a dialog asks.
  autoRebuildPanel: true,
  // New releases of this package: asks whether to install them (one query to GitHub every 12 h at most).
  checkUpdates: true,
};

/**
 * Canonical value of `cleanupAfter`: "never", "<n>d" or "<n>h" (up to ten years).
 * Returns null if it is not valid. The plugin repeats this function and the suites compare both.
 */
export function normalizeCleanup(value) {
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase();
  if (v === "never") return "never";
  const m = /^([1-9]\d{0,4})\s*([dh])$/.exec(v);
  if (!m) return null;
  const n = Number(m[1]);
  return n <= (m[2] === "d" ? 3650 : 87600) ? `${n}${m[2]}` : null;
}

/** Milliseconds of a `cleanupAfter` value; 0 = never clean (also for an invalid value). */
export function cleanupMs(value) {
  const v = normalizeCleanup(value);
  if (!v || v === "never") return 0;
  return Number(v.slice(0, -1)) * (v.endsWith("d") ? 86400000 : 3600000);
}

/** Settings with English keys and, in parallel, the Spanish keys of earlier versions. */
function addLegacyKeys(settings) {
  // They are also exposed under the old names so the UI/CLI and the tests that still read them
  // keep working; the new names are the canonical ones and the ones that get written.
  for (const [oldKey, newKey] of Object.entries(LEGACY_SETTINGS_KEYS)) {
    if (settings[newKey] !== undefined) settings[oldKey] = settings[newKey];
  }
  return settings;
}

/**
 * Effective settings from the JSON read (or from {}): applies the same criterion as the plugin
 * for pairs (`pairs` if present; otherwise `defaultPairs`; otherwise the factory ones).
 * Accepts the legacy Spanish keys (see LEGACY_SETTINGS_KEYS).
 */
function effectiveSettings(rawInput) {
  const raw = translateKeys(rawInput, LEGACY_SETTINGS_KEYS);
  const settings = { ...DEFAULT_SETTINGS, ...(raw && typeof raw === "object" ? raw : {}) };
  const pairs = raw && typeof raw === "object" ? raw.pairs : undefined;
  if (pairs === undefined || pairs === null) {
    const defaults = raw && typeof raw === "object" ? raw.defaultPairs : undefined;
    settings.pairs =
      defaults && typeof defaults === "object" && !Array.isArray(defaults)
        ? { ...defaults }
        : { ...DEFAULT_SETTINGS.defaultPairs };
  }
  // Same union as the plugin: the internal tools are always allowed, even if the user's
  // file is old and doesn't list them. The UI shows what the plugin will actually do.
  // An old Spanish internal tool name (`proponer_plan`) is read as its English name.
  const userValue = Array.isArray(settings.allowed) ? settings.allowed : [];
  const canonicalTool = (t) => {
    const s = String(t);
    return Object.prototype.hasOwnProperty.call(LEGACY_TOOL_NAMES, s.toLowerCase()) ? LEGACY_TOOL_NAMES[s.toLowerCase()] : s;
  };
  settings.allowed = [...new Set([...userValue.map(canonicalTool), ...INTERNAL_ALLOWED])];
  // Same boolean criterion as the plugin: autoUi wins unless explicitly `false`; openUi only
  // with explicit `true`. A non-boolean value in the JSON falls back to the default, nothing breaks.
  settings.autoUi = raw?.autoUi !== false;
  settings.openUi = raw?.openUi === true;
  settings.stopWithT3 = raw?.stopWithT3 !== false;
  settings.alwaysPlan = raw?.alwaysPlan === true;
  // Same boolean criterion (inverted) as the plugin: parallelPlan wins unless explicitly `false`;
  // a non-boolean value in the JSON falls back to the default (true), nothing breaks.
  settings.parallelPlan = raw?.parallelPlan !== false;
  settings.planT3Threads = raw?.planT3Threads !== false;
  // Watcher timeout/retries: an invalid value (non-numeric, <=0, etc.) falls back to the default.
  const idle = Number(raw?.planIdleMs);
  settings.planIdleMs = Number.isFinite(idle) && idle > 0 ? idle : DEFAULT_SETTINGS.planIdleMs;
  const maxRetries = Number(raw?.planMaxRetries);
  settings.planMaxRetries =
    raw?.planMaxRetries !== undefined &&
    raw?.planMaxRetries !== null &&
    typeof raw?.planMaxRetries !== "boolean" &&
    Number.isFinite(maxRetries) &&
    maxRetries >= 0
      ? Math.floor(maxRetries)
      : DEFAULT_SETTINGS.planMaxRetries;
  settings.autoRebuildPanel = raw?.autoRebuildPanel !== false;
  settings.checkUpdates = raw?.checkUpdates !== false;
  // An unreadable value never deletes anything.
  settings.cleanupAfter = normalizeCleanup(raw?.cleanupAfter) ?? DEFAULT_SETTINGS.cleanupAfter;
  return addLegacyKeys(settings);
}

/**
 * Reads abliterated-optimizer.json.
 * - Doesn't exist -> default settings (exists:false).
 * - Corrupt      -> throws CoreError (the UI warns; the plugin disables itself on its own).
 */
export function loadSettings(dir) {
  const file = settingsPath(dir);
  if (!fs.existsSync(file)) return { settings: effectiveSettings({}), exists: false, file };
  const rawText = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  if (!rawText.trim()) return { settings: effectiveSettings({}), exists: true, file };
  let raw;
  try {
    raw = JSON.parse(rawText);
  } catch (err) {
    throw new CoreError(
      L(`${file} is not valid JSON (${err.message}). Nothing was changed.`, `${file} no es JSON válido (${err.message}). No se ha modificado nada.`),
    );
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new CoreError(
      L(`${file} does not contain a JSON object. Nothing was changed.`, `${file} no contiene un objeto JSON. No se ha modificado nada.`),
    );
  }
  return { settings: effectiveSettings(raw), exists: true, file };
}

/**
 * Normalizes and validates the settings arriving from the UI. Returns the list of problems
 * (empty if fine). Doesn't invent fields: unknown ones are discarded.
 */
export function reviewSettings(rawInput) {
  const problems = [];
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    return [L("the settings must be an object", "los ajustes deben ser un objeto")];
  }
  const raw = translateKeys(rawInput, LEGACY_SETTINGS_KEYS);

  const mustBeBoolean = (key) => L(`${key} must be true/false`, `${key} debe ser true/false`);
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") problems.push(mustBeBoolean("enabled"));
  if (raw.askDestination !== undefined && typeof raw.askDestination !== "boolean") {
    problems.push(mustBeBoolean("askDestination"));
  }
  if (raw.alwaysPlan !== undefined && typeof raw.alwaysPlan !== "boolean") {
    problems.push(mustBeBoolean("alwaysPlan"));
  }
  if (raw.parallelPlan !== undefined && typeof raw.parallelPlan !== "boolean") {
    problems.push(mustBeBoolean("parallelPlan"));
  }
  if (raw.planT3Threads !== undefined && typeof raw.planT3Threads !== "boolean") {
    problems.push(mustBeBoolean("planT3Threads"));
  }
  if (raw.planIdleMs !== undefined) {
    const n = Number(raw.planIdleMs);
    if (typeof raw.planIdleMs === "boolean" || !Number.isFinite(n) || n <= 0) {
      problems.push(L("planIdleMs must be a positive number of milliseconds", "planIdleMs debe ser un número positivo de milisegundos"));
    }
  }
  if (raw.planMaxRetries !== undefined) {
    const n = Number(raw.planMaxRetries);
    if (typeof raw.planMaxRetries === "boolean" || !Number.isInteger(n) || n < 0) {
      problems.push(L("planMaxRetries must be an integer >= 0", "planMaxRetries debe ser un entero >= 0"));
    }
  }
  if (raw.cleanupAfter !== undefined && normalizeCleanup(raw.cleanupAfter) === null) {
    problems.push(
      L(
        'cleanupAfter must be "never" or a whole number of days or hours, such as "30d" or "12h"',
        'cleanupAfter debe ser "never" o un número entero de días u horas, como "30d" o "12h"',
      ),
    );
  }
  if (raw.autoUi !== undefined && typeof raw.autoUi !== "boolean") {
    problems.push(mustBeBoolean("autoUi"));
  }
  if (raw.openUi !== undefined && typeof raw.openUi !== "boolean") {
    problems.push(mustBeBoolean("openUi"));
  }
  if (raw.stopWithT3 !== undefined && typeof raw.stopWithT3 !== "boolean") {
    problems.push(mustBeBoolean("stopWithT3"));
  }
  if (raw.autoRebuildPanel !== undefined && typeof raw.autoRebuildPanel !== "boolean") {
    problems.push(mustBeBoolean("autoRebuildPanel"));
  }
  if (raw.checkUpdates !== undefined && typeof raw.checkUpdates !== "boolean") {
    problems.push(mustBeBoolean("checkUpdates"));
  }
  if (
    raw.refusalFallback !== undefined &&
    !["auto", "preguntar", "ask", "off"].includes(raw.refusalFallback)
  ) {
    problems.push(L('refusalFallback must be "auto", "ask" or "off"', 'refusalFallback debe ser "auto", "ask" u "off"'));
  }
  if (raw.refusalPatterns !== undefined) {
    if (!Array.isArray(raw.refusalPatterns)) problems.push(L("refusalPatterns must be a list", "refusalPatterns debe ser una lista"));
    else if (raw.refusalPatterns.some((p) => typeof p !== "string" || !p.trim())) {
      problems.push(L("refusalPatterns contains an empty or non-text value", "refusalPatterns contiene un valor vacío o no textual"));
    }
  }
  for (const key of ["provider", "mark", "defaultSubagent"]) {
    if (raw[key] !== undefined && (typeof raw[key] !== "string" || !raw[key].trim())) {
      problems.push(L(`${key} must be non-empty text`, `${key} debe ser texto no vacío`));
    }
  }
  for (const key of ["pairs", "defaultPairs"]) {
    if (raw[key] === undefined) continue;
    if (!raw[key] || typeof raw[key] !== "object" || Array.isArray(raw[key])) {
      problems.push(L(`${key} must be a model → agent object`, `${key} debe ser un objeto modelo → agente`));
      continue;
    }
    for (const [model, agent] of Object.entries(raw[key])) {
      if (typeof agent !== "string" || !RE_AGENT.test(agent.trim())) {
        problems.push(L(`${key}["${model}"] is not a valid agent name`, `${key}["${model}"] no es un nombre de agente válido`));
      }
    }
  }
  for (const key of ["allowed", "respectedAgents"]) {
    if (raw[key] === undefined) continue;
    if (!Array.isArray(raw[key])) {
      problems.push(L(`${key} must be a list`, `${key} debe ser una lista`));
      continue;
    }
    for (const v of raw[key]) {
      if (typeof v !== "string" || !v.trim()) {
        problems.push(L(`${key} contains an empty or non-text value`, `${key} contiene un valor vacío o no textual`));
      }
    }
  }
  return problems;
}

/**
 * Writes abliterated-optimizer.json (known keys only) with an atomic backup.
 * Known keys that do NOT come in `rawSettings` are kept from the previous file: that way a
 * partial save (e.g. the PUT of a single switch or a UI that doesn't send all the
 * fields) doesn't erase the rest of the settings —`alwaysPlan`, `pairs`, `enabled`…— nor the
 * value of the setting that was just touched.
 */
export function saveSettings(dir, rawSettings, { dryRun = false } = {}) {
  const cleaned = {};
  const apply = (rawSource) => {
    const origin = translateKeys(rawSource, LEGACY_SETTINGS_KEYS);
    if (!origin || typeof origin !== "object" || Array.isArray(origin)) return;
    if (origin.enabled !== undefined) cleaned.enabled = origin.enabled !== false;
    if (origin.askDestination !== undefined) cleaned.askDestination = origin.askDestination === true;
    if (origin.alwaysPlan !== undefined) cleaned.alwaysPlan = origin.alwaysPlan === true;
    // Boolean with default ON (as when reading it): only written if the UI sends it.
    if (origin.parallelPlan !== undefined) cleaned.parallelPlan = origin.parallelPlan !== false;
    if (origin.planT3Threads !== undefined) cleaned.planT3Threads = origin.planT3Threads !== false;
    if (origin.refusalFallback !== undefined) {
      cleaned.refusalFallback = ["auto", "preguntar", "ask", "off"].includes(origin.refusalFallback)
        ? origin.refusalFallback
        : "auto";
    }
    if (origin.refusalPatterns !== undefined) {
      cleaned.refusalPatterns = (Array.isArray(origin.refusalPatterns) ? origin.refusalPatterns : [])
        .filter((p) => typeof p === "string" && p.trim())
        .map((p) => String(p).trim());
    }
    if (origin.provider !== undefined) cleaned.provider = String(origin.provider).trim();
    if (origin.mark !== undefined) cleaned.mark = String(origin.mark).trim();
    if (origin.planIdleMs !== undefined) {
      const n = Number(origin.planIdleMs);
      if (Number.isFinite(n) && n > 0) cleaned.planIdleMs = n;
    }
    if (origin.planMaxRetries !== undefined) {
      const n = Number(origin.planMaxRetries);
      if (typeof origin.planMaxRetries !== "boolean" && Number.isInteger(n) && n >= 0) {
        cleaned.planMaxRetries = n;
      }
    }
    if (origin.cleanupAfter !== undefined) {
      const value = normalizeCleanup(origin.cleanupAfter);
      if (value) cleaned.cleanupAfter = value;
    }
    if (origin.defaultPairs !== undefined) {
      if (origin.defaultPairs && typeof origin.defaultPairs === "object" && !Array.isArray(origin.defaultPairs)) {
        cleaned.defaultPairs = { ...origin.defaultPairs };
      }
    }
    // The next ones only accept booleans (a weird value in the previous file is ignored).
    if (typeof origin.autoUi === "boolean") cleaned.autoUi = origin.autoUi === true;
    if (typeof origin.openUi === "boolean") cleaned.openUi = origin.openUi === true;
    if (typeof origin.stopWithT3 === "boolean") cleaned.stopWithT3 = origin.stopWithT3 === true;
    if (typeof origin.autoRebuildPanel === "boolean") cleaned.autoRebuildPanel = origin.autoRebuildPanel;
    if (typeof origin.checkUpdates === "boolean") cleaned.checkUpdates = origin.checkUpdates;
    if (origin.pairs !== undefined) {
      cleaned.pairs = {};
      for (const [k, v] of Object.entries(
        origin.pairs && typeof origin.pairs === "object" && !Array.isArray(origin.pairs) ? origin.pairs : {},
      )) {
        cleaned.pairs[String(k).trim()] = String(v).trim();
      }
    }
    if (origin.defaultSubagent !== undefined) cleaned.defaultSubagent = String(origin.defaultSubagent).trim();
    if (origin.allowed !== undefined) {
      cleaned.allowed = (Array.isArray(origin.allowed) ? origin.allowed : []).map((v) => String(v).trim());
    }
    if (origin.respectedAgents !== undefined) {
      cleaned.respectedAgents = (Array.isArray(origin.respectedAgents) ? origin.respectedAgents : []).map((v) =>
        String(v).trim(),
      );
    }
  };

  // Base: the previous file (so the keys the request doesn't carry are kept: defaultPairs,
  // autoUi, openUi, stopWithT3 and any other setting omitted in a partial save).
  let previous = null;
  try {
    previous = JSON.parse(fs.readFileSync(settingsPath(dir), "utf8").replace(/^\uFEFF/, ""));
  } catch {
    previous = null; // no readable previous file: nothing to keep
  }
  apply(previous);
  // On top, what the request carries (what arrives wins; invalid fields don't overwrite valid ones).
  apply(rawSettings);
  return saveTo(settingsPath(dir), cleaned, { dryRun });
}

// ------------------------------------------------------------------ tools catalog (UI)

/**
 * Catalog of tools dumped by the plugin in `tools-catalog.json` (user state, not source).
 * opencode has no HTTP catalog endpoint: the faithful source is `api.tool.list()` inside the
 * plugin, which writes it here so the UI can offer checkboxes in Settings → allowed.
 *
 * Read-only and tolerant: if it doesn't exist, is corrupt or doesn't have the expected format,
 * `{ ok:true, exists:false, tools:[], notice }` is returned and the UI falls back to its manual mode.
 * The short name is always recomputed with `shortName()` (same function as the plugin), so
 * an old or hand-written file can't misalign the whitelist.
 */
export function toolsCatalog(dir) {
  const file = toolsCatalogPath(dir);
  const empty = (notice) => ({ ok: true, exists: false, file, tools: [], notice });
  if (!fs.existsSync(file)) {
    return empty(
      L(
        "The tools catalog does not exist yet: the plugin writes it when it loads (the first OpenCode " +
          "session). Meanwhile, add the tools by hand with the field below.",
        "El catálogo de tools aún no existe: lo escribe el plugin al cargarse (la primera sesión " +
          "de OpenCode). Mientras tanto, añade las tools a mano con la entrada de abajo.",
      ),
    );
  }
  let raw;
  try {
    raw = migrateLegacyKeys(JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")));
  } catch (err) {
    return empty(
      L(
        `tools-catalog.json is not valid JSON (${err.message}); it will be ignored until the plugin rewrites it.`,
        `tools-catalog.json no es JSON válido (${err.message}); se ignorará hasta que el plugin lo reescriba.`,
      ),
    );
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Array.isArray(raw.tools)) {
    return empty(
      L(
        "tools-catalog.json does not have the expected format { version, updatedAt, tools: [...] }; it will be ignored.",
        'tools-catalog.json no tiene el formato esperado { version, actualizado, tools: [...] }; se ignorará.',
      ),
    );
  }
  const tools = raw.tools
    .filter((t) => t && typeof t === "object" && typeof t.name === "string" && t.name.trim())
    .map((t) => {
      const entry = {
        name: String(t.name),
        short: shortName(t.name),
        origin: ["host", "mcp", "plugin"].includes(t.origin) ? t.origin : "host",
      };
      if (typeof t.mcp === "string" && t.mcp.trim()) entry.mcp = t.mcp.trim();
      return entry;
    });
  return {
    ok: true,
    exists: true,
    file,
    version: raw.version ?? 1,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
    tools,
  };
}

// ------------------------------------------------------------------ rule validation

/**
 * Validates a single rule (the one about to be added or edited). Returns a list of problems.
 * Accepts canonical (English) keys and the legacy Spanish ones.
 */
export function reviewNewRule(rule) {
  const problems = [];
  const model = String(rule.model ?? rule["modelo"] ?? "").trim();
  const writtenType = String(rule.type ?? rule["tipo"] ?? "").trim().toLowerCase();
  const type = normalizeType(writtenType) ?? writtenType;
  const destination = String(rule.destination ?? rule["destino"] ?? "").trim();

  if (!model) problems.push(L("missing --model", "falta --model"));
  else if (/\s/.test(model)) problems.push(L(`--model cannot contain spaces ("${model}")`, `--model no puede tener espacios ("${model}")`));

  if (!type) {
    problems.push(
      L(
        "missing --type (agent | model | external; aliases: perfil = agent, cambiar-modelo = model, proveedor = external)",
        'falta --type (agent | model | external; alias: perfil = agent, cambiar-modelo = model, proveedor = external)',
      ),
    );
  } else if (!RULE_TYPES.has(type)) {
    problems.push(
      L(
        `invalid --type "${writtenType}" (use "Use a profile" (agent) | "Change only the model" (model) | ` +
          `"Go to another provider" (external); aliases: perfil, cambiar-modelo, proveedor)`,
        `--type inválido "${writtenType}" (usa "Usar un perfil" (agent) | "Cambiar solo el modelo" (model) | ` +
          `"Salir a otro proveedor" (external); alias: perfil, cambiar-modelo, proveedor)`,
      ),
    );
  }

  if (!destination) problems.push(L("missing --destination", "falta --destination"));

  if (destination && type === "agent" && !RE_AGENT.test(destination)) {
    problems.push(
      L(
        `invalid destination for type ${typeName("agent")}: "${destination}" (it must be an agent name, without slashes)`,
        `destino inválido para tipo ${typeName("agent")}: "${destination}" (debe ser el nombre de un agente, sin barras)`,
      ),
    );
  }
  if (destination && type === "model" && !RE_PROVIDER_MODEL.test(destination)) {
    problems.push(
      L(
        `invalid destination for type ${typeName("model")}: "${destination}" (format "provider/model", a single slash)`,
        `destino inválido para tipo ${typeName("model")}: "${destination}" (formato "proveedor/modelo", una sola barra)`,
      ),
    );
  }
  if (destination && type === "external" && !RE_EXTERNAL.test(destination)) {
    problems.push(
      L(
        `invalid destination for type ${typeName("external")}: "${destination}" (format "provider/model" or "provider/")`,
        `destino inválido para tipo ${typeName("external")}: "${destination}" (formato "proveedor/modelo" o "proveedor/")`,
      ),
    );
  }

  const context = rule.context ?? rule["contexto"];
  if (context !== undefined && context !== null && context !== "") {
    const ctx = normalizeContext(context);
    if (!CONTEXTS.has(ctx)) {
      problems.push(L(`invalid --context "${context}" (use brief | full)`, `--context inválido "${context}" (usa brief | full)`));
    }
  }

  // Plan B: `fallback` is the canonical key; `respaldo` is accepted as a legacy alias.
  for (const key of ["fallback", "respaldo"]) {
    const value = rule[key];
    if (value === undefined || value === null || value === "") continue;
    if (!normalizePlanB(value)) {
      problems.push(
        L(
          `invalid --${key} "${value}" (use agent:NAME, ` +
            `model:provider/model or external:provider/model; the bare subagent name also works)`,
          `--${key === "fallback" ? "fallback" : key} inválido "${value}" (usa agent:NOMBRE, ` +
            `model:proveedor/modelo o external:proveedor/modelo; también vale el nombre del subagente a secas)`,
        ),
      );
    }
  }

  if (rule.id !== undefined && rule.id !== null && rule.id !== "") {
    if (!/^[A-Za-z0-9._:-]+$/.test(String(rule.id))) problems.push(L(`invalid --id "${rule.id}"`, `--id inválido "${rule.id}"`));
  }

  return problems;
}

/** Integrity review of the whole document. Returns a list of problem texts. */
export function reviewDocument(doc) {
  const problems = [];
  const ids = new Map();
  const keys = new Map();

  if (doc.version !== SCHEMA_VERSION) {
    problems.push(
      L(
        `unknown version ${JSON.stringify(doc.version)} (expected ${SCHEMA_VERSION})`,
        `version ${JSON.stringify(doc.version)} desconocida (se esperaba ${SCHEMA_VERSION})`,
      ),
    );
  }
  if (!Array.isArray(doc.rules) && !Array.isArray(doc["reglas"])) {
    problems.push(L('the "rules" property is not a list', 'la propiedad "rules" no es una lista'));
    return problems;
  }

  (doc.rules ?? doc["reglas"] ?? []).forEach((r, i) => {
    const label = r && typeof r === "object" && r.id ? L(`rule ${r.id}`, `regla ${r.id}`) : L(`rule #${i + 1}`, `regla #${i + 1}`);
    if (!r || typeof r !== "object" || Array.isArray(r)) {
      problems.push(L(`${label}: not an object`, `${label}: no es un objeto`));
      return;
    }
    const c = ruleFields(r);
    if (typeof c.id !== "string" || !c.id.trim()) {
      problems.push(L(`${label}: missing "id"`, `${label}: falta "id"`));
    } else if (ids.has(c.id)) {
      problems.push(L(`${label}: duplicate "id" (also in ${ids.get(c.id)})`, `${label}: "id" duplicado (también en ${ids.get(c.id)})`));
    } else {
      ids.set(c.id, label);
    }

    const model = c.model;
    if (!model) problems.push(L(`${label}: missing "model"`, `${label}: falta "model"`));
    else if (/\s/.test(model)) problems.push(L(`${label}: "model" contains spaces`, `${label}: "model" contiene espacios`));
    else if (!RE_PROVIDER_MODEL.test(model)) {
      problems.push(
        L(
          `${label}: "model" is not in "provider/model" format (a bare id is accepted, but it is ambiguous)`,
          `${label}: "model" no tiene formato "proveedor/modelo" (se aceptará por id suelto, pero es ambiguo)`,
        ),
      );
    }

    const type = c.type;
    if (!RULE_TYPES.has(type)) {
      problems.push(
        L(
          `${label}: invalid "type" (${JSON.stringify(r.type ?? r["tipo"])}); use "Use a profile" (agent), ` +
            `"Change only the model" (model) or "Go to another provider" (external)`,
          `${label}: "type" inválido (${JSON.stringify(r.type ?? r["tipo"])}); usa "Usar un perfil" (agent), ` +
            `"Cambiar solo el modelo" (model) o "Salir a otro proveedor" (external)`,
        ),
      );
    }

    const destination = c.destination;
    if (!destination) problems.push(L(`${label}: missing "destination"`, `${label}: falta "destination"`));
    else if (type === "agent" && !RE_AGENT.test(destination)) {
      problems.push(
        L(
          `${label}: "destination" is not a valid agent name (${JSON.stringify(destination)})`,
          `${label}: "destination" no es un nombre de agente válido (${JSON.stringify(destination)})`,
        ),
      );
    } else if (type === "model" && !RE_PROVIDER_MODEL.test(destination)) {
      problems.push(
        L(
          `${label}: "destination" is not in "provider/model" format (${JSON.stringify(destination)})`,
          `${label}: "destination" no tiene formato "proveedor/modelo" (${JSON.stringify(destination)})`,
        ),
      );
    } else if (type === "external" && !RE_EXTERNAL.test(destination)) {
      problems.push(
        L(
          `${label}: "destination" is neither in "provider/model" nor in "provider/" format (${JSON.stringify(destination)})`,
          `${label}: "destination" no tiene formato "proveedor/modelo" ni "proveedor/" (${JSON.stringify(destination)})`,
        ),
      );
    }

    const enabled = r.enabled ?? r["habilitada"];
    if (enabled !== undefined && typeof enabled !== "boolean") {
      problems.push(L(`${label}: "enabled" should be true/false`, `${label}: "enabled" debería ser true/false`));
    }
    const context = r.context ?? r["contexto"];
    if (context !== undefined && context !== null && !CONTEXTS.has(normalizeContext(context))) {
      problems.push(L(`${label}: invalid "context" (${JSON.stringify(context)})`, `${label}: "context" inválido (${JSON.stringify(context)})`));
    }
    if (context !== undefined && type && type !== "external") {
      problems.push(
        L(`${label}: "context" only applies to type ${typeName("external")}`, `${label}: "context" solo aplica a tipo ${typeName("external")}`),
      );
    }
    for (const key of ["fallback", "respaldo"]) {
      const value = r[key];
      if (value === undefined || value === null || value === "") continue;
      if (!normalizePlanB(value)) {
        problems.push(
          L(
            `${label}: invalid "${key}" (${JSON.stringify(value)}); use agent:NAME, ` +
              `model:provider/model or external:provider/model`,
            `${label}: "${key}" inválido (${JSON.stringify(value)}); usa agent:NOMBRE, ` +
              `model:proveedor/modelo o external:proveedor/modelo`,
          ),
        );
      }
    }

    if (model && type) {
      const key = `${normalizeModel(model)}|${type}`;
      if (keys.has(key)) {
        problems.push(
          L(`${label}: duplicate of ${keys.get(key)} (same model and type)`, `${label}: duplicado de ${keys.get(key)} (mismo modelo y tipo)`),
        );
      } else {
        keys.set(key, label);
      }
    }
  });

  return problems;
}

// ------------------------------------------------------------------ catalog and warnings

/**
 * Loads the providers/models declared in the folder's opencode.json (or .jsonc).
 * Returns a Map provider -> Set of model ids, or null if there is no readable file.
 */
export function loadProviders(dir) {
  for (const entryName of ["opencode.json", "opencode.jsonc"]) {
    const file = path.join(dir, entryName);
    if (!fs.existsSync(file)) continue;
    try {
      let rawText = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
      if (entryName.endsWith(".jsonc")) {
        // Strips block and line comments (enough for a config file).
        rawText = rawText.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      }
      const cfg = JSON.parse(rawText);
      const map = new Map();
      for (const [id, p] of Object.entries(cfg?.provider ?? {})) {
        const models = p && typeof p.models === "object" && p.models ? Object.keys(p.models) : [];
        map.set(id.toLowerCase(), new Set(models.map((m) => m.toLowerCase())));
      }
      return map;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Warnings that don't prevent using the rules: unknown model in opencode.json and rules
 * that point at an external provider (T3 Code), which the plugin delegates with `delegate_task`.
 * The external-provider ones are merely informational and are grouped by provider.
 */
export function documentWarnings(doc, dir) {
  const warnings = [];
  const providers = loadProviders(dir);
  if (!providers) {
    warnings.push(
      L(
        "opencode.json not found in the folder: the models cannot be checked",
        "no encuentro opencode.json en la carpeta: no se puede comprobar que los modelos existan",
      ),
    );
    return warnings;
  }
  const aliasIndexes = loadT3AliasIndex();
  const origins = new Set(t3Models().map((m) => originId(m).toLowerCase()));

  const modelExists = (ref) => {
    const slash = ref.indexOf("/");
    if (slash <= 0) return null; // bare id: can't be checked with certainty
    const provider = ref.slice(0, slash).toLowerCase();
    const id = ref.slice(slash + 1).toLowerCase();
    const models = providers.get(provider);
    if (!models) return false;
    return models.has(id) || [...models].some((m) => m.split("#")[0] === id);
  };

  // external provider -> ids of the rules that use it (a single warning per provider).
  const external = new Map();
  // Concrete external destinations used by rules, to check them against destinations.json.
  const usedExternals = [];

  for (const r of doc.rules) {
    const c = ruleFields(r);
    if (!c) continue;
    const label = c.id ? L(`rule ${c.id}`, `regla ${c.id}`) : L("rule", "regla");
    const type = c.type;
    // Old rules may use short T3 aliases. To validate them against the catalog
    // (and for the warnings) they are first resolved to the manifest's real slug.
    const destination = type === "external" ? normalizeExternalReference(c.destination, aliasIndexes) : c.destination;

    // Source model: it must exist in opencode.json or in a T3 provider (a warning, not an error).
    const modelOk = modelExists(c.model);
    if (modelOk === false && !origins.has(normalizeExternalReference(c.model, aliasIndexes).toLowerCase())) {
      warnings.push(
        L(
          `${label}: the model "${c.model}" is not among the models in opencode.json (needs a refresh?)`,
          `${label}: el modelo "${c.model}" no está en los modelos de opencode.json (¿falta refrescar?)`,
        ),
      );
    }

    if (type === "model" || type === "external") {
      const provider = destination.split("/")[0]?.toLowerCase() ?? "";
      if (type === "external") {
        if (provider && !providers.has(provider)) {
          const list = external.get(provider) ?? [];
          list.push(label);
          external.set(provider, list);
        }
        if (destination.includes("/")) usedExternals.push({ label, destination });
      } else if (provider && !providers.has(provider)) {
        warnings.push(L(`${label}: provider "${provider}" is not in opencode.json`, `${label}: proveedor "${provider}" no está en opencode.json`));
      } else {
        const destinationOk = modelExists(destination);
        if (destinationOk === false) {
          warnings.push(
            L(
              `${label}: the destination model "${destination}" is not in opencode.json`,
              `${label}: el modelo destino "${destination}" no está en opencode.json`,
            ),
          );
        }
      }
    }
  }

  for (const [provider, rules] of external) {
    warnings.push(
      L(
        `informational: external provider "${provider}" (${rules.length} rule(s): ${rules.join(", ")}) — ` +
          `not in opencode.json; it will be delegated with delegate_task / MCP t3-code`,
        `informativo: proveedor externo "${provider}" (${rules.length} regla(s): ${rules.join(", ")}) — ` +
          `no está en opencode.json; se delegará con delegate_task / MCP t3-code`,
      ),
    );
  }

  // Destination catalog: if it exists, an external destination that isn't in it can't be picked
  // in the per-conversation selector (a warning, not an error).
  const cat = loadDestinations(dir);
  if (cat.exists && !cat.error) {
    for (const u of usedExternals) {
      const i = u.destination.indexOf("/");
      const provider = u.destination.slice(0, i);
      const model = u.destination.slice(i + 1);
      if (externalInCatalog(cat.catalog, provider, model)) continue;
      warnings.push(
        L(
          `${u.label}: the external destination "${u.destination}" is not in ${cat.file} ` +
            `(the per-conversation selector will not offer it; refresh with \`delegations.mjs destinations --refresh\`)`,
          `${u.label}: el destino externo "${u.destination}" no está en ${cat.file} ` +
            `(el selector por conversación no lo ofrecerá; refresca con \`delegations.mjs destinations --refresh\`)`,
        ),
      );
    }
  }
  return warnings;
}

/**
 * Read-only catalog for the UI: models per provider (opencode.json) and agents
 * (.md files from agents/ and agent/ with the model from their frontmatter). `origins`: models of T3's
 * providers a conversation can run with, as written in a rule ({value, label, provider, driver}).
 */
export function catalog(dir) {
  const providers = loadProviders(dir);
  const models = [];
  if (providers) {
    for (const [provider, ids] of providers) {
      for (const id of [...ids].sort()) models.push(`${provider}/${id}`);
    }
    models.sort();
  }

  const agents = [];
  for (const sub of ["agents", "agent"]) {
    const folder = path.join(dir, sub);
    if (!fs.existsSync(folder)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(folder).filter((f) => f.toLowerCase().endsWith(".md"));
    } catch {
      continue;
    }
    for (const f of entries.sort()) {
      const entryName = f.replace(/\.md$/i, "");
      if (agents.some((a) => a.name === entryName)) continue; // agents/ wins over agent/
      const info = readFrontmatter(path.join(folder, f));
      agents.push({
        name: entryName,
        model: info.model ?? "",
        mode: info.mode ?? "",
        file: path.join(folder, f),
      });
    }
  }

  const origins = t3Models().map((m) => ({ value: originId(m), label: m.label, provider: m.provider, driver: m.driver }));
  return { models, agents: agents, origins };
}

/**
 * Minimal extract of the YAML frontmatter: only the top-level keys we care about
 * (model, mode, description). Deliberately not a general YAML parser.
 */
function readFrontmatter(file) {
  try {
    const text = fs.readFileSync(file, "utf8");
    const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!m) return {};
    const data = {};
    for (const line of m[1].split(/\r?\n/)) {
      const kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
      if (!kv) continue;
      const key = kv[1].toLowerCase();
      let value = kv[2].trim();
      if (!value) continue; // blocks (>) and nested lists are ignored
      value = value.replace(/^["']|["']$/g, "");
      if (key === "model") data.model = value;
      else if (key === "mode") data.mode = value;
    }
    return data;
  } catch {
    return {};
  }
}

// ------------------------------------------------------------------ operations

/** Finds rules by id or model. Returns {indices} or {error}. */
export function findRule(doc, criterion = {}) {
  const searchedId = criterion.id ? String(criterion.id) : "";
  const requestedModel = criterion.model ?? criterion["modelo"];
  const searchedModel = requestedModel ? normalizeModel(requestedModel) : "";
  if (!searchedId && !searchedModel) return { error: L("give --id ID or --model MODEL", "indica --id ID o --model MODEL") };
  const indexes = [];
  (doc.rules ?? doc["reglas"] ?? []).forEach((r, i) => {
    if (searchedId && String(r?.id ?? "") === searchedId) indexes.push(i);
    else if (!searchedId && searchedModel && normalizeModel(r?.model) === searchedModel) indexes.push(i);
  });
  if (!indexes.length) {
    return {
      error: searchedId
        ? L(`there is no rule with id "${searchedId}"`, `no hay ninguna regla con id "${searchedId}"`)
        : L(`there is no rule for "${requestedModel}"`, `no hay ninguna regla para "${requestedModel}"`),
    };
  }
  if (indexes.length > 1) {
    const idList = indexes.map((i) => doc.rules[i].id).join(", ");
    return {
      error: L(
        `there are ${indexes.length} rules for "${requestedModel}" (ids ${idList}). ` + `Repeat the command with --id to pick one.`,
        `hay ${indexes.length} reglas para "${requestedModel}" (ids ${idList}). ` + `Repite el comando con --id para elegir una.`,
      ),
    };
  }
  return { indexes: indexes };
}

/**
 * Adds a rule.
 * Returns {ok:true, id, rule, file, changed, backup} or {ok:false, problems|error}.
 */
export function add(dir, options, { dryRun = false } = {}) {
  // Accepts canonical (English) keys and the legacy Spanish ones.
  const op = {
    model: options.model ?? options["modelo"],
    type: options.type ?? options["tipo"],
    destination: options.destination ?? options["destino"],
    context: options.context ?? options["contexto"],
    fallback: options.fallback ?? options["respaldo"],
    enabled: options.enabled ?? options["habilitada"],
    note: options.note ?? options["nota"],
    id: options.id,
    force: options.force ?? options["forzar"],
  };
  const problems = reviewNewRule(op);
  if (problems.length) return { ok: false, problems };

  const { doc } = load(dir);
  const model = String(op.model).trim();
  const type = normalizeType(op.type) ?? String(op.type).trim().toLowerCase();
  const inputDestination = String(op.destination).trim();
  // A legacy short alias (e.g. `claudeAgent/opus`) is already stored with the manifest's slug.
  const destination = type === "external" ? normalizeExternalReference(inputDestination) : inputDestination;

  const same = doc.rules.filter(
    (r) =>
      normalizeModel(ruleFields(r)?.model) === normalizeModel(model) &&
      String(ruleFields(r)?.type ?? "").toLowerCase() === type,
  );
  if (same.length && !op.force) {
    const idList = same.map((r) => r.id).join(", ");
    return {
      ok: false,
      error: L(
        `a rule for "${model}" of type ${typeName(type)} already exists (id ${idList}). ` +
          `Use --force to add another identical one or edit the existing one.`,
        `ya existe una regla para "${model}" de tipo ${typeName(type)} (id ${idList}). ` +
          `Usa --force para añadir otra igual o modifica la existente.`,
      ),
    };
  }

  const used = new Set(doc.rules.map((r) => String(r?.id ?? "")));
  let id = op.id ? String(op.id) : "";
  if (id) {
    if (used.has(id)) return { ok: false, error: L(`the id "${id}" already exists`, `el id "${id}" ya existe`) };
  } else {
    id = newRuleId(used);
  }

  const rule = { id, model: model, type: type, destination: destination };
  if (type === "external") rule.context = op.context ? normalizeContext(op.context) : "brief";
  // Plan B: a single canonical key (`fallback`).
  if (op.fallback) rule.fallback = String(op.fallback);
  rule.enabled = op.enabled !== false;
  if (op.note) rule.note = String(op.note);

  doc.rules.push(rule);
  const res = save(dir, doc, { dryRun });
  return { ok: true, id, rule: rule, file: res.file, changed: res.changed, backup: res.backup };
}

/**
 * Edits an existing rule (by id). `changes` is partial; the id doesn't change.
 * Returns {ok:true, rule, file, changed, backup} or {ok:false, problems|error}.
 */
export function editRule(dir, id, changes, { dryRun = false } = {}) {
  const { doc } = load(dir);
  const idx = doc.rules.findIndex((r) => String(r?.id ?? "") === String(id));
  if (idx < 0) return { ok: false, error: L(`there is no rule with id "${id}"`, `no hay ninguna regla con id "${id}"`) };

  const previousRule = doc.rules[idx];
  const c = ruleFields(previousRule);
  const type = normalizeType(changes.type ?? changes["tipo"] ?? c.type) ?? String(changes.type ?? changes["tipo"] ?? c.type ?? "").trim().toLowerCase();
  const model = String(changes.model ?? changes["modelo"] ?? c.model ?? "").trim();
  const inputDestination = String(changes.destination ?? changes["destino"] ?? c.destination ?? "").trim();
  const destination = type === "external" ? normalizeExternalReference(inputDestination) : inputDestination;

  const candidate = { id: previousRule.id, model: model, type: type, destination: destination };
  if (type === "external") {
    candidate.context = normalizeContext(changes.context ?? changes["contexto"] ?? c.context) || "brief";
  }
  const fallback = String(changes.fallback ?? changes["respaldo"] ?? c.fallback ?? "").trim();
  if (fallback) candidate.fallback = fallback;
  candidate.enabled = (changes.enabled ?? changes["habilitada"] ?? c.enabled) !== false;
  const note = String(changes.note ?? changes["nota"] ?? c.note ?? "");
  if (note) candidate.note = note;

  const problems = reviewNewRule(candidate);
  if (problems.length) return { ok: false, problems };

  // Exact duplicate (model + type) against the other rules.
  const other = doc.rules.find((r, i) => {
    if (i === idx) return false;
    const o = ruleFields(r);
    return normalizeModel(o?.model) === normalizeModel(model) && String(o?.type ?? "").toLowerCase() === type;
  });
  if (other) {
    return {
      ok: false,
      error: L(
        `another rule for "${model}" of type ${typeName(type)} already exists (id ${other.id}). ` +
          `Edit that one or change the model/type.`,
        `ya existe otra regla para "${model}" de tipo ${typeName(type)} (id ${other.id}). ` +
          `Edita esa o cambia el modelo/tipo.`,
      ),
    };
  }

  doc.rules[idx] = candidate;
  const res = save(dir, doc, { dryRun });
  return { ok: true, rule: candidate, file: res.file, changed: res.changed, backup: res.backup };
}

/** Removes a rule by id or model. */
export function remove(dir, criterion, { dryRun = false } = {}) {
  const { doc } = load(dir);
  const b = findRule(doc, criterion);
  if (b.error) return { ok: false, error: b.error };
  const [i] = b.indexes;
  const removed = doc.rules[i];
  doc.rules.splice(i, 1);
  const res = save(dir, doc, { dryRun });
  return { ok: true, removed: removed, file: res.file, backup: res.backup };
}

/** Enables or disables a rule. */
export function setEnabled(dir, criterion, enable, { dryRun = false } = {}) {
  const { doc } = load(dir);
  const b = findRule(doc, criterion);
  if (b.error) return { ok: false, error: b.error };
  const [i] = b.indexes;
  const rule = doc.rules[i];
  const before = rule.enabled !== false;
  if (before === enable) return { ok: true, id: rule.id, changed: false, alreadyPresent: true };
  rule.enabled = enable;
  const res = save(dir, doc, { dryRun });
  return { ok: true, id: rule.id, rule: rule, changed: res.changed, backup: res.backup };
}

/** Summary + validation of the document (what `validate` and the UI use). */
export function validate(dir) {
  const { doc, exists, file } = load(dir);
  const problems = reviewDocument(doc);
  const warnings = documentWarnings(doc, dir);
  const active = doc.rules.filter((r) => r?.enabled !== false).length;
  return { doc, file, exists, total: doc.rules.length, active: active, problems, warnings };
}

/** Exports the rules to another path. */
export function exportRules(dir, destination, { dryRun = false } = {}) {
  const { doc, file } = load(dir);

  // If the path is an existing folder (or ends in a separator), write inside it.
  let filePath = path.resolve(destination);
  if (/[\\/]$/.test(destination) || (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory())) {
    filePath = path.join(filePath, "delegations.json");
  }
  if (filePath === file) {
    throw new CoreError(L("the export path is the managed file itself", "la ruta de exportación es el propio fichero gestionado"));
  }

  const content = JSON.stringify(doc, null, 2) + "\n";
  const wouldChange = writeAtomic(filePath, content, { dryRun: true });
  let backup = null;
  if (wouldChange) {
    backup = copyBackup(filePath, dryRun);
    writeAtomic(filePath, content, { dryRun });
  }
  return { origin: file, destination: filePath, rules: doc.rules.length, changed: wouldChange, backup };
}

/**
 * Imports rules from a file, merging without duplicating.
 * Returns {ok, added, conflicts, total, file, backup}; ok=false if nothing was added
 * and there were conflicts.
 */
export function importRules(dir, origin, { dryRun = false } = {}) {
  const filePath = path.resolve(origin);
  if (!fs.existsSync(filePath)) throw new CoreError(L(`${filePath} does not exist`, `no existe ${filePath}`));

  let incoming;
  try {
    incoming = JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new CoreError(L(`${filePath} is not valid JSON (${err.message})`, `${filePath} no es JSON válido (${err.message})`));
  }
  return importRulesFrom(dir, incoming, { dryRun, originLabel: path.basename(filePath) });
}

/**
 * Imports an already-parsed list of rules (used by the UI, which receives the JSON over HTTP).
 * Accepts { version, rules } (legacy `reglas` too) or a bare list.
 */
export function importRulesFrom(dir, incoming, { dryRun = false, originLabel: originLabel = "import" } = {}) {
  const incomingRules = Array.isArray(incoming)
    ? incoming
    : Array.isArray(incoming?.rules)
      ? incoming.rules
      : incoming?.["reglas"];
  if (!Array.isArray(incomingRules)) {
    throw new CoreError(
      L(
        `${originLabel} contains no "rules" (list) and is not a list of rules`,
        `${originLabel} no contiene "rules" (lista) ni es una lista de reglas`,
      ),
    );
  }

  const { doc } = load(dir);
  const aliasIndexes = loadT3AliasIndex();
  const keys = new Map(
    doc.rules.map((r, i) => {
      const c = ruleFields(r);
      return [`${normalizeModel(c?.model)}|${String(c?.type ?? "").toLowerCase()}`, i];
    }),
  );
  const ids = new Set(doc.rules.map((r) => String(r?.id ?? "")));

  const added = [];
  const conflicts = [];

  incomingRules.forEach((r, i) => {
    const label =
      r && typeof r === "object" && r.id
        ? L(`rule ${r.id}`, `regla ${r.id}`)
        : L(`rule #${i + 1} of ${originLabel}`, `regla #${i + 1} de ${originLabel}`);
    if (!r || typeof r !== "object" || Array.isArray(r)) {
      conflicts.push(L(`${label}: not an object`, `${label}: no es un objeto`));
      return;
    }
    const c = ruleFields(r);
    const model = c.model;
    // An alias (`perfil`, `proveedor`…) is stored with its internal id: otherwise the imported
    // rule would end up with a type the plugin doesn't recognize.
    const type = normalizeType(c.type) ?? c.type;
    const inputDestination = c.destination;
    const destination =
      normalizeType(type) === "external"
        ? normalizeExternalReference(inputDestination, aliasIndexes)
        : inputDestination;
    const problems = reviewNewRule({ model: model, type: type, destination: destination, fallback: c.fallback });
    if (problems.length) {
      conflicts.push(`${label}: ${problems.join("; ")}`);
      return;
    }
    const key = `${normalizeModel(model)}|${type}`;
    if (keys.has(key)) {
      const existingId = doc.rules[keys.get(key)]?.id;
      conflicts.push(
        L(
          `${label}: a rule for "${model}" type "${type}" already exists (id ${existingId}); not imported`,
          `${label}: ya existe una regla para "${model}" tipo "${type}" (id ${existingId}); no se importa`,
        ),
      );
      return;
    }
    let id = typeof r.id === "string" && r.id.trim() ? r.id.trim() : "";
    if (id && ids.has(id)) {
      const newKey = newRuleId(ids);
      conflicts.push(
        L(
          `${label}: id "${id}" already used by another rule; imported as "${newKey}"`,
          `${label}: id "${id}" ya usado por otra regla; se importa como "${newKey}"`,
        ),
      );
      id = newKey;
    } else if (!id) {
      id = newRuleId(ids);
    }
    ids.add(id);
    const rule = { id, model: model, type: type, destination: destination };
    if (type === "external") {
      rule.context = CONTEXTS.has(normalizeContext(c.context)) ? normalizeContext(c.context) : "brief";
    }
    // Plan B: a single canonical key (`fallback`); it used to be lost on import.
    if (c.fallback) rule.fallback = c.fallback;
    rule.enabled = c.enabled !== false;
    if (c.note) rule.note = c.note;
    doc.rules.push(rule);
    keys.set(key, doc.rules.length - 1);
    added.push(id);
  });

  const res = added.length ? save(dir, doc, { dryRun }) : { file: rulesFilePath(dir), backup: null };
  // 0 imported with any conflict = failure (nothing to merge).
  const ok = added.length > 0 || conflicts.length === 0;
  return { ok, added, conflicts, total: doc.rules.length, file: res.file, backup: res.backup };
}

/** Summary of the document for `list`. */
export function listRules(dir) {
  const { doc, exists, file } = load(dir);
  const rules = doc.rules.map((r) => ({ ...r }));
  return {
    file,
    exists,
    version: doc.version,
    rules,
    total: rules.length,
    active: rules.filter((r) => r?.enabled !== false).length,
  };
}

// ------------------------------------------------------------------ destinations (catalog)
//
// Catalog of destinations that can be delegated to in ONE specific conversation. It is the list
// the plugin offers the model when the `askDestination` setting is active.
//
// Format of destinations.json (version 1):
//
//   { "version": 1, "updatedAt": "2026-01-01T00:00:00.000Z", "source": "t3",
//     "local":    [ { "agent": "executor-deepseek", "model": "refuseless/..." } ],
//     "external": [ { "providerInstanceId": "claudeAgent", "model": "claude-opus-5-5",
//                     "label": "Claude Opus 5.5" } ] }
//
// (Older files may carry `actualizado`/`fuente`/`locales`/`externos`/`etiqueta`: they are read too.)
//
// Origin of each list:
//   local     agents/*.md (and agent/*.md) in the configuration folder: agent + model.
//   external  ~/.t3/userdata/settings.json (providerInstances with enabled !== false), the providers
//             T3 turns on by default and their models (~/.t3/caches/<provider>.json, see t3Models) or,
//             without them, ~/.t3/userdata/model-manifest.json (models with status "current").
//
// The catalog always uses the manifest's real slug as the canonical id. T3's short aliases
// (`opus`, `sonnet`, `haiku`, `fable`) are not listed as entries of their own: they are normalized to
// their slug at runtime with `loadT3AliasIndex` / `normalizeExternalReference`,
// so as not to break rules, session destinations or old `destinations.json` files.
//
// Entries with "manual": true belong to the user: they are always kept on refresh.

/** T3 Code data folder. `ABLITERATED_OPTIMIZER_T3_DIR` overrides it (tests and portability). */
export function resolveT3Dir() {
  const forced = process.env.ABLITERATED_OPTIMIZER_T3_DIR;
  if (forced && String(forced).trim()) return path.resolve(String(forced).trim());
  return path.join(os.homedir(), ".t3", "userdata");
}

// ------------------------------------------------------------------ interface language
//
// What a person reads (web UI, CLI, installer, chat notices) is shown in Spanish when T3 Code is set
// to Spanish, and in English otherwise. What a model reads (prompts, tool descriptions) is English only.
// Order: `ABLITERATED_OPTIMIZER_LANG` (es|en) > T3's client-settings.json "language" (not "auto") >
// operating system language (systemLocale()).

export const LANGUAGE_ENV = "ABLITERATED_OPTIMIZER_LANG";

/** Path of T3 Code's client settings (where its interface language is stored). */
export function t3ClientSettingsPath(t3Dir = resolveT3Dir()) {
  return path.join(t3Dir, "client-settings.json");
}

/**
 * "es" for any Spanish locale (es, es-ES, es_MX, es-419…) and for the other languages of Spain
 * (Catalan/Valencian ca, Basque eu, Galician gl), whose speakers read Spanish; "en" for anything else.
 */
export function pickLanguage(locale) {
  return /^(?:es|ca|eu|gl)(?:[-_]|$)/i.test(String(locale ?? "").trim()) ? "es" : "en";
}

let languageCache = { file: "", mtimeMs: -1, lang: "" };

let systemLocaleCache = null;

/**
 * Language of the operating system ("es-ES", "en-US"…), asked to the system itself: Windows
 * display language (registry), macOS AppleLanguages, then LC_ALL/LC_MESSAGES/LANG and Intl.
 * (Intl alone is not reliable: some runtimes always report en-US.) Cached per process.
 */
export function systemLocale() {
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

/** Language of the interface: "es" or "en". Cached by the settings file mtime. */
export function uiLanguage() {
  const forced = process.env[LANGUAGE_ENV];
  if (forced && String(forced).trim()) return pickLanguage(forced);
  const file = t3ClientSettingsPath();
  let mtimeMs = -2;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    // no T3 settings: fall back to the system locale
  }
  if (languageCache.file === file && languageCache.mtimeMs === mtimeMs && languageCache.lang) return languageCache.lang;
  let chosen = "";
  if (mtimeMs >= 0) {
    const doc = readJsonTolerant(file);
    const value = doc && typeof doc === "object" ? String(doc.language ?? "").trim() : "";
    if (value && value.toLowerCase() !== "auto") chosen = pickLanguage(value);
  }
  if (!chosen) chosen = pickLanguage(systemLocale());
  languageCache = { file, mtimeMs, lang: chosen };
  return chosen;
}

/** Picks the text for the interface language: `L("Saved", "Guardado")`. */
export function L(en, es) {
  return uiLanguage() === "es" ? es : en;
}

// ------------------------------------------------------------------ legacy keys in our own files
//
// Versions before 3.1 wrote some of our own files (plans, session context, capabilities, destinations,
// T3 panel state, coordination locks…) with Spanish keys. They are read with the English names: a key
// is renamed only when the English one is not already there. Apply ONLY to files this project writes,
// never to opencode.json or T3's settings.
export const LEGACY_DATA_KEYS = {
  valor: "value",
  nombre: "name",
  enCursoDesde: "runningSince",
  motivo: "reason",
  sesId: "sessionId",
  sesion: "session",
  tarea: "task",
  cambiado: "changed",
  confirmadoEn: "confirmedAt",
  versionT3: "t3Version",
  lanzadas: "launched",
  agentes: "agents",
  accion: "action",
  subagentes: "subagents",
  pares: "pairs",
  proveedor: "provider",
  creada: "createdAt",
  creado: "createdAt",
  arbol: "tree",
  capacidades: "capabilities",
  planDestino: "planDestination",
  hijos: "children",
  contenido: "content",
  regla: "rule",
  salida: "output",
  cambios: "changes",
  hilo: "thread",
  padre: "parent",
  ahora: "now",
  texto: "text",
  reglaId: "ruleId",
  carpeta: "folder",
  actualizada: "updatedAt",
  detalle: "detail",
  trabajo: "job",
  ruta: "path",
  ultimoPromptEn: "lastPromptAt",
  planPendiente: "planPending",
  planEditado: "planEdited",
  avisado: "notified",
  hecho: "done",
  servidor: "server",
  planes: "plans",
  paquete: "packageDir",
  pedido: "requested",
  errores: "errors",
  activas: "active",
  entrada: "entry",
  planResumen: "planSummary",
  maxReintentos: "maxRetries",
  conversaciones: "conversations",
  permitidas: "allowed",
  planCerrado: "planClosed",
  ficheros: "files",
  marca: "mark",
  omitido: "skipped",
  iniciado: "started",
  desactualizado: "outdated",
  espera: "wait",
  planificarSiempre: "alwaysPlan",
  sugerido: "suggested",
  puerto: "port",
  puedeReconstruir: "canRebuild",
  ajustesError: "settingsError",
  porque: "why",
  esperando: "waiting",
  compilado: "builtAt",
  respaldo: "fallback",
  comando: "command",
  instaladoEn: "installedAt",
  proveedores: "providers",
  proyecto: "project",
  duracionMs: "durationMs",
  huella: "fingerprint",
  inicio: "start",
  limite: "limit",
  versionCompilada: "builtVersion",
  delegacionDirecta: "directDelegation",
  forzado: "forced",
  proyectos: "projects",
  rechazada: "rejected",
  planParalelo: "parallelPlan",
  confirmado: "confirmed",
  coste: "cost",
  apagarConT3: "stopWithT3",
  planSinActividadMs: "planIdleMs",
  planMaxReintentos: "planMaxRetries",
  cabecera: "header",
  sinHuella: "noFingerprint",
  fecha: "date",
  tamano: "size",
  borrados: "removed",
  inicioDatos: "dataStart",
  terminado: "finishedAt",
  planHilosT3: "planT3Threads",
  preguntarDestino: "askDestination",
  respaldoRechazo: "refusalFallback",
  caido: "down",
  ocupado: "busy",
  respaldoAuto: "autoFallback",
  destino: "destination",
  planRuta: "planPath",
  planAviso: "planNotice",
  exportados: "exported",
  refrescada: "refreshed",
  estadoArchivo: "stateFile",
  quitada: "removed",
  habilitado: "enabled",
  atendido: "handled",
  rol: "role",
  etiqueta: "label",
  abrirUi: "openUi",
  desde: "since",
  revisadas: "reviewed",
  nombres: "names",
  forzadas: "forcedOnes",
  restante: "remaining",
  yaEstaba: "alreadyPresent",
  hija: "child",
  reintento: "retry",
  transcurridoMs: "elapsedMs",
  preguntado: "asked",
  respuesta: "response",
  encontradaEnOpenCode: "foundInOpenCode",
  iniciadoEn: "startedAt",
  delegacion: "delegation",
  hijo: "child",
  modelo: "model",
  estadoPlan: "planState",
  intento: "attempt",
  hora: "time",
  comprobado: "verified",
  modeloFalta: "modelMissing",
  modeloEspacios: "modelSpaces",
  ajustesArchivo: "settingsFile",
  nota: "note",
  abandonada: "abandoned",
  fusionado: "merged",
  generado: "generated",
  resultado: "result",
  resumen: "summary",
  entradas: "entries",
  fichero: "file",
  antes: "before",
  contexto: "context",
  sinNombre: "noName",
  reglas: "rules",
  ajustes: "settings",
  catalogo: "catalog",
  destinos: "destinations",
  planTareas: "planTasks",
  reabrir: "reopen",
  tareas: "tasks",
  titulo: "title",
  estado: "status",
  orden: "order",
  cuerpo: "body",
  sesionHija: "childSession",
  viaHija: "viaChild",
  reintentos: "retries",
  datos: "data",
  modo: "mode",
  infoHilo: "threadInfo",
  sesOpenCode: "openCodeSession",
  mensajes: "messages",
  rutaAjustesT3: "t3SettingsPath",
  escritos: "written",
  archivos: "files",
  parejas: "pairResults",
  clave: "key",
  rechazo: "refusal",
  reserva: "reserve",
  siempre: "always",
  paralelo: "parallel",
  en: "at",
  fin: "end",
  subagenteDefecto: "defaultSubagent",
  respetarAgentes: "respectedAgents",
  patronesRechazo: "refusalPatterns",
  paresPorDefecto: "defaultPairs",
  corrupto: "corrupt",
  corto: "short",
  directa: "direct",
  edad: "age",
  ejemplo: "example",
  existia: "existed",
  firma: "signature",
  frase: "phrase",
  indice: "index",
  indices: "indexes",
  lote: "batch",
  mejoras: "improvements",
  otro: "other",
  pista: "hint",
  protocolo: "protocol",
  raiz: "root",
  resto: "rest",
  sustituta: "substitute",
  trozo: "fragment",
  turno: "turn",
  vigia: "watchdog",
  zombi: "zombie",
  alternativa: "alternative",
  arranque: "startup",
  codigo: "code",
  colores: "colors",
  legible: "readable",
  parejaAuto: "autoPair",
};

/** Returns a copy of `value` with legacy Spanish keys renamed (recursively). */
export function migrateLegacyKeys(value, table = LEGACY_DATA_KEYS) {
  if (Array.isArray(value)) return value.map((v) => migrateLegacyKeys(v, table));
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    const target = Object.prototype.hasOwnProperty.call(table, k) ? table[k] : k;
    if (target !== k && Object.prototype.hasOwnProperty.call(value, target)) continue;
    out[target] = migrateLegacyKeys(v, table);
  }
  return out;
}

export function destinationsPath(dir) {
  return path.join(dir, "destinations.json");
}

/** Reads a JSON without ever throwing: null if it doesn't exist, can't be read or is corrupt. */
function readJsonTolerant(file) {
  try {
    const rawText = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    if (!rawText.trim()) return null;
    return JSON.parse(rawText);
  } catch {
    return null;
  }
}

/** Empty destinations document. */
export function emptyDestinations() {
  return { version: DESTINATIONS_VERSION, updatedAt: null, source: "t3", local: [], external: [] };
}

/** Normalizes a local entry; null if invalid. Accepts `agent`/`agente` and `model`/`modelo`. */
function normalizeLocal(e) {
  if (!e || typeof e !== "object" || Array.isArray(e)) return null;
  const agent = String(e.agent ?? e["agente"] ?? "").trim();
  if (!agent || !RE_AGENT.test(agent)) return null;
  const model = String(e.model ?? e["modelo"] ?? "").trim();
  const output = { agent, model };
  if (e.manual === true) output.manual = true;
  const label = e.label ?? e["etiqueta"];
  if (label) output.label = String(label).trim();
  return output;
}

/** Normalizes an external entry; null if invalid. Accepts `model`/`modelo` and `label`/`etiqueta`. */
function normalizeExternal(e) {
  if (!e || typeof e !== "object" || Array.isArray(e)) return null;
  const providerInstanceId = String(e.providerInstanceId ?? "").trim();
  if (!providerInstanceId || providerInstanceId.includes("/")) return null;
  const model = String(e.model ?? e["modelo"] ?? "").trim();
  const output = {
    providerInstanceId,
    model,
    label: String(e.label ?? e["etiqueta"] ?? model).trim(),
  };
  if (e.manual === true) output.manual = true;
  return output;
}

/** Normalizes a whole destinations document (tolerant: discards whatever doesn't fit). */
export function normalizeDestinations(raw) {
  const doc = emptyDestinations();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return doc;
  // Legacy Spanish keys (`actualizado`, `fuente`, `locales`, `externos`) are read too.
  const updatedAt = raw.updatedAt ?? raw["actualizado"];
  const source = raw.source ?? raw["fuente"];
  const rawLocal = raw.local ?? raw["locales"];
  const rawExternal = raw.external ?? raw["externos"];
  if (updatedAt) doc.updatedAt = String(updatedAt);
  if (source) doc.source = String(source);
  const local = Array.isArray(rawLocal) ? rawLocal.map(normalizeLocal).filter(Boolean) : [];
  const external = Array.isArray(rawExternal) ? rawExternal.map(normalizeExternal).filter(Boolean) : [];
  doc.local = local;
  doc.external = external;
  return doc;
}

/**
 * Reads destinations.json without breaking anything:
 *   - doesn't exist -> empty catalog (exists:false, error:null)
 *   - corrupt       -> empty catalog + error with the reason (the caller warns and carries on)
 */
export function loadDestinations(dir) {
  const file = destinationsPath(dir);
  if (!fs.existsSync(file)) return { exists: false, file, catalog: emptyDestinations(), error: null };
  let rawText;
  try {
    rawText = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  } catch (err) {
    return { exists: true, file, catalog: emptyDestinations(), error: L(`cannot be read: ${err.message}`, `no se puede leer: ${err.message}`) };
  }
  if (!rawText.trim()) return { exists: true, file, catalog: emptyDestinations(), error: null };
  let raw;
  try {
    raw = migrateLegacyKeys(JSON.parse(rawText));
  } catch (err) {
    return {
      exists: true,
      file,
      catalog: emptyDestinations(),
      error: L(
        `${file} is not valid JSON (${err.message}); only the rules will be used`,
        `${file} no es JSON válido (${err.message}); se usarán solo las reglas`,
      ),
    };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      exists: true,
      file,
      catalog: emptyDestinations(),
      error: L(`${file} does not contain a JSON object`, `${file} no contiene un objeto JSON`),
    };
  }
  const catalog = normalizeDestinations(raw);
  // Backward compatibility: an old `destinations.json` may carry `claudeAgent/opus`.
  // It is canonicalized on read (without rewriting the file) and deduplicated against its real slug.
  catalog.external = canonicalizeExternals(catalog.external, loadT3AliasIndex());
  return { exists: true, file, catalog, error: null };
}

/** Local agents in the configuration folder (agents/ wins over agent/). */
function localAgents(dir) {
  const list = [];
  for (const sub of ["agents", "agent"]) {
    const folder = path.join(dir, sub);
    if (!fs.existsSync(folder)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(folder).filter((f) => f.toLowerCase().endsWith(".md"));
    } catch {
      continue;
    }
    for (const f of entries.sort()) {
      const agent = f.replace(/\.md$/i, "");
      if (list.some((a) => a.agent.toLowerCase() === agent.toLowerCase())) continue;
      const info = readFrontmatter(path.join(folder, f));
      list.push({ agent, model: info.model ?? "" });
    }
  }
  return list;
}

/**
 * Every model of the providers usable in T3 Code: [{provider, driver, model, label, legacy}].
 *
 * T3 leaves the state of each provider in ~/.t3/caches/<provider>.json, with its real models, and
 * rewrites it when one is installed, enabled or signs in: a new provider shows up by itself.
 * settings.json only holds what the user has changed, and wins for what it disables. Without a model
 * list in the cache, the manifest's is used.
 */
export function t3Models(t3Dir = resolveT3Dir()) {
  const settings = readJsonTolerant(path.join(t3Dir, "settings.json"));
  const manifest = readJsonTolerant(path.join(t3Dir, "model-manifest.json"));
  const configured = settings?.providerInstances && typeof settings.providerInstances === "object" ? settings.providerInstances : {};
  const providers = manifest?.manifest?.providers ?? manifest?.providers ?? {};
  const cachesDir = path.join(path.dirname(path.resolve(t3Dir)), "caches");
  let cached = [];
  try {
    cached = fs.readdirSync(cachesDir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
  } catch {}
  const output = [];
  const seen = new Set();
  for (const id of new Set([...Object.keys(configured), ...cached])) {
    const instance = configured[id];
    const cache = readJsonTolerant(path.join(cachesDir, `${id}.json`));
    if (instance?.enabled === false || cache?.enabled === false || cache?.installed === false) continue;
    // Known only by its cache: it has to be a provider, enabled and installed.
    if (!instance && !(cache?.enabled === true && cache.installed === true)) continue;
    const driver = String(instance?.driver ?? cache?.driver ?? id).trim();
    const own = Array.isArray(cache?.models) ? cache.models : [];
    const fromManifest = (providers[driver] ?? providers[id])?.models;
    const list = own.length ? own : Array.isArray(fromManifest) ? fromManifest : [];
    for (const m of list) {
      const model = String(m?.slug ?? "").trim();
      // Defensive: an empty or redacted slug (T3 did that at some point during development) can't be
      // sent. The "visible" text is checked (without spaces or zero-width characters).
      if (!model.replace(/[\u200b-\u200f\u2060\ufeff\s]/g, "") || /redacted/i.test(model)) continue;
      const key = `${id}/${model}`.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const legacy = own.length ? m.isLegacy === true : String(m.status ?? "").toLowerCase() !== "current";
      output.push({ provider: id, driver, model, label: String(m.name ?? model).trim(), legacy });
    }
  }
  return output;
}

/** How a T3 model is written as the origin of a rule. OpenCode's already carry their provider ("refuseless/…"). */
const originId = (m) => (m.driver === "opencode" ? m.model : `${m.provider}/${m.model}`);

/**
 * External destinations: what T3 Code has configured. Returns {external, warnings}. Tolerates nothing
 * existing: in that case the list comes out empty and a warning is given (the catalog is still valid).
 *
 * Only real slugs, without legacy models nor aliases (those are resolved on read), and without
 * OpenCode's: they are offered as `model:`.
 */
function t3Externals(t3Dir) {
  const warnings = [];
  const settingsFile = path.join(t3Dir, "settings.json");
  const manifestFile = path.join(t3Dir, "model-manifest.json");
  const readable = (file) => {
    const doc = readJsonTolerant(file);
    return Boolean(doc) && typeof doc === "object";
  };
  if (!readable(settingsFile)) {
    warnings.push(
      L(
        `${settingsFile} not found: the catalog will only have local destinations`,
        `no encuentro ${settingsFile}: el catálogo solo tendrá destinos locales`,
      ),
    );
  }
  if (!readable(manifestFile)) {
    warnings.push(
      L(
        `${manifestFile} not found: the models of each provider cannot be listed`,
        `no encuentro ${manifestFile}: no se pueden listar los modelos de cada proveedor`,
      ),
    );
  }
  const external = t3Models(t3Dir)
    .filter((m) => !m.legacy && m.driver !== "opencode")
    .map((m) => ({ providerInstanceId: m.provider, model: m.model, label: m.label }))
    .sort((a, b) =>
      a.providerInstanceId === b.providerInstanceId
        ? a.model.localeCompare(b.model)
        : a.providerInstanceId.localeCompare(b.providerInstanceId),
    );
  return { external, warnings };
}

/**
 * Regenerates the catalog from T3 + agents/ and merges it with the current destinations.json,
 * ALWAYS keeping the user's manual entries. Doesn't write: `refreshDestinations`
 * does that.
 */
export function generateDestinations(dir, { t3Dir } = {}) {
  const previous = loadDestinations(dir);
  const t3Folder = t3Dir ?? resolveT3Dir();
  const { external, warnings } = t3Externals(t3Folder);

  const manualLocals = previous.catalog.local.filter((e) => e.manual === true);
  const manualExternals = previous.catalog.external.filter((e) => e.manual === true);

  const localKeys = new Set(manualLocals.map((e) => e.agent.toLowerCase()));
  const local = [...manualLocals];
  for (const e of localAgents(dir)) {
    if (localKeys.has(e.agent.toLowerCase())) continue;
    localKeys.add(e.agent.toLowerCase());
    local.push(e);
  }

  const externalKeys = new Set(manualExternals.map((e) => `${e.providerInstanceId}/${e.model}`.toLowerCase()));
  const externalList = [...manualExternals];
  for (const e of external) {
    const key = `${e.providerInstanceId}/${e.model}`.toLowerCase();
    if (externalKeys.has(key)) continue;
    externalKeys.add(key);
    externalList.push(e);
  }

  return {
    doc: {
      version: DESTINATIONS_VERSION,
      updatedAt: new Date().toISOString(),
      source: "t3",
      local,
      external: externalList,
    },
    warnings,
    t3Dir: t3Folder,
    existed: previous.exists,
  };
}

/**
 * Regenerates and saves destinations.json (atomic + backup). Returns {ok, doc, file, changed,
 * backup, warnings, t3Dir}.
 */
export function refreshDestinations(dir, { dryRun = false, t3Dir } = {}) {
  const previous = loadDestinations(dir);
  if (previous.error) {
    // A corrupt destinations.json is not overwritten: it could contain unrecoverable manual entries.
    return {
      ok: false,
      error: L(
        `${previous.error}. The file was not touched: fix it or delete it to regenerate it.`,
        `${previous.error}. No se ha tocado el fichero: corrígelo o bórralo para regenerarlo.`,
      ),
      file: previous.file,
    };
  }
  const { doc, warnings, t3Dir: t3Folder } = generateDestinations(dir, { t3Dir });
  const res = saveTo(destinationsPath(dir), doc, { dryRun });
  return { ok: true, doc, file: res.file, changed: res.changed, backup: res.backup, warnings, t3Dir: t3Folder };
}

/**
 * Brings the external destinations up to date if T3's providers have changed (one installed, removed,
 * disabled…), and the model of each local subagent. Only on a catalog generated from T3, and never with T3's files missing. Returns whether it wrote.
 */
export function syncDestinations(dir, { t3Dir } = {}) {
  const { exists, error, catalog: current } = loadDestinations(dir);
  if (!exists || error || current.source !== "t3") return false;
  const { doc, warnings } = generateDestinations(dir, { t3Dir });
  if (warnings.length) return false;
  const models = new Map(localAgents(dir).map((a) => [a.agent, a.model]));
  const local = current.local.map((e) => (e.manual === true || !models.get(e.agent) ? e : { ...e, model: models.get(e.agent) }));
  if (JSON.stringify([local, doc.external]) === JSON.stringify([current.local, current.external])) return false;
  return saveTo(destinationsPath(dir), { ...doc, local }).changed;
}

/** Folders where OpenCode may keep its data (opencode.db, auth.json). */
export function opencodeDataDirs() {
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

/** Does OpenCode's database (also written by T3 Code) hold an active Refuseless credential? */
function refuselessKeyInDb(file) {
  if (!fs.existsSync(file)) return false;
  let db;
  try {
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    db = new DatabaseSync(file, { readOnly: true });
    return Boolean(db.prepare("select 1 from credential where integration_id = 'refuseless' and active = 1 limit 1").get());
  } catch {
    return false; // Node without node:sqlite, locked database or another schema
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

/** Is a Refuseless key stored where OpenCode reads it (environment, auth.json or opencode.db)? Never returns the key. */
export function refuselessKeyStored(dir) {
  if (process.env.REFUSELESS_API_KEY?.trim()) return true;
  const dataDirs = opencodeDataDirs();
  const inFile = [dir, ...dataDirs].some((folder) => {
    const entry = readJsonTolerant(path.join(folder, "auth.json"))?.refuseless;
    const key = typeof entry === "string" ? entry : (entry?.key ?? entry?.apiKey);
    return typeof key === "string" && key.trim() !== "";
  });
  return inFile || dataDirs.some((folder) => refuselessKeyInDb(path.join(folder, "opencode.db")));
}

/** Canonical key of a catalog destination: "agent:x" | "external:prov/model". */
export function destinationId(d) {
  if (!d || typeof d !== "object") return "";
  if ((d.type ?? d["tipo"]) === "agent" || (d.type ?? d["tipo"]) === "agente") {
    if (d.agent || d["agente"]) return `agent:${d.agent ?? d["agente"]}`;
  }
  const type = d.type ?? d["tipo"];
  if ((type === "external" || type === "externo") && d.providerInstanceId) {
    return `external:${d.providerInstanceId}/${d.model ?? d["modelo"] ?? ""}`;
  }
  return "";
}

/**
 * Looks up a destination in the catalog by its canonical id. Also accepts the short forms
 * ("executor-qwen4", "claudeAgent/claude-opus-5-5") so the model can return what it sees.
 * Returns {type, ...} or null.
 */
export function destinationById(catalogDoc, id) {
  const rawText = String(id ?? "").trim();
  if (!rawText) return null;
  const doc = normalizeDestinations(catalogDoc);
  // The id may arrive with a legacy alias; the catalog may carry it too. Both sides are
  // canonicalized so that `externo:claudeAgent/opus` finds `claude-opus-5-5`.
  const indexes = loadT3AliasIndex();
  doc.external = canonicalizeExternals(doc.external, indexes);
  if (rawText.toLowerCase() === "auto") return { type: "auto", id: "auto" };

  let type = "";
  let rest = rawText;
  const colonIndex = rawText.indexOf(":");
  if (colonIndex > 0) {
    type = rawText.slice(0, colonIndex).toLowerCase();
    rest = rawText.slice(colonIndex + 1).trim();
  }

  if (type === "agent" || type === "agente" || (!type && !rest.includes("/"))) {
    const e = doc.local.find((x) => x.agent.toLowerCase() === rest.toLowerCase());
    if (e) return { type: "agent", id: `agent:${e.agent}`, agent: e.agent, model: e.model };
    if (type === "agent" || type === "agente") return null;
  }

  if (type === "external" || type === "externo" || rest.includes("/")) {
    const i = rest.indexOf("/");
    const provider = (i >= 0 ? rest.slice(0, i) : rest).toLowerCase();
    const inputModel = i >= 0 ? rest.slice(i + 1) : "";
    const model = slugByAlias(indexes, provider, inputModel) ?? inputModel;
    const e = doc.external.find(
      (x) => x.providerInstanceId.toLowerCase() === provider && String(x.model).toLowerCase() === model.toLowerCase(),
    );
    if (e) {
      return {
        type: "external",
        id: `external:${e.providerInstanceId}/${e.model}`,
        providerInstanceId: e.providerInstanceId,
        model: e.model,
        label: e.label,
      };
    }
  }
  return null;
}

/**
 * Numbered options for the question to the user. 0 is "Automatic (use rules)";
 * then the local ones and then the external ones (label "Provider · Model").
 */
export function destinationOptions(catalogDoc) {
  const doc = normalizeDestinations(catalogDoc);
  doc.external = canonicalizeExternals(doc.external, loadT3AliasIndex());
  const options = [{ n: 0, id: "auto", label: L("Automatic (use rules)", "Automático (usar reglas)"), type: "auto" }];
  let n = 1;
  for (const l of doc.local) {
    options.push({
      n: n++,
      id: `agent:${l.agent}`,
      label: l.model ? `${l.agent} · ${l.model}` : l.agent,
      type: "agent",
      agent: l.agent,
      model: l.model,
    });
  }
  for (const e of doc.external) {
    options.push({
      n: n++,
      id: `external:${e.providerInstanceId}/${e.model}`,
      label: `${e.providerInstanceId} · ${e.label || e.model}`,
      type: "external",
      providerInstanceId: e.providerInstanceId,
      model: e.model,
      label: e.label,
    });
  }
  return options;
}

/**
 * Checks that a destination can be used: it has to be in the catalog. Returns
 * {ok, id, type, ...} or {ok:false, id, notice} with a message saying what to do.
 */
export function checkDestination(dir, id) {
  const { catalog: doc, exists, error, file } = loadDestinations(dir);
  const found = destinationById(doc, id);
  if (found) return { ok: true, id: String(id), ...found };
  const reason = error
    ? error
    : exists
      ? L(`the destination "${id}" is not in ${file}`, `el destino "${id}" no está en ${file}`)
      : L(
          `${file} does not exist (generate it with \`delegations.mjs destinations --refresh\`)`,
          `no existe ${file} (genéralo con \`delegations.mjs destinations --refresh\`)`,
        );
  return { ok: false, id: String(id), notice: L(`invalid destination: ${reason}`, `destino no válido: ${reason}`) };
}

/** Is this external "provider/model" in the catalog? */
export function externalInCatalog(catalogDoc, provider, model) {
  const doc = normalizeDestinations(catalogDoc);
  // Canonicalizes aliases (e.g. `opus` → `claude-opus-5-5`) the same way as when reading the catalog.
  doc.external = canonicalizeExternals(doc.external, loadT3AliasIndex());
  const p = String(provider ?? "").toLowerCase();
  const m = String(model ?? "").toLowerCase();
  return doc.external.some(
    (e) => e.providerInstanceId.toLowerCase() === p && String(e.model).toLowerCase() === m,
  );
}
