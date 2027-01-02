#!/usr/bin/env node
// build.mjs — builds the T3 Code interface with «Delegations» as a NATIVE surface of the
// right panel and leaves it ready to load with «Custom frontend».
//
// Only our own stuff lives in this repo: surface.patch (changes to T3 files) and
// DelegationsPanel.tsx (new file). T3's code is downloaded, of the SAME version you have
// installed, into a cache outside the repo (partial clone, read-only from GitHub; push
// is disabled). Without git, the tag's .tar.gz is downloaded instead (source.mjs). Steps:
//   1. reads the installed T3 version (server.asar) and prepares the cache at tag vX.Y.Z,
//      clean (without touching node_modules)
//   2. applies the patch and copies the panel
//   3. installs apps/web dependencies (pnpm via corepack or npx, the version T3 asks for)
//   4. builds like the official release: .env with T3 Connect's public identifiers
//      (no telemetry), production icons, no .well-known and no maps
//   5. compares with the installed T3 interface and copies the result to the destination
//      (index.html last: T3 reloads the window when it sees it change)
//
// Usage:
//   node t3/native/build.mjs                    everything above
//   node t3/native/build.mjs --version 0.1.17   another T3 version
//   node t3/native/build.mjs --save-patch       after editing in the cache, dumps the
//                                               changes into surface.patch and the panel
//   node t3/native/build.mjs --check [--json]   is a rebuild needed? (exit 0 up to date, 3 rebuild)
//   --cache <dir>        T3 code cache (default %LOCALAPPDATA%\delegations-t3\t3code)
//   --destination <dir>  output (default ~/.config/opencode/t3-frontend-native)
//   --no-git             does not use git even if it is installed
//   --sourcemaps         keeps the .map files (to debug with DevTools)
//   --job <file>         job state file to update (used by lib/t3-native.mjs)
//   --notify             system dialog with the result when it finishes
//   --launch             does it in the background and follows it in a window (Windows); with
//                        --no-window, without it. --dir <dir>: configuration folder
//   The old Spanish flags are still accepted: --ayuda, --comprobar, --destino, --guardar-parche,
//   --mapas, --trabajo, --avisar.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { defaultDir, L, migrateLegacyKeys } from "../../lib/delegations-core.mjs";
import {
  filesUnder,
  readAsarHeader,
  asarNode,
  defaultAsarPath,
  autoActivate,
  spawnWaiter,
  activationMessage,
} from "../frontend-t3.mjs";
import {
  writeFingerprint,
  writeJobAt,
  nativeState,
  mergeTranslations,
  notifyUser,
  installedT3Version,
  launchRebuild,
  backupSettings,
  restoreSettings,
} from "../../lib/t3-native.mjs";
import { applyPatch, commandWorks, pnpmRunner, prepareSource } from "./source.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PATCH_FILE = path.join(HERE, "surface.patch");
export const PANEL = path.join(HERE, "DelegationsPanel.tsx");
export const PANEL_IN_T3 = "apps/web/src/components/delegations/DelegationsPanel.tsx";
const REPO_T3 = "https://github.com/pingdotgg/t3code.git";

// Only what is needed to build apps/web (and the licenses its build bundles).
export const SPARSE_PATTERNS = [
  "/*",
  "!/*/",
  "/apps/web/",
  "/packages/",
  "/patches/",
  "/scripts/",
  "/assets/",
  "/apps/server/package.json",
  "/apps/server/src/device/deviceToolVersions.json",
  "/apps/desktop/package.json",
  "/third-party-licenses/",
  "/native/libghostty-vt/LICENSE",
  "/apps/mobile/modules/t3-composer-editor/LICENSE",
  "/apps/mobile/modules/t3-highlights/Vendor/simde/LICENSE",
  "/apps/mobile/modules/t3-highlights/Vendor/wasm2c/LICENSE",
  "/apps/mobile/modules/t3-source-text/LICENSE",
];

const ICONS = {
  "t3-black-web-apple-touch-180.png": "apple-touch-icon.png",
  "t3-black-web-favicon-16x16.png": "favicon-16x16.png",
  "t3-black-web-favicon-32x32.png": "favicon-32x32.png",
  "t3-black-web-favicon.ico": "favicon.ico",
  "t3-black-web-icon-192x192.png": "icon-192x192.png",
  "t3-black-web-icon-512x512.png": "icon-512x512.png",
};

