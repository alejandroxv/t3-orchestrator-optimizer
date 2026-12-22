#!/usr/bin/env node
// delegations-ui.mjs — starts the visual interface for the delegation rules.
//
// Usage:
//   node delegations-ui.mjs                 opens the UI in the browser
//   node delegations-ui.mjs --no-open       starts without opening the browser
//   node delegations-ui.mjs --port 7900     requires a specific port
//   node delegations-ui.mjs --no-token      disables token validation
//   node delegations-ui.mjs --reset-token   regenerates token and port
//   node delegations-ui.mjs --dir C:\...    another OpenCode configuration folder
//   node delegations-ui.mjs --idle-timeout 30
//
// The server listens only on 127.0.0.1, uses a session token and sends no telemetry.
// Port and token are PERSISTENT (<folder>\delegations-ui.json): the URL does not change between
// launches. The OpenCode plugin uses this same launcher to start the UI on its own when
// T3 Code opens (with --no-open; see `autoUi`/`abrirUi` in abliterated-optimizer.json).

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { defaultDir, UI_DEFAULT_PORT } from "./lib/delegations-core.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));

const HELP = `delegaciones-ui — interfaz visual para las reglas de delegación

Uso:
  node delegations-ui.mjs [opciones]

Opciones:
  --dir DIR              carpeta de configuración de OpenCode (defecto ${defaultDir()})
  --port N               puerto EXACTO (defecto: el persistido, ${UI_DEFAULT_PORT} la primera vez)
  --no-open              no abrir el navegador automáticamente
  --no-token             no pedir token (se mantienen Host/Origin/Content-Type y loopback)
  --reset-token          regenera token y puerto (borra el estado persistido)
  --idle-timeout MIN     cerrar tras N minutos sin uso (defecto: 0 = nunca)
  --vigilar-padre        cerrar si el servidor OpenCode dueño (delegations-ui-parent.json)
                         muere: la interfaz se apaga junto a T3 Code (lo usa el plugin)
  -h, --help             esta ayuda

La interfaz abre en http://127.0.0.1:<puerto>/?t=<token>. Puerto y token se guardan en
<carpeta>\\delegations-ui.json y NO cambian entre arranques: la URL se puede marcar en el
navegador y el plugin de OpenCode arranca la interfaz sola al abrir T3 Code.

Si prefieres no usar Node, compila el ejecutable portable con:  node build-exe.mjs
`;

function parseArgs(argv) {
  const o = { dir: undefined, port: 0, noOpen: false, noToken: false, resetToken: false, idleMin: 0, vigilarPadre: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") o.help = true;
    else if (a === "--no-open") o.noOpen = true;
    else if (a === "--no-token") o.noToken = true;
    else if (a === "--reset-token") o.resetToken = true;
    else if (a === "--vigilar-padre") o.vigilarPadre = true;
    else if (a === "--dir") o.dir = argv[++i];
    else if (a.startsWith("--dir=")) o.dir = a.slice("--dir=".length);
    else if (a === "--port") o.port = Number(argv[++i] ?? 0) || 0;
    else if (a.startsWith("--port=")) o.port = Number(a.slice("--port=".length)) || 0;
    else if (a === "--idle-timeout") o.idleMin = Number(argv[++i] ?? 0) || 0;
    else if (a.startsWith("--idle-timeout=")) o.idleMin = Number(a.slice("--idle-timeout=".length)) || 0;
    else if (a.startsWith("-")) {
      console.error(`error: opción desconocida: ${a}`);
      console.error("usa --help para ver las opciones");
      process.exit(2);
    }
  }
  return o;
}

const args = parseArgs(process.argv.slice(2));

if (args.help) {
  console.log(HELP);
  process.exit(0);
}

