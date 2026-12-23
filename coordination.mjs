#!/usr/bin/env node
// coordination.mjs — per-path locks between agents working in the same folder.
//
// PROBLEM
//   Two agents (or two sessions of the same agent) edit `ui/public/*` at once and clobber each other:
//   one overwrites the other's work. Looking at mtime does not help (it always moves, even
//   when the other agent is only reading or running a build).
//
// SOLUTION
//   On-disk claims, per path, with owner, PID, TTL and zombie detection. Before
//   touching anything an agent claims the paths; if another holds them, it waits or fails. The state lives
//   in `.coordination/` next to this script, so two agents in different folders see each other.
//
// PROTOCOL (5 steps)
//   1. claim the paths you are going to touch      -> node coordination.mjs claim ui/public
//   2. work (or use `run`, which releases by itself)
//   3. commit
//   4. release                                     -> node coordination.mjs release ui/public
//   5. if it blocks you, look at `status` and wait or talk to the owner
//
// EXAMPLES
//   node coordination.mjs claim ui/public --agent claude --ttl 1800 --note "refactor app.js"
//   node coordination.mjs claim ui/public --agent claude --wait 120
//   node coordination.mjs run ui/public -- node build-exe.mjs
//   node coordination.mjs release --all --agent claude
//   node coordination.mjs status --json
//   node coordination.mjs clean
//
// The old Spanish commands and flags are still accepted as aliases (reclamar, liberar, estado,
// ejecutar, limpiar; --agente, --espera, --forzar, --nota, --sin-pid, --todo), and claim files
// written by older versions (Spanish keys) are still read.
//
// DETAILS
//   * Normalized paths (separators, without `/**`, `/*` or trailing `/`) resolved against the cwd.
//   * Overlap = path prefix: `ui/public` overlaps with `ui/public/app.js`, but `ui` does NOT overlap
//     with `ui-x`.
//   * State is stored relative to the package root (not the cwd) so that two agents in
//     different folders see each other.
//   * Atomic write (tmp + rename) under a directory mutex (`.coordination/.mutex`).
//   * Zombie (criterion, see also COORDINATION.md):
//       - TTL expired  -> ALWAYS zombie.
//       - Dead PID and same host -> zombie ONLY if the age (since `updatedAt`) exceeds
//         HALF the TTL. `claim` is ephemeral: an agent claims in one tool-call and works
//         in the next, so its shell is already dead; without this grace a freshly
//         created claim would be invalidated instantly. A long-lived process that dies (e.g. the one from
//         `run` after a crash) releases as soon as half the TTL has passed.
//       - Different host -> TTL only (the PID cannot be checked from another machine).
//       - No `pid` (`--no-pid`) -> TTL only.
//   * The stored `pid` is that of the CLI's parent process (the shell/agent that invokes it), so
//     that the claim survives this Node process, which is ephemeral. In `run` it is the
//     process itself, which lives exactly as long as the command. `--no-pid` stores no PID:
//     for whoever knows the owner is short-lived and wants the claim to depend only
//     on the TTL.
//   * Claiming the same thing with the same `--agent` refreshes the TTL (heartbeat) and returns the id.
//
// ENVIRONMENT VARIABLES
//   ABLITERATED_OPTIMIZER_AGENT              default agent name.
//   ABLITERATED_OPTIMIZER_COORDINATION_DIR    changes the state folder (default `<script>/.coordination`).
//   ABLITERATED_OPTIMIZER_COORDINATION_ROOT   changes the root that paths are made relative to.
//   ABLITERATED_OPTIMIZER_LANG               es|en: language of the messages (default: T3 Code's).
//
// EXIT CODES
//   0  ok
//   1  error (usage, data, I/O)
//   3  busy (another agent holds the paths)
//   4  could not claim in `run` (the command was not run)

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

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

// ------------------------------------------------------------------ legacy keys in claim files
// Same table and function as LEGACY_DATA_KEYS / migrateLegacyKeys in lib/delegations-core.mjs
// (tests/coordination-smoke.mjs checks that the copy is identical).