export function defaultCacheDir() {
  const base =
    process.platform === "win32"
      ? process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")
      : path.join(os.homedir(), ".cache");
  return path.join(base, "delegations-t3", "t3code");
}

export function defaultDestination() {
  return path.join(defaultDir(), "t3-frontend-native");
}

/** Version of the installed T3 ("0.1.16") or null. */
export function installedVersion(asar = defaultAsarPath()) {
  return installedT3Version(asar);
}

// ------------------------------------------------------------------ utilities

function step(t) {
  console.log(`\n== ${t}`);
}

function run(cmd, args, { cwd, env, quiet: silent = false } = {}) {
  const r = spawnSync(cmd, args, {
    cwd,
    env: env ? { ...process.env, ...env } : process.env,
    stdio: silent ? "pipe" : "inherit",
    encoding: "utf8",
    // T3's translations are around 1 MB (spawnSync's default limit).
    maxBuffer: 256 * 1024 * 1024,
    shell: process.platform === "win32" && (cmd === "corepack" || cmd === "npx"),
  });
  if (r.error) throw new Error(`${cmd}: ${r.error.message}`);
  if (r.status !== 0) {
    const detail = silent ? `\n${(r.stderr || r.stdout || "").trim()}` : "";
    throw new Error(L(`${cmd} ${args.join(" ")} exited with code ${r.status}${detail}`, `${cmd} ${args.join(" ")} terminó con código ${r.status}${detail}`));
  }
  return r.stdout ?? "";
}

const git = (cache, args, options = {}) => run("git", ["-C", cache, ...args], options);

/** Options with a value: flag -> key (legacy Spanish aliases included). */
const VALUE_FLAGS = {
  "--version": "version",
  "--cache": "cache",
  "--destination": "destination",
  "--job": "job",
  "--dir": "dir",
  "--destino": "destination",
  "--trabajo": "job",
};
/** Boolean flags: legacy Spanish alias -> canonical name. */
const FLAG_ALIASES = {
  "--ayuda": "--help",
  "--comprobar": "--check",
  "--guardar-parche": "--save-patch",
  "--mapas": "--sourcemaps",
  "--avisar": "--notify",
};

function parseArgs(argv) {
  const a = { flags: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (Object.prototype.hasOwnProperty.call(VALUE_FLAGS, v)) a[VALUE_FLAGS[v]] = argv[++i];
    else a.flags.add(FLAG_ALIASES[v] ?? v);
  }
  return a;
}

function helpText() {
  return L(
    `build.mjs — builds the T3 Code interface with “Delegations” as a native surface of the
right panel, ready to load with “Custom frontend”.

Usage:
  node t3/native/build.mjs                    downloads T3's code (same version as installed),
                                              applies surface.patch + DelegationsPanel.tsx, builds
                                              and copies the result to the destination
  node t3/native/build.mjs --version 0.1.17   another T3 version
  node t3/native/build.mjs --save-patch       after editing in the cache, dumps the changes
                                              into surface.patch and the panel
  node t3/native/build.mjs --check [--json]   is a rebuild needed? (exit 0 up to date, 3 rebuild)

Options:
  --cache <dir>        T3 code cache (default ${defaultCacheDir()})
  --destination <dir>  output (default ${defaultDestination()})
  --no-git             download the source as an archive even if git is installed
  --sourcemaps         keeps the .map files (to debug with DevTools)
  --job <file>         job state file to update (used by the rebuild launcher)
  --notify             system dialog with the result when it finishes
  --launch             builds in the background and shows the progress in a window (Windows)
  --no-window          with --launch: without the window
  --dir <dir>          with --launch: configuration folder (default ${defaultDir()})
  -h, --help           this help
`,
    `build.mjs — compila la interfaz de T3 Code con «Delegaciones» como superficie nativa del
panel derecho, lista para cargar con «Custom frontend».

Uso:
  node t3/native/build.mjs                    descarga el código de T3 (la misma versión instalada),
                                              aplica surface.patch + DelegationsPanel.tsx, compila
                                              y copia el resultado al destino
  node t3/native/build.mjs --version 0.1.17   otra versión de T3
  node t3/native/build.mjs --save-patch       tras editar en la caché, vuelca los cambios
                                              en surface.patch y el panel
  node t3/native/build.mjs --check [--json]   ¿hace falta reconstruir? (sale 0 al día, 3 reconstruir)

Opciones:
  --cache <dir>        caché del código de T3 (defecto ${defaultCacheDir()})
  --destination <dir>  salida (defecto ${defaultDestination()})
  --no-git             descarga el código como archivo aunque git esté instalado
  --sourcemaps         conserva los .map (para depurar con DevTools)
  --job <fichero>      fichero de estado del trabajo a actualizar (lo usa el lanzador)
  --notify             diálogo del sistema con el resultado al terminar
  --launch             compila en segundo plano y muestra el progreso en una ventana (Windows)
  --no-window          con --launch: sin la ventana
  --dir <dir>          con --launch: carpeta de configuración (defecto ${defaultDir()})
  -h, --help           esta ayuda
`,
  );
}

