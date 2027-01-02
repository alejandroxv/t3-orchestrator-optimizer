// lib/refuseless-key.mjs — saves the Refuseless key typed in the Delegations panel or the web interface.
//
// The T3 panel can only write files in the config folder: it leaves the key in
// refuseless-key-request.json and the web interface, which polls that file, takes it out at once and
// rewrites the file with the result. The key is checked and stored by the package's own installer
// (`--set-key -`, through stdin), and never appears in results, logs or backups.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { defaultDir, L } from "./delegations-core.mjs";
import { packagePath, readJson, writeJson } from "./t3-native.mjs";
import { canRestart } from "./restart-t3.mjs";

export const KEY_REQUEST_NAME = "refuseless-key-request.json";
const REQUEST_EXPIRY_MS = 5 * 60 * 1000;
const RUN_TIMEOUT_MS = 2 * 60 * 1000;

/** Runs the package's install.mjs. Never rejects: {code, output}. */
function runInstaller(packageDir, args, { input = "", env = {} } = {}) {
  return new Promise((resolve) => {
    let output = "";
    const child = spawn(process.execPath, [path.join(packageDir, "install.mjs"), ...args], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      timeout: RUN_TIMEOUT_MS,
    });
    const add = (chunk) => (output += chunk);
    child.stdout.setEncoding("utf8").on("data", add);
    child.stderr.setEncoding("utf8").on("data", add);
    child.stdin.on("error", () => {});
    child.on("error", (e) => resolve({ code: 1, output: `error: ${e.message}` }));
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
    child.stdin.end(input);
  });
}

/** Installer targets for a config folder; Pi too if this package is installed there. */
function targetArgs(dir) {
  if (path.resolve(dir) !== path.resolve(defaultDir())) return ["--opencode", "--opencode-dir", dir];
  const pi = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  return fs.existsSync(path.join(pi, "extensions", "abliterated-optimizer.ts")) ? ["--opencode", "--pi"] : ["--opencode"];
}

/**
 * Checks the key against Refuseless, stores it and refreshes the model list with it.
 * @returns {Promise<{ok:boolean, error?:string, verified?:boolean, models?:number|null, restart?:boolean}>}
 *   `verified` is false when Refuseless could not be reached: the key is stored anyway.
 *   `restart`: T3 Code is open and can be restarted so that it uses the key.
 */
export async function saveRefuselessKey(dir, rawKey, { run = runInstaller, packageDir = packagePath(dir) } = {}) {
  const key = typeof rawKey === "string" ? rawKey.trim() : "";
  if (!key) return { ok: false, error: L("the key is empty", "la clave está vacía") };
  if (!/^[\x21-\x7e]{1,512}$/.test(key)) {
    return {
      ok: false,
      error: L("that is not a key: it has spaces or characters that are not allowed", "eso no es una clave: tiene espacios o caracteres no permitidos"),
    };
  }
  if (!packageDir) {
    return {
      ok: false,
      error: L("cannot find the t3-orchestrator-optimizer package: install it again", "no encuentro el paquete t3-orchestrator-optimizer: vuelve a instalarlo"),
    };
  }
  const targets = targetArgs(dir);
  const saved = await run(packageDir, [...targets, "--set-key", "-"], { input: `${key}\n` });
  if (saved.code !== 0) {
    const reason = saved.output.split(/\r?\n/).map((l) => l.match(/^error: (.+)/)?.[1]).filter(Boolean).pop();
    return { ok: false, error: (reason ?? L("the key could not be saved", "no se pudo guardar la clave")).split(key).join("***") };
  }
  process.env.REFUSELESS_API_KEY = key; // what this process starts from now on uses the new key
  const refreshed = await run(packageDir, [...targets, "--refresh"], { env: { REFUSELESS_API_KEY: key } });
  const count = refreshed.output.match(/(\d+) (?:models from the API|modelos desde la API)/);
  return { ok: true, verified: refreshed.code === 0, models: count ? Number(count[1]) : null, restart: canRestart() };
}

/**
 * Handles the key left by the T3 panel. The key leaves the file before anything else is done.
 * Returns null if nothing was pending, or {status, done}; `done` resolves once the result is written.
 */
export function handleKeyRequest(dir, { save = saveRefuselessKey, now = Date.now() } = {}) {
  const file = path.join(dir, KEY_REQUEST_NAME);
  const request = readJson(file);
  if (request?.status !== "pending") return null;
  const mark = (status, extra = {}) =>
    writeJson(file, { status, requested: request.requested ?? null, handled: new Date().toISOString(), ...extra });
  const when = Date.parse(typeof request.requested === "string" ? request.requested : "");
  if (!Number.isFinite(when) || now - when > REQUEST_EXPIRY_MS) {
    mark("expired");
    return { status: "expired", done: Promise.resolve() };
  }
  mark("running");
  const done = Promise.resolve()
    .then(() => save(dir, request.key))
    .catch((e) => ({ ok: false, error: String(e?.message ?? e) }))
    .then((r) => (r.ok ? mark("ok", { verified: r.verified === true, models: r.models ?? null, restart: r.restart === true }) : mark("error", { error: r.error })));
  return { status: "running", done };
}