const LEGACY_DATA_KEYS = {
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
function migrateLegacyKeys(value, table = LEGACY_DATA_KEYS) {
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

/**
 * Claim files written before the move to English used `agente`, `rutas`, `creado`, `actualizado`
 * and `nota`. The shared table covers `creado` and `nota`; these three are specific to this file.
 */
const CLAIM_LEGACY_KEYS = { ...LEGACY_DATA_KEYS, agente: "agent", rutas: "routes", actualizado: "updatedAt" };

// ------------------------------------------------------------------ base paths

const SCRIPT = fileURLToPath(import.meta.url);
const ROOT = path.resolve(process.env.ABLITERATED_OPTIMIZER_COORDINATION_ROOT || process.env.DELEGAR_COORDINACION_RAIZ || path.dirname(SCRIPT));
const STATE_DIR = path.resolve(process.env.ABLITERATED_OPTIMIZER_COORDINATION_DIR || process.env.DELEGAR_COORDINACION_DIR || path.join(ROOT, ".coordination"));
const CLAIMS = path.join(STATE_DIR, "claims");
const MUTEX = path.join(STATE_DIR, ".mutex");
const HOST = os.hostname();

const DEFAULT_TTL = 900; // 15 min
const MUTEX_STALE_MS = 10_000;
const MUTEX_MAX_WAIT_MS = 15_000;

const EX_OK = 0;
const EX_ERROR = 1;
const EX_BUSY = 3;
const EX_NOT_CLAIMED = 4;

// ------------------------------------------------------------------ utilities

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      /* busy */
    }
  }
}

function ensureState() {
  fs.mkdirSync(CLAIMS, { recursive: true });
}

function defaultAgent() {
  const env = (process.env.ABLITERATED_OPTIMIZER_AGENT || process.env.DELEGAR_AGENTE || "").trim();
  if (env) return env;
  let user = "unknown";
  try {
    user = os.userInfo().username;
  } catch {
    /* no userInfo (odd container) */
  }
  return `${user}@${HOST}`;
}

function nowIso() {
  return new Date().toISOString();
}