// ------------------------------------------------------------------ steps

function prepareCache(cache, label) {
  if (!fs.existsSync(path.join(cache, ".git"))) {
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    console.log(L(`  cloning ${REPO_T3} (${label}, partial) into ${cache}`, `  clonando ${REPO_T3} (${label}, parcial) en ${cache}`));
    run("git", ["clone", "--filter=blob:none", "--no-checkout", "--depth", "1", "--branch", label, REPO_T3, cache]);
  } else {
    console.log(L(`  existing cache: ${cache}`, `  caché existente: ${cache}`));
    git(cache, ["fetch", "--depth", "1", "--filter=blob:none", "origin", "tag", label, "--no-tags"]);
  }
  // Read-only: so that no push can leave the cache.
  git(cache, ["remote", "set-url", "--push", "origin", "DISABLED-local-only"]);
  git(cache, ["config", "core.sparseCheckout", "true"]);
  git(cache, ["config", "core.sparseCheckoutCone", "false"]);
  fs.writeFileSync(path.join(cache, ".git", "info", "sparse-checkout"), `${SPARSE_PATTERNS.join("\n")}\n`);
  git(cache, ["checkout", "-q", "-f", "--detach", label]);
  // Clean tree at the tag; no -x: node_modules and .env (ignored) are kept.
  git(cache, ["reset", "-q", "--hard", label]);
  git(cache, ["clean", "-q", "-fd"]);
}

// Conflicting files known to merge on their own: the translations (both sides add keys).
const TRANSLATIONS = /^apps\/web\/src\/i18n\/translations\/[\w-]+\.json$/;

/**
 * Applies the patch. If T3 changed and it does not apply cleanly, 3-way merge; if the only conflicts
 * are the translations, they resolve on their own (T3's + the panel's). Returns true if the
 * patch had to be adapted (to save it already adapted). Without git there is no 3-way merge: the
 * context may have moved, but it has to match.
 */
function applyChanges(cache, useGit) {
  const patch = path.resolve(PATCH_FILE);
  if (!useGit) {
    const r = applyPatch(cache, fs.readFileSync(patch, "utf8"), { isTranslation: (f) => TRANSLATIONS.test(f), mergeTranslations });
    if (r.conflicts.length) throw new Error(conflictMessage(r.conflicts));
    for (const f of r.merged) console.log(L(`  translations merged: ${f}`, `  traducciones fusionadas: ${f}`));
    copyPanel(cache);
    return false;
  }
  let adapted = false;
  try {
    git(cache, ["apply", "--whitespace=nowarn", patch], { quiet: true });
  } catch {
    console.log(L("  the patch does not apply cleanly; trying a 3-way merge", "  el parche no entra limpio; probando fusión a 3 bandas"));
    adapted = true;
    try {
      git(cache, ["apply", "--3way", "--whitespace=nowarn", patch]);
    } catch (e) {
      const conflicts = git(cache, ["diff", "--name-only", "--diff-filter=U"], { quiet: true })
        .split(/\r?\n/)
        .filter(Boolean);
      if (!conflicts.length) throw e;
      const others = conflicts.filter((f) => !TRANSLATIONS.test(f));
      if (others.length) {
        throw new Error(conflictMessage(others));
      }
      for (const f of conflicts) {
        const t3 = git(cache, ["show", `:2:${f}`], { quiet: true });
        const panel = git(cache, ["show", `:3:${f}`], { quiet: true });
        const mergeResult = mergeTranslations(t3, panel);
        if (mergeResult === null) throw new Error(L(`could not merge the translations of ${f}`, `no pude fusionar las traducciones de ${f}`));
        fs.writeFileSync(path.join(cache, ...f.split("/")), mergeResult);
        git(cache, ["add", "--", f]);
        console.log(L(`  translations merged: ${f}`, `  traducciones fusionadas: ${f}`));
      }
    }
  }
  copyPanel(cache);
  return adapted;
}

