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
//   1. claim the paths you are going to touch      -> node coordination.mjs reclamar ui/public
//   2. work (or use `ejecutar`, which releases by itself)
//   3. commit
//   4. liberar                                     -> node coordination.mjs liberar ui/public
//   5. if it blocks you, look at `estado` and wait or talk to the owner
//
// EXAMPLES
//   node coordination.mjs reclamar ui/public --agente claude --ttl 1800 --nota "refactor app.js"
//   node coordination.mjs reclamar ui/public --agente claude --espera 120
//   node coordination.mjs ejecutar ui/public -- node build-exe.mjs
//   node coordination.mjs liberar --todo --agente claude
//   node coordination.mjs estado --json
//   node coordination.mjs limpiar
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
//       - Dead PID and same host -> zombie ONLY if the age (since `actualizado`) exceeds
//         HALF the TTL. `reclamar` is ephemeral: an agent claims in one tool-call and works
//         in the next, so its shell is already dead; without this grace a freshly
//         created claim would be invalidated instantly. A long-lived process that dies (e.g. the one from
//         `ejecutar` after a crash) releases as soon as half the TTL has passed.
//       - Different host -> TTL only (the PID cannot be checked from another machine).
//       - No `pid` (`--sin-pid`) -> TTL only.
//   * The stored `pid` is that of the CLI's parent process (the shell/agent that invokes it), so
//     that the claim survives this Node process, which is ephemeral. In `ejecutar` it is the
//     process itself, which lives exactly as long as the command. `--sin-pid` stores no PID:
//     for whoever knows the owner is short-lived and wants the claim to depend only
//     on the TTL.
//   * Claiming the same thing with the same `--agente` refreshes the TTL (heartbeat) and returns the id.
//
// ENVIRONMENT VARIABLES
//   ABLITERATED_OPTIMIZER_AGENT              default agent name.
//   ABLITERATED_OPTIMIZER_COORDINATION_DIR    changes the state folder (default `<script>/.coordination`).
//   ABLITERATED_OPTIMIZER_COORDINATION_ROOT   changes the root that paths are made relative to.
//
// EXIT CODES
//   0  ok
//   1  error (usage, data, I/O)
//   3  busy (another agent holds the paths)
//   4  could not claim in `ejecutar` (the command was not run)

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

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
  let user = "desconocido";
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
        throw new Error(`mutex atascado en ${MUTEX} (más de ${MUTEX_MAX_WAIT_MS / 1000} s)`);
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
      const rawContent = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (!rawContent || typeof rawContent !== "object" || !rawContent.id) continue;
      result.push({
        id: String(rawContent.id),
        agent: String(rawContent.agent || "desconocido"),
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

/** Age of the claim (since `actualizado`, which is the TTL base), in ms. */
function ageMs(c) {
  const base = Date.parse(c.updatedAt) || Date.parse(c.createdAt) || 0;
  return Date.now() - base;
}

/** Has a usable PID? `--sin-pid` stores `pid: 0`, and a PID <= 0 is not checked. */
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
  if (ttlExpired(c)) return [c.host !== HOST ? "TTL vencido (otro host)" : "TTL vencido"];
  if (c.host === HOST && pidDead(c) && ageMs(c) > (c.ttl * 1000) / 2) {
    return [`PID ${c.pid} inexistente (edad > mitad del TTL)`];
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
  return `${c.id} (${c.agent}${c["nota"] ? `: ${c.note}` : ""})`;
}

// ------------------------------------------------------------------ claim

/**
 * Tries to claim inside a critical section. Returns { ok, id, ... } or { ok:false, conflictos }.
 */
function tryClaim(routes, { agent, ttl, forzar: force, note, pid }) {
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
      else delete primary.pid; // --sin-pid: no PID in the JSON, TTL only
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
        warnings.push(`reclamo ${describe(c)} que estaba zombi (${zombieReason(c).join(", ")})`);
        continue;
      }
      if (force) {
        deleteClaim(c.id);
        forced.push(c.agent);
        warnings.push(`forzado sobre ${c.agent} (${c.id})`);
        continue;
      }
      conflicts.push(c);
    }

    if (conflicts.length > 0) return { ok: false, conflicts };

    // 3. New claim.
    let finalNote = note || "";
    if (forced.length > 0) {
      const prefix = `forzado sobre ${[...new Set(forced)].join(", ")}`;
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
    // `--sin-pid`: the claim depends only on the TTL (`pid` is not written).
    if (Number.isInteger(pid) && pid > 0) claimEntry.pid = owner;
    writeClaim(claimEntry);
    return { ok: true, id: claimEntry.id, refreshed: false, routes, warnings, forcedOnes: forced };
  });
}