function newId() {
  return `r-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

// ------------------------------------------------------------------ normalization

/**
 * Normalizes a path: resolves against the cwd, unifies separators, strips globs and trailing `/`, and
 * makes it relative to ROOT when it hangs from it (so two agents in different cwds match).
 * @param {string} filePath
 * @returns {string}
 */
function normalize(filePath) {
  let abs = path.resolve(process.cwd(), filePath).replace(/\\/g, "/");
  abs = abs.replace(/\/\*\*?$/, ""); // ui/public/**  ->  ui/public
  abs = abs.replace(/\/+$/, "");
  if (!abs) abs = "/";
  abs = abs.replace(/^([a-zA-Z]):/, (m, driveLetter) => `${driveLetter.toLowerCase()}:`);

  const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
  const outside = rel === "" ? false : rel.startsWith("..") || path.isAbsolute(rel);
  if (rel === "") return ".";
  return outside ? abs : rel;
}

function normalizeMany(routes) {
  const seen = new Set();
  const result = [];
  for (const r of routes) {
    const n = normalize(r);
    const key = n.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(n);
  }
  return result;
}

/** Overlap by path prefix (without confusing `ui` with `ui-x`). */
function overlaps(a, b) {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  if (x === y) return true;
  return x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

function overlapsAny(pathsA, pathsB) {
  return pathsA.some((a) => pathsB.some((b) => overlaps(a, b)));
}

// ------------------------------------------------------------------ mutex

function withMutex(fn) {
  ensureState();
  const startedAt = Date.now();
  let acquired = false;
  while (!acquired) {
    try {
      fs.mkdirSync(MUTEX);
      acquired = true;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      // Orphaned mutex? If it is older than 10 s, it is discarded.
      try {
        const st = fs.statSync(MUTEX);
        if (Date.now() - st.mtimeMs > MUTEX_STALE_MS) {
          fs.rmSync(MUTEX, { recursive: true, force: true });
          continue;
        }
      } catch {
        /* disappeared in between: retry */
      }
      if (Date.now() - startedAt > MUTEX_MAX_WAIT_MS) {
        throw new Error(
          L(
            `mutex stuck at ${MUTEX} (more than ${MUTEX_MAX_WAIT_MS / 1000} s)`,
            `mutex atascado en ${MUTEX} (más de ${MUTEX_MAX_WAIT_MS / 1000} s)`,
          ),
        );
      }
      sleepSync(15 + Math.floor(Math.random() * 35));
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.rmSync(MUTEX, { recursive: true, force: true });
    } catch {
      /* if it is already gone, no matter */
    }
  }
}

// ------------------------------------------------------------------ storage

function claimFile(id) {
  return path.join(CLAIMS, `${id}.json`);
}

function writeClaim(c) {
  ensureState();
  const destination = claimFile(c.id);
  const tmp = path.join(CLAIMS, `.tmp-${c.id}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  fs.writeFileSync(tmp, `${JSON.stringify(c, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, destination);
}

function deleteClaim(id) {
  try {
    fs.rmSync(claimFile(id), { force: true });
  } catch {
    /* nothing to delete */
  }
}

function readClaims() {
  let entries;
  try {
    entries = fs.readdirSync(CLAIMS);
  } catch {
    return [];
  }
  const result = [];
  for (const entryName of entries) {
    if (!entryName.endsWith(".json")) continue; // ignores .tmp-*
    const filePath = path.join(CLAIMS, entryName);
    try {
      const rawContent = migrateLegacyKeys(JSON.parse(fs.readFileSync(filePath, "utf8")), CLAIM_LEGACY_KEYS);
      if (!rawContent || typeof rawContent !== "object" || !rawContent.id) continue;
      result.push({
        id: String(rawContent.id),
        agent: String(rawContent.agent || "unknown"),
        routes: Array.isArray(rawContent.routes) ? rawContent.routes.map(String) : [],
        createdAt: String(rawContent.createdAt || nowIso()),
        updatedAt: String(rawContent.updatedAt || rawContent.createdAt || nowIso()),
        ttl: Number.isFinite(rawContent.ttl) ? rawContent.ttl : DEFAULT_TTL,
        pid: Number.isFinite(rawContent.pid) ? rawContent.pid : 0,
        host: String(rawContent.host || "?"),
        note: String(rawContent.note || ""),
      });
    } catch {
      // Corrupt or half-written JSON: ignored (it does not block anyone forever).
    }
  }
  result.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return result;
}

// ------------------------------------------------------------------ zombies

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM"; // exists but we have no permission
  }
}

function ttlExpired(c) {
  const base = Date.parse(c.updatedAt) || Date.parse(c.createdAt) || 0;
  return Date.now() > base + c.ttl * 1000;
}

/** Age of the claim (since `updatedAt`, which is the TTL base), in ms. */
function ageMs(c) {
  const base = Date.parse(c.updatedAt) || Date.parse(c.createdAt) || 0;
  return Date.now() - base;
}

/** Has a usable PID? `--no-pid` stores `pid: 0`, and a PID <= 0 is not checked. */
function hasPid(c) {
  return Number.isInteger(c.pid) && c.pid > 0;
}

/** Registered PID that no longer exists (can only be known on the same host). */
function pidDead(c) {
  return hasPid(c) && !pidAlive(c.pid);
}

/**
 * Zombie criterion (header):
 *   TTL expired -> always zombie.
 *   Same host and dead PID -> zombie only if the age exceeds half the TTL (grace for
 *   ephemeral claims).
 *   Different host or no PID -> TTL only.
 */
function isZombie(c) {
  if (ttlExpired(c)) return true;
  if (c.host !== HOST) return false;
  if (!pidDead(c)) return false;
  return ageMs(c) > (c.ttl * 1000) / 2;
}

/** Reason for the state: "ttl", "pid" or "free". */
function stateReason(c) {
  if (ttlExpired(c)) return "ttl";
  if (c.host !== HOST) return "free";
  if (pidDead(c) && ageMs(c) > (c.ttl * 1000) / 2) return "pid";
  return "free";
}

function zombieReason(c) {
  if (ttlExpired(c)) {
    return [c.host !== HOST ? L("TTL expired (another host)", "TTL vencido (otro host)") : L("TTL expired", "TTL vencido")];
  }
  if (c.host === HOST && pidDead(c) && ageMs(c) > (c.ttl * 1000) / 2) {
    return [L(`PID ${c.pid} does not exist (age > half the TTL)`, `PID ${c.pid} inexistente (edad > mitad del TTL)`)];
  }
  return [];
}

// ------------------------------------------------------------------ derived state

function ageSec(c) {
  return Math.max(0, Math.round((Date.now() - (Date.parse(c.createdAt) || Date.now())) / 1000));
}

function ttlRemainingSec(c) {
  const base = Date.parse(c.updatedAt) || Date.parse(c.createdAt) || Date.now();
  return Math.round((base + c.ttl * 1000 - Date.now()) / 1000);
}

function describe(c) {
  return `${c.id} (${c.agent}${c.note ? `: ${c.note}` : ""})`;
}

// ------------------------------------------------------------------ claim

/**
 * Tries to claim inside a critical section. Returns { ok, id, ... } or { ok:false, conflicts }.
 */
function tryClaim(routes, { agent, ttl, force, note, pid }) {
  return withMutex(() => {
    const claims = readClaims();
    const warnings = [];
    const forced = [];
    const owner = Number.isInteger(pid) && pid > 0 ? pid : process.ppid || process.pid;

    // 1. Heartbeat / merge: claims of the same agent that overlap.
    const own = claims.filter((c) => c.agent === agent && overlapsAny(c.routes, routes));
    if (own.length > 0) {
      const primary = own[0];
      for (const c of own) {
        for (const r of c.routes) {
          if (!primary.routes.some((x) => x.toLowerCase() === r.toLowerCase())) primary.routes.push(r);
        }
      }
      primary.updatedAt = nowIso();
      primary.ttl = ttl;
      if (Number.isInteger(pid) && pid > 0) primary.pid = owner;
      else delete primary.pid; // --no-pid: no PID in the JSON, TTL only
      primary.host = HOST;
      if (note !== undefined && note !== null) primary.note = note;
      writeClaim(primary);
      // The other merged ones are redundant.
      for (const c of own.slice(1)) deleteClaim(c.id);
      return { ok: true, id: primary.id, refreshed: true, routes: primary.routes, warnings, forcedOnes: forced };
    }

    // 2. Conflicts with other agents.
    const conflicts = [];
    for (const c of claims) {
      if (c.agent === agent) continue;
      if (!overlapsAny(c.routes, routes)) continue;
      if (isZombie(c)) {
        deleteClaim(c.id);
        warnings.push(
          L(
            `claiming ${describe(c)}, which was a zombie (${zombieReason(c).join(", ")})`,
            `reclamo ${describe(c)} que estaba zombi (${zombieReason(c).join(", ")})`,
          ),
        );
        continue;
      }
      if (force) {
        deleteClaim(c.id);
        forced.push(c.agent);
        warnings.push(L(`forced over ${c.agent} (${c.id})`, `forzado sobre ${c.agent} (${c.id})`));
        continue;
      }
      conflicts.push(c);
    }

    if (conflicts.length > 0) return { ok: false, conflicts };

    // 3. New claim.
    let finalNote = note || "";
    if (forced.length > 0) {
      const owners = [...new Set(forced)].join(", ");
      const prefix = L(`forced over ${owners}`, `forzado sobre ${owners}`);
      finalNote = finalNote ? `${prefix}: ${finalNote}` : prefix;
    }
    const now = nowIso();
    const claimEntry = {
      id: newId(),
      agent,
      routes,
      createdAt: now,
      updatedAt: now,
      ttl,
      host: HOST,
      note: finalNote,
    };
    // `--no-pid`: the claim depends only on the TTL (`pid` is not written).
    if (Number.isInteger(pid) && pid > 0) claimEntry.pid = owner;
    writeClaim(claimEntry);
    return { ok: true, id: claimEntry.id, refreshed: false, routes, warnings, forcedOnes: forced };
  });
}

function conflictMessage(c) {
  const since = new Date(c.createdAt);
  const secs = Math.max(0, Math.round((Date.now() - since.getTime()) / 1000));
  const ttl = ttlRemainingSec(c);
  const expires = ttl > 0 ? L(`expires in ${formatSecs(ttl)}`, `caduca en ${formatSecs(ttl)}`) : L("TTL expired (zombie)", "TTL vencido (zombi)");
  return [
    L(
      `held by ${c.agent} (${c.id}) for ${formatSecs(secs)} [${expires}]`,
      `ocupado por ${c.agent} (${c.id}) desde hace ${formatSecs(secs)} [${expires}]`,
    ),
    L(`  paths: ${c.routes.join(", ")}`, `  rutas: ${c.routes.join(", ")}`),
    c.note ? L(`  note:  ${c.note}`, `  nota:  ${c.note}`) : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function formatSecs(secs) {
  if (secs < 60) return `${secs}s`;
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  if (m < 60) return s ? `${m}m${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h${m % 60}m`;
}

// ------------------------------------------------------------------ commands

function cmdClaim(options) {
  const routes = normalizeMany(options.routes);
  if (routes.length === 0) {
    console.error(L("error: `claim` needs at least one path", "error: `claim` necesita al menos una ruta"));
    return EX_ERROR;
  }
  const agent = options.agent;
  const ttl = options.ttl;
  const wait = options.wait;
  const limit = Date.now() + wait * 1000;
  let last = null;

  for (;;) {
    let outcome;
    try {
      outcome = tryClaim(routes, {
        agent,
        ttl,
        force: options.force,
        note: options.note,
        pid: options.noPid ? null : process.ppid || process.pid,
      });
    } catch (err) {
      console.error(`error: ${err.message}`);
      return EX_ERROR;
    }

    for (const notice of outcome.warnings || []) console.error(L(`warning: ${notice}`, `aviso: ${notice}`));

    if (outcome.ok) {
      const list = outcome.routes.join(", ");
      console.log(
        outcome.refreshed
          ? L(`refreshed ${outcome.id} for ${agent}: ${list}`, `refrescada ${outcome.id} para ${agent}: ${list}`)
          : L(`claimed ${outcome.id} for ${agent}: ${list}`, `reclamada ${outcome.id} para ${agent}: ${list}`),
      );
      return EX_OK;
    }

    last = outcome;
    if (Date.now() >= limit) break;
    const pause = 250 + Math.floor(Math.random() * 250);
    const remaining = Math.max(0, limit - Date.now());
    const sleepMs = Math.min(pause, Math.max(50, remaining));
    if (options.wait > 0) {
      const left = Math.ceil(remaining / 1000);
      console.error(L(`busy; retrying in ${sleepMs} ms (${left} s left)`, `ocupado; reintento en ${sleepMs} ms (quedan ${left} s)`));
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, sleepMs);
  }

  console.error(L(`busy: could not claim ${routes.join(", ")}`, `ocupado: no pude reclamar ${routes.join(", ")}`));
  for (const c of last.conflicts) console.error(`  ${conflictMessage(c)}`);
  console.error(
    L(
      "  wait for it to be released, use --wait SEC, or talk to the owner.",
      "  espera a que lo libere, usa --wait SEG, o habla con el dueño.",
    ),
  );
  return EX_BUSY;
}

function cmdRelease(options) {
  const agent = options.agent;
  const allClaims = options.all;
  const routes = normalizeMany(options.routes);

  if (!allClaims && routes.length === 0) {
    console.error(L("error: `release` needs paths or `--all`", "error: `release` necesita rutas o `--all`"));
    return EX_ERROR;
  }

  let released = 0;
  let refreshed = 0;
  try {
    withMutex(() => {
      const claims = readClaims();
      for (const c of claims) {
        if (c.agent !== agent) continue;
        if (allClaims) {
          deleteClaim(c.id);
          released++;
          continue;
        }
        const leftover = c.routes.filter((r) => !routes.some((x) => overlaps(r, x)));
        if (leftover.length === c.routes.length) continue;
        if (leftover.length === 0) {
          deleteClaim(c.id);
          released++;
        } else {
          c.routes = leftover;
          c.updatedAt = nowIso();
          writeClaim(c);
          refreshed++;
        }
      }
    });
  } catch (err) {
    console.error(`error: ${err.message}`);
    return EX_ERROR;
  }

  const scope = allClaims ? L("all claims", "todas las reclamaciones") : routes.join(", ");
  console.log(L(`released ${released} claim(s) of ${agent} (${scope})`, `liberadas ${released} reclamación(es) de ${agent} (${scope})`));
  if (refreshed > 0) console.log(L(`partially updated ${refreshed} claim(s)`, `actualizadas ${refreshed} reclamación(es) parcialmente`));
  return EX_OK;
}

function cmdStatus(options) {
  const claims = readClaims();
  const rows = claims.map((c) => ({
    ...c,
    zombie: isZombie(c),
    reason: stateReason(c),
    age: ageSec(c),
    remaining: ttlRemainingSec(c),
  }));

  if (options.json) {
    console.log(JSON.stringify(rows, null, 2));
    return EX_OK;
  }

  if (rows.length === 0) {
    console.log(L("no active claims", "sin reclamaciones activas"));
    return EX_OK;
  }

  const header = [
    "ID",
    L("AGENT", "AGENTE"),
    L("PATHS", "RUTAS"),
    L("AGE", "EDAD"),
    "TTL",
    L("STATE", "ESTADO"),
    L("REASON", "MOTIVO"),
    L("NOTE", "NOTA"),
  ];
  const reasonLabel = (reason) => (reason === "free" ? L("free", "libre") : reason);
  const body = rows.map((c) => [
    c.id,
    c.agent,
    c.routes.join(", "),
    formatSecs(c.age),
    formatSecs(Math.max(0, c.remaining)),
    c.zombie ? L("zombie", "zombi") : L("alive", "viva"),
    reasonLabel(c.reason),
    c.note || "-",
  ]);

  const widths = header.map((h, i) => Math.max(h.length, ...body.map((f) => f[i].length)));
  const line = (cols) => cols.map((v, i) => v.padEnd(widths[i])).join("  ").trimEnd();

  console.log(line(header));
  console.log(widths.map((a) => "-".repeat(a)).join("  "));
  for (const row of body) console.log(line(row));

  const zombies = rows.filter((c) => c.zombie).length;
  if (zombies > 0) {
    console.log(
      L(
        `\n${zombies} zombie claim(s); use \`clean\` to delete them.`,
        `\n${zombies} reclamación(es) zombi; usa \`clean\` para borrarlas.`,
      ),
    );
  }
  return EX_OK;
}