function conflictMessage(files) {
  return L(
    `the patch conflicts with this T3 version in: ${files.join(", ")}. It has to be adapted by hand ` +
      "(with git: edit in the cache and save with --save-patch).",
    `el parche choca con esta versión de T3 en: ${files.join(", ")}. Hay que adaptarlo a mano ` +
      "(con git: edita en la caché y guarda con --save-patch).",
  );
}

function copyPanel(cache) {
  const panelDestination = path.join(cache, ...PANEL_IN_T3.split("/"));
  fs.mkdirSync(path.dirname(panelDestination), { recursive: true });
  fs.copyFileSync(PANEL, panelDestination);
  console.log(L("  patch applied and panel copied", "  parche aplicado y panel copiado"));
}

function packageManager(cache) {
  const pm = JSON.parse(fs.readFileSync(path.join(cache, "package.json"), "utf8")).packageManager;
  if (!/^pnpm@[\w.+-]+$/.test(pm ?? "")) throw new Error(L(`unexpected packageManager in T3: ${pm}`, `packageManager inesperado en T3: ${pm}`));
  return pm.split("+")[0];
}

function install(cache, { cmd, prefix }) {
  // T3's `prepare` script sets up its git hooks (useless here) and fails if git is not installed.
  const env = { CI: "1", VP_GIT_HOOKS: "0", VITE_GIT_HOOKS: "0" };
  run(cmd, [...prefix, "install", "--filter", "@t3tools/web..."], { cwd: cache, env });
}

function prepareEnv(cache) {
  const env = path.join(cache, ".env");
  if (fs.existsSync(env)) return;
  // Only T3 Connect's public keys (login and relay) from .env.example: no telemetry.
  const example = fs.readFileSync(path.join(cache, ".env.example"), "utf8");
  const lines = example.split(/\r?\n/).filter((l) => /^T3CODE_(CLERK_|RELAY_URL)/.test(l));
  fs.writeFileSync(env, `# Generated by build.mjs from .env.example (public identifiers)\n${lines.join("\n")}\n`);
}

function compile(cache, { cmd, prefix }, { maps, version }) {
  const web = path.join(cache, "apps", "web");
  const dist = path.join(web, "dist");
  run(cmd, [...prefix, "run", "build"], {
    cwd: web,
    // T3 takes its version from the git tag; package.json may lag behind it (0.1.17 in v0.1.18), and
    // without git the panel would believe it was built for another version.
    env: { CI: "1", APP_VERSION: version, T3CODE_DESKTOP_UPDATE_REPOSITORY: "pingdotgg/t3code" },
  });
  for (const [origin, destination] of Object.entries(ICONS)) {
    fs.copyFileSync(path.join(cache, "assets", "prod", origin), path.join(dist, destination));
  }
  fs.rmSync(path.join(dist, ".well-known"), { recursive: true, force: true });
  if (!maps) for (const rel of listFiles(dist)) if (rel.endsWith(".map")) fs.rmSync(path.join(dist, rel));
  return dist;
}

function listFiles(dir, pre = "") {
  const outside = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = pre ? `${pre}/${e.name}` : e.name;
    if (e.isDirectory()) outside.push(...listFiles(path.join(dir, e.name), rel));
    else outside.push(rel);
  }
  return outside;
}

