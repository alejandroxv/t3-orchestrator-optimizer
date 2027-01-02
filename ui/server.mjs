// ui/server.mjs
//
// Local HTTP server for the t3-orchestrator-optimizer visual interface.
//
// Features:
//   * Listens ONLY on 127.0.0.1 (never 0.0.0.0): the UI is local, no telemetry.
//   * FIXED default port (7801; `--port N` to require another). The port and token are
//     persisted in <folder>\delegations-ui.json: the URL does not change between launches, it can be
//     bookmarked in the browser and the OpenCode plugin starts the UI on its own (health-check on the port).
//     If the port is taken by another process, the next free one is used and persisted.
//   * Session token (32 hex, generated once): it goes in the URL (`?t=...`) and in the `X-Token`
//     header for mutations. Without a token, the /api/* routes and the main page respond
//     401. `--no-token` disables the validation (Host/Origin/Content-Type checks remain);
//     `--reset-token` regenerates token and port.
//   * Local `Host` check and, if the browser sends `Origin`, it must be this server.
//   * `Cache-Control: no-store` on everything.
//   * Clean shutdown on SIGINT and, optionally, after N idle minutes (`--idle-timeout`).
//   * `POST /api/shutdown` (with token; legacy alias `/api/apagar`): shutdown requested from outside — used by the
//     OpenCode plugin in its unload cleanup, so the interface dies with the
//     server (T3 Code). The launcher's reverse watchdog covers the forced-kill case.
//
// Order of preference for the static assets (see loadPublic):
//   1. globalThis.__ABLITERATED_OPTIMIZER_PUBLIC__: injected by the executable (Node SEA / bun).
//   2. ui/public on disk: DEVELOPMENT MODE. Always wins when it exists, so that what is served
//      is exactly what you are editing. If there is also an outdated ui/public.generated.mjs
//      bundle, a warning is printed on stderr (it is not served: an old bundle must never cover
//      the new code).
//   3. ui/public.generated.mjs: only if there is no disk copy (package copied without ui/public).
// This order avoids the silent failure of serving new HTML with old app.js/styles.css.
//
// This module deliberately does not use `import.meta`: that way the same code can be bundled as
// CommonJS for the single Windows executable (Node SEA).

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import * as core from "../lib/delegations-core.mjs";
import * as context from "../lib/context.mjs";
import * as threads from "../lib/threads.mjs";
import * as plans from "../lib/plans.mjs";
import * as capacidades from "../lib/capabilities.mjs";
import * as planT3 from "../lib/plan-t3.mjs";
import * as t3Native from "../lib/t3-native.mjs";
import * as refuselessKey from "../lib/refuseless-key.mjs";
import { handleRestartRequest, restartT3 } from "../lib/restart-t3.mjs";

const NAME = "delegations-ui";

/** Interface text in the T3 language (see uiLanguage() in lib/delegations-core.mjs). */
const L = (en, es) => core.L(en, es);
const VERSION = "1.0.0";
const MAX_BODY = 2 * 1024 * 1024; // 2 MB

// ------------------------------------------------------------------ static assets

let publicCache = null;
let cacheSignature = "";
let bundleNoticeEmitted = false;

/** Signature (mtime + size) of the static assets on disk: invalidates the cache if they change. */
function publicDiskSignature(uiRoot) {
  const base = path.join(uiRoot, "public");
  return PUBLIC_FILES.map(([file]) => {
    try {
      const st = fs.statSync(path.join(base, file));
      return `${file}:${st.mtimeMs}:${st.size}`;
    } catch {
      return `${file}:-`;
    }
  }).join("|");
}

/** ui/ folder of the installation, derived from the running executable/script. */
function defaultUiRoot() {
  const entry = process.argv[1];
  if (entry) {
    const dir = path.dirname(path.resolve(entry));
    return path.basename(dir).toLowerCase() === "ui" ? dir : path.join(dir, "ui");
  }
  return path.join(process.cwd(), "ui");
}

const PUBLIC_FILES = [
  ["index.html", "/"],
  ["app.js", "/app.js"],
  ["styles.css", "/styles.css"],
];

/** Reads the three static assets from ui/public. Returns null if there is no folder or all are missing. */
function readPublicFromDisk(uiRoot) {
  const base = path.join(uiRoot, "public");
  const map = {};
  for (const [file, routePath] of PUBLIC_FILES) {
    try {
      map[routePath] = fs.readFileSync(path.join(base, file), "utf8");
    } catch {
      // If one is missing, whatever is there is served.
    }
  }
  return Object.keys(map).length ? map : null;
}

/** Imports the generated bundle, if it exists. */
async function readBundle() {
  try {
    const mod = await import("./public.generated.mjs");
    return mod && mod.PUBLIC ? mod.PUBLIC : null;
  } catch {
    return null;
  }
}

/** true if both maps have exactly the same content on all their paths. */
function sameMap(a, b) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) if (a[k] !== b[k]) return false;
  return true;
}

/**
 * Returns the path -> content map of the static assets.
 *   - Executable: uses what was injected into globalThis.
 *   - Development (ui/public exists on disk): serves the disk; if the generated bundle exists and
 *     does not match byte for byte, warns on stderr (and keeps serving the disk).
 *   - No disk: uses the generated bundle.
 */
async function loadPublic(uiRoot) {
  if (globalThis.__ABLITERATED_OPTIMIZER_PUBLIC__) return globalThis.__ABLITERATED_OPTIMIZER_PUBLIC__;
  const disk = readPublicFromDisk(uiRoot);
  if (disk) {
    const signature = publicDiskSignature(uiRoot);
    if (publicCache && cacheSignature === signature) return publicCache;
    const bundle = await readBundle();
    if (bundle && !sameMap(disk, bundle) && !bundleNoticeEmitted) {
      bundleNoticeEmitted = true;
      const outOfSync = PUBLIC_FILES.filter(([, routePath]) => disk[routePath] !== bundle[routePath]).map(([f]) => f);
      console.warn(
        `[delegations-ui] warning: ui/public.generated.mjs is out of date (${outOfSync.join(", ")}). ` +
          `Serving ui/public (development mode); run \`node build-exe.mjs\` to regenerate the bundle.`,
      );
    }
    publicCache = disk;
    cacheSignature = signature;
    return disk;
  }

  if (publicCache) return publicCache;
  const bundle = await readBundle();
  publicCache = bundle ?? {};
  return publicCache;
}

/**
 * Writes the interface language into the page's <html lang="…"> (app.js reads it and applies its
 * Spanish dictionary). Done on every request, whatever the source of the HTML (disk, generated
 * bundle or the copy embedded in the executable), so a language change in T3 applies on reload.
 */
export function withLanguage(html, lang = core.uiLanguage()) {
  const value = lang === "es" ? "es" : "en";
  return String(html).replace(/<html\b([^>]*)>/i, (_tag, attrs) => {
    const rest = String(attrs).replace(/\s+lang\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, "");
    return `<html lang="${value}"${rest}>`;
  });
}

