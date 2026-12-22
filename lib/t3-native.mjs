// lib/t3-native.mjs — watches the NATIVE «Delegaciones» panel inside T3 Code.
//
// The native panel (t3/native/build.mjs) is the T3 interface COMPILED with the panel inside,
// for a specific T3 version. When T3 updates, that build stays on the old version:
// this module detects that and, ALWAYS with user confirmation, rebuilds it.
//
//   * fingerprint: build.mjs leaves <destination>/.delegations-native.json with the T3 version it
//     compiled for and a hash of the sources (surface.patch + DelegationsPanel.tsx).
//   * nativeState(): compares that fingerprint with the installed T3 (package.json inside server.asar)
//     and with the package sources. Read-only, no network.
//   * lanzarReconstruccion(): starts build.mjs detached, with a log and state on disk
//     (<config>/t3-native-work.json), so the web UI or the notice can follow it.
//   * preguntarSiHaceFalta(): if T3 changed version, asks ONCE per version with a
//     system dialog (Windows/macOS). Only «Yes» rebuilds.
//
// None of this touches T3 without confirmation: detecting is read-only; rebuilding is always requested by
// the user (web UI button after a confirm, or «Yes» in the dialog).

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readAsarHeader, asarNode, defaultAsarPath, activeFrontend } from "../t3/frontend-t3.mjs";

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
/** A job «en_curso» (in progress) older than this is considered dead (the build takes ~1-3 min). */
const JOB_EXPIRY_MS = 30 * 60 * 1000;

// ------------------------------------------------------------------ rutas

export function nativeDestination(dir) {
  return path.join(dir, "t3-frontend-native");
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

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
  const recorded = readJson(path.join(dir, "abliterated-optimizer.version.json"))?.paquete;
  if (typeof recorded === "string" && recorded) candidates.push(path.resolve(recorded));
  return candidates.find((c) => fs.existsSync(path.join(c, "t3", "native", "build.mjs"))) ?? null;
}

// ------------------------------------------------------------------ versions and fingerprint

