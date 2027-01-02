// lib/updates.mjs — new versions of this package: looks at the latest GitHub release, asks and installs it.
//
//   * checkUpdatesInBackground(): cheap check for the MCP when a thread opens; at most one query every
//     12 h, in a detached process (setting `checkUpdates`).
//   * askForUpdate(): if the latest release is newer than what is installed, a system dialog asks.
//     «No» is remembered for that version; a failed or interrupted update is offered again.
//   * updatePackage(): downloads the release into a folder of its own (never the user's clone) and runs
//     its install.mjs with the options of the last installation.
//
// Only GitHub is queried, without identifying anyone. A release counts if its tag is vX.Y.Z and its
// package.json has that same version; drafts and prereleases are ignored.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { download, extractArchive } from "./archive.mjs";
import { L, loadSettings } from "./delegations-core.mjs";
import { askUser, notifyUser, pidAlive, readJson, runDetached, writeJson } from "./t3-native.mjs";

export const PACKAGE_NAME = "t3-orchestrator-optimizer";
const REPO = `alejandroxv/${PACKAGE_NAME}`;
export const UPDATE_STATE = "update-check.json";
export const UPDATE_LOG = "update.log";
const CHECK_EVERY_MS = 12 * 60 * 60 * 1000;
/** A dialog still open after this long is not trusted (its pid may belong to something else). */
const DIALOG_EXPIRY_MS = 24 * 60 * 60 * 1000;
const INSTALL_TIMEOUT_MS = 20 * 60 * 1000;

const numbers = (version) => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(version ?? ""))?.slice(1).map(Number) ?? null;

/** Is version `a` (X.Y.Z) later than `b`? false if either is not a plain version. */
export function isNewer(a, b) {
  const [x, y] = [numbers(a), numbers(b)];
  if (!x || !y) return false;
  const i = x.findIndex((n, k) => n !== y[k]);
  return i >= 0 && x[i] > y[i];
}

/** What install.mjs recorded: {version, options}; version is null in installations before 3.1. */
export function installedPackage(dir) {
  const record = readJson(path.join(dir, "abliterated-optimizer.version.json"));
  return {
    version: numbers(record?.packageVersion) ? record.packageVersion : null,
    options: Array.isArray(record?.options) ? record.options.filter((o) => typeof o === "string") : [],
  };
}

/** Version of the latest published release ("3.2.0"), or null if there is none or its tag is not vX.Y.Z. */
export async function latestRelease({ request = fetch } = {}) {
  const r = await request(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "node" },
    signal: AbortSignal.timeout(15000),
  });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`GitHub: HTTP ${r.status}`);
  return numbers((await r.json())?.tag_name)?.join(".") ?? null;
}

/** {installed, latest, newer}. Queries the network. */
export async function checkForUpdate(dir, { latest = latestRelease } = {}) {
  const installed = installedPackage(dir).version;
  const version = await latest();
  return { installed, latest: version, newer: isNewer(version, installed) };
}

const releaseUrl = (version) => `https://github.com/${REPO}/releases/tag/v${version}`;
const readState = (dir) => readJson(path.join(dir, UPDATE_STATE)) ?? {};
const saveState = (dir, changes) => writeJson(path.join(dir, UPDATE_STATE), { ...readState(dir), ...changes });

// ------------------------------------------------------------------ installation

function packagesDir() {
  const base =
    process.platform === "win32"
      ? process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")
      : path.join(os.homedir(), ".local", "share");
  return path.join(base, "delegations-t3", "package");
}

/** With the new version's own code: rebuilds the native panel if T3 uses it and its sources changed. */
async function rebuildPanel(dir, folder) {
  if (loadSettings(dir).settings.autoRebuildPanel === false) return false;
  const native = await import(pathToFileURL(path.join(folder, "lib", "t3-native.mjs")).href);
  return native.nativeState({ dir }).improvements && native.launchRebuild({ dir, notify: true }).ok;
}

/**
 * Downloads and installs a release. Its output goes to <config>/update.log. Throws if it does not end up
 * installed. Returns {version, folder, rebuilding}.
 */