// ------------------------------------------------------------------ route aliases
//
// Canonical routes are English; the Spanish ones of earlier versions stay accepted. Only the
// fixed segments are translated (never an id: a session, thread, rule or task id is left as is).
const LEGACY_RESOURCES = {
  estado: "state",
  validar: "validate",
  catalogo: "catalog",
  destinos: "destinations",
  capacidades: "capabilities",
  exportar: "export",
  conversaciones: "conversations",
  sesion: "session",
  regla: "rule",
  importar: "import",
  ajustes: "settings",
  "abrir-carpeta": "open-folder",
  apagar: "shutdown",
};
const LEGACY_PLAN_ACTIONS = { confirmar: "confirm", cancelar: "cancel", reabrir: "reopen", estado: "status" };

/** Canonical (English) path of an /api/* route; returns the same path when there is nothing to translate. */
export function canonicalApiPath(routePath) {
  const parts = String(routePath).split("/").filter(Boolean);
  if (parts[0] !== "api" || !parts[1]) return routePath;
  let changed = false;
  const swap = (i, table) => {
    if (parts[i] !== undefined && Object.prototype.hasOwnProperty.call(table, parts[i])) {
      parts[i] = table[parts[i]];
      changed = true;
    }
  };
  swap(1, LEGACY_RESOURCES);
  if ((parts[1] === "destinations" || parts[1] === "capabilities") && parts.length === 3) swap(2, { refrescar: "refresh" });
  if (parts[1] === "session" && parts[2]) {
    swap(3, { tarea: "task" });
    if (parts[3] === "plan" && parts.length === 5) swap(4, LEGACY_PLAN_ACTIONS);
  }
  if (parts[1] === "rule" && parts[2] && parts.length === 4) swap(3, { estado: "status" });
  return changed ? "/" + parts.join("/") : routePath;
}

/** First non-empty query parameter among the names given (canonical first, legacy after). */
function queryParam(url, ...names) {
  for (const n of names) {
    const v = url.searchParams.get(n);
    if (v !== null && v !== "") return v;
  }
  return null;
}

// ------------------------------------------------------------------ HTTP utilities

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function error(res, status, message, extra = {}) {
  json(res, status, { ok: false, error: message, ...extra });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on("data", (c) => {
      total += c.length;
      if (total > MAX_BODY) {
        reject(new Error(L("request body too large", "cuerpo demasiado grande")));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text.trim()) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch (e) {
        reject(new Error(L(`invalid JSON in the body (${e.message})`, `JSON inválido en el cuerpo (${e.message})`)));
      }
    });
    req.on("error", reject);
  });
}

/** destinations.json, first brought up to date with the providers T3 has now. */
function freshDestinations(folder) {
  try {
    core.syncDestinations(folder);
  } catch {}
  return core.loadDestinations(folder);
}

function isLocalHost(host, portNumber) {
  if (!host) return false;
  const lowered = host.toLowerCase();
  return lowered === `127.0.0.1:${portNumber}` || lowered === `localhost:${portNumber}` || lowered === `[::1]:${portNumber}`;
}

function allowedOrigin(origin, portNumber) {
  if (!origin) return true; // curl / Node's fetch do not send Origin
  const lowered = origin.toLowerCase().replace(/\/$/, "");
  return (
    lowered === `http://127.0.0.1:${portNumber}` ||
    lowered === `http://localhost:${portNumber}` ||
    lowered === `http://[::1]:${portNumber}`
  );
}

// Origin of the T3 Code desktop app (Electron's own schemes). No website can
// fake it: the browser sets the Origin header. A local process could, but that one can already
// read delegations-ui.json directly.
function isT3Origin(origin) {
  return /^t3code(-dev)?:\/\/app$/.test(String(origin ?? "").toLowerCase());
}

// ------------------------------------------------------------------ server

/**
 * Is there already a UI of ours on that port? Asks /api/state with the persisted token (and the
 * legacy /api/estado, in case an older version is the one listening); if it answers 200 and ok:true,
 * it is the same interface (same state) and another one must NOT be launched.
 * Never throws: any failure (conn refused, timeout, broken JSON) counts as "not there".
 */
