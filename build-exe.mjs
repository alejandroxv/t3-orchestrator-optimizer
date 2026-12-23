#!/usr/bin/env node
// build-exe.mjs — builds the visual interface into a single executable for Windows.
//
// Result: dist/delegations.exe  (self-contained: HTML/CSS/JS embedded, no Node install needed)
//
// Two paths, in this order:
//   1. bun, if it is on the PATH:
//        bun build --compile --minify --target=bun-windows-x64 ui/server.mjs --outfile dist/delegations.exe
//   2. Node SEA (Single Executable Applications), if bun is not available:
//        - a CommonJS bundle is generated at dist/sea-main.cjs (core + server + embedded UI)
//        - node --experimental-sea-config
//        - copy of node.exe + `npx postject` to inject the blob
//      If there is no network for postject, it explains how to work around it.
//
// Usage:
//   node build-exe.mjs            builds (bun if present; otherwise Node SEA)
//   node build-exe.mjs --bun      forces bun
//   node build-exe.mjs --sea      forces Node SEA
//   node build-exe.mjs --no-embed  does not regenerate ui/public.generated.mjs
//   node build-exe.mjs --clean    deletes dist/ before building
//
// (Versions before 3.1 produced dist/delegaciones.exe and delegaciones.vbs.)

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));

// ------------------------------------------------------------------ interface language
// Same rules as uiLanguage() in lib/delegations-core.mjs.

const LANGUAGE_ENV = "ABLITERATED_OPTIMIZER_LANG";

function pickLanguage(locale) {
  return /^(?:es|ca|eu|gl)(?:[-_]|$)/i.test(String(locale ?? "").trim()) ? "es" : "en";
}

let languageCache = { file: "", mtimeMs: -1, lang: "" };

let systemLocaleCache = null;

/**
 * Language of the operating system ("es-ES", "en-US"…), asked to the system itself: Windows
 * display language (registry), macOS AppleLanguages, then LC_ALL/LC_MESSAGES/LANG and Intl.
 * (Intl alone is not reliable: some runtimes always report en-US.) Cached per process.
 */
function systemLocale() {
  if (systemLocaleCache !== null) return systemLocaleCache;
  const tag = /([A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*)/;
  let found = "";
  try {
    if (process.platform === "win32") {
      for (const [key, value] of [
        ["HKCU\\Control Panel\\Desktop", "PreferredUILanguages"],
        ["HKCU\\Control Panel\\Desktop\\MuiCached", "MachinePreferredUILanguages"],
        ["HKCU\\Control Panel\\International", "LocaleName"],
      ]) {
        const r = spawnSync("reg", ["query", key, "/v", value], { encoding: "utf8", windowsHide: true, timeout: 5000 });
        const m = r.status === 0 ? new RegExp(`REG_(?:MULTI_)?SZ\\s+${tag.source}`).exec(r.stdout ?? "") : null;
        if (m) {
          found = m[1];
          break;
        }
      }
    } else if (process.platform === "darwin") {
      const r = spawnSync("defaults", ["read", "-g", "AppleLanguages"], { encoding: "utf8", timeout: 5000 });
      const m = r.status === 0 ? new RegExp(`\\(\\s*"?${tag.source}`).exec(r.stdout ?? "") : null;
      if (m) found = m[1];
    }
  } catch {
    // no system answer: the environment and Intl decide
  }
  if (!found) {
    const env = [process.env.LC_ALL, process.env.LC_MESSAGES, process.env.LANG].find((v) => v && !/^(C|POSIX)([._]|$)/i.test(v));
    if (env) found = env;
  }
  if (!found) {
    try {
      found = Intl.DateTimeFormat().resolvedOptions().locale || "";
    } catch {
      found = "";
    }
  }
  systemLocaleCache = found;
  return found;
}

function uiLanguage() {
  const forced = process.env[LANGUAGE_ENV];
  if (forced && String(forced).trim()) return pickLanguage(forced);
  const t3DirEnv = String(process.env.ABLITERATED_OPTIMIZER_T3_DIR ?? "").trim();
  const t3Dir = t3DirEnv ? path.resolve(t3DirEnv) : path.join(os.homedir(), ".t3", "userdata");
  const file = path.join(t3Dir, "client-settings.json");
  let mtimeMs = -2;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    // no T3 settings: fall back to the system locale
  }
  if (languageCache.file === file && languageCache.mtimeMs === mtimeMs && languageCache.lang) return languageCache.lang;
  let chosen = "";
  if (mtimeMs >= 0) {
    try {
      const doc = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
      const value = doc && typeof doc === "object" ? String(doc.language ?? "").trim() : "";
      if (value && value.toLowerCase() !== "auto") chosen = pickLanguage(value);
    } catch {
      // unreadable settings: fall back to the system locale
    }
  }
  if (!chosen) chosen = pickLanguage(systemLocale());
  languageCache = { file, mtimeMs, lang: chosen };
  return chosen;
}

