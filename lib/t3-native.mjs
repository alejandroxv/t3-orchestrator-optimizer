// lib/t3-native.mjs — watches the NATIVE «Delegations» panel inside T3 Code.
//
// The native panel (t3/native/build.mjs) is the T3 interface COMPILED with the panel inside,
// for a specific T3 version. When T3 updates, that build stays on the old version:
// this module detects that and rebuilds it: by itself while T3 is using the panel (setting
// `autoRebuildPanel`, on by default) and with user confirmation in any other case.
//
//   * fingerprint: build.mjs leaves <destination>/.delegations-native.json with the T3 version it
//     compiled for and a hash of the sources (surface.patch + DelegationsPanel.tsx).
//   * nativeState(): compares that fingerprint with the installed T3 (package.json inside server.asar)
//     and with the package sources. Read-only, no network.
//   * launchRebuild(): starts build.mjs detached, with a log and state on disk
//     (<config>/t3-native-work.json), so the web UI or the notice can follow it.
//   * openProgressWindow(): native Windows window (t3/native/progress-window.ps1) that follows that
//     job: steps, live log, errors and "Retry". On other systems the web UI shows the progress.
//   * askIfNeeded(): if T3 changed version, rebuilds or asks with a system dialog
//     (Windows/macOS), ONCE per version.
//
// The files written here (t3-native-*.json, .delegations-native.json) have English keys; the
// Spanish keys and values written by versions before 3.1 are still read.
//
// Detecting is read-only. If the user went back to T3's own interface, the panel is never put back
// without asking.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  readAsarHeader,
  asarNode,
  defaultAsarPath,
  activeFrontend,
  planActivation,
  readAutoState,
  spawnOutsideJob,
} from "../t3/frontend-t3.mjs";
import { importRulesFrom, L, LEGACY_FILES, loadSettings, migrateLegacyKeys, refuselessKeyStored, rulesFilePath } from "./delegations-core.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const NATIVE_FINGERPRINT = ".delegations-native.json";
/** Name of the fingerprint in builds made before 3.1 (the folder was renamed, the file was not). */
const LEGACY_FINGERPRINT = ".delegaciones-nativo.json";
/** What the progress window needs to know (paths and texts); written on every launch. */
export const WINDOW_NAME = "t3-native-window.json";
export const JOB_NAME = "t3-native-work.json";
export const LOG_NAME = "t3-native-rebuild.log";
export const NOTICE_NAME = "t3-native-notice.json";
/** Rebuild request left by the T3 panel (it cannot call the web UI). */
export const REQUEST_NAME = "t3-native-request.json";
/** Snapshot of the state (nativeState) that the web UI publishes for the T3 panel to read. */
export const STATE_NAME = "t3-native-state.json";
/** A request older than this is ignored: the user confirmed something else at another time. */
const REQUEST_EXPIRY_MS = 10 * 60 * 1000;
/** A «running» job older than this is considered dead (the build takes ~1-3 min). */
const JOB_EXPIRY_MS = 30 * 60 * 1000;

// ------------------------------------------------------------------ paths

export function nativeDestination(dir) {
  return path.join(dir, "t3-frontend-native");
}

/** Reads one of our own JSON files (legacy Spanish keys renamed); null if missing or broken. */
export function readJson(filePath) {
  try {
    return migrateLegacyKeys(JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "")));
  } catch {
    return null;
  }
}

/** Old (Spanish) status values of the job and request files -> current ones. */
const LEGACY_STATUS = { en_curso: "running", pendiente: "pending", rechazado: "rejected", caducado: "expired", lanzado: "launched" };
const statusOf = (doc) => {
  const value = typeof doc?.status === "string" ? doc.status : "";
  return LEGACY_STATUS[value] ?? value;
};

export function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  // Windows refuses the rename while someone is reading the file (the window and the UI poll it).
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch (e) {
      if (attempt >= 10 || !["EPERM", "EACCES", "EBUSY"].includes(e?.code)) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
    }
  }
}

/**
 * Package folder containing t3/native/build.mjs: the module's own (repo or package) or the one
 * recorded by the installer in abliterated-optimizer.version.json. null if there is none.
 */
