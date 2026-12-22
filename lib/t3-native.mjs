// lib/t3-native.mjs — watches the NATIVE «Delegations» panel inside T3 Code.
//
// The native panel (t3/native/build.mjs) is the T3 interface COMPILED with the panel inside,
// for a specific T3 version. When T3 updates, that build stays on the old version:
// this module detects that and, ALWAYS with user confirmation, rebuilds it.
//
//   * fingerprint: build.mjs leaves <destination>/.delegations-native.json with the T3 version it
//     compiled for and a hash of the sources (surface.patch + DelegationsPanel.tsx).
//   * nativeState(): compares that fingerprint with the installed T3 (package.json inside server.asar)
//     and with the package sources. Read-only, no network.
//   * launchRebuild(): starts build.mjs detached, with a log and state on disk
//     (<config>/t3-native-work.json), so the web UI or the notice can follow it.
//   * askIfNeeded(): if T3 changed version, asks ONCE per version with a
//     system dialog (Windows/macOS). Only «Yes» rebuilds.
//
// The files written here (t3-native-*.json, .delegations-native.json) have English keys; the
// Spanish keys and values written by versions before 3.1 are still read.
//
// None of this touches T3 without confirmation: detecting is read-only; rebuilding is always requested by
// the user (web UI button after a confirm, or «Yes» in the dialog).

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readAsarHeader, asarNode, defaultAsarPath, activeFrontend } from "../t3/frontend-t3.mjs";
import { L, migrateLegacyKeys } from "./delegations-core.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const NATIVE_FINGERPRINT = ".delegations-native.json";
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
function readJson(filePath) {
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

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(tmp, filePath);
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
  return readJson(path.join(destination, NATIVE_FINGERPRINT));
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
 *   outdated         active and T3 changed version since the build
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
  const outdated = Boolean(active && exists && installed && compiled && compiled !== installed);
  const improvements = Boolean(active && exists && !outdated && sources && fingerprint?.sources && fingerprint.sources !== sources);
  // Without a fingerprint (built before it existed) it is unknown which version it is for: a soft warning is given.
  const noFingerprint = Boolean(active && exists && !fingerprint);
  let reason = "";
  if (outdated) {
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
  if (t.status === "running" && Date.now() - Date.parse(t.start ?? 0) > JOB_EXPIRY_MS) {
    return {
      ...t,
      status: "error",
      error: L("the rebuild did not finish (process interrupted)", "la reconstrucción no terminó (proceso interrumpido)"),
    };
  }
  return t;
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
 * Starts build.mjs DETACHED (it survives the UI that requests it), with output in
 * <config>/t3-native-rebuild.log and state in <config>/t3-native-work.json.
 * `notify`: when finished, a dialog with the result (when the system notice requested it).
 * Returns {ok, job} or {ok:false, error}.
 */
export function launchRebuild({ dir, notify = false } = {}) {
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
  const args = [building, "--job", path.join(dir, JOB_NAME), "--destination", nativeDestination(dir)];
  if (notify) args.push("--notify");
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

/**
 * If T3 changed version and the panel is outdated, asks ONCE per version (recorded
 * in <config>/t3-native-notice.json before asking, so several processes do not open several
 * dialogs). Only on «Yes» does it launch the rebuild. Meant to run detached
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
  writeJson(noticePath, { t3Version: e.t3Version, asked: new Date().toISOString(), response: null });
  const yes = ask(
    L("Delegations · T3 Code updated", "Delegaciones · T3 Code actualizado"),
    L(
      `${e.reason}\n\nRebuild the panel for v${e.t3Version} now? It takes a minute or two and, when it finishes, ` +
        "T3 reloads the window.\n\nIf you answer No, you will not be asked again for this version: you can do it " +
        "whenever you want from T3's Delegations panel (“T3 panel” tab) or from the web interface. If T3 fails in the meantime: " +
        "Ctrl+K → Custom frontend → Restore bundled frontend.",
      `${e.reason}\n\n¿Reconstruir ahora el panel para v${e.t3Version}? Tarda uno o dos minutos y, al terminar, ` +
        "T3 recarga la ventana.\n\nSi respondes No, no se vuelve a preguntar por esta versión: puedes hacerlo " +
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
    const mod = fileURLToPath(import.meta.url);
    const code =
      `import(${JSON.stringify(pathToFileURL(mod).href)}).then(m=>m.askIfNeeded({dir:${JSON.stringify(dir)}}))` +
      ".catch(()=>{})";
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}