function conflictMessage(c) {
  const since = new Date(c.createdAt);
  const secs = Math.max(0, Math.round((Date.now() - since.getTime()) / 1000));
  const ttl = ttlRemainingSec(c);
  const expires = ttl > 0 ? `caduca en ${formatSecs(ttl)}` : "TTL vencido (zombi)";
  return [
    `ocupado por ${c.agent} (${c.id}) desde hace ${formatSecs(secs)} [${expires}]`,
    `  rutas: ${c.routes.join(", ")}`,
    c.note ? `  nota:  ${c.note}` : "",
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
    console.error("error: `reclamar` necesita al menos una ruta");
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
        forzar: options.forzar,
        note: options.note,
        pid: options.noPid ? null : process.ppid || process.pid,
      });
    } catch (err) {
      console.error(`error: ${err.message}`);
      return EX_ERROR;
    }

    for (const notice of outcome.warnings || []) console.error(`aviso: ${notice}`);

    if (outcome.ok) {
      const verb = outcome.refreshed ? "refrescada" : "reclamada";
      console.log(`${verb} ${outcome.id} para ${agent}: ${outcome.routes.join(", ")}`);
      return EX_OK;
    }

    last = outcome;
    if (Date.now() >= limit) break;
    const pause = 250 + Math.floor(Math.random() * 250);
    const remaining = Math.max(0, limit - Date.now());
    const sleepMs = Math.min(pause, Math.max(50, remaining));
    if (options.wait > 0) {
      console.error(`ocupado; reintento en ${sleepMs} ms (quedan ${Math.ceil(remaining / 1000)} s)`);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, sleepMs);
  }

  console.error(`ocupado: no pude reclamar ${routes.join(", ")}`);
  for (const c of last.conflicts) console.error(`  ${conflictMessage(c)}`);
  console.error("  espera a que lo libere, usa --espera SEG, o habla con el dueño.");
  return EX_BUSY;
}

function cmdRelease(options) {
  const agent = options.agent;
  const allClaims = options.todo;
  const routes = normalizeMany(options.routes);

  if (!allClaims && routes.length === 0) {
    console.error("error: `liberar` necesita rutas o `--todo`");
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

  const scope = allClaims ? "todas las reclamaciones" : routes.join(", ");
  console.log(`liberadas ${released} reclamación(es) de ${agent} (${scope})`);
  if (refreshed > 0) console.log(`actualizadas ${refreshed} reclamación(es) parcialmente`);
  return EX_OK;
}

function cmdStatus(options) {
  const claims = readClaims();
  const rows = claims.map((c) => ({
    ...c,
    zombi: isZombie(c),
    reason: stateReason(c),
    edad: ageSec(c),
    remaining: ttlRemainingSec(c),
  }));

  if (options.json) {
    console.log(JSON.stringify(rows, null, 2));
    return EX_OK;
  }

  if (rows.length === 0) {
    console.log("sin reclamaciones activas");
    return EX_OK;
  }

  const header = ["ID", "AGENTE", "RUTAS", "EDAD", "TTL", "ESTADO", "MOTIVO", "NOTA"];
  const body = rows.map((c) => [
    c.id,
    c.agent,
    c.routes.join(", "),
    formatSecs(c.edad),
    formatSecs(Math.max(0, c.remaining)),
    c.zombi ? "zombi" : "alive",
    c.reason,
    c.note || "-",
  ]);

  const widths = header.map((h, i) => Math.max(h.length, ...body.map((f) => f[i].length)));
  const line = (cols) => cols.map((v, i) => v.padEnd(widths[i])).join("  ").trimEnd();

  console.log(line(header));
  console.log(widths.map((a) => "-".repeat(a)).join("  "));
  for (const row of body) console.log(line(row));

  const zombies = rows.filter((c) => c.zombi).length;
  if (zombies > 0) console.log(`\n${zombies} reclamación(es) zombi; usa \`limpiar\` para borrarlas.`);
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
        console.log(`borrada ${describe(c)} (${zombieReason(c).join(", ")})`);
      }
    });
  } catch (err) {
    console.error(`error: ${err.message}`);
    return EX_ERROR;
  }
  console.log(`limpiar: ${deleted} reclamación(es) caducada(s)/zombi borrada(s)`);
  return EX_OK;
}