// The server must not start by itself: we control it from here.
globalThis.__ABLITERATED_OPTIMIZER_NO_AUTOSTART__ = true;
const { start, openBrowser: openBrowser } = await import("./ui/server.mjs");
let session;
try {
  session = await start({
    dir: args.dir,
    port: args.port,
    idleMin: args.idleMin,
    raizUi: path.join(ROOT, "ui"),
    noToken: args.noToken,
    resetEstado: args.resetToken,
    // Port/token changes and rebuild requests left by the T3 panel.
    vigilarFicheros: true,
    log: (m) => console.log(m),
  });
} catch (e) {
  // The UI was already running (same port and token): a second server is not launched.
  if (e?.code === "UI_YA_EN_MARCHA") {
    console.log("");
    console.log(`  La interfaz ya estaba en marcha: ${e.url}`);
    console.log("");
    if (!args.noOpen) openBrowser(e.url);
    process.exit(0);
  }
  console.error(`error: ${e?.message ?? e}`);
  process.exit(1);
}

console.log("");
console.log("  Interfaz visual de delegaciones");
console.log("  -------------------------------");
console.log(`  URL:     ${session.url}`);
console.log(`  Carpeta: ${session.dir}`);
if (!session.noToken) console.log(`  Token:   ${session.token}`);
console.log(`  Estado:  ${session.estadoArchivo}`);
console.log("");
console.log("  Ctrl+C para cerrar.");
console.log("");

if (!args.noOpen) openBrowser(session.url);

process.on("SIGINT", () => {
  console.log("\nCerrando…");
  session.cerrar();
});
process.on("SIGTERM", () => session.cerrar());

