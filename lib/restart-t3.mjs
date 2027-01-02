// lib/restart-t3.mjs — closes T3 Code and opens it again, always after the user says yes.
//
// Needed after changing the Refuseless key: open programs keep the old environment. Everything started
// from T3 dies with it, so the work is done by this same file in a process outside T3
// (`node restart-t3.mjs --run <app>`). It asks T3 to close like the window's X does and never kills it:
// if T3 does not close, it tells the user.

import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { defaultAsarPath, spawnOutsideJob, t3DesktopRunning } from "../t3/frontend-t3.mjs";
import { L } from "./delegations-core.mjs";
import { notifyUser, pidAlive, readJson, writeJson } from "./t3-native.mjs";

export const RESTART_REQUEST_NAME = "t3-restart-request.json";
/** Short: nobody wants T3 to restart long after having asked for it. */
const REQUEST_EXPIRY_MS = 60 * 1000;
const CLOSE_TIMEOUT_MS = 60 * 1000;

/** The installed T3 Code: its .exe on Windows, its .app on macOS; null if not found or on another system. */
export function t3App(asar = defaultAsarPath()) {
  try {
    if (process.platform === "win32") {
      const dir = path.dirname(path.dirname(asar));
      const name = fs.readdirSync(dir).find((n) => /^T3.*\.exe$/i.test(n));
      return name ? path.join(dir, name) : null;
    }
    if (process.platform === "darwin") {
      const app = path.resolve(asar, "..", "..", "..");
      return app.endsWith(".app") && fs.existsSync(app) ? app : null;
    }
  } catch {}
  return null;
}

/** Can T3 be restarted from here? (it is installed and open) */
export function canRestart() {
  return t3App() !== null && t3DesktopRunning() === true;
}

/** Starts the restart in a process that outlives T3. Returns {ok, error?}. Call it only with the user's yes. */
export function restartT3({ app = t3App(), start = spawnOutsideJob } = {}) {
  if (!app) return { ok: false, error: L("cannot find T3 Code", "no encuentro T3 Code") };
  const args = [fileURLToPath(import.meta.url), "--run", app];
  if (process.platform === "win32") {
    return start(process.execPath, args) ? { ok: true } : { ok: false, error: L("could not start the restart", "no se pudo iniciar el reinicio") };
  }
  const child = spawn(process.execPath, args, { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
  return { ok: true };
}

/**
 * Handles the request left by the T3 panel after the user's yes. It is marked before restarting, so it
 * never runs twice. Returns null if nothing was pending, or {status, error?}.
 */
export function handleRestartRequest(dir, { restart = restartT3, now = Date.now() } = {}) {
  const file = path.join(dir, RESTART_REQUEST_NAME);
  const request = readJson(file);
  if (request?.status !== "pending") return null;
  const mark = (status, extra = {}) => {
    const r = { status, requested: request.requested ?? null, handled: new Date(now).toISOString(), ...extra };
    writeJson(file, r);
    return r;
  };
  const when = Date.parse(typeof request.requested === "string" ? request.requested : "");
  if (request.confirmed !== true || !Number.isFinite(when) || now - when > REQUEST_EXPIRY_MS) return mark("expired");
  mark("launched");
  const r = restart();
  return r.ok ? { status: "launched" } : mark("error", { error: r.error });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Windows: processes of that .exe, as [{pid, parent}]. */
function processesOf(exe) {
  const ps =
    "Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $env:DELEGATIONS_APP } | " +
    "ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId)\" }";
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 30000,
    env: { ...process.env, DELEGATIONS_APP: exe },
  });
  return [...(r.stdout ?? "").matchAll(/^(\d+) (\d+)/gm)].map((m) => ({ pid: Number(m[1]), parent: Number(m[2]) }));
}

/** Closes the app, waits for it to end and opens it again. Returns whether it did. */
export async function run(app, { timeout = CLOSE_TIMEOUT_MS } = {}) {
  let isOpen;
  if (process.platform === "win32") {
    const all = processesOf(app);
    const main = all.filter((p) => !all.some((o) => o.pid === p.parent));
    for (const p of main) spawnSync("taskkill", ["/PID", String(p.pid)], { windowsHide: true });
    isOpen = () => all.some((p) => pidAlive(p.pid));
  } else {
    spawnSync("osascript", ["-e", `quit app ${JSON.stringify(app)}`], { timeout });
    isOpen = () => spawnSync("pgrep", ["-f", `${app}/Contents/MacOS/`]).status === 0;
  }
  for (const end = Date.now() + timeout; isOpen(); await sleep(500)) {
    if (Date.now() > end) return false;
  }
  await sleep(2000); // whoever was waiting for T3 to close (the panel's activation) goes first
  // Explorer starts it with the user's current environment, which already has the new key.
  if (process.platform === "win32") spawn("explorer.exe", [app], { detached: true, stdio: "ignore" }).unref();
  else spawnSync("open", [app]);
  return true;
}

if (process.argv[2] === "--run" && process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!(await run(process.argv[3]))) {
    notifyUser(
      L("Delegations", "Delegaciones"),
      L("T3 Code did not close. Close it completely and open it again to apply the changes.", "T3 Code no se ha cerrado. Ciérralo del todo y vuelve a abrirlo para aplicar los cambios."),
    );
  }
}