function cmdRun(options) {
  if (!options.command || options.command.length === 0) {
    console.error("error: `ejecutar` necesita `-- <comando...>`");
    return EX_ERROR;
  }
  const routes = normalizeMany(options.routes);
  if (routes.length === 0) {
    console.error("error: `ejecutar` necesita al menos una ruta antes de `--`");
    return EX_ERROR;
  }

  let outcome;
  try {
    outcome = tryClaim(routes, {
      agent: options.agent,
      ttl: options.ttl,
      forzar: options.forzar,
      note: options.note,
      pid: process.pid,
    });
  } catch (err) {
    console.error(`error: ${err.message}`);
    return EX_NOT_CLAIMED;
  }
  for (const notice of outcome.warnings || []) console.error(`aviso: ${notice}`);
  if (!outcome.ok) {
    console.error(`no se pudo reclamar ${routes.join(", ")}; no ejecuto nada`);
    for (const c of outcome.conflicts) console.error(`  ${conflictMessage(c)}`);
    return EX_NOT_CLAIMED;
  }

  const id = outcome.id;
  console.log(`reclamada ${id} para ${options.agent}: ${routes.join(", ")}`);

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
      console.error(`error al ejecutar: ${child.error.message}`);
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

  console.log(`liberada ${id}`);
  return exitCode;
}

// ------------------------------------------------------------------ CLI

const OPTIONS_WITH_VALUE = new Set(["--agente", "--ttl", "--espera", "--nota"]);

function help() {
  const text = `coordinacion — bloqueos por ruta entre agentes

USO
  node coordination.mjs reclamar <ruta...> [--agente NOMBRE] [--ttl SEG] [--espera SEG] [--forzar] [--sin-pid] [--nota TEXTO]
  node coordination.mjs liberar  [<ruta...>] [--agente NOMBRE] [--todo]
  node coordination.mjs estado   [--json]
  node coordination.mjs ejecutar <ruta...> -- <comando...>
  node coordination.mjs limpiar
  node coordination.mjs --help

Opciones
  --agente NOMBRE   quién reclama (por defecto $ABLITERATED_OPTIMIZER_AGENT o usuario@host).
  --ttl SEG         vida de la reclamación sin heartbeat (por defecto ${DEFAULT_TTL}).
  --espera SEG      reintenta hasta N segundos antes de rendirse (exit 3).
  --forzar          rompe un bloqueo vivo; la nota del nuevo dueño lo deja constancia.
  --sin-pid         no guarda PID: la reclamación caduca solo por TTL (dueño efímero).
  --nota TEXTO      descripción corta de lo que vas a hacer.
  --todo            libera todas las reclamaciones del agente.
  --json            salida JSON (estado).

Códigos de salida
  0 ok · 1 error · 3 ocupado · 4 no se pudo reclamar (ejecutar)

Estado en ${STATE_DIR}
`;
  console.log(text);
  return EX_OK;
}

function usageError(message) {
  console.error(`error: ${message}`);
  console.error("prueba `node coordination.mjs --help`");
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
    forzar: false,
    noPid: false,
    todo: false,
    json: false,
    note: undefined,
    command: execution,
  };

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (OPTIONS_WITH_VALUE.has(arg)) {
      const value = rest[i + 1];
      if (value === undefined) throw new Error(`falta el valor de ${arg}`);
      i++;
      if (arg === "--agente") options.agent = value;
      else if (arg === "--nota") options.note = value;
      else if (arg === "--ttl") {
        const n = Number(value);
        if (!Number.isFinite(n) || n <= 0) throw new Error(`--ttl inválido: ${value}`);
        options.ttl = Math.round(n);
      } else if (arg === "--espera") {
        const n = Number(value);
        if (!Number.isFinite(n) || n < 0) throw new Error(`--espera inválido: ${value}`);
        options.wait = n;
      }
    } else if (arg === "--forzar") options.forzar = true;
    else if (arg === "--sin-pid") options.noPid = true;
    else if (arg === "--todo") options.todo = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") options.ayuda = true;
    else if (arg.startsWith("-")) throw new Error(`opción desconocida: ${arg}`);
    else options.routes.push(arg);
  }

  return { command: command, options };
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
    ({ command: command, options } = parseArgs(argv));
  } catch (err) {
    return usageError(err.message);
  }
  if (options.ayuda) return help();

  switch (command) {
    case "reclamar":
      return cmdClaim(options);
    case "liberar":
      return cmdRelease(options);
    case "estado":
      return cmdStatus(options);
    case "ejecutar":
      return cmdRun(options);
    case "limpiar":
      return cmdClean();
    default:
      return usageError(`comando desconocido: ${command}`);
  }
}

process.exit(main(process.argv.slice(2)));