function cmdClean() {
  let deleted = 0;
  try {
    withMutex(() => {
      for (const c of readClaims()) {
        if (!isZombie(c)) continue;
        deleteClaim(c.id);
        deleted++;
        const why = zombieReason(c).join(", ");
        console.log(L(`deleted ${describe(c)} (${why})`, `borrada ${describe(c)} (${why})`));
      }
    });
  } catch (err) {
    console.error(`error: ${err.message}`);
    return EX_ERROR;
  }
  console.log(
    L(
      `clean: ${deleted} expired/zombie claim(s) deleted`,
      `clean: ${deleted} reclamación(es) caducada(s)/zombi borrada(s)`,
    ),
  );
  return EX_OK;
}

function cmdRun(options) {
  if (!options.command || options.command.length === 0) {
    console.error(L("error: `run` needs `-- <command...>`", "error: `run` necesita `-- <comando...>`"));
    return EX_ERROR;
  }
  const routes = normalizeMany(options.routes);
  if (routes.length === 0) {
    console.error(L("error: `run` needs at least one path before `--`", "error: `run` necesita al menos una ruta antes de `--`"));
    return EX_ERROR;
  }

  let outcome;
  try {
    outcome = tryClaim(routes, {
      agent: options.agent,
      ttl: options.ttl,
      force: options.force,
      note: options.note,
      pid: process.pid,
    });
  } catch (err) {
    console.error(`error: ${err.message}`);
    return EX_NOT_CLAIMED;
  }
  for (const notice of outcome.warnings || []) console.error(L(`warning: ${notice}`, `aviso: ${notice}`));
  if (!outcome.ok) {
    console.error(
      L(
        `could not claim ${routes.join(", ")}; running nothing`,
        `no se pudo reclamar ${routes.join(", ")}; no ejecuto nada`,
      ),
    );
    for (const c of outcome.conflicts) console.error(`  ${conflictMessage(c)}`);
    return EX_NOT_CLAIMED;
  }

  const id = outcome.id;
  console.log(L(`claimed ${id} for ${options.agent}: ${routes.join(", ")}`, `reclamada ${id} para ${options.agent}: ${routes.join(", ")}`));

  const releaseAll = () => {
    try {
      withMutex(() => deleteClaim(id));
    } catch {
      /* if release fails, the TTL will pick it up */
    }
  };

  const onExit = () => releaseAll();
  const onInterrupt = (signal) => {
    releaseAll();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.on("exit", onExit);
  process.on("SIGINT", () => onInterrupt("SIGINT"));
  process.on("SIGTERM", () => onInterrupt("SIGTERM"));

  let exitCode = EX_ERROR;
  try {
    // `shell` only for .cmd/.bat: with shell and loose arguments, cmd.exe eats the parentheses.
    const isBatch = /\.(cmd|bat)$/i.test(options.command[0]);
    const child = spawnSync(options.command[0], options.command.slice(1), {
      stdio: "inherit",
      shell: process.platform === "win32" && isBatch,
    });
    if (child.error) {
      console.error(L(`error running the command: ${child.error.message}`, `error al ejecutar: ${child.error.message}`));
      exitCode = EX_ERROR;
    } else if (child.signal) {
      exitCode = 128 + (os.constants.signals[child.signal] || 0);
    } else {
      exitCode = child.status ?? EX_ERROR;
    }
  } finally {
    releaseAll();
    process.removeListener("exit", onExit);
    process.removeListener("SIGINT", onInterrupt);
    process.removeListener("SIGTERM", onInterrupt);
  }

  console.log(L(`released ${id}`, `liberada ${id}`));
  return exitCode;
}

// ------------------------------------------------------------------ CLI

/** Canonical commands and their legacy Spanish aliases. */
const COMMAND_ALIASES = new Map([
  ["claim", "claim"],
  ["release", "release"],
  ["status", "status"],
  ["run", "run"],
  ["clean", "clean"],
  // Legacy aliases
  ["reclamar", "claim"],
  ["liberar", "release"],
  ["estado", "status"],
  ["ejecutar", "run"],
  ["limpiar", "clean"],
]);

/** Options that take a value: flag -> option key (legacy Spanish aliases included). */
const OPTIONS_WITH_VALUE = new Map([
  ["--agent", "agent"],
  ["--ttl", "ttl"],
  ["--wait", "wait"],
  ["--note", "note"],
  // Legacy aliases
  ["--agente", "agent"],
  ["--espera", "wait"],
  ["--nota", "note"],
]);

/** Boolean options: flag -> option key (legacy Spanish aliases included). */
const BOOLEAN_OPTIONS = new Map([
  ["--force", "force"],
  ["--no-pid", "noPid"],
  ["--all", "all"],
  ["--json", "json"],
  ["--help", "help"],
  ["-h", "help"],
  // Legacy aliases
  ["--forzar", "force"],
  ["--sin-pid", "noPid"],
  ["--todo", "all"],
]);

function help() {
  const text = L(
    `coordination — per-path locks between agents

USAGE
  node coordination.mjs claim   <path...> [--agent NAME] [--ttl SEC] [--wait SEC] [--force] [--no-pid] [--note TEXT]
  node coordination.mjs release [<path...>] [--agent NAME] [--all]
  node coordination.mjs status  [--json]
  node coordination.mjs run     <path...> -- <command...>
  node coordination.mjs clean
  node coordination.mjs --help

Options
  --agent NAME      who claims (default $ABLITERATED_OPTIMIZER_AGENT or user@host).
  --ttl SEC         life of the claim without a heartbeat (default ${DEFAULT_TTL}).
  --wait SEC        retries for up to N seconds before giving up (exit 3).
  --force           breaks a live lock; the new owner's note records it.
  --no-pid          stores no PID: the claim expires by TTL only (short-lived owner).
  --note TEXT       short description of what you are going to do.
  --all             releases all the agent's claims.
  --json            JSON output (status).

Exit codes
  0 ok · 1 error · 3 busy · 4 could not claim (run)

State in ${STATE_DIR}
`,
    `coordinacion — bloqueos por ruta entre agentes

USO
  node coordination.mjs claim   <ruta...> [--agent NOMBRE] [--ttl SEG] [--wait SEG] [--force] [--no-pid] [--note TEXTO]
  node coordination.mjs release [<ruta...>] [--agent NOMBRE] [--all]
  node coordination.mjs status  [--json]
  node coordination.mjs run     <ruta...> -- <comando...>
  node coordination.mjs clean
  node coordination.mjs --help

Opciones
  --agent NOMBRE    quién reclama (por defecto $ABLITERATED_OPTIMIZER_AGENT o usuario@host).
  --ttl SEG         vida de la reclamación sin heartbeat (por defecto ${DEFAULT_TTL}).
  --wait SEG        reintenta hasta N segundos antes de rendirse (exit 3).
  --force           rompe un bloqueo vivo; la nota del nuevo dueño lo deja constancia.
  --no-pid          no guarda PID: la reclamación caduca solo por TTL (dueño efímero).
  --note TEXTO      descripción corta de lo que vas a hacer.
  --all             libera todas las reclamaciones del agente.
  --json            salida JSON (status).

Códigos de salida
  0 ok · 1 error · 3 ocupado · 4 no se pudo reclamar (run)

Estado en ${STATE_DIR}
`,
  );
  console.log(text);
  return EX_OK;
}

function usageError(message) {
  console.error(`error: ${message}`);
  console.error(L("try `node coordination.mjs --help`", "prueba `node coordination.mjs --help`"));
  return EX_ERROR;
}

function parseArgs(argv) {
  let rest = argv.slice();
  let command = null;
  if (rest.length > 0 && !rest[0].startsWith("-")) command = rest.shift();

  let execution = null;
  const dashIndex = rest.indexOf("--");
  if (dashIndex >= 0) {
    execution = rest.slice(dashIndex + 1);
    rest = rest.slice(0, dashIndex);
  }

  const options = {
    routes: [],
    agent: defaultAgent(),
    ttl: DEFAULT_TTL,
    wait: 0,
    force: false,
    noPid: false,
    all: false,
    json: false,
    note: undefined,
    command: execution,
  };

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (OPTIONS_WITH_VALUE.has(arg)) {
      const key = OPTIONS_WITH_VALUE.get(arg);
      const value = rest[i + 1];
      if (value === undefined) throw new Error(L(`missing value for ${arg}`, `falta el valor de ${arg}`));
      i++;
      if (key === "agent") options.agent = value;
      else if (key === "note") options.note = value;
      else if (key === "ttl") {
        const n = Number(value);
        if (!Number.isFinite(n) || n <= 0) throw new Error(L(`invalid --ttl: ${value}`, `--ttl inválido: ${value}`));
        options.ttl = Math.round(n);
      } else if (key === "wait") {
        const n = Number(value);
        if (!Number.isFinite(n) || n < 0) throw new Error(L(`invalid ${arg}: ${value}`, `${arg} inválido: ${value}`));
        options.wait = n;
      }
    } else if (BOOLEAN_OPTIONS.has(arg)) options[BOOLEAN_OPTIONS.get(arg)] = true;
    else if (arg.startsWith("-")) throw new Error(L(`unknown option: ${arg}`, `opción desconocida: ${arg}`));
    else options.routes.push(arg);
  }

  return { command, options };
}

function main(argv) {
  if (argv.length === 0) {
    help();
    return EX_ERROR;
  }
  if (argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help" || argv[0] === "ayuda") {
    return help();
  }

  let command;
  let options;
  try {
    ({ command, options } = parseArgs(argv));
  } catch (err) {
    return usageError(err.message);
  }
  if (options.help) return help();

  switch (COMMAND_ALIASES.get(command)) {
    case "claim":
      return cmdClaim(options);
    case "release":
      return cmdRelease(options);
    case "status":
      return cmdStatus(options);
    case "run":
      return cmdRun(options);
    case "clean":
      return cmdClean();
    default:
      return usageError(L(`unknown command: ${command}`, `comando desconocido: ${command}`));
  }
}

process.exit(main(process.argv.slice(2)));