async function uiAlreadyAlive(portNumber, token) {
  for (const route of ["/api/state", "/api/estado"]) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 2000);
      const r = await fetch(`http://127.0.0.1:${portNumber}${route}`, {
        headers: { "X-Token": token },
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (r.status === 404) continue; // older version without the English routes
      if (r.status !== 200) return false;
      const data = await r.json().catch(() => null);
      return !!(data && data.ok === true);
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Creates and starts the server.
 * @param {object} o
 * @param {string} o.dir            OpenCode configuration folder
 * @param {number} [o.port]         EXACT port required (0/omitted = persisted port,
 *                                  default core.UI_DEFAULT_PORT; if taken by another
 *                                  process it sweeps to the next free one and persists it)
 * @param {number} [o.idleMin]      idle minutes before closing (0 = never)
 * @param {string} [o.uiRoot]       ui/ folder (to read public/ in development)
 * @param {boolean} [o.noToken]     do not validate the token (--no-token)
 * @param {boolean} [o.resetState] regenerate token and port (--reset-token)
 * @param {number} [o.preferredPort] first-time port (default 7801)
 * @param {string} [o.stateFileOption]   another state file (default <dir>/delegations-ui.json)
 * @param {boolean} [o.exitOnClose]    close() terminates the process (default true, as the
 *                                     launcher wants). false = it only stops listening: used by
 *                                     the tests to exercise POST /api/shutdown without dying.
 * @param {boolean|object} [o.t3Watchdog] T3 plan watchdog (legacy option name: `vigiaT3`).
 * @param {(msg:string)=>void} [o.log]
 * @throws {Error} with `code === "UI_YA_EN_MARCHA"` if the UI was already running (same token):
 *         so the launcher can print the URL and exit peacefully instead of failing.
 */
export async function start({
  dir,
  port = 0,
  idleMin = 0,
  uiRoot: uiRoot = defaultUiRoot(),
  log = () => {},
  noToken = false,
  resetState: resetState = false,
  preferredPort: preferredPort = core.UI_DEFAULT_PORT,
  stateFile: stateFileOption,
  exitOnClose = true,
  // T3 plan watchdog (threads from any provider, key `t3:<thread>`). The tests
  // turn it off or inject fake dependencies: { subagents, send, canReceive, intervalMs }.
  // `vigiaT3` is the legacy name of the option and is still accepted.
  t3Watchdog: t3WatchdogOption,
  vigiaT3: legacyT3Watchdog,
  // Polling of files written by the T3 panel (which cannot call this interface):
  //   * delegations-ui.json with another port or token -> the interface restarts itself with it;
  //   * pending t3-native-request.json -> rebuilds the native panel (the user confirmed it);
  //   * pending refuseless-key-request.json -> takes the key out of the file, checks it and saves it;
  //   * pending t3-restart-request.json -> restarts T3 Code (the user confirmed it);
  //   * publishes t3-native-state.json so the panel knows whether a rebuild is needed.
  // Enabled by main() (real command-line launch); off by default so that anyone
  // using start() as a library does not restart on its own. The tests pass an object:
  // { intervalMs, restart(newState), launch, publish:false }.
  watchFiles: watchFiles = false,
} = {}) {
  const t3Watchdog = t3WatchdogOption ?? legacyT3Watchdog ?? true;
  const folder = path.resolve(dir ?? core.defaultDir());
  const stateFile = stateFileOption ? path.resolve(stateFileOption) : core.uiStatePath(folder);

  // ---- persistent port and token (delegations-ui.json) ---------------------------------
  // They are generated the first time and reused afterwards: the URL is stable and can be bookmarked
  // in the browser. Corrupt or oddly shaped file -> regenerated without breaking.
  let status = resetState ? null : core.readUiState(folder);
  if (!status) {
    status = core.newUiState(preferredPort);
    const g = core.saveUiState(folder, status);
    if (!g.ok) log(`warning: could not save ${stateFile} (${g.error}); the URL will change on the next start`);
  }
  const token = status.token;

  const fullState = () => {
    const v = core.validate(folder);
    let settings;
    let settingsError = null;
    try {
      settings = core.loadSettings(folder).settings;
    } catch (e) {
      settings = { ...core.DEFAULT_SETTINGS };
      settingsError = String(e?.message ?? e);
    }
    return {
      ok: true,
      dir: folder,
      file: v.file,
      settingsFile: core.settingsPath(folder),
      exists: v.exists,
      total: v.total,
      active: v.active,
      rules: v.doc.rules,
      problems: v.problems,
      warnings: v.warnings,
      settings,
      settingsError: settingsError,
      catalog: core.catalog(folder),
      destinations: freshDestinations(folder),
    };
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${currentPort}`);
      const host = req.headers.host ?? "";
      if (!isLocalHost(host, currentPort)) return error(res, 403, L("Host not allowed (use 127.0.0.1)", "Host no permitido (usa 127.0.0.1)"));
      const routePath = url.pathname;
      const method = (req.method ?? "GET").toUpperCase();

      // Session for the T3 Code "Delegations" panel: gives it port and token over CORS, only to
      // T3. The desktop app strips its Origin (t3code://app) from the main window's http
      // requests, so it is also accepted without Origin: a website always sends it (and it is
      // rejected below) and, without it, the browser does not let it read a CORS response for t3code.
      // OPTIONS covers Chromium's local-network-access preflight. Legacy alias: /t3/sesion.
      if (routePath === "/t3/session" || routePath === "/t3/sesion") {
        const origin = req.headers.origin;
        if (origin !== undefined && !isT3Origin(origin)) return error(res, 403, L("only for T3 Code", "solo para T3 Code"));
        const cors = {
          "access-control-allow-origin": origin ?? "t3code://app",
          "access-control-allow-methods": "GET",
          "access-control-allow-private-network": "true",
          "cache-control": "no-store",
          vary: "Origin",
        };
        if (method === "OPTIONS") {
          res.writeHead(204, cors);
          return res.end();
        }
        if (method !== "GET") return error(res, 405, L("method not allowed", "método no permitido"));
        res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({ ok: true, port: currentPort, token: noToken ? null : token }));
      }

      if (!allowedOrigin(req.headers.origin, currentPort)) {
        return error(res, 403, L("Origin not allowed", "Origin no permitido"));
      }

      // Static assets: contain no personal data, they are served without a token (the HTML and the JS
      // get the token from the page URL).
      if (method === "GET" && (routePath === "/app.js" || routePath === "/styles.css")) {
        const publicAsset = await loadPublic(uiRoot);
        const content = publicAsset[routePath];
        if (content === undefined) return error(res, 404, L("not found", "no encontrado"));
        const type = routePath.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8";
        res.writeHead(200, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
        return res.end(content);
      }
      if (method === "GET" && routePath === "/favicon.ico") {
        res.writeHead(204, { "cache-control": "no-store" });
        return res.end();
      }

      // From here on everything requires a token, except --no-token (which leaves only Host/Origin/
      // Content-Type as defenses; it is still loopback and without CORS).
      if (!noToken) {
        const requestToken = url.searchParams.get("t") ?? req.headers["x-token"] ?? "";
        const tokenOk = typeof requestToken === "string" && requestToken.length === token.length &&
          crypto.timingSafeEqual(Buffer.from(requestToken), Buffer.from(token));
        if (!tokenOk) return error(res, 401, L("invalid or missing token", "token inválido o ausente"));
      }

      if (method === "GET" && routePath === "/") {
        const publicAsset = await loadPublic(uiRoot);
        const html = publicAsset["/"];
        if (html === undefined) return error(res, 500, L("index.html not found", "no encuentro index.html"));
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          // Only T3 Code (the t3code: / t3code-dev: schemes of its desktop app) may
          // embed it: this is the t3/delegations-t3.js integration. No website can.
          "content-security-policy":
            "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; " +
            "frame-ancestors t3code: t3code-dev:",
        });
        return res.end(withLanguage(html));
      }

      if (routePath.startsWith("/api/")) {
        if (method !== "GET") {
          // Mutation: extra Origin check already done above.
          const type = req.headers["content-type"] ?? "";
          if (type && !type.includes("application/json")) {
            return error(res, 415, L("Content-Type must be application/json", "Content-Type debe ser application/json"));
          }
        }
        return await api(req, res, method, canonicalApiPath(routePath), url);
      }

      return error(res, 404, L("not found", "no encontrado"));
    } catch (e) {
      return error(res, 500, String(e?.message ?? e));
    }
  });

  async function api(req, res, method, routePath, url) {
    const parts = routePath.split("/").filter(Boolean); // ["api", ...]

    // ---- general read
    // `routePath` is already canonical (English): canonicalApiPath() maps the legacy Spanish aliases.
    if (method === "GET" && routePath === "/api/state") {
      try {
        return json(res, 200, fullState());
      } catch (e) {
        return error(res, 500, String(e?.message ?? e));
      }
    }
    if (method === "GET" && routePath === "/api/validate") {
      try {
        const v = core.validate(folder);
        return json(res, 200, {
          ok: v.problems.length === 0,
          file: v.file,
          exists: v.exists,
          total: v.total,
          active: v.active,
          problems: v.problems,
          warnings: v.warnings,
        });
      } catch (e) {
        return error(res, 500, String(e?.message ?? e));
      }
    }
    if (method === "GET" && routePath === "/api/catalog") {
      try {
        return json(res, 200, { ok: true, ...core.catalog(folder) });
      } catch (e) {
        return error(res, 500, String(e?.message ?? e));
      }
    }
    if (method === "GET" && routePath === "/api/tools") {
      // Catalog of tools that the plugin dumps into tools-catalog.json (user state).
      // If it does not exist or is corrupt, toolsCatalog returns { exists:false, notice } and the UI
      // falls back to manual mode; it is never a 500 error.
      try {
        return json(res, 200, {
          ok: true,
          ...core.toolsCatalog(folder),
          // Tools that the plugin ALWAYS adds to `allowed`: the UI marks and disables them.
          internalTools: core.INTERNAL_ALLOWED,
        });
      } catch (e) {
        return error(res, 500, String(e?.message ?? e));
      }
    }
    if (method === "GET" && routePath === "/api/destinations") {
      try {
        const d = freshDestinations(folder);
        return json(res, 200, {
          ok: true,
          file: d.file,
          exists: d.exists,
          error: d.error,
          updatedAt: d.catalog.updatedAt,
          source: d.catalog.source,
          local: d.catalog.local,
          external: d.catalog.external,
          options: core.destinationOptions(d.catalog),
          t3Dir: core.resolveT3Dir(),
        });
      } catch (e) {
        return error(res, 500, String(e?.message ?? e));
      }
    }
    if (method === "POST" && routePath === "/api/destinations/refresh") {
      try {
        const r = core.refreshDestinations(folder);
        if (!r.ok) return error(res, 409, r.error, { file: r.file });
        return json(res, 200, {
          ok: true,
          file: r.file,
          changed: r.changed,
          backup: r.backup,
          warnings: r.warnings,
          t3Dir: r.t3Dir,
          local: r.doc.local,
          external: r.doc.external,
          updatedAt: r.doc.updatedAt,
          options: core.destinationOptions(r.doc),
        });
      } catch (e) {
        return error(res, 500, String(e?.message ?? e));
      }
    }
    // ---- model capabilities (read-only + offline refresh) -----------------------
    // Reads <folder>/capabilities.json (the map discovered by lib/capabilities.mjs, the plugin and
    //refresh-models.mjs). A missing or corrupt file is NOT a 500 error: it is reported in the
    //response and the UI shows it as a warning. The refresh rebuilds the map from the
    //local sources (opencode.db catalog > T3 manifest > fallback) keeping the entries that
    //the API brought; the refresh from the API is done by refresh-models.mjs, not this endpoint.
    // ---- native T3 panel (update detection and rebuild) -----------------
    // GET only reads (no network). POST rebuilds, and ONLY with {confirm:true} (legacy {confirmar:true}): the interface sends it
    // after a confirm() by the user. The build runs detached; its state is polled with GET.
    if (method === "GET" && routePath === "/api/t3-native") {
      try {
        const e = t3Native.nativeState({ dir: folder });
        return json(res, 200, { ok: true, ...e, log: t3Native.logQueue(folder) });
      } catch (e) {
        return error(res, 500, String(e?.message ?? e));
      }
    }
    if (method === "POST" && routePath === "/api/t3-native/rebuild") {
      let body;
      try {
        body = await readBody(req);
      } catch (e) {
        return error(res, 400, String(e.message));
      }
      if (body?.confirm !== true && body?.confirmar !== true) {
        return error(res, 400, L("the user's confirmation is missing ({confirm: true})", "falta la confirmación del usuario ({confirm: true})"));
      }
      const r = t3Native.launchRebuild({ dir: folder });
      if (!r.ok) return error(res, 409, r.error, { job: r.job ?? null });
      return json(res, 202, { ok: true, job: r.job });
    }
    // ---- Refuseless key: whether there is one (never its value), and check and save a new one.
    if (method === "GET" && routePath === "/api/refuseless-key") {
      return json(res, 200, { ok: true, stored: core.refuselessKeyStored(folder) });
    }
    if (method === "POST" && routePath === "/api/refuseless-key") {
      let body;
      try {
        body = await readBody(req);
      } catch (e) {
        return error(res, 400, String(e.message));
      }
      const r = await refuselessKey.saveRefuselessKey(folder, body?.key);
      return r.ok ? json(res, 200, r) : error(res, 422, r.error);
    }
    // ---- restarts T3 Code, ONLY with {confirm:true}: the interface asks the user first.
    if (method === "POST" && routePath === "/api/t3-restart") {
      let body;
      try {
        body = await readBody(req);
      } catch (e) {
        return error(res, 400, String(e.message));
      }
      if (body?.confirm !== true) {
        return error(res, 400, L("the user's confirmation is missing ({confirm: true})", "falta la confirmación del usuario ({confirm: true})"));
      }
      const r = restartT3();
      return r.ok ? json(res, 202, { ok: true }) : error(res, 409, r.error);
    }
    if (method === "GET" && routePath === "/api/capabilities") {
      try {
        const capState = capacidades.loadCapabilities(folder);
        const doc = capState.doc && typeof capState.doc === "object" ? capState.doc : {};
        const models =
          doc.models && typeof doc.models === "object"
            ? Object.values(doc.models).sort((a, b) => String(a?.id ?? "").localeCompare(String(b?.id ?? "")))
            : [];
        return json(res, 200, {
          ok: true,
          exists: capState.exists,
          file: capState.file,
          corrupt: capState.corrupt === true,
          error: capState.error ?? null,
          version: doc.version ?? null,
          updatedAt: doc.updatedAt ?? null,
          sources: doc.sources ?? null,
          models,
        });
      } catch (e) {
        return error(res, 500, String(e?.message ?? e));
      }
    }
    if (method === "POST" && routePath === "/api/capabilities/refresh") {
      try {
        const doc = await capacidades.buildCapabilities({ dir: folder, opencodeDir: folder });
        const g = capacidades.saveCapabilities(folder, doc);
        if (!g.ok) {
          return error(res, g.corrupt ? 409 : 500, g.error ?? L("could not save capabilities.json", "no se pudo guardar capabilities.json"), {
            file: g.file,
            corrupt: g.corrupt === true,
          });
        }
        return json(res, 200, {
          ok: true,
          file: g.file,
          changed: g.changed === true,
          backup: g.backup ?? null,
          version: doc.version,
          updatedAt: doc.updatedAt,
          sources: doc.sources,
          models: Object.values(doc.models).sort((a, b) =>
            String(a?.id ?? "").localeCompare(String(b?.id ?? "")),
          ),
        });
      } catch (e) {
        return error(res, 500, String(e?.message ?? e));
      }
    }
    if (method === "GET" && routePath === "/api/export") {
      try {
        const { doc } = core.load(folder);
        const body = JSON.stringify(doc, null, 2) + "\n";
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "content-disposition": 'attachment; filename="delegations.json"',
          "cache-control": "no-store",
        });
        return res.end(body);
      } catch (e) {
        return error(res, 500, String(e?.message ?? e));
      }
    }

    // ---- conversations (T3 Code threads) ---------------------------------------------
    if (method === "GET" && routePath === "/api/conversations") {
      try {
        // English parameters; the legacy Spanish ones (proyecto, limite, archivados) are still accepted.
        const project = queryParam(url, "project", "proyecto") || "";
        const limit = Number(queryParam(url, "limit", "limite") || 50);
        const includeArchived = queryParam(url, "archived", "archivados") === "1";
        const t0 = Date.now();
        const conversations = threads.listConversations({ project: project, limit: limit, includeArchived: includeArchived }).map((c) => {
          const plan = c.sessionId ? plans.readPlan(folder, c.sessionId) : null;
          const exists = !!(plan && plan.exists);
          return {
            ...c,
            planStatus: exists ? plan.status : "",
            planTasks: exists ? plan.tasks.length : 0,
            // Pending confirmation: draft plan with tasks (goes at the top of the list).
            planPending: exists && plan.status === "draft" && plan.tasks.length > 0,
            // Plan already closed (finished/cancelled): the UI hides it unless asked to show it.
            planClosed: exists && (plan.status === "finished" || plan.status === "cancelled"),
          };
        });
        // Same order as the UI: pending confirmation first, then the open ones and finally
        // the closed plans (finished/cancelled); within each group, the most recent activity
        // most recent on top (updated_at desc).
        conversations.sort((a, b) => {
          const pa = a.planPending ? 1 : 0;
          const pb = b.planPending ? 1 : 0;
          if (pa !== pb) return pb - pa;
          const ca = a.planClosed ? 1 : 0;
          const cb = b.planClosed ? 1 : 0;
          if (ca !== cb) return ca - cb;
          return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
        });
        const projects = threads.listProjects();
        return json(res, 200, {
          ok: true,
          t3: threads.t3DbPath(),
          exists: fs.existsSync(threads.t3DbPath()),
          projects: projects,
          conversations: conversations,
          ms: Date.now() - t0,
        });
      } catch (e) {
        return error(res, 500, String(e?.message ?? e));
      }
    }

    if (parts[0] === "api" && parts[1] === "conversations" && parts[2] && method === "GET") {
      const threadId = decodeURIComponent(parts[2]);
      const tree = threads.treeOf(threadId);
      if (!tree) return error(res, 404, L(`conversation "${threadId}" does not exist`, `no existe la conversación "${threadId}"`));
      const ctx = context.loadContext(folder);
      return json(res, 200, {
        ok: true,
        tree: tree,
        session: tree.openCodeSession || (tree.sessionId && !plans.isThreadKey(tree.sessionId))
          ? threads.sessionDetail(tree.openCodeSession || tree.sessionId)
          : null,
        context: tree.sessionId ? context.sessionOf(ctx.doc, tree.sessionId) : null,
        plan: tree.sessionId ? plans.readPlan(folder, tree.sessionId) : null,
        contextError: ctx.error,
      });
    }

    // ---- per-session state (fixed target + task plan) ---------------------------
    if (parts[0] === "api" && parts[1] === "session" && parts[2] && !parts[3]) {
      const sessionId = decodeURIComponent(parts[2]);
      if (!plans.validKey(sessionId)) {
        return error(res, 400, L(`invalid session id "${sessionId}" (expected ses_… or t3:<thread>)`, `id de sesión inválido "${sessionId}" (se espera ses_… o t3:<hilo>)`));
      }

      if (method === "GET") {
        const ctx = context.loadContext(folder);
        // T3 thread from another provider (`t3:<thread>`): there is no OpenCode session; it is enough that
        // the thread exists in T3 or already has saved state.
        const t3Thread = plans.threadFromKey(sessionId);
        const detail = t3Thread ? null : threads.sessionDetail(sessionId);
        const saved = !!ctx.doc.sessions[sessionId];
        const threadExists = t3Thread ? !!threads.getThreadInfo(t3Thread) || plans.readPlan(folder, sessionId).exists : false;
        if (!detail && !saved && !threadExists) return error(res, 404, L(`session "${sessionId}" not found`, `no encuentro la sesión "${sessionId}"`));
        return json(res, 200, {
          ok: true,
          session: detail,
          context: context.sessionOf(ctx.doc, sessionId),
          plan: plans.readPlan(folder, sessionId),
          contextError: ctx.error,
        });
      }

      if (method === "PUT") {
        let body;
        try {
          body = await readBody(req);
        } catch (e) {
          return error(res, 400, String(e.message));
        }
        const r = context.updateSession(folder, sessionId, {
          destination: body.destination ?? body["destino"],
          note: body.note ?? body["nota"],
        });
        if (!r.ok) {
          return error(res, 422, L("could not save the session state", "no se pudo guardar el estado de la sesión"), { problems: r.problems ?? [] });
        }
        let plan = plans.readPlan(folder, sessionId);
        if (body.plan !== undefined) {
          const g = plans.saveFullPlan(folder, sessionId, {
            summary: body.summary,
            tasks: body.plan,
            status: body.planState,
          });
          if (!g.ok) {
            return error(res, 422, L("could not save the plan", "no se pudo guardar el plan"), { problems: g.problems ?? [] });
          }
          plan = g.plan;
        }
        return json(res, 200, {
          ok: true,
          file: r.file,
          changed: r.changed,
          backup: r.backup,
          context: context.sessionOf(context.loadContext(folder).doc, sessionId),
          plan,
        });
      }

      return error(res, 405, L("method not allowed", "método no permitido"));
    }

    // ---- a session's plan in .md ----------------------------------------------------
    if (parts[0] === "api" && parts[1] === "session" && parts[2] && parts[3] === "plan") {
      const sessionId = decodeURIComponent(parts[2]);
      if (!plans.validKey(sessionId)) {
        return error(res, 400, L(`invalid session id "${sessionId}" (expected ses_… or t3:<thread>)`, `id de sesión inválido "${sessionId}" (se espera ses_… o t3:<hilo>)`));
      }
      const action = parts[4] ? decodeURIComponent(parts[4]) : "";

      if (method === "GET" && !action) {
        return json(res, 200, { ok: true, plan: plans.readPlan(folder, sessionId) });
      }

      if (method === "PUT" && !action) {
        let body;
        try {
          body = await readBody(req);
        } catch (e) {
          return error(res, 400, String(e.message));
        }
        const g = plans.saveFullPlan(folder, sessionId, {
          summary: body.summary,
          tasks: body.tasks,
          status: body.status,
          // The web sends the whole plan and "Remove task" only removes it locally: the deletion
          // from the .md is carried out on save. Without this, saveFullPlan keeps the missing ones.
          removeMissing: true,
        });
        if (!g.ok) return error(res, 422, L("could not save the plan", "no se pudo guardar el plan"), { problems: g.problems ?? [] });
        return json(res, 200, { ok: true, plan: g.plan });
      }

      if (method === "PUT" && ["confirm", "cancel", "reopen", "status"].includes(action)) {
        let body = {};
        try {
          body = await readBody(req);
        } catch (e) {
          return error(res, 400, String(e.message));
        }
        const map = { confirm: "confirmed", cancel: "cancelled", reopen: "draft" };
        const status = action === "status" ? String(body.status ?? body["estado"] ?? "") : map[action];
        const r = plans.changePlanStatus(folder, sessionId, status);
        if (!r.ok) return error(res, 422, r.error || L("could not change the plan status", "no se pudo cambiar el estado del plan"));
        return json(res, 200, { ok: true, plan: r.plan });
      }

      if (method === "POST" && !action) {
        let body;
        try {
          body = await readBody(req);
        } catch (e) {
          return error(res, 400, String(e.message));
        }
        const r = plans.addTask(folder, sessionId, {
          title: body.title,
          prompt: body.prompt,
          destination: body.destination,
          fallback: body.fallback,
        });
        if (!r.ok) return error(res, 422, r.error || L("could not add the task", "no se pudo añadir la tarea"));
        return json(res, 200, { ok: true, task: r.task, plan: r.plan });
      }

      return error(res, 405, L("method not allowed", "método no permitido"));
    }

    // ---- one task of the plan -----------------------------------------------------------
    if (parts[0] === "api" && parts[1] === "session" && parts[2] && parts[3] === "task" && parts[4]) {
      const sessionId = decodeURIComponent(parts[2]);
      const taskId = decodeURIComponent(parts[4]);
      if (!plans.validKey(sessionId)) {
        return error(res, 400, L(`invalid session id "${sessionId}" (expected ses_… or t3:<thread>)`, `id de sesión inválido "${sessionId}" (se espera ses_… o t3:<hilo>)`));
      }
      if (method === "PUT") {
        let body;
        try {
          body = await readBody(req);
        } catch (e) {
          return error(res, 400, String(e.message));
        }
        const r = plans.updateTask(folder, sessionId, taskId, {
          title: body.title,
          prompt: body.prompt,
          destination: body.destination,
          fallback: body.fallback,
          status: body.status,
        });
        if (!r.ok) return error(res, 422, r.error || L("could not update the task", "no se pudo actualizar la tarea"));
        return json(res, 200, { ok: true, task: r.task, plan: r.plan });
      }
      if (method === "DELETE") {
        const r = plans.deleteTask(folder, sessionId, taskId);
        if (!r.ok) return error(res, 422, r.error || L("could not delete the task", "no se pudo borrar la tarea"));
        return json(res, 200, { ok: true, plan: r.plan });
      }
      return error(res, 405, L("method not allowed", "método no permitido"));
    }

    // ---- rules
    if (method === "POST" && routePath === "/api/rule") {
      let body;
      try {
        body = await readBody(req);
      } catch (e) {
        return error(res, 400, String(e.message));
      }
      const res1 = core.add(
        folder,
        {
          // Canonical keys (English) and the legacy Spanish ones sent by the old web.
          model: body.model ?? body["modelo"],
          type: body.type ?? body["tipo"],
          destination: body.destination ?? body["destino"],
          context: body.context ?? body["contexto"],
          fallback: body.fallback ?? body["respaldo"],
          note: body.note ?? body["nota"],
          id: body.id,
          force: body.force === true || body["forzar"] === true,
          enabled: (body.enabled ?? body["habilitada"]) !== false,
        },
        { dryRun: body.dryRun === true },
      );
      if (!res1.ok) {
        return error(res, res1.problems ? 422 : 409, res1.error ?? L("invalid rule", "regla inválida"), { problems: res1.problems ?? [] });
      }
      return json(res, 201, { ok: true, ...res1 });
    }

    if (parts[0] === "api" && parts[1] === "rule" && parts[2]) {
      const id = decodeURIComponent(parts[2]);

      if (method === "PUT" || method === "PATCH") {
        let body;
        try {
          body = await readBody(req);
        } catch (e) {
          return error(res, 400, String(e.message));
        }
        const r = core.editRule(folder, id, body, { dryRun: body.dryRun === true });
        if (!r.ok) {
          return error(res, r.problems ? 422 : 409, r.error ?? L("invalid rule", "regla inválida"), { problems: r.problems ?? [] });
        }
        return json(res, 200, { ok: true, ...r });
      }

      if (method === "DELETE") {
        const r = core.remove(folder, { id });
        if (!r.ok) return error(res, 404, r.error);
        return json(res, 200, { ok: true, ...r });
      }

      if (method === "POST" && parts[3] === "status") {
        let body;
        try {
          body = await readBody(req);
        } catch (e) {
          return error(res, 400, String(e.message));
        }
        const r = core.setEnabled(folder, { id }, (body.enabled ?? body["habilitada"]) !== false);
        if (!r.ok) return error(res, 404, r.error);
        return json(res, 200, { ok: true, ...r });
      }
    }

    // ---- import
    if (method === "POST" && routePath === "/api/import") {
      let body;
      try {
        body = await readBody(req);
      } catch (e) {
        return error(res, 400, String(e.message));
      }
      try {
        let r;
        // New keys (content/path/name) with the legacy ones (contenido/ruta/nombre) as aliases.
        const content = typeof body.content === "string" ? body.content : body["contenido"];
        const sourcePath = typeof body.path === "string" ? body.path : body["ruta"];
        const sourceName = body.name ?? body["nombre"];
        if (typeof content === "string") {
          let parsed;
          try {
            parsed = JSON.parse(content.replace(/^\uFEFF/, ""));
          } catch (e) {
            return error(res, 400, L(`the content is not valid JSON (${e.message})`, `el contenido no es JSON válido (${e.message})`));
          }
          r = core.importRulesFrom(folder, parsed, { originLabel: sourceName || "import" });
        } else if (typeof sourcePath === "string" && sourcePath.trim()) {
          r = core.importRules(folder, sourcePath);
        } else {
          return error(res, 400, L("send {content} or {path}", "envía {content} o {path}"));
        }
        return json(res, r.ok ? 200 : 409, { ok: r.ok, ...r });
      } catch (e) {
        return error(res, 400, String(e?.message ?? e));
      }
    }

    // ---- settings
    if (method === "PUT" && routePath === "/api/settings") {
      let body;
      try {
        body = await readBody(req);
      } catch (e) {
        return error(res, 400, String(e.message));
      }
      const problems = core.reviewSettings(body);
      if (problems.length) return error(res, 422, L("invalid settings", "ajustes inválidos"), { problems });
      const res1 = core.saveSettings(folder, body);
      return json(res, 200, { ok: true, ...res1, settings: core.loadSettings(folder).settings });
    }

    // ---- open folder in the file explorer
    if (method === "POST" && routePath === "/api/open-folder") {
      const ok = openFolder(folder);
      return json(res, ok ? 200 : 500, ok ? { ok: true, dir: folder } : { ok: false, error: L("could not open the folder", "no se pudo abrir la carpeta") });
    }

    // ---- shutdown requested from outside (the plugin, in its unload cleanup) -----------
    // Responds and then closes: close() terminates the process unless `exitOnClose: false`
    // (test mode). Requires a token like the rest of the mutations: only whoever has the URL
    // with ?t=… (or a local process with the token) can shut the interface down.
    if (method === "POST" && routePath === "/api/shutdown") {
      log("shutdown requested by POST /api/shutdown");
      // Without this the client keeps the connection, and its next request to this port (already of
      // another server) would still reach this one.
      res.setHeader("connection", "close");
      json(res, 200, { ok: true });
      shutdown();
      return;
    }

    return error(res, 404, L("not found", "no encontrado"));
  }

  // ------------------------------------------------------------------ startup

  let currentPort = 0;
  let timer = null;
  const resetIdleTimer = () => {
    if (!idleMin) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      log("closing after inactivity");
      shutdown();
    }, idleMin * 60 * 1000);
    if (typeof timer.unref === "function") timer.unref();
  };

  server.on("request", resetIdleTimer);
  // The countdown starts at launch, not with the first request.
  resetIdleTimer();

  /** Tries to listen on a port. Resolves with the real port (may change with 0). */
  const listen = (p) =>
    new Promise((resolve, reject) => {
      const onListening = () => {
        server.off("error", onFail);
        resolve(server.address().port);
      };
      const onFail = (e) => {
        server.off("listening", onListening);
        reject(e);
      };
      server.once("error", onFail);
      server.once("listening", onListening);
      server.listen(p, "127.0.0.1");
    });

  if (port > 0) {
    // Explicit --port: that port or a clear error. It is not swept or persisted (it was requested by hand).
    try {
      currentPort = await listen(port);
    } catch (e) {
      if (e?.code === "EADDRINUSE") throw new Error(L(`port ${port} is taken by another process`, `el puerto ${port} está ocupado por otro proceso`));
      throw e;
    }
  } else {
    // Persisted port (default 7801). If taken: is it ours? -> do not duplicate.
    // Is it another process's? -> next free one and persisted (the token is kept).
    try {
      currentPort = await listen(status.port);
    } catch (e) {
      if (e?.code !== "EADDRINUSE") throw e;
      if (await uiAlreadyAlive(status.port, token)) {
        const aliveUrl = noToken ? `http://127.0.0.1:${status.port}/` : `http://127.0.0.1:${status.port}/?t=${token}`;
        const err = new Error(L(`the interface is already running at ${aliveUrl}`, `la interfaz ya está en marcha en ${aliveUrl}`));
        err.code = "UI_YA_EN_MARCHA";
        err.url = aliveUrl;
        throw err;
      }
      let free = null;
      for (let p = status.port + 1; p <= status.port + 50 && free === null; p++) {
        try {
          free = await listen(p);
        } catch (e2) {
          if (e2?.code !== "EADDRINUSE") throw e2;
        }
      }
      if (free === null) throw new Error(L(`there is no free port near ${status.port}`, `no hay ningún puerto libre cerca del ${status.port}`));
      currentPort = free;
      const g = core.saveUiState(folder, { port: free, token });
      if (g.ok) log(`port ${status.port} was taken by another process; using ${free} and persisting it`);
      else log(`port ${status.port} was taken; using ${free} (could not persist it: ${g.error})`);
    }
  }

  // ---- Automatic cleanup of finished plans (setting `cleanupAfter`) ---------
  // OpenCode's subtasks are deleted by the plugin, which is the one with access to its sessions.
  const cleanPlans = () => {
    try {
      const deleted = plans.cleanOldPlans(folder, core.cleanupMs(core.loadSettings(folder).settings.cleanupAfter));
      if (deleted.length) log(`cleanup.plans ${JSON.stringify(deleted)}`);
    } catch (e) {
      log(`cleanup.plans.error ${String(e?.message ?? e)}`);
    }
  };
  const firstCleanup = setTimeout(cleanPlans, 60 * 1000);
  const cleanupTimer = setInterval(cleanPlans, 60 * 60 * 1000);
  firstCleanup.unref();
  cleanupTimer.unref();

  // ---- T3 plan watchdog (outside OpenCode: works for any provider) ---------
  let watchdog = null;
  if (t3Watchdog) {
    const dep = typeof t3Watchdog === "object" ? t3Watchdog : {};
    watchdog = planT3.startWatchdog({
      dir: folder,
      intervalMs: dep.intervalMs ?? 8000,
      subagents: dep.subagents ?? threads.threadSubagents,
      ...(dep.send ? { send: dep.send } : {}),
      ...(dep.canReceive ? { canReceive: dep.canReceive } : {}),
      enabled: () => {
        try {
          return core.loadSettings(folder).settings.planT3Threads !== false;
        } catch {
          return true;
        }
      },
      // With plans in progress the interface does not close for inactivity (--idle-timeout).
      onWork: () => resetIdleTimer(),
      log: (eventName, data) => log(`${eventName} ${JSON.stringify(data)}`),
    });
  }

  const baseUrl = `http://127.0.0.1:${currentPort}`;
  const url = noToken ? `${baseUrl}/` : `${baseUrl}/?t=${token}`;

  let isClosed = false;

  // ---- polling of T3 panel files ------------------------------------------------
  let poll = null;
  if (watchFiles) {
    const dep = typeof watchFiles === "object" ? watchFiles : {};
    let lastSnapshot = 0;
    const tick = () => {
      if (isClosed || !server.listening) {
        // Closed from outside (server.close() without close()): stop watching.
        if (poll) clearInterval(poll);
        poll = null;
        return;
      }
      // 1) Port or token changed from outside: restart to apply them. A missing or
      //    corrupt file does not count (the next launch regenerates it).
      const e = core.readUiState(folder);
      if (e && (e.token !== token || (port === 0 && e.port !== currentPort))) {
        log(`delegations-ui.json changed (port ${e.port}${e.token !== token ? ", new token" : ""}); restarting to apply it`);
        if (poll) clearInterval(poll);
        poll = null;
        if (typeof dep.restart === "function") dep.restart(e);
        else shutdown({ relaunch: true });
        return;
      }
      // 2) Rebuild request for the native panel.
      try {
        const r = t3Native.handleRequest(folder, dep.launch ? { launch: dep.launch } : {});
        if (r) {
          log(`T3 panel request: ${r.status}${r.error ? ` (${r.error})` : ""}`);
          resetIdleTimer();
          lastSnapshot = 0;
        }
      } catch (err) {
        log(`warning: could not handle the T3 panel request: ${err?.message ?? err}`);
      }
      // 3) Refuseless key typed in the T3 panel.
      try {
        const r = refuselessKey.handleKeyRequest(folder, dep.saveKey ? { save: dep.saveKey } : {});
        if (r) {
          log(`Refuseless key request: ${r.status}`);
          resetIdleTimer();
          r.done.then(() => (lastSnapshot = 0)).catch((err) => log(`warning: could not write the key result: ${err?.message ?? err}`));
        }
      } catch (err) {
        log(`warning: could not handle the Refuseless key request: ${err?.message ?? err}`);
      }
      // 4) Restart of T3 Code asked for in its panel.
      try {
        const r = handleRestartRequest(folder, dep.restartT3 ? { restart: dep.restartT3 } : {});
        if (r) log(`T3 restart request: ${r.status}${r.error ? ` (${r.error})` : ""}`);
      } catch (err) {
        log(`warning: could not handle the T3 restart request: ${err?.message ?? err}`);
      }
      // 5) Snapshot of the native panel state (every minute; only writes if it changed).
      if (dep.publish !== false && Date.now() - lastSnapshot > 60_000) {
        lastSnapshot = Date.now();
        try {
          t3Native.publishState(folder);
        } catch {}
      }
    };
    poll = setInterval(tick, dep.intervalMs ?? 2000);
    poll.unref?.();
    setImmediate(tick);
  }

  /** `relaunch`: starts another copy of this process on releasing the port (port/token change). */
  function shutdown({ relaunch: relaunch = false } = {}) {
    if (isClosed) return;
    isClosed = true;
    if (timer) clearTimeout(timer);
    if (watchdog) watchdog.stop();
    clearTimeout(firstCleanup);
    clearInterval(cleanupTimer);
    if (poll) clearInterval(poll);
    let relaunched = false;
    const relaunchOnce = () => {
      if (!relaunch || relaunched || !exitOnClose) return;
      relaunched = true;
      relaunchProcess(log);
    };
    server.close(() => {
      relaunchOnce();
      if (exitOnClose) process.exit(0);
    });
    if (relaunch) server.closeAllConnections?.();
    // In case some keep-alive connection resists.
    if (exitOnClose) {
      setTimeout(() => {
        relaunchOnce();
        process.exit(0);
      }, 1500).unref?.();
    }
  }

  return {
    server: server,
    port: currentPort,
    token,
    url,
    urlBase: baseUrl,
    dir: folder,
    stateFile: stateFile,
    noToken,
    close: shutdown,
    watchdog: watchdog,
  };
}