export async function updatePackage({ dir, version, root = packagesDir(), fetchArchive = download, rebuild = rebuildPanel }) {
  if (!numbers(version)) throw new Error(L(`invalid version: ${version}`, `versión no válida: ${version}`));
  const folder = path.join(root, `v${version}`);
  const archive = `${folder}.tar.gz`;
  fs.mkdirSync(root, { recursive: true });
  try {
    await fetchArchive(`https://codeload.github.com/${REPO}/tar.gz/refs/tags/v${version}`, archive);
    // An earlier attempt may have left it half done.
    fs.rmSync(folder, { recursive: true, force: true });
    await extractArchive(archive, folder);
  } finally {
    fs.rmSync(archive, { force: true });
  }
  const pkg = readJson(path.join(folder, "package.json"));
  if (pkg?.name !== PACKAGE_NAME || pkg.version !== version) {
    throw new Error(
      L(
        `release v${version} contains ${pkg?.name} ${pkg?.version}: it is not installed`,
        `la versión v${version} publicada contiene ${pkg?.name} ${pkg?.version}: no se instala`,
      ),
    );
  }
  const logPath = path.join(dir, UPDATE_LOG);
  const log = fs.openSync(logPath, "w");
  let r;
  try {
    r = spawnSync(process.execPath, [path.join(folder, "install.mjs"), ...installedPackage(dir).options], {
      cwd: folder,
      stdio: ["ignore", log, log],
      windowsHide: true,
      timeout: INSTALL_TIMEOUT_MS,
    });
  } finally {
    fs.closeSync(log);
  }
  if (r.status !== 0 || installedPackage(dir).version !== version) {
    throw new Error(
      L(`the installer did not finish (${r.error?.message ?? `exit ${r.status}`}). Log: ${logPath}`, `el instalador no terminó bien (${r.error?.message ?? `salida ${r.status}`}). Registro: ${logPath}`),
    );
  }
  let rebuilding = false;
  try {
    rebuilding = await rebuild(dir, folder);
  } catch {
    // The package is installed; the panel itself offers its rebuild.
  }
  return { version, folder, rebuilding };
}

// ------------------------------------------------------------------ question

/** Text shown when an update ends well. */
export function updatedText({ version, rebuilding }) {
  return (
    L(
      `Version ${version} is installed. Restart T3 Code (and OpenCode) to use it.`,
      `La versión ${version} está instalada. Reinicia T3 Code (y OpenCode) para usarla.`,
    ) +
    (rebuilding
      ? L("\n\nThe T3 panel is being rebuilt: wait for it to finish before restarting.", "\n\nEl panel de T3 se está recompilando: espera a que termine antes de reiniciar.")
      : "")
  );
}

/** Asks about the latest release and, with «Yes», installs it. Blocks while the dialog is open. */
export async function askForUpdate({ dir, ask = askUser, notify = notifyUser, latest = latestRelease, update = updatePackage } = {}) {
  const check = await checkForUpdate(dir, { latest });
  if (!check.newer) return { done: "nothing", reason: "up to date" };
  const version = check.latest;
  const state = readState(dir);
  if (state.version === version) {
    if (state.response === "no") return { done: "nothing", reason: "rejected before" };
    const recent = Date.now() - Date.parse(state.asked) < DIALOG_EXPIRY_MS;
    if (recent && Number.isInteger(state.pid) && pidAlive(state.pid)) return { done: "nothing", reason: "being asked or updated" };
  }
  saveState(dir, { version, response: null, asked: new Date().toISOString(), pid: process.pid });
  const title = L("Delegations · new version", "Delegaciones · versión nueva");
  const yes = ask(
    title,
    L(
      `Version ${version} of ${PACKAGE_NAME} is available (you have ${check.installed}).\n${releaseUrl(version)}\n\nUpdate now? Your rules and settings are kept.\n\n` +
        "If you answer No, you will not be asked again about this version.",
      `Está disponible la versión ${version} de ${PACKAGE_NAME} (tienes la ${check.installed}).\n${releaseUrl(version)}\n\n¿Actualizar ahora? Tus reglas y ajustes se conservan.\n\n` +
        "Si respondes No, no se vuelve a preguntar por esta versión.",
    ),
  );
  if (yes !== true) {
    saveState(dir, { response: yes === false ? "no" : null, pid: null });
    return yes === false ? { done: "rejected" } : { done: "nothing", reason: "the notice could not be shown" };
  }
  saveState(dir, { response: "yes" });
  try {
    const result = await update({ dir, version });
    saveState(dir, { pid: null });
    notify(title, updatedText(result));
    return { done: "updated", version };
  } catch (e) {
    const error = String(e?.message ?? e);
    saveState(dir, { response: "error", error, pid: null });
    notify(
      title,
      L(`Could not update to ${version}: ${error}\n\nYou will be asked again later.`, `No se ha podido actualizar a la ${version}: ${error}\n\nSe te volverá a preguntar más adelante.`),
      { error: true },
    );
    return { done: "error", error };
  }
}

/**
 * For the MCP: launches askForUpdate in a detached process if it is time. Nothing happens in
 * installations that did not record their version, nor with `checkUpdates: false` or unreadable settings.
 */
export function checkUpdatesInBackground(dir, { start = runDetached, now = Date.now() } = {}) {
  try {
    if (process.env.ABLITERATED_OPTIMIZER_NO_T3_NOTICE === "1") return false;
    if (!installedPackage(dir).version || loadSettings(dir).settings.checkUpdates === false) return false;
    // Math.abs: a date in the future (clock changed) must not stop the checks.
    if (Math.abs(now - Date.parse(readState(dir).checked)) < CHECK_EVERY_MS) return false;
    saveState(dir, { checked: new Date(now).toISOString() });
    start(import.meta.url, "askForUpdate", { dir });
    return true;
  } catch {
    return false;
  }
}