/** Picks the text for the interface language: `L("Saved", "Guardado")`. */
function L(en, es) {
  return uiLanguage() === "es" ? es : en;
}


const DIST = path.join(ROOT_DIR, "dist");
const OUTPUT_EXE = path.join(DIST, "delegations.exe");
const PUBLIC_DIR = path.join(ROOT_DIR, "ui", "public");
const GENERATED_FILE = path.join(ROOT_DIR, "ui", "public.generated.mjs");
const SERVER_FILE = path.join(ROOT_DIR, "ui", "server.mjs");
const CORE = path.join(ROOT_DIR, "lib", "delegations-core.mjs");
const CONTEXT_FILE = path.join(ROOT_DIR, "lib", "context.mjs");
const THREADS_FILE = path.join(ROOT_DIR, "lib", "threads.mjs");
const PLANS_FILE = path.join(ROOT_DIR, "lib", "plans.mjs");

const VERSION = "1.0.0";
const args = process.argv.slice(2);
const hasFlag = (f) => args.includes(f);

function info(msg) {
  console.log(`  ${msg}`);
}

function die(msg) {
  console.error(`\nerror: ${msg}`);
  process.exit(1);
}

function hasBun() {
  const r = spawnSync(process.platform === "win32" ? "where" : "which", ["bun"], { encoding: "utf8" });
  return r.status === 0 && String(r.stdout).trim().length > 0;
}

// ------------------------------------------------------------------ UI embedding

/**
 * Generates ui/public.generated.mjs with the three files in ui/public as strings.
 * The server imports it if it exists; otherwise (development) it reads from disk.
 */
function generatePublic() {
  const filesMap = {};
  for (const [fileName, routePath] of [
    ["index.html", "/"],
    ["app.js", "/app.js"],
    ["styles.css", "/styles.css"],
  ]) {
    const fileContent = fs.readFileSync(path.join(PUBLIC_DIR, fileName), "utf8");
    filesMap[routePath] = fileContent;
  }
  const header = [
    "// ui/public.generated.mjs — GENERATED by build-exe.mjs. Do not edit by hand.",
    "// Holds the ui/public static files so the executable is self-contained.",
    "",
  ].join("\n");
  fs.writeFileSync(GENERATED_FILE, `${header}export const PUBLIC = ${JSON.stringify(filesMap)};\n`, "utf8");
  const kb = (fs.statSync(GENERATED_FILE).size / 1024).toFixed(1);
  info(L(`generated ui/public.generated.mjs (${kb} KB)`, `generado ui/public.generated.mjs (${kb} KB)`));
}

// ------------------------------------------------------------------ bun path

function buildWithBun() {
  info(L("bun detected: building with `bun build --compile`", "bun detectado: compilando con `bun build --compile`"));
  const bunArgs = [
    "build",
    "--compile",
    "--minify",
    "--target=bun-windows-x64",
    "--windows-hide-console",
    SERVER_FILE,
    "--outfile",
    OUTPUT_EXE,
  ];
  let r = spawnSync("bun", bunArgs, { cwd: ROOT_DIR, encoding: "utf8", stdio: "inherit" });
  if (r.status !== 0) {
    // Some bun versions do not support --windows-hide-console: retry without it.
    info(L("retrying without --windows-hide-console (old bun version)", "reintento sin --windows-hide-console (versión de bun antigua)"));
    const noConsole = bunArgs.filter((a) => a !== "--windows-hide-console");
    r = spawnSync("bun", noConsole, { cwd: ROOT_DIR, encoding: "utf8", stdio: "inherit" });
  }
  if (r.status !== 0) die(L("bun build failed (see the output above)", "bun build falló (mira la salida de arriba)"));
}

// ------------------------------------------------------------------ Node SEA path

const RE_IMPORT_DEFAULT = /^import\s+(\w+)\s+from\s+["']([^"']+)["'];?\s*$/gm;
const RE_IMPORT_NAMES = /^import\s+\{([^}]+)\}\s+from\s+["']([^"']+)["'];?\s*$/gm;
const RE_EXPORT = /^export\s+(const|let|var|function|async function|class)\s+(\w+)/gm;

