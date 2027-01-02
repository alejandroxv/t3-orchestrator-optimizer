// lib/opencode-cli.mjs — the OpenCode program itself: is it installed, install it with npm, and turn on
// its provider in T3 Code (T3 ships it turned off). Only the installer uses it.

import { spawnSync } from "node:child_process";

/** npm package of OpenCode 2.x (`opencode-ai` is still 1.x, which the plugin does not support). */
export const OPENCODE_PACKAGE = "@opencode/cli";
const REQUIRED_MAJOR = 2;

/** One command line through the shell: on Windows npm and opencode are .cmd files. */
function runLine(line, { show = false } = {}) {
  const r = spawnSync(line, { shell: true, encoding: "utf8", windowsHide: true, stdio: show ? "inherit" : "pipe" });
  return { ok: !r.error && r.status === 0, out: String(r.stdout ?? "") };
}

/** Version of the installed OpenCode ("2.7.0") or null. */
export function openCodeVersion(run = runLine) {
  const r = run("opencode --version");
  return r.ok ? (/(\d+\.\d+\.\d+)/.exec(r.out)?.[1] ?? null) : null;
}

/**
 * Installs OpenCode if it is missing. One that is already there is never replaced, not even a 1.x:
 * the user may depend on it. Returns {status, version}: present | old | installed | no-npm |
 * failed | not-in-path (installed, but this environment does not see it yet).
 */
export function ensureOpenCode({ run = runLine } = {}) {
  const version = openCodeVersion(run);
  if (version) return { status: Number(version.split(".")[0]) >= REQUIRED_MAJOR ? "present" : "old", version };
  if (!run("npm --version").ok) return { status: "no-npm", version: null };
  if (!run(`npm install -g ${OPENCODE_PACKAGE}`, { show: true }).ok) return { status: "failed", version: null };
  const installed = openCodeVersion(run);
  return { status: installed ? "installed" : "not-in-path", version: installed };
}

const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/**
 * T3's settings with the OpenCode provider on. `providerInstances` only holds what the user has
 * changed, so without an entry it is off by default. An existing entry is the user's decision and is
 * respected, also in the old `providers` map. Returns {doc, status}: enabled | already | user-off | legacy.
 */
export function withOpenCodeProvider(doc) {
  const instances = isObject(doc.providerInstances) ? doc.providerInstances : {};
  const own = Object.values(instances).filter((i) => isObject(i) && i.driver === "opencode");
  if (own.length) {
    const on = own.some((i) => i.enabled !== false && i.config?.enabled !== false);
    return { doc, status: on ? "already" : "user-off" };
  }
  if (isObject(doc.providers?.opencode)) return { doc, status: "legacy" };
  return {
    doc: { ...doc, providerInstances: { ...instances, opencode: { driver: "opencode", enabled: true } } },
    status: "enabled",
  };
}
