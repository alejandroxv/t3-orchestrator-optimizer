#!/usr/bin/env node
// build.mjs — builds the T3 Code interface with «Delegaciones» as a NATIVE surface of the
// right panel and leaves it ready to load with «Custom frontend».
//
// Only our own stuff lives in this repo: surface.patch (changes to T3 files) and
// DelegationsPanel.tsx (new file). T3's code is downloaded, of the SAME version you have
// installed, into a cache outside the repo (partial clone, read-only from GitHub; push
// is disabled). Steps:
//   1. reads the installed T3 version (server.asar) and prepares the cache at tag vX.Y.Z,
//      clean (without touching node_modules)
//   2. applies the patch and copies the panel
//   3. installs apps/web dependencies (pnpm via corepack, the version T3 asks for)
//   4. builds like the official release: .env with T3 Connect's public identifiers
//      (no telemetry), production icons, no .well-known and no maps
//   5. compares with the installed T3 interface and copies the result to the destination
//      (index.html last: T3 reloads the window when it sees it change)
//
// Usage:
//   node t3/native/build.mjs                    everything above
//   node t3/native/build.mjs --version 0.1.17   another T3 version
//   node t3/native/build.mjs --guardar-parche   after editing in the cache, dumps the
//                                                   changes into surface.patch and the panel
//   --cache <dir>     T3 code cache (default %LOCALAPPDATA%\delegations-t3\t3code)
//   --destino <dir>   output (default ~/.config/opencode/t3-frontend-native)
//   --mapas           keeps the .map files (to debug with DevTools)

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { defaultDir } from "../../lib/delegations-core.mjs";
import { filesUnder, readAsarHeader, asarNode, defaultAsarPath } from "../frontend-t3.mjs";
import {
  writeFingerprint,
  writeJobAt,
  nativeState,
  mergeTranslations,
  notifyUser,
  installedT3Version,
} from "../../lib/t3-native.mjs";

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

// ------------------------------------------------------------------ utilidades

function step(t) {
  console.log(`\n== ${t}`);
}

function run(cmd, args, { cwd, env, silencioso: silent = false } = {}) {
  const r = spawnSync(cmd, args, {
    cwd,
    env: env ? { ...process.env, ...env } : process.env,
    stdio: silent ? "pipe" : "inherit",
    encoding: "utf8",
    // T3's translations are around 1 MB (spawnSync's default limit).
    maxBuffer: 256 * 1024 * 1024,
    shell: process.platform === "win32" && cmd === "corepack",
  });
  if (r.error) throw new Error(`${cmd}: ${r.error.message}`);
  if (r.status !== 0) {
    const detail = silent ? `\n${(r.stderr || r.stdout || "").trim()}` : "";
    throw new Error(`${cmd} ${args.join(" ")} terminó con código ${r.status}${detail}`);
  }
  return r.stdout ?? "";
}

const git = (cache, args, options = {}) => run("git", ["-C", cache, ...args], options);

function parseArgs(argv) {
  const a = { flags: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === "--version" || v === "--cache" || v === "--destino" || v === "--trabajo") a[v.slice(2)] = argv[++i];
    else a.flags.add(v);
  }
  return a;
}

// ------------------------------------------------------------------ pasos