/**
 * Converts a dependency-free ESM module into a CommonJS body:
 * - import of node:* -> const ... = require(...)
 * - leading `export ` on a declaration -> removed
 * Returns { body, imports: [declaration], exported: [] }.
 */
function toCommonJs(source) {
  const imports = new Map();
  const exported = [];
  let body = source;

  body = body.replace(RE_IMPORT_DEFAULT, (_, bindingName, specifier) => {
    if (specifier.startsWith("node:")) {
      imports.set(`const ${bindingName} = require(${JSON.stringify(specifier)});`, true);
      return "";
    }
    return `/* import skipped: ${specifier} */`;
  });

  body = body.replace(RE_IMPORT_NAMES, (_, importedNames, specifier) => {
    if (specifier.startsWith("node:")) {
      imports.set(`const { ${importedNames.trim()} } = require(${JSON.stringify(specifier)});`, true);
      return "";
    }
    return `/* import skipped: ${specifier} */`;
  });

  body = body.replace(RE_EXPORT, (_, type, bindingName) => {
    exported.push(bindingName);
    return `${type} ${bindingName}`;
  });

  return { body, imports: [...imports.keys()], exported };
}

/** Strips the shebang from a source file. */
function stripShebang(text) {
  return text.replace(/^#![^\n]*\n/, "");
}

function buildWithSea() {
  info(
    L(
      "bun is not available: building with Node SEA (Single Executable Application)",
      "bun no está disponible: compilando con Node SEA (Single Executable Application)",
    ),
  );

  // 1) CommonJS bundle: core + context + threads + server + embedded UI.
  const coreSrc = toCommonJs(stripShebang(fs.readFileSync(CORE, "utf8")));
  const contextSource = stripShebang(fs.readFileSync(CONTEXT_FILE, "utf8"));
  const threadsSource = stripShebang(fs.readFileSync(THREADS_FILE, "utf8"));
  const plansSource = stripShebang(fs.readFileSync(PLANS_FILE, "utf8"));
  const contextSrc = toCommonJs(contextSource);
  const threadsSrc = toCommonJs(threadsSource);
  const plansSrc = toCommonJs(plansSource);
  const srvSrc = toCommonJs(stripShebang(fs.readFileSync(SERVER_FILE, "utf8")));

  /** Names a module imports from the core (`import { a, b } from "../lib/delegations-core.mjs"`). */
  const coreImportNames = (source) => {
    const m = source.match(/import\s*\{([^}]+)\}\s*from\s*["'][^"']*delegations-core\.mjs["']/);
    if (!m) return [];
    return m[1]
      .split(",")
      .map((s) => s.trim().split(/\s+as\s+/)[0])
      .filter(Boolean);
  };

  const requiresCore = /import\s+\*\s+as\s+core\s+from\s+["']\.\.\/lib\/delegations-core\.mjs["'];?/;
  if (!requiresCore.test(srvSrc.body)) {
    die(L("ui/server.mjs no longer imports the core as `core`; check build-exe.mjs", "ui/server.mjs ya no importa el core como `core`; revisa build-exe.mjs"));
  }

  // New modules: the server uses them with `import * as`, and threads/context use pieces of the
  // core by name. Each one goes inside a function (IIFE) so its internal names
  // (`json`, `text`, `RE_AGENT`…) do not clash with those of the core or the server: only the
  // object it returns is exported, just like an ESM module.
  const requiresContext = /import\s+\*\s+as\s+context\s+from\s+["']\.\.\/lib\/context\.mjs["'];?/;
  const requiresThreads = /import\s+\*\s+as\s+threads\s+from\s+["']\.\.\/lib\/threads\.mjs["'];?/;
  const requiresPlans = /import\s+\*\s+as\s+plans\s+from\s+["']\.\.\/lib\/plans\.mjs["'];?/;
  for (const [re, rel] of [
    [requiresContext, "lib/context.mjs"],
    [requiresThreads, "lib/threads.mjs"],
    [requiresPlans, "lib/plans.mjs"],
  ]) {
    if (!re.test(srvSrc.body)) die(L(`ui/server.mjs no longer imports ${rel}; check build-exe.mjs`, `ui/server.mjs ya no importa ${rel}; revisa build-exe.mjs`));
  }

  const serverBody = srvSrc.body
    .replace(requiresCore, "/* core inlined */")
    .replace(requiresContext, "/* context inlined */")
    .replace(requiresThreads, "/* threads inlined */")
    .replace(requiresPlans, "/* plans inlined */");
  const requires = [
    ...new Set([...coreSrc.imports, ...contextSrc.imports, ...threadsSrc.imports, ...plansSrc.imports, ...srvSrc.imports]),
  ].join("\n");

  /** Wraps a module body in an IIFE that receives the core and returns its exports. */
  const isolatedModule = (bindingName, src, usedCoreNames = []) => {
    const usesCore = usedCoreNames.length > 0;
    const paramName = usesCore ? "core" : "";
    const destructure = usesCore ? `  const { ${[...new Set(usedCoreNames)].join(", ")} } = core;\n` : "";
    return [
      `// ${bindingName} (isolated: its internal names do not clash with the rest of the bundle)`,
      `const ${bindingName} = (function (${paramName}) {`,
      destructure + src.body,
      `  return { ${src.exported.join(", ")} };`,
      `})(${usesCore ? "core" : ""});`,
      "",
    ].join("\n");
  };


  const publicMap = {};
  for (const [fileName, routePath] of [
    ["index.html", "/"],
    ["app.js", "/app.js"],
    ["styles.css", "/styles.css"],
  ]) {
    publicMap[routePath] = fs.readFileSync(path.join(PUBLIC_DIR, fileName), "utf8");
  }

  const bundle = [
    `// dist/sea-main.cjs — GENERATED by build-exe.mjs. Self-contained CommonJS bundle.`,
    `"use strict";`,
    requires,
    `globalThis.__ABLITERATED_OPTIMIZER_PUBLIC__ = ${JSON.stringify(publicMap)};`,
    `globalThis.__ABLITERATED_OPTIMIZER_EXE_VERSION__ = ${JSON.stringify(VERSION)};`,
    "",
    "// ---------------------------------------------------------------- core",
    coreSrc.body,
    "",
    `const core = { ${coreSrc.exported.join(", ")} };`,
    "",
    // The names must match the server's `import * as <name>` (context, threads, plans).
    isolatedModule("context", contextSrc, coreImportNames(contextSource)),
    isolatedModule("threads", threadsSrc, coreImportNames(threadsSource)),
    isolatedModule("plans", plansSrc, coreImportNames(plansSource)),
    "// ---------------------------------------------------------------- server",
    serverBody,
    "",
  ].join("\n");

  fs.mkdirSync(DIST, { recursive: true });
  const bundlePath = path.join(DIST, "sea-main.cjs");
  fs.writeFileSync(bundlePath, bundle, "utf8");
  info(`bundle dist/sea-main.cjs (${(bundle.length / 1024).toFixed(1)} KB)`);

  // 2) SEA blob.
  const configPath = path.join(DIST, "sea-config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        main: bundlePath,
        output: path.join(DIST, "sea-prep.blob"),
        disableExperimentalSEAWarning: true,
        useSnapshot: false,
        useCodeCache: false,
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );

  const blob = spawnSync(process.execPath, ["--experimental-sea-config", configPath], {
    cwd: ROOT_DIR,
    encoding: "utf8",
    stdio: "inherit",
  });
  if (blob.status !== 0) die(L("node --experimental-sea-config failed (see the output above)", "node --experimental-sea-config falló (mira la salida de arriba)"));
  info(L("blob generated dist/sea-prep.blob", "blob generado dist/sea-prep.blob"));

  // 3) Copy of node.exe.
  fs.copyFileSync(process.execPath, OUTPUT_EXE);
  info(L(`copied node.exe -> ${path.relative(ROOT_DIR, OUTPUT_EXE)}`, `copiado node.exe -> ${path.relative(ROOT_DIR, OUTPUT_EXE)}`));

  // 4) Injection with postject.
  info(
    L(
      "injecting the blob with postject (needs npx; the first time it downloads the package)",
      "inyectando el blob con postject (requiere npx; la primera vez descarga el paquete)",
    ),
  );
  const postject = spawnSync(
    process.platform === "win32" ? "npx.cmd" : "npx",
    [
      "--yes",
      "postject@1.0.0-alpha.6",
      OUTPUT_EXE,
      "NODE_SEA_BLOB",
      path.join(DIST, "sea-prep.blob"),
      "--sentinel-fuse",
      "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
    ],
    { cwd: ROOT_DIR, encoding: "utf8", stdio: "inherit", shell: process.platform === "win32" },
  );
  if (postject.status !== 0) {
    const manual =
      "`npx --yes postject@1.0.0-alpha.6 dist/delegations.exe NODE_SEA_BLOB dist/sea-prep.blob --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2`";
    die(
      L(
        "postject failed. Alternatives:\n" +
          "  - Install bun (https://bun.sh) and run `node build-exe.mjs` again (simplest way).\n" +
          `  - With network: ${manual}\n` +
          "  - Without network: the .exe cannot be generated; use `node delegations-ui.mjs` (needs Node).",
        "postject falló. Alternativas:\n" +
          "  - Instala bun (https://bun.sh) y vuelve a ejecutar `node build-exe.mjs` (vía más sencilla).\n" +
          `  - Con red: ${manual}\n` +
          "  - Sin red: el .exe no se puede generar; usa `node delegations-ui.mjs` (necesita Node).",
      ),
    );
  }
  info(L("blob injected", "blob inyectado"));
}

// ------------------------------------------------------------------ main

function main() {
  if (hasFlag("--help") || hasFlag("-h")) {
    console.log(
      L(
        `build-exe.mjs — builds dist/delegations.exe (portable, self-contained)

Usage:
  node build-exe.mjs            builds (bun if present; otherwise Node SEA)
  node build-exe.mjs --bun      forces bun
  node build-exe.mjs --sea      forces Node SEA
  node build-exe.mjs --no-embed does not regenerate ui/public.generated.mjs
  node build-exe.mjs --clean    deletes dist/ before building

The .exe can be copied to any folder and works without Node and without the package next to it:
it carries the interface's HTML, CSS and JS inside.

Next to the .exe, delegations.vbs is generated, which starts it without a console window.
`,
        `build-exe.mjs — genera dist/delegations.exe (portable, autocontenido)

Uso:
  node build-exe.mjs            compila (bun si está; si no, Node SEA)
  node build-exe.mjs --bun      fuerza bun
  node build-exe.mjs --sea      fuerza Node SEA
  node build-exe.mjs --no-embed no regenera ui/public.generated.mjs
  node build-exe.mjs --clean    borra dist/ antes de compilar

El .exe se puede copiar a cualquier carpeta y funciona sin Node y sin el paquete al lado:
lleva dentro el HTML, el CSS y el JS de la interfaz.

Junto al .exe se genera delegations.vbs, que lo arranca sin ventana de consola.
`,
      ),
    );
    return 0;
  }

  if (hasFlag("--clean") && fs.existsSync(DIST)) {
    fs.rmSync(DIST, { recursive: true, force: true });
    info(L("dist/ deleted", "dist/ borrado"));
  }
  fs.mkdirSync(DIST, { recursive: true });

  if (!hasFlag("--no-embed")) generatePublic();

  const bun = hasBun();
  if (hasFlag("--bun") && !bun) die(L("--bun requested but bun is not on the PATH", "--bun pedido pero no se encuentra bun en el PATH"));
  if (hasFlag("--sea")) buildWithSea();
  else if (bun) buildWithBun();
  else buildWithSea();

  if (!fs.existsSync(OUTPUT_EXE)) die(L("dist/delegations.exe was not generated", "no se generó dist/delegations.exe"));

  // Launcher without a console window: the Node SEA .exe opens a black console on
  // double-click. This .vbs starts the same binary with the window hidden.
  const vbs = path.join(DIST, "delegations.vbs");
  const line = `CreateObject("WScript.Shell").Run """${OUTPUT_EXE}""", 0, False`;
  fs.writeFileSync(vbs, `' Starts the visual interface without a console window.\r\n' Generated by build-exe.mjs.\r\n${line}\r\n`, "utf8");
  info(L(`launcher without console: ${path.relative(ROOT_DIR, vbs)}`, `lanzador sin consola: ${path.relative(ROOT_DIR, vbs)}`));

  const size = (fs.statSync(OUTPUT_EXE).size / (1024 * 1024)).toFixed(1);
  console.log("");
  info(L(`done: ${path.relative(ROOT_DIR, OUTPUT_EXE)} (${size} MB)`, `listo: ${path.relative(ROOT_DIR, OUTPUT_EXE)} (${size} MB)`));
  info(L("double-click opens the interface; `delegations.exe --help` shows the options", "doble clic abre la interfaz; `delegations.exe --help` muestra las opciones"));
  info(L("to open it without a black window: double-click dist\\delegations.vbs", "para abrirla sin ventana negra: doble clic en dist\\delegations.vbs"));
  return 0;
}

try {
  process.exitCode = main();
} catch (e) {
  die(String(e?.message ?? e));
}