/** Compares with the installed T3 interface. Names carry a content hash: they are normalized. */
function verify(dist, asar) {
  const { header, dataStart } = readAsarHeader(asar);
  const client = asarNode(header, "apps/server/dist/client");
  if (!client) {
    return console.log(
      L("  the server.asar does not include apps/server/dist/client: not compared", "  el server.asar no trae apps/server/dist/client: no se compara"),
    );
  }
  const HASH = /-[A-Za-z0-9_-]{8}(?=\.(js|css|wasm|woff2?|png|svg|json|mjs|ttf|otf|data|bin)\b)/g;
  // Several files may normalize to the same name (themes, languages): those are not compared.
  const repeated = new Set();
  const annotate = (mapping, key, value) => {
    if (mapping.has(key)) repeated.add(key);
    mapping.set(key, value);
  };
  const official = new Map();
  const fd = fs.openSync(asar, "r");
  try {
    for (const { rel, entry } of filesUnder(client)) {
      if (entry.unpacked) continue;
      const b = Buffer.alloc(Number(entry.size));
      fs.readSync(fd, b, 0, b.length, dataStart + Number(entry.offset));
      annotate(official, rel.replace(HASH, "-#"), b);
    }
  } finally {
    fs.closeSync(fd);
  }
  const ours = new Map();
  for (const r of listFiles(dist)) if (!r.endsWith(".map")) annotate(ours, r.replace(HASH, "-#"), path.join(dist, r));
  let identical = 0;
  const different = [];
  for (const [k, b] of official) {
    const p = ours.get(k);
    if (!p || repeated.has(k)) continue;
    const c = fs.readFileSync(p);
    const same = /\.(js|css|html|json|mjs)$/.test(k)
      ? b.toString("utf8").replace(HASH, "-#") === c.toString("utf8").replace(HASH, "-#")
      : b.equals(c);
    if (same) identical++;
    else different.push(k);
  }
  console.log(
    L(
      `  installed T3: ${official.size} files | this build: ${ours.size} | identical: ${identical}`,
      `  T3 instalado: ${official.size} ficheros | esta compilación: ${ours.size} | idénticos: ${identical}`,
    ),
  );
  console.log(
    L(
      `  different (expected: the chunks that touch the surface): ${different.join(", ") || "none"}`,
      `  distintos (lo esperado: los trozos que tocan la superficie): ${different.join(", ") || "ninguno"}`,
    ),
  );
}

/** Copies dist to the destination: deletes what is left over and index.html goes last. */
function publish(dist, destination) {
  fs.mkdirSync(destination, { recursive: true });
  const added = new Set(listFiles(dist));
  for (const rel of listFiles(destination)) if (!added.has(rel)) fs.rmSync(path.join(destination, rel));
  for (const rel of added) {
    if (rel === "index.html") continue;
    fs.mkdirSync(path.dirname(path.join(destination, rel)), { recursive: true });
    fs.copyFileSync(path.join(dist, rel), path.join(destination, rel));
  }
  fs.copyFileSync(path.join(dist, "index.html"), path.join(destination, "index.html"));
}

function savePatch(cache) {
  const label = git(cache, ["describe", "--tags", "--exact-match", "HEAD"], { quiet: true }).trim();
  git(cache, ["add", "-A", "--", "apps/web/src"]);
  try {
    const diff = git(cache, ["diff", "--cached", "HEAD", "--", ".", `:(exclude)${PANEL_IN_T3}`], { quiet: true });
    fs.writeFileSync(PATCH_FILE, diff);
    fs.copyFileSync(path.join(cache, ...PANEL_IN_T3.split("/")), PANEL);
  } finally {
    git(cache, ["reset", "-q"]);
  }
  console.log(
    L(
      `surface.patch and DelegationsPanel.tsx updated from the cache (${label}).`,
      `surface.patch y DelegationsPanel.tsx actualizados desde la caché (${label}).`,
    ),
  );
}