function prepareCache(cache, label) {
  if (!fs.existsSync(path.join(cache, ".git"))) {
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    console.log(`  clonando ${REPO_T3} (${label}, parcial) en ${cache}`);
    run("git", ["clone", "--filter=blob:none", "--no-checkout", "--depth", "1", "--branch", label, REPO_T3, cache]);
  } else {
    console.log(`  caché existente: ${cache}`);
    git(cache, ["fetch", "--depth", "1", "--filter=blob:none", "origin", "tag", label, "--no-tags"]);
  }
  // Read-only: so that no push can leave the cache.
  git(cache, ["remote", "set-url", "--push", "origin", "DISABLED-solo-local"]);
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
 * patch had to be adapted (to save it already adapted).
 */
function applyChanges(cache) {
  const patch = path.resolve(PATCH_FILE);
  let adapted = false;
  try {
    git(cache, ["apply", "--whitespace=nowarn", patch], { silencioso: true });
  } catch {
    console.log("  el parche no entra limpio; probando fusión a 3 bandas");
    adapted = true;
    try {
      git(cache, ["apply", "--3way", "--whitespace=nowarn", patch]);
    } catch (e) {
      const conflicts = git(cache, ["diff", "--name-only", "--diff-filter=U"], { silencioso: true })
        .split(/\r?\n/)
        .filter(Boolean);
      if (!conflicts.length) throw e;
      const others = conflicts.filter((f) => !TRANSLATIONS.test(f));
      if (others.length) {
        throw new Error(
          `el parche choca con esta versión de T3 en: ${others.join(", ")}. Hay que adaptarlo a mano ` +
            "(edita en la caché y guarda con --guardar-parche).",
        );
      }
      for (const f of conflicts) {
        const t3 = git(cache, ["show", `:2:${f}`], { silencioso: true });
        const panel = git(cache, ["show", `:3:${f}`], { silencioso: true });
        const mergeResult = mergeTranslations(t3, panel);
        if (mergeResult === null) throw new Error(`no pude fusionar las traducciones de ${f}`);
        fs.writeFileSync(path.join(cache, ...f.split("/")), mergeResult);
        git(cache, ["add", "--", f]);
        console.log(`  traducciones fusionadas: ${f}`);
      }
    }
  }
  const panelDestination = path.join(cache, ...PANEL_IN_T3.split("/"));
  fs.mkdirSync(path.dirname(panelDestination), { recursive: true });
  fs.copyFileSync(PANEL, panelDestination);
  console.log("  parche aplicado y panel copiado");
  return adapted;
}

function packageManager(cache) {
  const pm = JSON.parse(fs.readFileSync(path.join(cache, "package.json"), "utf8")).packageManager;
  if (!/^pnpm@[\w.+-]+$/.test(pm ?? "")) throw new Error(`packageManager inesperado en T3: ${pm}`);
  return pm.split("+")[0];
}

function install(cache, pm) {
  run("corepack", [pm, "install", "--filter", "@t3tools/web..."], { cwd: cache, env: { CI: "1" } });
}

function prepareEnv(cache) {
  const env = path.join(cache, ".env");
  if (fs.existsSync(env)) return;
  // Only T3 Connect's public keys (login and relay) from .env.example: no telemetry.
  const example = fs.readFileSync(path.join(cache, ".env.example"), "utf8");
  const lines = example.split(/\r?\n/).filter((l) => /^T3CODE_(CLERK_|RELAY_URL)/.test(l));
  fs.writeFileSync(env, `# Generado por build.mjs desde .env.example (identificadores públicos)\n${lines.join("\n")}\n`);
}

function compile(cache, pm, { mapas: maps }) {
  const web = path.join(cache, "apps", "web");
  const dist = path.join(web, "dist");
  run("corepack", [pm, "run", "build"], {
    cwd: web,
    env: { CI: "1", T3CODE_DESKTOP_UPDATE_REPOSITORY: "pingdotgg/t3code" },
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
  const { cabecera: header, inicioDatos: dataStart } = readAsarHeader(asar);
  const client = asarNode(header, "apps/server/dist/client");
  if (!client) return console.log("  el server.asar no trae apps/server/dist/client: no se compara");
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
    for (const { rel, entrada: entry } of filesUnder(client)) {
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
  console.log(`  T3 instalado: ${official.size} ficheros | esta compilación: ${ours.size} | idénticos: ${identical}`);
  console.log(`  distintos (lo esperado: los trozos que tocan la superficie): ${different.join(", ") || "ninguno"}`);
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
  const label = git(cache, ["describe", "--tags", "--exact-match", "HEAD"], { silencioso: true }).trim();
  git(cache, ["add", "-A", "--", "apps/web/src"]);
  try {
    const diff = git(cache, ["diff", "--cached", "HEAD", "--", ".", `:(exclude)${PANEL_IN_T3}`], { silencioso: true });
    fs.writeFileSync(PATCH_FILE, diff);
    fs.copyFileSync(path.join(cache, ...PANEL_IN_T3.split("/")), PANEL);
  } finally {
    git(cache, ["reset", "-q"]);
  }
  console.log(`surface.patch y DelegationsPanel.tsx actualizados desde la caché (${label}).`);
}

// ------------------------------------------------------------------ main

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const cache = path.resolve(a.cache ?? defaultCacheDir());
  if (a.flags.has("--ayuda") || a.flags.has("--help")) {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 26).join("\n"));
    return;
  }
  if (a.flags.has("--guardar-parche")) return savePatch(cache);
  if (a.flags.has("--comprobar")) return check(a);

  const asar = defaultAsarPath();
  const version = a.version ?? installedVersion(asar);
  if (!version) throw new Error(`no encuentro T3 instalado (${asar}); indica la versión con --version X.Y.Z`);
  const destination = path.resolve(a.destination ?? defaultDestination());

  step(`1/5 código de T3 v${version}`);
  prepareCache(cache, `v${version}`);
  step("2/5 superficie «Delegaciones»");
  if (applyChanges(cache)) {
    // Adapted to this version: it is saved, so next time it applies cleanly.
    savePatch(cache);
  }
  const pm = packageManager(cache);
  step(`3/5 dependencias (${pm})`);
  install(cache, pm);
  step("4/5 compilación");
  prepareEnv(cache);
  const dist = compile(cache, pm, { mapas: a.flags.has("--mapas") });
  step("5/5 comprobación y copia");
  if (fs.existsSync(asar)) verify(dist, asar);
  publish(dist, destination);
  writeFingerprint(destination, { versionT3: version, paquete: path.resolve(HERE, "..", "..") });
  return { version, destination };

  console.log(`\nListo: ${destination}`);
  console.log("En T3: Ctrl+K -> «Custom frontend» -> Configure… y elige esa carpeta.");
  console.log("Para volver: Ctrl+K -> «Custom frontend» -> Restore bundled frontend.");
}

/** --comprobar: is a rebuild needed? Exits 0 if up to date and 3 if a rebuild is advisable. */
function check(a) {
  const e = nativeState({ dir: defaultDir(), ...(a.destination ? { destination: path.resolve(a.destination) } : {}) });
  if (a.flags.has("--json")) console.log(JSON.stringify(e, null, 2));
  else if (!e.active) console.log("T3 no está usando el panel nativo (Custom frontend): nada que comprobar.");
  else if (e.needsRebuild) console.log(`${e.motivo}\nReconstruir: node t3/native/build.mjs`);
  else console.log(`Panel al día: compilado para T3 v${e.versionCompilada}.`);
  process.exitCode = e.needsRebuild ? 3 : 0;
}

/** Hint for the user depending on the error (appears in the log, in the UI and in the notice). */
function errorHint(message) {
  if (/MISSING_EXPORT|is not exported|Cannot find module|error TS\d+/i.test(message)) {
    return "T3 cambió algo que usa el panel (por ejemplo, una función que ya no existe). Hay que adaptar t3/native/DelegationsPanel.tsx: pídeselo a Claude con el log.";
  }
  if (/el parche choca/.test(message)) {
    return "T3 cambió los ficheros donde se engancha el panel. Hay que adaptar t3/native/surface.patch: pídeselo a Claude con el log.";
  }
  if (/clone|fetch|Could not resolve host|unable to access/i.test(message)) {
    return "No se pudo descargar el código de esta versión de T3: sin conexión, o la versión aún no está publicada en GitHub. Vuelve a intentarlo más tarde.";
  }
  return "Revisa el log de la reconstrucción.";
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = parseArgs(process.argv.slice(2));
  const job = a.trabajo ? path.resolve(a.trabajo) : null;
  const start = new Date().toISOString();
  const record = (data) => {
    if (!job) return;
    try {
      // Keeps what the job launcher noted (start, pid…) and adds the result.
      let previous = {};
      try {
        previous = JSON.parse(fs.readFileSync(job, "utf8"));
      } catch {}
      writeJobAt(job, { inicio: start, ...previous, ...data, fin: new Date().toISOString() });
    } catch {}
  };
  main()
    .then((r) => {
      if (!r?.version) return;
      record({ status: "ok", versionT3: r.version, destination: r.destination });
      if (a.flags.has("--avisar")) {
        notifyUser(
          "Delegaciones · panel reconstruido",
          `El panel Delegaciones ya está compilado para T3 Code v${r.version}. T3 recarga la ventana sola.`,
        );
      }
    })
    .catch((e) => {
      const hint = errorHint(String(e?.message ?? e));
      console.error(`\nerror: ${e.message}\n${hint}`);
      record({ status: "error", error: String(e?.message ?? e), pista: hint });
      if (a.flags.has("--avisar")) {
        notifyUser(
          "Delegaciones · no se pudo reconstruir",
          `${hint}\n\nEl panel anterior sigue instalado; si T3 falla con él: Ctrl+K → Custom frontend → ` +
            "Restore bundled frontend.\n\nDetalle: " + String(e?.message ?? e).slice(0, 600),
          { error: true },
        );
      }
      process.exit(1);
    });
}