export function packagePath(dir) {
  const candidates = [path.resolve(HERE, "..")];
  const recorded = readJson(path.join(dir, "abliterated-optimizer.version.json"))?.packageDir;
  if (typeof recorded === "string" && recorded) candidates.push(path.resolve(recorded));
  return candidates.find((c) => fs.existsSync(path.join(c, "t3", "native", "build.mjs"))) ?? null;
}

// ------------------------------------------------------------------ versions and fingerprint

/** Version of the installed T3 ("0.1.17"), read from the package.json inside server.asar; or null. */
export function installedT3Version(asar = defaultAsarPath()) {
  try {
    const { header, dataStart } = readAsarHeader(asar);
    const entry = asarNode(header, "package.json");
    if (!entry || entry.files || entry.unpacked) return null;
    const fd = fs.openSync(asar, "r");
    try {
      const b = Buffer.alloc(Number(entry.size));
      fs.readSync(fd, b, 0, b.length, dataStart + Number(entry.offset));
      return JSON.parse(b.toString("utf8")).version ?? null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** Hash of the panel sources (patch + panel). null if the package does not ship them. */
export function sourcesHash(packageDir) {
  if (!packageDir) return null;
  const h = crypto.createHash("sha256");
  for (const rel of [["t3", "native", "surface.patch"], ["t3", "native", "DelegationsPanel.tsx"]]) {
    try {
      // Without \r: the same file with CRLF or LF must not look like a change.
      h.update(fs.readFileSync(path.join(packageDir, ...rel), "utf8").replace(/\r\n/g, "\n"));
    } catch {
      return null;
    }
  }
  return h.digest("hex");
}

export function readFingerprint(destination) {
  return readJson(path.join(destination, NATIVE_FINGERPRINT)) ?? readJson(path.join(destination, LEGACY_FINGERPRINT));
}

/** Written by build.mjs when publishing: which T3 and which sources it was compiled with. */
export function writeFingerprint(destination, { t3Version, packageDir }) {
  writeJson(path.join(destination, NATIVE_FINGERPRINT), {
    version: 1,
    t3Version,
    sources: sourcesHash(packageDir),
    builtAt: new Date().toISOString(),
  });
}

// ------------------------------------------------------------------ state

/**
 * State of the native panel. Read-only and no network.
 *   active           T3 loads this folder as «Custom frontend»
 *   t3Version        installed T3; builtVersion: the one in the fingerprint (null if there is no fingerprint)
 *   outdated         T3 changed version since the build, and the panel is active or was `retired`
 *   retired          T3 is back on its own interface, although the panel had been activated, and the
 *                    build is for another T3 version (an old panel may not even load, and T3 then
 *                    offers to restore its interface): without this nobody would offer the rebuild
 *   improvements     the package ships a different panel/patch than the compiled one (e.g. after updating
 *                    t3-orchestrator-optimizer): rebuilding brings it up to date, but it is not urgent
 *   canRebuild       build.mjs exists (package located)
 */
export function nativeState({ dir, asar = defaultAsarPath(), destination = nativeDestination(dir), t3Version: versionT3 } = {}) {
  const exists = fs.existsSync(path.join(destination, "index.html"));
  const active = activeFrontend(destination) === true;
  const installed = versionT3 === undefined ? installedT3Version(asar) : versionT3;
  const fingerprint = exists ? readFingerprint(destination) : null;
  const compiled = typeof fingerprint?.t3Version === "string" ? fingerprint.t3Version : null;
  const packageDir = packagePath(dir);
  const sources = sourcesHash(packageDir);
  const otherVersion = Boolean(exists && installed && compiled && compiled !== installed);
  const retired = Boolean(!active && otherVersion && readAutoState(dir)?.appliedAt && planActivation({ dir }).code === "restored");
  const outdated = otherVersion && (active || retired);
  const improvements = Boolean(active && exists && !outdated && sources && fingerprint?.sources && fingerprint.sources !== sources);
  // Without a fingerprint (built before it existed) it is unknown which version it is for: a soft warning is given.
  const noFingerprint = Boolean(active && exists && !fingerprint);
  let reason = "";
  if (retired) {
    reason = L(
      `T3 Code v${installed} is using its original interface, and the Delegations panel is built for v${compiled}.`,
      `T3 Code v${installed} está usando su interfaz original y el panel Delegaciones está compilado para v${compiled}.`,
    );
  } else if (outdated) {
    reason = L(
      `T3 Code was updated to v${installed} and the Delegations panel is built for v${compiled}.`,
      `T3 Code se actualizó a v${installed} y el panel Delegaciones está compilado para v${compiled}.`,
    );
  } else if (improvements) {
    reason = L(
      "There is a new version of the Delegations panel (updated package) not yet installed in T3.",
      "Hay una versión nueva del panel Delegaciones (paquete actualizado) sin instalar en T3.",
    );
  } else if (noFingerprint) {
    reason = L(
      "It is not recorded which T3 version the Delegations panel was built for; rebuilding it records it.",
      "No consta para qué versión de T3 se compiló el panel Delegaciones; reconstruirlo lo deja anotado.",
    );
  }
  return {
    destination,
    exists,
    active,
    t3Version: installed,
    builtVersion: compiled,
    builtAt: fingerprint?.builtAt ?? null,
    outdated,
    retired,
    improvements,
    noFingerprint,
    needsRebuild: outdated || improvements || noFingerprint,
    reason,
    packageDir,
    canRebuild: Boolean(packageDir),
    job: readWork(dir),
  };
}

// ------------------------------------------------------------------ rebuild job

/** State of the last job ({status: running|ok|error, ...}) or null. An expired running job = error. */
export function readWork(dir) {
  const raw = readJson(path.join(dir, JOB_NAME));
  if (!raw || typeof raw !== "object") return null;
  const t = { ...raw, status: statusOf(raw) };
  const dead = Number.isInteger(t.pid) && !pidAlive(t.pid);
  if (t.status === "running" && (dead || Date.now() - Date.parse(t.start ?? 0) > JOB_EXPIRY_MS)) {
    return {
      ...t,
      status: "error",
      error: L("the rebuild did not finish (process interrupted)", "la reconstrucción no terminó (proceso interrumpido)"),
    };
  }
  return t;
}

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

export function writeWork(dir, data) {
  writeJson(path.join(dir, JOB_NAME), data);
}

/** Same, but at an exact path (build.mjs --job <file>). */
export function writeJobAt(filePath, data) {
  writeJson(filePath, data);
}

/** Last lines of the rebuild log (for the UI). */
export function logQueue(dir, lines = 40) {
  try {
    const text = fs.readFileSync(path.join(dir, LOG_NAME), "utf8");
    // Without vite/pnpm ANSI color codes.
    return text.replace(/\u001b\[[0-9;]*m/g, "").split(/\r?\n/).filter(Boolean).slice(-lines).join("\n");
  } catch {
    return "";
  }
}

/**
 * Windows: opens the window that follows the rebuild (steps, live log, errors, "Retry"). It is started
 * outside T3's job object, so it stays open if T3 closes. Returns true if it was started.
 * ABLITERATED_OPTIMIZER_NO_WINDOW=1 turns it off.
 */
export function openProgressWindow({ dir, packageDir = packagePath(dir), start = spawnOutsideJob } = {}) {
  if (process.platform !== "win32" || process.env.ABLITERATED_OPTIMIZER_NO_WINDOW === "1" || !packageDir) return false;
  const script = path.join(packageDir, "t3", "native", "progress-window.ps1");
  if (!fs.existsSync(script)) return false;
  const config = path.join(dir, WINDOW_NAME);
  try {
    writeJson(config, {
      dir,
      job: path.join(dir, JOB_NAME),
      log: path.join(dir, LOG_NAME),
      node: process.execPath,
      launcher: path.join(packageDir, "t3", "native", "build.mjs"),
      texts: {
        title: L("Delegations · T3 Code panel rebuild", "Delegaciones · recompilación del panel de T3 Code"),
        running: L("Rebuilding the panel for T3 Code v{v}…", "Recompilando el panel para T3 Code v{v}…"),
        ok: L("Panel ready for T3 Code v{v}", "Panel listo para T3 Code v{v}"),
        okText: L("The panel was built and installed.", "El panel se ha compilado e instalado."),
        failed: L("The rebuild for T3 Code v{v} failed", "La recompilación para T3 Code v{v} ha fallado"),
        failedText: L("The previous panel has not been touched.", "El panel anterior no se ha tocado."),
        interrupted: L(
          "The build process ended without a result (for example, because T3 Code was closed). Press “Retry”.",
          "El proceso de compilación terminó sin dar un resultado (por ejemplo, porque se cerró T3 Code). Pulsa «Reintentar».",
        ),
        steps: [
          L("Download the T3 Code source", "Descargar el código de T3 Code"),
          L("Add the Delegations panel", "Añadir el panel Delegaciones"),
          L("Install dependencies", "Instalar dependencias"),
          L("Build", "Compilar"),
          L("Check and install", "Comprobar e instalar"),
        ],
        retry: L("Retry", "Reintentar"),
        copy: L("Copy log", "Copiar registro"),
        openLog: L("Open log", "Abrir registro"),
        close: L("Close", "Cerrar"),
      },
    });
    const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    return Boolean(start(powershell, ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", script, "-Config", config]));
  } catch {
    return false;
  }
}

/**
 * Starts build.mjs DETACHED (it survives the UI that requests it), with output in
 * <config>/t3-native-rebuild.log and state in <config>/t3-native-work.json.
 * `window`: shows its progress in a native window (Windows).
 * `notify`: when finished, a dialog with the result (when the system notice requested it); not used if
 * the window is open, which already shows it.
 * Returns {ok, job} or {ok:false, error}.
 */
export function launchRebuild({ dir, notify = false, window = true } = {}) {
  const previous = readWork(dir);
  if (previous?.status === "running") {
    return { ok: false, error: L("a rebuild is already running", "ya hay una reconstrucción en marcha"), job: previous };
  }
  const packageDir = packagePath(dir);
  if (!packageDir) {
    return {
      ok: false,
      error: L(
        "t3/native/build.mjs not found (t3-orchestrator-optimizer package); install it again",
        "no encuentro t3/native/build.mjs (paquete t3-orchestrator-optimizer); vuelve a instalarlo",
      ),
    };
  }
  const building = path.join(packageDir, "t3", "native", "build.mjs");
  const job = {
    status: "running",
    start: new Date().toISOString(),
    t3Version: installedT3Version(),
    packageDir,
  };
  writeWork(dir, job);
  const log = fs.openSync(path.join(dir, LOG_NAME), "w");
  const windowOpen = window && openProgressWindow({ dir, packageDir });
  const args = [building, "--job", path.join(dir, JOB_NAME), "--destination", nativeDestination(dir)];
  if (notify && !windowOpen) args.push("--notify");
  try {
    const child = spawn(process.execPath, args, {
      cwd: packageDir,
      detached: true,
      stdio: ["ignore", log, log],
      windowsHide: true,
      env: { ...process.env, OPENCODE_CONFIG_DIR: dir },
    });
    child.on("error", () => {});
    writeWork(dir, { ...job, pid: child.pid });
    child.unref();
  } catch (e) {
    writeWork(dir, { ...job, status: "error", end: new Date().toISOString(), error: String(e?.message ?? e) });
    return { ok: false, error: String(e?.message ?? e) };
  } finally {
    fs.closeSync(log);
  }
  return { ok: true, job: readWork(dir) };
}

// ------------------------------------------------------------------ request from the T3 panel

/**
 * The T3 panel can only read and write files in the config folder: to rebuild itself it leaves
 * <config>/t3-native-request.json ({status:"pending", confirmed:true, requested:<ISO>}) after the
 * user's confirmation in the panel itself, and the web UI (which polls it) handles it here. It
 * cannot be deleted from the panel, so it is marked as handled by rewriting it with the status
 * "rejected", "expired", "launched" or "error".
 * Returns null if nothing was pending, or {status, error?}.
 */
export function handleRequest(dir, { launch = launchRebuild, now = Date.now() } = {}) {
  const filePath = path.join(dir, REQUEST_NAME);
  const p = readJson(filePath);
  if (!p || typeof p !== "object" || statusOf(p) !== "pending") return null;
  const mark = (status, extra = {}) => {
    const r = { ...p, status, handled: new Date(now).toISOString(), ...extra };
    writeJson(filePath, r);
    return r;
  };
  if (p.confirmed !== true) return mark("rejected", { error: L("the user's confirmation is missing", "falta la confirmación del usuario") });
  const when = Date.parse(typeof p.requested === "string" ? p.requested : "");
  if (!Number.isFinite(when) || now - when > REQUEST_EXPIRY_MS) {
    return mark("expired", {
      error: L("the request is more than 10 minutes old; ask for it again", "la petición es de hace más de 10 minutos; vuelve a pedirla"),
    });
  }
  const r = launch({ dir });
  return r.ok ? mark("launched") : mark("error", { error: r.error });
}

/**
 * Writes <config>/t3-native-state.json with the native panel state, only if it changed (for the
 * T3 panel, which cannot read server.asar or compute the sources hash). Returns true
 * if it wrote.
 */
export function publishState(dir, options = {}) {
  const e = nativeState({ dir, ...options });
  const data = {
    t3Version: e.t3Version,
    builtVersion: e.builtVersion,
    builtAt: e.builtAt,
    exists: e.exists,
    active: e.active,
    outdated: e.outdated,
    improvements: e.improvements,
    noFingerprint: e.noFingerprint,
    needsRebuild: e.needsRebuild,
    reason: e.reason,
    canRebuild: e.canRebuild,
    refuselessKey: refuselessKeyStored(dir),
  };
  const filePath = path.join(dir, STATE_NAME);
  const previous = readJson(filePath);
  if (previous && typeof previous === "object") {
    const { updatedAt: _a, ...rest } = previous;
    if (JSON.stringify(rest) === JSON.stringify(data)) return false;
  }
  writeJson(filePath, { ...data, updatedAt: new Date().toISOString() });
  return true;
}

// ------------------------------------------------------------------ settings backup

/** The user's configuration (what a rebuild must never lose), by its current name. */
const SETTINGS_FILES = ["delegations.json", "abliterated-optimizer.json", "destinations.json", "session-context.json", "delegations-ui.json", "pairs-auto.json"];
const BACKUP_PREFIX = "t3-rebuild-";
const BACKUPS_KEPT = 10;

/**
 * Copies the configuration to <config>/backups/t3-rebuild-<date>/ before a rebuild (files with their
 * old Spanish names included) and keeps the last BACKUPS_KEPT copies. Returns {folder, files}.
 */
export function backupSettings(dir, { now = new Date() } = {}) {
  const root = path.join(dir, "backups");
  const base = path.join(root, BACKUP_PREFIX + now.toISOString().replace(/[:.]/g, "-"));
  const files = SETTINGS_FILES.flatMap((f) => [f, ...(LEGACY_FILES[f] ?? [])]).filter((f) => fs.existsSync(path.join(dir, f)));
  if (!files.length) return { folder: null, files };
  let folder = base;
  for (let i = 1; fs.existsSync(folder); i++) folder = `${base}-${i}`;
  fs.mkdirSync(folder, { recursive: true });
  for (const f of files) {
    fs.copyFileSync(path.join(dir, f), path.join(folder, f));
    const { atime, mtime } = fs.statSync(path.join(dir, f));
    fs.utimesSync(path.join(folder, f), atime, mtime);
  }
  const old = fs.readdirSync(root).filter((n) => n.startsWith(BACKUP_PREFIX)).sort().slice(0, -BACKUPS_KEPT);
  for (const n of old) fs.rmSync(path.join(root, n), { recursive: true, force: true });
  return { folder, files };
}

/**
 * After the rebuild, puts the configuration back in place:
 *   * a file of the backup that is now missing or is not valid JSON is restored. One that can be read is
 *     left alone: whatever it says now, the user may have changed it while T3 was being built;
 *   * rules saved by a panel from before 3.1 (delegaciones.json) AFTER the current file was written are
 *     imported: the new panel does not read that file and they would seem lost. Only then: otherwise,
 *     rules deleted later by the user would come back;
 *   * settings and destinations that only exist with their old name are copied to the current one (they
 *     are read with their Spanish keys). Not the plans: an unfinished one could start running again.
 * Returns {restored: [names], rules: [ids], conflicts: [texts]}.
 */
export function restoreSettings(dir, backup) {
  const restored = [];
  for (const f of backup?.folder ? backup.files : []) {
    if (readJson(path.join(dir, f)) || !readJson(path.join(backup.folder, f))) continue;
    fs.copyFileSync(path.join(backup.folder, f), path.join(dir, f));
    restored.push(f);
  }
  for (const f of ["abliterated-optimizer.json", "destinations.json"]) {
    const legacy = LEGACY_FILES[f].map((n) => path.join(dir, n)).find((p) => readJson(p));
    if (!legacy || fs.existsSync(path.join(dir, f))) continue;
    fs.copyFileSync(legacy, path.join(dir, f));
    restored.push(f);
  }
  let rules = [];
  let conflicts = [];
  const mtime = (p) => (fs.existsSync(p) ? fs.statSync(p).mtimeMs : 0);
  for (const f of LEGACY_FILES["delegations.json"]) {
    const legacy = path.join(dir, f);
    const doc = mtime(legacy) > mtime(rulesFilePath(dir)) ? JSON.parse(fs.readFileSync(legacy, "utf8").replace(/^\uFEFF/, "")) : null;
    if (!(doc?.rules ?? doc?.reglas)?.length) continue;
    const r = importRulesFrom(dir, doc, { originLabel: f });
    rules = rules.concat(r.added);
    conflicts = conflicts.concat(r.conflicts);
  }
  return { restored, rules, conflicts };
}

// ------------------------------------------------------------------ translations merge

/**
 * Merge of T3's translation JSON files when the patch conflicts with a new version: both
 * sides add keys at the end of the object. Keeps T3's text as is (`ours`) and
 * adds the panel's keys (`theirs`) that T3 does not have. Returns the text or null if it cannot be done.
 */
export function mergeTranslations(t3Text, panelText) {
  let t3;
  let panel;
  try {
    t3 = JSON.parse(t3Text);
    panel = JSON.parse(panelText);
  } catch {
    return null;
  }
  if (!t3 || typeof t3 !== "object" || Array.isArray(t3) || !panel || typeof panel !== "object") return null;
  const extra = Object.keys(panel).filter((k) => !(k in t3));
  const base = t3Text.replace(/\s*}\s*$/, "");
  const end = t3Text.endsWith("\n") ? "\n" : "";
  const output =
    base + (extra.length ? `,\n${extra.map((k) => `  ${JSON.stringify(k)}: ${JSON.stringify(panel[k])}`).join(",\n")}` : "") + `\n}${end}`;
  try {
    JSON.parse(output);
  } catch {
    return null;
  }
  return output;
}

// ------------------------------------------------------------------ notice with confirmation

/**
 * System Yes/No dialog. Returns true (Yes), false (No) or null (could not be
 * shown: no desktop, another system…). Blocks until the user answers.
 */
export function askUser(title, text) {
  try {
    if (process.platform === "win32") {
      const ps =
        "Add-Type -AssemblyName System.Windows.Forms;" +
        `$r=[System.Windows.Forms.MessageBox]::Show(${psString(text)},${psString(title)},` +
        "[System.Windows.Forms.MessageBoxButtons]::YesNo,[System.Windows.Forms.MessageBoxIcon]::Question," +
        "[System.Windows.Forms.MessageBoxDefaultButton]::Button1,[System.Windows.Forms.MessageBoxOptions]::DefaultDesktopOnly);" +
        "if($r -eq 'Yes'){exit 0}else{exit 1}";
      const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true });
      return r.status === 0 ? true : r.status === 1 ? false : null;
    }
    if (process.platform === "darwin") {
      const yesLabel = L("Yes", "Sí");
      const as = `display dialog ${asString(text)} with title ${asString(title)} buttons {"No", ${asString(yesLabel)}} default button ${asString(yesLabel)}`;
      const r = spawnSync("osascript", ["-e", as], { encoding: "utf8" });
      if (r.status !== 0) return r.stderr?.includes("-128") ? false : null;
      return (r.stdout ?? "").includes(`button returned:${yesLabel}`);
    }
  } catch {}
  return null;
}

/** Informational message (no choice), e.g. the result of the rebuild. */
export function notifyUser(title, text, { error = false } = {}) {
  try {
    if (process.platform === "win32") {
      const icon = error ? "Error" : "Information";
      const ps =
        "Add-Type -AssemblyName System.Windows.Forms;" +
        `[void][System.Windows.Forms.MessageBox]::Show(${psString(text)},${psString(title)},` +
        `[System.Windows.Forms.MessageBoxButtons]::OK,[System.Windows.Forms.MessageBoxIcon]::${icon},` +
        "[System.Windows.Forms.MessageBoxDefaultButton]::Button1,[System.Windows.Forms.MessageBoxOptions]::DefaultDesktopOnly)";
      spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true });
    } else if (process.platform === "darwin") {
      spawnSync("osascript", ["-e", `display dialog ${asString(text)} with title ${asString(title)} buttons {"OK"} default button "OK"`]);
    }
  } catch {}
}

function psString(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

function asString(s) {
  return `"${String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Setting `autoRebuildPanel`; with unreadable settings, it asks. */
function rebuildsAlone(dir) {
  try {
    return loadSettings(dir).settings.autoRebuildPanel !== false;
  } catch {
    return false;
  }
}

/**
 * If T3 changed version and the panel is outdated, acts ONCE per version (recorded
 * in <config>/t3-native-notice.json before acting, so several processes do not repeat it, and a
 * build that fails is not retried in a loop). With T3 using the panel and `autoRebuildPanel`, it
 * launches the rebuild; otherwise it asks, and only on «Yes» does it launch it. Meant to run detached
 * (blocks while the dialog is open). Returns what it did, for tests and logging.
 */
export function askIfNeeded({ dir, ask = askUser, launch = launchRebuild, status } = {}) {
  const e = status ?? nativeState({ dir });
  if (!e.outdated) return { done: "nothing", reason: "up to date" };
  if (!e.canRebuild) return { done: "nothing", reason: "no package to rebuild with" };
  if (e.job?.status === "running") return { done: "nothing", reason: "rebuild in progress" };
  const noticePath = path.join(dir, NOTICE_NAME);
  const notice = readJson(noticePath);
  if (notice?.t3Version === e.t3Version) return { done: "nothing", reason: "already asked for this version" };
  const auto = e.active === true && rebuildsAlone(dir);
  writeJson(noticePath, { t3Version: e.t3Version, asked: new Date().toISOString(), response: auto ? "auto" : null });
  if (auto) {
    const r = launch({ dir, notify: true });
    return r.ok ? { done: "rebuilding", auto: true } : { done: "error", error: r.error };
  }
  const yes = ask(
    L("Delegations · T3 Code updated", "Delegaciones · T3 Code actualizado"),
    L(
      `${e.reason}\n\nRebuild the panel for v${e.t3Version} now? It takes a minute or two, in a window that shows the progress. When it finishes, ` +
        "T3 loads the new panel.\n\nIf you answer No, you will not be asked again for this version: you can do it " +
        "whenever you want from T3's Delegations panel (“T3 panel” tab) or from the web interface. If T3 fails in the meantime: " +
        "Ctrl+K → Custom frontend → Restore bundled frontend.",
      `${e.reason}\n\n¿Reconstruir ahora el panel para v${e.t3Version}? Tarda uno o dos minutos, en una ventana que muestra el progreso. Al terminar, ` +
        "T3 carga el panel nuevo.\n\nSi respondes No, no se vuelve a preguntar por esta versión: puedes hacerlo " +
        "cuando quieras desde el panel Delegaciones de T3 (pestaña «Panel de T3») o desde la interfaz web. Si T3 fallase mientras tanto: " +
        "Ctrl+K → Custom frontend → Restore bundled frontend.",
    ),
  );
  writeJson(noticePath, {
    t3Version: e.t3Version,
    asked: new Date().toISOString(),
    response: yes === true ? "yes" : yes === false ? "no" : "no-dialog",
  });
  // With no dialog possible, the question is not spent: it is retried next time.
  if (yes === null) {
    fs.rmSync(noticePath, { force: true });
    return { done: "nothing", reason: "the notice could not be shown" };
  }
  if (!yes) return { done: "rejected" };
  const r = launch({ dir, notify: true });
  return r.ok ? { done: "rebuilding" } : { done: "error", error: r.error };
}

/** Calls `name(options)` of a module in a detached process, which outlives this one. */
export function runDetached(moduleUrl, name, options) {
  const code = `import(${JSON.stringify(moduleUrl)}).then(m=>m[${JSON.stringify(name)}](${JSON.stringify(options)})).catch(()=>{})`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => {});
  child.unref();
}

/**
 * Launches askIfNeeded in a detached process if needed (cheap check in
 * the calling process). For the MCP and the plugin: they neither block nor depend on the dialog.
 */
export function notifyInBackground(dir) {
  try {
    if (process.env.ABLITERATED_OPTIMIZER_NO_T3_NOTICE === "1") return false;
    const e = nativeState({ dir });
    if (!e.outdated || !e.canRebuild || e.job?.status === "running") return false;
    if (readJson(path.join(dir, NOTICE_NAME))?.t3Version === e.t3Version) return false;
    runDetached(import.meta.url, "askIfNeeded", { dir });
    return true;
  } catch {
    return false;
  }
}