// ------------------------------------------------------------------ main

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const useGit = !a.flags.has("--no-git") && commandWorks("git");
  // A cache of its own: a clone and an extracted archive are not mixed.
  const cache = path.resolve(a.cache ?? (useGit ? defaultCacheDir() : `${defaultCacheDir()}-archive`));
  if (a.flags.has("--help") || a.flags.has("-h")) {
    console.log(helpText());
    return;
  }
  if (a.flags.has("--save-patch")) {
    if (!useGit) throw new Error(L("--save-patch needs git (it compares with T3's original code)", "--save-patch necesita git (compara con el código original de T3)"));
    return savePatch(cache);
  }
  if (a.flags.has("--check")) return check(a);
  if (a.flags.has("--launch")) {
    const r = launchRebuild({ dir: path.resolve(a.dir ?? defaultDir()), window: !a.flags.has("--no-window") });
    if (!r.ok) throw new Error(r.error);
    console.log(L("Rebuild started in the background.", "Recompilación iniciada en segundo plano."));
    return;
  }

  const asar = defaultAsarPath();
  const version = a.version ?? installedVersion(asar);
  if (!version) {
    throw new Error(
      L(
        `installed T3 not found (${asar}); give the version with --version X.Y.Z`,
        `no encuentro T3 instalado (${asar}); indica la versión con --version X.Y.Z`,
      ),
    );
  }
  const destination = path.resolve(a.destination ?? defaultDestination());
  // If the configuration cannot be copied, nothing is built.
  const backup = backupSettings(defaultDir());
  if (backup.folder) console.log(L(`Settings backed up in ${backup.folder}`, `Ajustes guardados en ${backup.folder}`));

  step(L(`1/5 T3 code v${version}`, `1/5 código de T3 v${version}`));
  if (useGit) prepareCache(cache, `v${version}`);
  else await prepareSource(cache, `v${version}`, SPARSE_PATTERNS);
  step(L("2/5 “Delegations” surface", "2/5 superficie «Delegaciones»"));
  if (applyChanges(cache, useGit)) {
    // Adapted to this version: it is saved, so next time it applies cleanly.
    savePatch(cache);
  }
  const pm = packageManager(cache);
  const pnpm = pnpmRunner(pm);
  step(L(`3/5 dependencies (${pm}, ${pnpm.cmd})`, `3/5 dependencias (${pm}, ${pnpm.cmd})`));
  install(cache, pnpm);
  step(L("4/5 build", "4/5 compilación"));
  prepareEnv(cache);
  const dist = compile(cache, pnpm, { maps: a.flags.has("--sourcemaps"), version });
  step(L("5/5 check and copy", "5/5 comprobación y copia"));
  if (fs.existsSync(asar)) verify(dist, asar);
  publish(dist, destination);
  writeFingerprint(destination, { t3Version: version, packageDir: path.resolve(HERE, "..", "..") });

  const settingsMessage = putSettingsBack(backup);
  if (settingsMessage) console.log(settingsMessage);

  console.log(L(`\nDone: ${destination}`, `\nListo: ${destination}`));
  // T3 is switched to the native panel by itself (only with the default folder).
  let activation = null;
  if (samePath(destination, defaultDestination())) {
    activation = await autoActivate({ dir: defaultDir(), preferNative: true });
    if (activation.status === "pending") {
      const installed = path.join(defaultDir(), "t3", "frontend-t3.mjs");
      spawnWaiter({ dir: defaultDir(), preferNative: true, ...(fs.existsSync(installed) ? { script: installed } : {}) });
    }
    if (activation.status !== "none" || activation.code === "active") console.log(activationMessage(activation));
  }
  if (!activation || (activation.status === "none" && activation.code !== "active")) {
    console.log(L("In T3: View -> Use Custom Frontend… and choose that folder.", "En T3: View -> Use Custom Frontend… y elige esa carpeta."));
  }
  console.log(L("To go back: View -> Restore Bundled Frontend.", "Para volver: View -> Restore Bundled Frontend."));
  const activated = activation && (activation.status !== "none" || activation.code === "active") ? activationMessage(activation) : "";
  return { version, destination, message: [activated, settingsMessage].filter(Boolean).join("\n\n") };
}

/** Restores the configuration and says what happened. A problem here does not spoil the build. */
function putSettingsBack(backup) {
  const lines = [];
  try {
    const r = restoreSettings(defaultDir(), backup);
    if (r.restored.length) lines.push(L(`Settings restored: ${r.restored.join(", ")}.`, `Ajustes restaurados: ${r.restored.join(", ")}.`));
    if (r.rules.length) {
      lines.push(L(`Rules recovered from the previous panel: ${r.rules.length}.`, `Reglas recuperadas del panel anterior: ${r.rules.length}.`));
    }
    for (const c of r.conflicts) lines.push(`  ~ ${c}`);
    if (!lines.length && backup.folder) lines.push(L("Your settings are kept as they were.", "Tus ajustes se conservan como estaban."));
  } catch (e) {
    lines.push(L(`The settings could not be checked: ${e.message}`, `No se pudieron comprobar los ajustes: ${e.message}`));
  }
  if (backup.folder) lines.push(L(`Backup: ${backup.folder}`, `Copia de seguridad: ${backup.folder}`));
  return lines.join("\n");
}

function samePath(a, b) {
  const norm = (p) => path.resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
}