/** Version of the installed T3 ("0.1.17"), read from the package.json inside server.asar; or null. */
export function installedT3Version(asar = defaultAsarPath()) {
  try {
    const { cabecera: header, inicioDatos: dataStart } = readAsarHeader(asar);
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
export function writeFingerprint(destination, { versionT3, paquete: packageDir }) {
  writeJson(path.join(destination, NATIVE_FINGERPRINT), {
    version: 1,
    versionT3,
    sources: sourcesHash(packageDir),
    compilado: new Date().toISOString(),
  });
}

// ------------------------------------------------------------------ state

/**
 * State of the native panel. Read-only and no network.
 *   activo           T3 loads this folder as «Custom frontend»
 *   t3Version        installed T3; versionCompilada: the one in the fingerprint (null if there is no fingerprint)
 *   desactualizado   active and T3 changed version since the build
 *   mejoras          the package ships a different panel/patch than the compiled one (e.g. after updating
 *                    t3-orchestrator-optimizer): rebuilding brings it up to date, but it is not urgent
 *   puedeReconstruir build.mjs exists (package located)
 */
export function nativeState({ dir, asar = defaultAsarPath(), destination = nativeDestination(dir), versionT3 } = {}) {
  const exists = fs.existsSync(path.join(destination, "index.html"));
  const active = activeFrontend(destination) === true;
  const installed = versionT3 === undefined ? installedT3Version(asar) : versionT3;
  const fingerprint = exists ? readFingerprint(destination) : null;
  const compiled = typeof fingerprint?.versionT3 === "string" ? fingerprint.versionT3 : null;
  const packageDir = packagePath(dir);
  const sources = sourcesHash(packageDir);
  const outdated = Boolean(active && exists && installed && compiled && compiled !== installed);
  const improvements = Boolean(active && exists && !outdated && sources && fingerprint?.sources && fingerprint.sources !== sources);
  // Without a fingerprint (built before it existed) it is unknown which version it is for: a soft warning is given.
  const noFingerprint = Boolean(active && exists && !fingerprint);
  let reason = "";
  if (outdated) {
    reason = `T3 Code se actualizó a v${installed} y el panel Delegaciones está compilado para v${compiled}.`;
  } else if (improvements) {
    reason = "Hay una versión nueva del panel Delegaciones (paquete actualizado) sin instalar en T3.";
  } else if (noFingerprint) {
    reason = "No consta para qué versión de T3 se compiló el panel Delegaciones; reconstruirlo lo deja anotado.";
  }
  return {
    destination,
    exists,
    active,
    versionT3: installed,
    versionCompilada: compiled,
    compilado: fingerprint?.compilado ?? null,
    desactualizado: outdated,
    mejoras: improvements,
    sinHuella: noFingerprint,
    needsRebuild: outdated || improvements || noFingerprint,
    motivo: reason,
    paquete: packageDir,
    puedeReconstruir: Boolean(packageDir),
    trabajo: readWork(dir),
  };
}

// ------------------------------------------------------------------ rebuild job

/** State of the last job ({estado: en_curso|ok|error, ...}) or null. An expired en_curso = error. */
export function readWork(dir) {
  const t = readJson(path.join(dir, JOB_NAME));
  if (!t) return null;
  if (t.status === "running" && Date.now() - Date.parse(t.inicio ?? 0) > JOB_EXPIRY_MS) {
    return { ...t, status: "error", error: "la reconstrucción no terminó (proceso interrumpido)" };
  }
  return t;
}

export function writeWork(dir, data) {
  writeJson(path.join(dir, JOB_NAME), data);
}

/** Same, but at an exact path (build.mjs --trabajo <file>). */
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
 * `avisar`: when finished, a dialog with the result (when the system notice requested it).
 * Returns {ok, trabajo} or {ok:false, error}.
 */
export function launchRebuild({ dir, avisar: notify = false } = {}) {
  const previous = readWork(dir);
  if (previous?.status === "running") return { ok: false, error: "ya hay una reconstrucción en marcha", trabajo: previous };
  const packageDir = packagePath(dir);
  if (!packageDir) {
    return { ok: false, error: "no encuentro t3/native/build.mjs (paquete t3-orchestrator-optimizer); vuelve a instalarlo" };
  }
  const building = path.join(packageDir, "t3", "native", "build.mjs");
  const job = {
    status: "running",
    inicio: new Date().toISOString(),
    versionT3: installedT3Version(),
    paquete: packageDir,
  };
  writeWork(dir, job);
  const log = fs.openSync(path.join(dir, LOG_NAME), "w");
  const args = [building, "--trabajo", path.join(dir, JOB_NAME), "--destino", nativeDestination(dir)];
  if (notify) args.push("--avisar");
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
    writeWork(dir, { ...job, status: "error", fin: new Date().toISOString(), error: String(e?.message ?? e) });
    return { ok: false, error: String(e?.message ?? e) };
  } finally {
    fs.closeSync(log);
  }
  return { ok: true, trabajo: readWork(dir) };
}

// ------------------------------------------------------------------ request from the T3 panel

/**
 * The T3 panel can only read and write files in the config folder: to rebuild itself it leaves
 * <config>/t3-native-request.json ({estado:"pending", confirmado:true, pedido:<ISO>}) after the
 * user's confirmation in the panel itself, and the web UI (which polls it) handles it here. It
 * cannot be deleted from the panel, so it is marked as handled by rewriting it.
 * Returns null if nothing was pending, or {estado, error?}.
 */
export function handleRequest(dir, { lanzar: launch = launchRebuild, ahora: now = Date.now() } = {}) {
  const filePath = path.join(dir, REQUEST_NAME);
  const p = readJson(filePath);
  if (!p || typeof p !== "object" || p.status !== "pending") return null;
  const mark = (status, extra = {}) => {
    const r = { ...p, status, atendido: new Date(now).toISOString(), ...extra };
    writeJson(filePath, r);
    return r;
  };
  if (p.confirmado !== true) return mark("rechazado", { error: "falta la confirmación del usuario" });
  const when = Date.parse(typeof p.pedido === "string" ? p.pedido : "");
  if (!Number.isFinite(when) || now - when > REQUEST_EXPIRY_MS) {
    return mark("caducado", { error: "la petición es de hace más de 10 minutos; vuelve a pedirla" });
  }
  const r = launch({ dir });
  return r.ok ? mark("lanzado") : mark("error", { error: r.error });
}

/**
 * Writes <config>/t3-native-state.json with the native panel state, only if it changed (for the
 * T3 panel, which cannot read server.asar or compute the sources hash). Returns true
 * if it wrote.
 */
export function publishState(dir, options = {}) {
  const e = nativeState({ dir, ...options });
  const data = {
    versionT3: e.versionT3,
    versionCompilada: e.versionCompilada,
    compilado: e.compilado,
    exists: e.exists,
    active: e.active,
    desactualizado: e.desactualizado,
    mejoras: e.mejoras,
    sinHuella: e.sinHuella,
    needsRebuild: e.needsRebuild,
    motivo: e.motivo,
    puedeReconstruir: e.puedeReconstruir,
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
      const as = `display dialog ${asString(text)} with title ${asString(title)} buttons {"No", "Sí"} default button "Sí"`;
      const r = spawnSync("osascript", ["-e", as], { encoding: "utf8" });
      if (r.status !== 0) return r.stderr?.includes("-128") ? false : null;
      return /Sí/.test(r.stdout ?? "");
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
export function askIfNeeded({ dir, preguntar: ask = askUser, lanzar: launch = launchRebuild, status } = {}) {
  const e = status ?? nativeState({ dir });
  if (!e.desactualizado) return { hecho: "nada", motivo: "al día" };
  if (!e.puedeReconstruir) return { hecho: "nada", motivo: "sin paquete para reconstruir" };
  if (e.trabajo?.status === "running") return { hecho: "nada", motivo: "reconstrucción en marcha" };
  const noticePath = path.join(dir, NOTICE_NAME);
  const notice = readJson(noticePath);
  if (notice?.versionT3 === e.versionT3) return { hecho: "nada", motivo: "ya se preguntó por esta versión" };
  writeJson(noticePath, { versionT3: e.versionT3, preguntado: new Date().toISOString(), respuesta: null });
  const yes = ask(
    "Delegaciones · T3 Code actualizado",
    `${e.motivo}\n\n¿Reconstruir ahora el panel para v${e.versionT3}? Tarda uno o dos minutos y, al terminar, ` +
      "T3 recarga la ventana.\n\nSi respondes No, no se vuelve a preguntar por esta versión: puedes hacerlo " +
      "cuando quieras desde el panel Delegaciones de T3 (pestaña «Panel de T3») o desde la interfaz web. Si T3 fallase mientras tanto: " +
      "Ctrl+K → Custom frontend → Restore bundled frontend.",
  );
  writeJson(noticePath, {
    versionT3: e.versionT3,
    preguntado: new Date().toISOString(),
    respuesta: yes === true ? "si" : yes === false ? "no" : "sin-dialogo",
  });
  // With no dialog possible, the question is not spent: it is retried next time.
  if (yes === null) {
    fs.rmSync(noticePath, { force: true });
    return { hecho: "nada", motivo: "no se pudo mostrar el aviso" };
  }
  if (!yes) return { hecho: "rechazado" };
  const r = launch({ dir, avisar: true });
  return r.ok ? { hecho: "reconstruyendo" } : { hecho: "error", error: r.error };
}

/**
 * Launches preguntarSiHaceFalta in a detached process if needed (cheap check in
 * the calling process). For the MCP and the plugin: they neither block nor depend on the dialog.
 */
export function notifyInBackground(dir) {
  try {
    if (process.env.ABLITERATED_OPTIMIZER_NO_T3_NOTICE === "1") return false;
    const e = nativeState({ dir });
    if (!e.desactualizado || !e.puedeReconstruir || e.trabajo?.status === "running") return false;
    if (readJson(path.join(dir, NOTICE_NAME))?.versionT3 === e.versionT3) return false;
    const mod = fileURLToPath(import.meta.url);
    const code =
      `import(${JSON.stringify(pathToFileURL(mod).href)}).then(m=>m.preguntarSiHaceFalta({dir:${JSON.stringify(dir)}}))` +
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