/**
 * Arguments to relaunch the interface after a port/token change made from outside: the
 * same ones, without --port (the saved port rules) or --reset-token (it would erase what was just
 * saved), and without opening the browser.
 */
export function relaunchArgs(argv) {
  const outArgs = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--port") {
      i++;
      continue;
    }
    if (a.startsWith("--port=") || a === "--reset-token") continue;
    outArgs.push(a);
  }
  if (!outArgs.includes("--no-open")) outArgs.push("--no-open");
  return outArgs;
}

/** Starts a detached copy of this process (same script, arguments from relaunchArgs). */
function relaunchProcess(log = () => {}) {
  try {
    const args = [...process.execArgv, ...relaunchArgs(process.argv.slice(1))];
    const child = spawn(process.execPath, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => {});
    child.unref();
    log(`interface relaunched (pid ${child.pid})`);
  } catch (e) {
    log(`could not relaunch the interface: ${e?.message ?? e}`);
  }
}

/** Opens a folder in the system's file explorer. */
export function openFolder(dir) {
  try {
    if (process.platform === "win32") {
      spawn("cmd", ["/c", "start", "", dir], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [dir], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [dir], { detached: true, stdio: "ignore" }).unref();
    }
    return true;
  } catch {
    return false;
  }
}

/** Opens a URL in the default browser. */
export function openBrowser(url) {
  try {
    if (process.platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
    return true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ automatic startup

function parseArgs(argv) {
  const args = { dir: undefined, port: 0, noOpen: false, noToken: false, resetToken: false, idleMin: 0, watchParent: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--no-open") args.noOpen = true;
    else if (a === "--no-token") args.noToken = true;
    else if (a === "--reset-token") args.resetToken = true;
    // Same flag as delegations-ui.mjs (legacy alias --vigilar-padre). It is accepted so both
    // command lines stay interchangeable; the reverse watchdog itself lives in the launcher.
    else if (a === "--watch-parent" || a === "--vigilar-padre") args.watchParent = true;
    else if (a === "--dir") args.dir = argv[++i];
    else if (a.startsWith("--dir=")) args.dir = a.slice(6);
    else if (a === "--port") args.port = Number(argv[++i] ?? 0) || 0;
    else if (a.startsWith("--port=")) args.port = Number(a.slice(7)) || 0;
    else if (a === "--idle-timeout") args.idleMin = Number(argv[++i] ?? 0) || 0;
    else if (a.startsWith("--idle-timeout=")) args.idleMin = Number(a.slice(15)) || 0;
  }
  return args;
}

/** --help text, in the interface language (built when printed, not at load). */
function helpText() {
  return L(
    `${NAME} ${VERSION} — visual interface for the delegation rules

Usage:
  delegations-ui [options]

Options:
  --dir DIR              OpenCode configuration folder (default ${core.defaultDir()})
  --port N               EXACT port (default: the persisted one, ${core.UI_DEFAULT_PORT} the first time)
  --no-open              do not open the browser
  --no-token             do not require a token (Host/Origin/Content-Type and loopback stay)
  --reset-token          regenerates token and port (erases the persisted state)
  --idle-timeout MIN     close after N minutes without use (default: 0 = never)
  -h, --help             this help

The server listens only on 127.0.0.1. Port and token are PERSISTENT
(<folder>\\delegations-ui.json): the URL does not change between starts, it can be
bookmarked in the browser and the OpenCode plugin starts the UI on its own.
`,
    `${NAME} ${VERSION} — interfaz visual para las reglas de delegación

Uso:
  delegations-ui [opciones]

Opciones:
  --dir DIR              carpeta de configuración de OpenCode (defecto ${core.defaultDir()})
  --port N               puerto EXACTO (defecto: el persistido, ${core.UI_DEFAULT_PORT} la primera vez)
  --no-open              no abrir el navegador
  --no-token             no pedir token (se mantienen Host/Origin/Content-Type y loopback)
  --reset-token          regenera token y puerto (borra el estado persistido)
  --idle-timeout MIN     cerrar tras N minutos sin uso (defecto: 0 = nunca)
  -h, --help             esta ayuda

El servidor escucha solo en 127.0.0.1. Puerto y token son PERSISTENTES
(<carpeta>\\delegations-ui.json): la URL no cambia entre arranques, se puede
marcar en el navegador y el plugin de OpenCode arranca la UI sola.
`,
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(helpText());
    return 0;
  }
  let s;
  try {
    s = await start({
      dir: args.dir,
      port: args.port,
      idleMin: args.idleMin,
      noToken: args.noToken,
      resetState: args.resetToken,
      watchFiles: true,
      log: (m) => console.log(m),
    });
  } catch (e) {
    if (e?.code === "UI_YA_EN_MARCHA") {
      console.log(L(`The interface was already running: ${e.url}`, `La interfaz ya estaba en marcha: ${e.url}`));
      if (!args.noOpen) openBrowser(e.url);
      return 0;
    }
    throw e;
  }
  console.log(L(`Visual interface: ${s.url}`, `Interfaz visual: ${s.url}`));
  console.log(L(`Folder:           ${s.dir}`, `Carpeta:         ${s.dir}`));
  console.log(L(`State:            ${s.stateFile}`, `Estado:          ${s.stateFile}`));
  console.log(L("Press Ctrl+C to close.", "Pulsa Ctrl+C para cerrar."));
  if (!args.noOpen) openBrowser(s.url);
  process.on("SIGINT", s.close);
  process.on("SIGTERM", s.close);
  return null; // do not exit: the server stays listening
}

// Auto-start unless a launcher (delegations-ui.mjs) disables it and controls it itself.
if (globalThis.__ABLITERATED_OPTIMIZER_NO_AUTOSTART__ !== true) {
  main().then((code) => {
    if (typeof code === "number") process.exitCode = code;
  }).catch((e) => {
    console.error(`error: ${e?.message ?? e}`);
    process.exitCode = 1;
  });
}