/** --check: is a rebuild needed? Exits 0 if up to date and 3 if a rebuild is advisable. */
function check(a) {
  const e = nativeState({ dir: defaultDir(), ...(a.destination ? { destination: path.resolve(a.destination) } : {}) });
  if (a.flags.has("--json")) console.log(JSON.stringify(e, null, 2));
  else if (!e.active) {
    console.log(
      L(
        "T3 is not using the native panel (Custom frontend): nothing to check.",
        "T3 no está usando el panel nativo (Custom frontend): nada que comprobar.",
      ),
    );
  } else if (e.needsRebuild) console.log(L(`${e.reason}\nRebuild: node t3/native/build.mjs`, `${e.reason}\nReconstruir: node t3/native/build.mjs`));
  else console.log(L(`Panel up to date: built for T3 v${e.builtVersion}.`, `Panel al día: compilado para T3 v${e.builtVersion}.`));
  process.exitCode = e.needsRebuild ? 3 : 0;
}

/** Hint for the user depending on the error (appears in the log, in the UI and in the notice). */
function errorHint(message) {
  if (/MISSING_EXPORT|is not exported|Cannot find module|error TS\d+/i.test(message)) {
    return L(
      "T3 changed something the panel uses (for example, a function that no longer exists). t3/native/DelegationsPanel.tsx has to be adapted: ask Claude to do it with the log.",
      "T3 cambió algo que usa el panel (por ejemplo, una función que ya no existe). Hay que adaptar t3/native/DelegationsPanel.tsx: pídeselo a Claude con el log.",
    );
  }
  // (Matches the message thrown by applyChanges in either language.)
  if (/the patch conflicts|el parche choca/.test(message)) {
    return L(
      "T3 changed the files the panel hooks into. t3/native/surface.patch has to be adapted: ask Claude to do it with the log.",
      "T3 cambió los ficheros donde se engancha el panel. Hay que adaptar t3/native/surface.patch: pídeselo a Claude con el log.",
    );
  }
  if (/clone|fetch|download|descarga|Could not resolve host|unable to access/i.test(message)) {
    return L(
      "The code of this T3 version could not be downloaded: no connection, or the version is not published on GitHub yet. Try again later.",
      "No se pudo descargar el código de esta versión de T3: sin conexión, o la versión aún no está publicada en GitHub. Vuelve a intentarlo más tarde.",
    );
  }
  return L("Check the rebuild log.", "Revisa el log de la reconstrucción.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = parseArgs(process.argv.slice(2));
  const job = a.job ? path.resolve(a.job) : null;
  const start = new Date().toISOString();
  const record = (data) => {
    if (!job) return;
    try {
      // Keeps what the job launcher noted (start, pid…) and adds the result.
      let previous = {};
      try {
        previous = migrateLegacyKeys(JSON.parse(fs.readFileSync(job, "utf8")));
      } catch {}
      writeJobAt(job, { start, ...previous, ...data, end: new Date().toISOString() });
    } catch {}
  };
  main()
    .then((r) => {
      if (!r?.version) return;
      record({ status: "ok", t3Version: r.version, destination: r.destination, message: r.message });
      if (a.flags.has("--notify")) {
        notifyUser(
          L("Delegations · panel rebuilt", "Delegaciones · panel reconstruido"),
          L(
            `The Delegations panel is now built for T3 Code v${r.version}. T3 reloads the window by itself.`,
            `El panel Delegaciones ya está compilado para T3 Code v${r.version}. T3 recarga la ventana sola.`,
          ),
        );
      }
    })
    .catch((e) => {
      const hint = errorHint(String(e?.message ?? e));
      console.error(`\nerror: ${e.message}\n${hint}`);
      record({ status: "error", error: String(e?.message ?? e), hint });
      if (a.flags.has("--notify")) {
        const detail = String(e?.message ?? e).slice(0, 600);
        notifyUser(
          L("Delegations · could not rebuild", "Delegaciones · no se pudo reconstruir"),
          L(
            `${hint}\n\nThe previous panel is still installed; if T3 fails with it: Ctrl+K → Custom frontend → ` +
              `Restore bundled frontend.\n\nDetail: ${detail}`,
            `${hint}\n\nEl panel anterior sigue instalado; si T3 falla con él: Ctrl+K → Custom frontend → ` +
              `Restore bundled frontend.\n\nDetalle: ${detail}`,
          ),
          { error: true },
        );
      }
      process.exit(1);
    });
}