// -------------------------------------------------- reverse watchdog (--vigilar-padre)
//
// The interface must live AND die with the OpenCode server (T3 Code). On Windows that
// process is closed with a forced termination, so no shutdown hook would ever run:
// the plugin records its pid in <dir>\delegations-ui-parent.json and here we check every 5 s
// whether it is still alive. If it dies, we wait a grace period (in case T3 is restarting: the new
// server refreshes the file with its pid before the period expires) and then close the interface.
// A launcher started by hand WITHOUT this flag is never watched: the UI survives.
if (args.vigilarPadre) {
  const configDir = args.dir ?? defaultDir();
  const parentFile = path.join(configDir, "delegations-ui-parent.json");
  // Grace period before closing: covers quick T3 restarts (the new server
  // refreshes delegations-ui-parent.json with its pid before it expires). The environment
  // variable exists only for tests (short period); it is not set in production.
  const graceEnv = Number(process.env.ABLITERATED_OPTIMIZER_WATCHDOG_MARGIN_MS);
  const GRACE_MS = Number.isFinite(graceEnv) && graceEnv > 0 ? graceEnv : 10000;
  // How often the pid's IDENTITY is re-checked (it is not enough that it exists: Windows can
  // reuse the pid of a dead process). Environment variable for tests only.
  const identityEnv = Number(process.env.ABLITERATED_OPTIMIZER_WATCHDOG_IDENTITY_MS);
  const IDENTITY_MS = Number.isFinite(identityEnv) && identityEnv >= 0 ? identityEnv : 15000;
  // Tolerance when comparing the process start time with the `ts` in the parent file
  // (both clocks belong to the same machine; covers millisecond rounding).
  const TOLERANCE_MS = 2000;
  let deadSince = 0; // timestamp when the pid was last seen dead (0 = alive/unknown)
  let watchedPid = 0;
  let lastIdentityCheck = 0;
  let identityOk = true;

  const parentAlive = (pid) => {
    // signal 0 = existence check (Node supports it on Windows). EPERM = exists
    // but access is denied: treated as alive.
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return e?.code === "EPERM";
    }
  };

  // Start time (epoch ms) of process `pid`, read from the operating system. null if it cannot
  // be determined (protected process, unsupported platform…): it is then not discarded.
  const processStartTime = (pid) => {
    try {
      if (process.platform === "win32") {
        const out = execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `$p = Get-Process -Id ${pid} -ErrorAction Stop; $p.StartTime.ToUniversalTime().ToString('o')`,
          ],
          { encoding: "utf8", timeout: 4000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
        ).trim();
        const t = Date.parse(out);
        return Number.isFinite(t) ? t : null;
      }
      if (process.platform === "linux") {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
        const closeInfo = stat.lastIndexOf(")");
        if (closeInfo < 0) return null;
        const fields = stat.slice(closeInfo + 2).split(" ");
        const ticks = Number(fields[19]); // field 22 = starttime (jiffies after boot)
        const btime = Number((/^btime\s+(\d+)/m.exec(fs.readFileSync("/proc/stat", "utf8")) ?? [])[1]);
        if (!Number.isFinite(ticks) || !Number.isFinite(btime)) return null;
        return (btime + ticks / 100) * 1000;
      }
      if (process.platform === "darwin") {
        const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
          encoding: "utf8",
          timeout: 3000,
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        const t = Date.parse(out);
        return Number.isFinite(t) ? t : null;
      }
    } catch {}
    return null;
  };

  // Is the process occupying `pid` really the one that wrote delegations-ui-parent.json?
  // The file carries `ts` (when the parent wrote it, refreshed every minute). A
  // process that reuses the pid after the parent died started AFTER that ts, so its
  // start time > ts. If the file also carries an explicit marker (`arranque`/`inicio`),
  // it is compared against that.
  const identityValid = (pid, raw) => {
    const startMark = processStartTime(pid);
    if (startMark == null) return true; // cannot be verified: the UI is not closed by mistake
    const mark = Number(raw?.arranque ?? raw?.inicio ?? raw?.startTime);
    if (Number.isFinite(mark) && mark > 0) return Math.abs(startMark - mark) <= TOLERANCE_MS;
    const ts = Number(raw?.ts);
    if (!Number.isFinite(ts) || ts <= 0) return true; // without ts there is nothing to compare against
    return startMark <= ts + TOLERANCE_MS;
  };

  const watch = () => {
    let pid = 0;
    let raw = null;
    try {
      raw = JSON.parse(fs.readFileSync(parentFile, "utf8").replace(/^\uFEFF/, ""));
      pid = Number(raw?.pid);
    } catch {
      pid = 0; // no file or corrupt: nothing to watch, the UI stays alive
    }
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
      deadSince = 0;
      return;
    }
    if (pid !== watchedPid) {
      // The file's pid changed: another server (or the same one after a restart) took over.
      watchedPid = pid;
      deadSince = 0;
      lastIdentityCheck = 0;
      identityOk = true;
    }
    if (parentAlive(pid)) {
      // The pid exists, but it may be another process that reused the dead parent's pid.
      const now = Date.now();
      if (!lastIdentityCheck || now - lastIdentityCheck >= IDENTITY_MS) {
        lastIdentityCheck = now;
        identityOk = identityValid(pid, raw);
        if (!identityOk) {
          console.log(`  El pid ${pid} ya no es el servidor OpenCode que escribió el fichero (pid reutilizado).`);
        }
      }
      if (identityOk) {
        deadSince = 0;
        return;
      }
    } else {
      identityOk = false;
    }
    if (!deadSince) {
      deadSince = Date.now();
      console.log(`  El servidor OpenCode (pid ${pid}) ya no está; la interfaz se cerrará en ~${GRACE_MS / 1000} s si no hay reinicio.`);
      return;
    }
    if (Date.now() - deadSince < GRACE_MS) return;
    // Grace period expired and the pid is still dead (or reused by another process): close. (If the
    // file pointed to another live pid with a valid identity, the first `if` would already have
    // reset deadSince.)
    console.log("  El servidor OpenCode murió: cerrando la interfaz junto a él.");
    session.cerrar();
  };

  const parentTimer = setInterval(watch, 5000);
  watch(); // immediate first check
  // unref is not called: this process must stay alive while it watches (in fact the final
  // `await new Promise(() => {})` keeps it alive; the timer only adds the check).
}

// Keep the process alive (the server is listening).
await new Promise(() => {});
