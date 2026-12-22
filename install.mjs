#!/usr/bin/env node
// Global installer for OpenCode (v2.x) and Pi (v1.9+)
// Installs:
//   - Refuseless models read from its API (/v1/models), using the credential that
//     T3 Code / OpenCode already have stored (no need to paste keys)
//   - Paired executor subagents (executor, executor-deepseek, executor-qwen4, executor-kimi)
//   - "abliterated-optimizer" plugin/extension in strict mode (if the main model is an abliterated
//     Refuseless one, it blocks direct tools and delegates to its normal counterpart)
//   - `delegations.mjs`/`delegations.cmd` CLI to manage per-model rules
//     (local agent, target model or external provider) in `delegations.json`
//   - Visual interface (`delegations-ui.mjs` + `ui/`) over the same rules
//   - Path coordination tool between agents (`coordination.mjs`/`.cmd` + `COORDINATION.md`)
//   - A scheduled automatic refresh (Windows: Task Scheduler; Linux/macOS: cron)
//     so the model list stays up to date on its own
//
// Usage:
//   node install.mjs                     installs/updates in the detected OpenCode and/or Pi
//   node install.mjs --opencode          forces installation in OpenCode only
//   node install.mjs --pi                forces installation in Pi only
//   node install.mjs --all               forces installation in both
//   node install.mjs --refresh           ONLY updates the model list and exits
//   node install.mjs --enable            enables delegation hot (no restart)
//   node install.mjs --disable           disables delegation hot (no restart)
//   node install.mjs --status            shows current state (including last refresh and installed version)
//   node install.mjs --uninstall         removes plugin/extension, abliterated-optimizer.json, executor*.md and the automatic refresh
//   node install.mjs --auto              (re)schedules the automatic model refresh
//   node install.mjs --no-auto           does not schedule the automatic refresh
//   node install.mjs --api-key KEY     saves and uses the Refuseless key (auth.json + user env)
//   node install.mjs --set-key KEY     ONLY saves and verifies the key (installs nothing else)
//   node install.mjs --offline           installs without querying the API (fallback list included)
//   node install.mjs --dry-run           shows what it would do without writing files
//   node install.mjs --clean-packages   deletes the delegar-abliterated-v1/-v2 folders next to this package
//   node install.mjs --opencode-dir DIR  OpenCode config folder (implies OpenCode only)
//   node install.mjs --pi-dir DIR        Pi agent folder (implies Pi only)
//   node install.mjs --t3-home DIR       T3 Code data folder (default: $T3CODE_HOME or ~/.t3)
//   node install.mjs --no-hook-claude    does not add the PreToolUse hook to ~/.claude/settings.json
//   node install.mjs --no-mcp-t3         does not register the "delegaciones" MCP server in T3 Code
//   node install.mjs --no-env            does not persist REFUSELESS_API_KEY in the user environment
//
// If the config folder has a previous installation (v1/v2), it is replaced by v3
// keeping the user's data and leaving .bak-<timestamp> copies of what was replaced.
// The installed version is recorded in <config>/abliterated-optimizer.version.json.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  REFUSELESS_BASE_URL,
  applyOpencodeModels,
  applyPiModels,
  defaultOpencodeDir,
  defaultPiDir,
  readOpencodeConfig,
  saveOpencodeConfig,
  persistApiKey,
  readRefreshState,
  refreshModels,
  verifyApiKey,
} from "./lib/refuseless-models.mjs";
import { FALLBACK_MODELS, updateCapabilities, loadCapabilities } from "./lib/capabilities.mjs";
import { UI_DEFAULT_PORT, newUiState, saveUiState } from "./lib/delegations-core.mjs";
import { sync as sincronizarFrontendT3, activeFrontend } from "./t3/frontend-t3.mjs";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name) => {
  const idx = args.indexOf(name);
  if (idx < 0) return undefined;
  const val = args[idx + 1];
  if (!val || val.startsWith("--")) fail(`Falta el valor para ${name}`);
  return val;
};

function fail(msg) {
  console.error(`error: ${msg}`);
  process.exit(1);
}

const KNOWN_FLAGS = new Set([
  "--opencode",
  "--pi",
  "--all",
  "--enable",
  "--disable",
  "--status",
  "--uninstall",
  "--dry-run",
  "--refresh",
  "--offline",
  "--auto",
  "--no-auto",
  "--no-t3",
  "--no-mcp-t3",
  "--no-hook-claude",
  "--no-env",
  "--api-key",
  "--set-key",
  "--base-url",
  "--opencode-dir",
  "--pi-dir",
  "--t3-home",
  "--clean-packages",
  "--limpiar-paquetes",
  "--help",
  "-h",
]);

for (const a of args) {
  if (a.startsWith("-") && !KNOWN_FLAGS.has(a)) {
    fail(`opción desconocida: ${a} (usa --help para ver opciones)`);
  }
}

if (flag("--help") || flag("-h")) {
  console.log(`Uso: node install.mjs [opciones]

Opciones:
  --opencode          Instalar/gestionar solo OpenCode
  --pi                Instalar/gestionar solo Pi
  --all               Instalar/gestionar OpenCode y Pi
  --refresh           Solo actualizar la lista de modelos desde la API y salir
  --offline           No consultar la API: usar la lista de respaldo incluida (instala sin red)
  --enable            Activar delegación (efecto inmediato, sin reiniciar)
  --disable           Desactivar delegación (efecto inmediato, sin reiniciar)
  --status            Mostrar estado, emparejamientos, versión instalada y último refresco
  --uninstall         Quitar plugin/extensión, ajustes, subagentes y refresco automático
  --auto              (Re)programar el refresco automático de modelos y salir
  --no-auto           No programar el refresco automático al instalar
  --no-t3             No preparar «Delegaciones» dentro de T3 Code (frontend, hook de Claude y MCP)
  --no-mcp-t3         No registrar el servidor MCP «delegaciones» en T3 Code
  --no-hook-claude    No añadir el hook de Claude Code (planificarSiempre en hilos de Claude de T3)
  --no-env            No persistir REFUSELESS_API_KEY en el entorno del usuario
  --api-key CLAVE     Clave de Refuseless: se verifica y se guarda (auth.json / models.json + env)
  --set-key CLAVE     Solo guardar y verificar la clave (sin instalar nada más)
  --base-url URL      Endpoint de Refuseless (defecto ${REFUSELESS_BASE_URL})
  --dry-run           Simular sin modificar archivos
  --clean-packages   Borrar las carpetas delegar-abliterated-v1/-v2 junto a este paquete y salir
  --opencode-dir DIR  Ruta personalizada para OpenCode (defecto: ~/.config/opencode); implica solo OpenCode
  --pi-dir DIR        Ruta personalizada para Pi (defecto: ~/.pi/agent); implica solo Pi
  --t3-home DIR       Carpeta de datos de T3 Code (defecto: $T3CODE_HOME o ~/.t3)
`);
  process.exit(0);
}

if (flag("--enable") && flag("--disable")) {
  fail("--enable y --disable son incompatibles");
}

// ------------------------------------------------ system requirements (preflight)
// Checked BEFORE writing anything: with an old Node the package does not even start properly.
{
  const [major, minor] = String(process.versions.node).split(".").map((n) => Number(n) || 0);
  if (major < 18) {
    fail(
      `Node ${process.versions.node} no sirve: este paquete necesita Node 18 o superior ` +
        "(recomendado 22.5+). Instala una versión reciente desde https://nodejs.org",
    );
  }
  if (major < 22 || (major === 22 && minor < 5)) {
    console.log(
      `aviso: Node ${process.versions.node}. Para leer la credencial que guarda T3 Code/OpenCode ` +
        "hace falta node:sqlite (Node 22.5+). Sin eso, usa --api-key o REFUSELESS_API_KEY.",
    );
  }
}

const DRY = flag("--dry-run");
const OFFLINE = flag("--offline");
const SRC_ROOT = path.dirname(fileURLToPath(import.meta.url));
const OPENCODE_DIR_ARG = opt("--opencode-dir");
const PI_DIR_ARG = opt("--pi-dir");
const DEFAULT_OPENCODE_DIR = path.resolve(OPENCODE_DIR_ARG ?? defaultOpencodeDir());
const DEFAULT_PI_DIR = path.resolve(PI_DIR_ARG ?? defaultPiDir());

// Are the targets the default ones? Only then is anything GLOBAL to the system touched
// (the scheduled task and ~/.refuseless-models). With --opencode-dir/--pi-dir or --dry-run
// nothing global is touched: that way a test in a temporary folder does not reschedule the machine.
const STANDARD_OPENCODE_DIR = path.resolve(defaultOpencodeDir());
const STANDARD_PI_DIR = path.resolve(defaultPiDir());
const NON_STANDARD_TARGET =
  (OPENCODE_DIR_ARG !== undefined && DEFAULT_OPENCODE_DIR !== STANDARD_OPENCODE_DIR) ||
  (PI_DIR_ARG !== undefined && DEFAULT_PI_DIR !== STANDARD_PI_DIR);
const TOUCHES_GLOBAL = !DRY && !NON_STANDARD_TARGET;

// T3 Code: its data folder can be redirected with --t3-home or $T3CODE_HOME. If it is
// redirected, writing there is fine even if the OpenCode target is custom (it is a
// test folder or a portable install, never the user's "real" one).
const T3_HOME_ARG = opt("--t3-home");
const T3_HOME = path.resolve(
  T3_HOME_ARG ?? process.env.T3CODE_HOME ?? path.join(os.homedir(), ".t3"),
);
const T3_HOME_REDIRECTED = T3_HOME_ARG !== undefined || Boolean(process.env.T3CODE_HOME);
// The rest of the package (t3/frontend-t3.mjs) reads $T3CODE_HOME: it is aligned with --t3-home so
// there are no two different ideas of where T3 is within the same run.
if (T3_HOME_ARG !== undefined) process.env.T3CODE_HOME = T3_HOME;
const T3_SETTINGS = path.join(T3_HOME, "userdata", "settings.json");
// T3 is touched (user MCP) if it is the real folder and there is no --dry-run, or if it is redirected.
const TOUCHES_T3 = !DRY && !flag("--no-t3") && !flag("--no-mcp-t3") && (TOUCHES_GLOBAL || T3_HOME_REDIRECTED);

/** Warns only once about why the global scheduling is not touched. */
let noticeGlobal = false;
function noGlobalReason() {
  if (DRY) return "dry-run";
  if (NON_STANDARD_TARGET) return "destino personalizado (--opencode-dir/--pi-dir)";
  return "";
}
function skipGlobal(action) {
  if (noticeGlobal) return;
  noticeGlobal = true;
  console.log(`  (no se ${action}: ${noGlobalReason()}; afecta solo a la instalación real)`);
}

const AGENT_FILES = ["executor.md", "executor-deepseek.md", "executor-qwen4.md", "executor-kimi.md"];

const API_KEY_ARG = opt("--api-key");
const SET_KEY_ARG = opt("--set-key");
const BASE_URL = opt("--base-url") ?? REFUSELESS_BASE_URL;
const SAVE_ENV = !flag("--no-env");

// Automatic refresh: every 6 hours, with no windows or stored keys.
const REFRESH_HOURS = 6;
const TASK_NAME = "Refuseless-Models-Refresh";
const REFRESHER_DIR = path.join(os.homedir(), ".refuseless-models");
const REFRESHER_SCRIPT = path.join(REFRESHER_DIR, "refresh-models.mjs");
const REFRESHER_CMD = path.join(REFRESHER_DIR, "refresh.cmd");
const CRON_MARK = "# refuseless-models-refresh";

// Emergency list: FALLBACK_MODELS lives in lib/capabilities.mjs (shared with the capabilities
// map and the plugin mirror).
// Models that get applied: the API's if the refresh went well, otherwise the fallback.
let MODELS = FALLBACK_MODELS;

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const normLF = (text) => text.replace(/\r\n/g, "\n");

// Version of this package. Recorded in <config>/abliterated-optimizer.version.json and used
// to tell a v3 install apart from an earlier one (v1/v2), which left no trace.
const VERSION = 3;
const FINGERPRINT_NAME = "abliterated-optimizer.version.json";

function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    fail(`No se pudo parsear JSON en ${file}: ${err.message}`);
  }
}

// Files already backed up in this run (avoids duplicate .bak-* when migrating and installing).
const alreadyBackedUp = new Set();

function backupFile(file) {
  if (!fs.existsSync(file)) return;
  // A single copy per run: the migration backs up the code before replacing it and
  // the installer goes through the same files again; two .bak-* are not needed.
  const apiKey = path.resolve(file);
  if (alreadyBackedUp.has(apiKey)) return;
  let dest = `${file}.bak-${stamp}`;
  for (let i = 1; fs.existsSync(dest); i++) dest = `${file}.bak-${stamp}-${i}`;
  if (DRY) {
    console.log(`  [dry-run] backup -> ${dest}`);
    alreadyBackedUp.add(apiKey);
    return;
  }
  fs.copyFileSync(file, dest);
  alreadyBackedUp.add(apiKey);
  console.log(`  backup    ${dest}`);
}

function writeFile(file, content, { withBackup = true } = {}) {
  if (fs.existsSync(file) && normLF(fs.readFileSync(file, "utf8")) === normLF(content)) {
    console.log(`  sin cambios ${file}`);
    return;
  }
  if (withBackup) backupFile(file);
  if (DRY) {
    console.log(`  [dry-run] escribir -> ${file}`);
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
  console.log(`  escrito   ${file}`);
}

function copyAsset(relSrc, dest, opts) {
  const srcPath = path.join(SRC_ROOT, relSrc);
  if (!fs.existsSync(srcPath)) fail(`Falta archivo del paquete: ${srcPath}`);
  writeFile(dest, fs.readFileSync(srcPath, "utf8"), opts);
}

function removeFile(file, { withBackup = true } = {}) {
  if (!fs.existsSync(file)) return;
  if (withBackup) backupFile(file);
  if (DRY) {
    console.log(`  [dry-run] borrar -> ${file}`);
    return;
  }
  fs.rmSync(file);
  console.log(`  borrado   ${file}`);
}

// ---------------------------------------------- version fingerprint and previous installation

/** Tolerant JSON: null if it does not exist or cannot be parsed (does not abort the installation). */
function readJsonTolerant(file) {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

const fingerprintPath = (dir) => path.join(dir, FINGERPRINT_NAME);

/** Version fingerprint of a config folder, or null if there is none (or it is broken). */
function readFingerprint(dir) {
  const data = readJsonTolerant(fingerprintPath(dir));
  return data && typeof data === "object" ? data : null;
}

/** Records the installed version. Does not overwrite `instaladoEn` if it was already v3. */
function writeFingerprint(dir) {
  const previous = readFingerprint(dir);
  const data = {
    version: VERSION,
    instaladoEn:
      previous?.version === VERSION && typeof previous.instaladoEn === "string"
        ? previous.instaladoEn
        : new Date().toISOString(),
    paquete: SRC_ROOT,
    origin: "install",
  };
  writeFile(fingerprintPath(dir), JSON.stringify(data, null, 2) + "\n", { withBackup: false });
}

/**
 * Code files that v3 installs. When migrating from v1/v2, each one that exists is backed up
 * before being replaced. (refresh-models.mjs lives in ~/.refuseless-models
 * and is rewritten by installRefresher; it is not in the config folder.)
 */
const CODE_PATHS = [
  path.join("plugins", "abliterated-optimizer.js"),
  ...AGENT_FILES.flatMap((f) => [path.join("agent", f), path.join("agents", f)]),
  "delegations.mjs",
  "delegations.cmd",
  "delegations-ui.mjs",
  path.join("ui", "server.mjs"),
  path.join("ui", "public", "index.html"),
  path.join("ui", "public", "app.js"),
  path.join("ui", "public", "styles.css"),
  path.join("lib", "delegations-core.mjs"),
  path.join("lib", "threads.mjs"),
  path.join("lib", "context.mjs"),
  path.join("lib", "plans.mjs"),
  path.join("lib", "capabilities.mjs"),
  path.join("lib", "plan-t3.mjs"),
  path.join("lib", "t3-native.mjs"),
  path.join("mcp", "delegations-mcp.mjs"),
  path.join("hooks", "claude-plan-hook.mjs"),
  path.join("t3", "frontend-t3.mjs"),
  path.join("t3", "delegations-t3.js"),
  "coordination.mjs",
  "coordination.cmd",
  "COORDINATION.md",
  path.join("extensions", "abliterated-optimizer.ts"),
  path.join("extensions", "subagent", "agents.ts"),
  path.join("extensions", "subagent", "index.ts"),
];

/**
 * Leftovers from v1/v2 that v3 NO LONGER uses and that are deleted on migration (with backup):
 *   - abliterated-optimizer.js at the config root: v1 was installed from a zip that left
 *     the plugin loose next to the config, in addition to plugins/.
 *   - agent(s)/orchestrator.md: v1 created an "orchestrator" primary agent; v3 does not use it
 *     (strict mode lives in the plugin and in agent(s)/executor*.md). Some v1 variant
 *     may have written it as a file.
 *   - plugins/abliterated-optimizer.ts and extensions/abliterated-optimizer.js: Pi extensions
 *     copied to the wrong folder by old installers.
 * The .bak-* are NEVER touched.
 */
const OBSOLETE_PATHS = [
  "abliterated-optimizer.js",
  path.join("agent", "orchestrator.md"),
  path.join("agents", "orchestrator.md"),
  path.join("plugins", "abliterated-optimizer.ts"),
  path.join("extensions", "abliterated-optimizer.js"),
  // Legacy Spanish names (from before the migration to English): they are removed when
  // replaced by their English equivalents.
  "coordinacion.mjs",
  "coordinacion.cmd",
  "COORDINACION.md",
  path.join("skills", "gestionar-delegaciones", "SKILL.md"),
];

const exists = (p) => fs.existsSync(p);
const isDir = (p) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};
/** Folder with some file (recursive), ignoring .bak-* copies: a `ui/` that only
 *  keeps backups after uninstalling is not an installation. */
const dirHasContent = (p) => {
  try {
    if (!fs.statSync(p).isDirectory()) return false;
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      if (e.name.includes(".bak-")) continue;
      if (e.isFile()) return true;
      if (e.isDirectory() && dirHasContent(path.join(p, e.name))) return true;
    }
    return false;
  } catch {
    return false;
  }
};

/** Paths (relative) of all package files present in a config folder. */
function packageFiles(dir) {
  const relativePaths = [
    FINGERPRINT_NAME,
    path.join("plugins", "abliterated-optimizer.js"),
    "abliterated-optimizer.json",
    ...AGENT_FILES.flatMap((f) => [path.join("agent", f), path.join("agents", f)]),
    "delegations.json",
    "delegations.mjs",
    "delegations.cmd",
    "delegations-ui.mjs",
    path.join("ui", "server.mjs"),
    path.join("ui", "public", "index.html"),
    path.join("ui", "public", "app.js"),
    path.join("ui", "public", "styles.css"),
    path.join("skills", "manage-delegations", "SKILL.md"),
    path.join("lib", "delegations-core.mjs"),
    path.join("lib", "threads.mjs"),
    path.join("lib", "context.mjs"),
    path.join("lib", "plans.mjs"),
    path.join("lib", "capabilities.mjs"),
    path.join("t3", "frontend-t3.mjs"),
    path.join("t3", "delegations-t3.js"),
    "coordination.mjs",
    "coordination.cmd",
    "COORDINATION.md",
    path.join("extensions", "abliterated-optimizer.ts"),
    path.join("extensions", "subagent", "agents.ts"),
    path.join("extensions", "subagent", "index.ts"),
  ];
  const found = relativePaths.filter((rel) => exists(path.join(dir, rel)));
  if (dirHasContent(path.join(dir, "ui")) && !found.includes("ui/")) found.unshift("ui/");
  return found;
}

/**
 * Detects what is installed in a config folder.
 *
 * Heuristic (in order, the first that fits wins):
 *   v3           fingerprint abliterated-optimizer.version.json with version 3.
 *   v2           delegations.json / delegations-ui.mjs / ui/ (or, in Pi, the .ts extension)
 *                without a v3 fingerprint: these are files that v2 introduced.
 *   v1           plugin in plugins/, abliterated-optimizer.json or agent(s)/executor*.md,
 *                without v2 markers or fingerprint.
 *   desconocida  package files remain but do not fit the above (e.g. only
 *                lib/ or coordination.mjs, or a fingerprint with another version).
 *
 * @returns {{tipo:"ninguna"|"v1"|"v2"|"v3"|"desconocida", version?:number, ficheros:string[]}}
 */
function detectInstallation(dir) {
  const fingerprint = readFingerprint(dir);
  if (fingerprint && Number(fingerprint.version) === VERSION) {
    return { type: "v3", version: VERSION, ficheros: [FINGERPRINT_NAME] };
  }

  const v2Markers = [
    "delegations.json",
    "delegations-ui.mjs",
    path.join("ui", "server.mjs"),
    path.join("extensions", "abliterated-optimizer.ts"),
  ].filter((rel) => exists(path.join(dir, rel)));
  const hasUi = dirHasContent(path.join(dir, "ui"));

  const v1Markers = [
    path.join("plugins", "abliterated-optimizer.js"),
    "abliterated-optimizer.json",
    ...AGENT_FILES.flatMap((f) => [path.join("agent", f), path.join("agents", f)]),
  ].filter((rel) => exists(path.join(dir, rel)));

  const files = packageFiles(dir);

  if (v2Markers.length || hasUi) {
    return { type: "v2", ficheros: files };
  }
  if (v1Markers.length) {
    return { type: "v1", ficheros: files };
  }
  if (files.length) {
    return { type: "desconocida", version: fingerprint?.version, ficheros: files };
  }
  return { type: "ninguna", ficheros: [] };
}

/**
 * v1 added an "orchestrator" primary agent and `default_agent` inside opencode.json.
 * v3 does not use them, so they are removed on migration (writeFile leaves a .bak-* copy).
 */
function cleanOrchestratorAgent(dir) {
  let parsed;
  try {
    parsed = readOpencodeConfig(dir);
  } catch {
    return; // unreadable config: not the migration's concern
  }
  if (!parsed.exists) return;
  const cfg = parsed.datos;
  const orchestrator = cfg.agent?.orchestrator;
  const isFromV1 =
    orchestrator && orchestrator.mode === "primary" && typeof orchestrator.prompt === "string" && /Eres un orquestador/.test(orchestrator.prompt);
  let touched = false;
  if (isFromV1) {
    delete cfg.agent.orchestrator;
    if (cfg.agent && !Object.keys(cfg.agent).length) delete cfg.agent;
    touched = true;
    console.log("  obsoleto  agent.orchestrator de v1 retirado de opencode.json");
  }
  if (cfg.default_agent === "orchestrator") {
    delete cfg.default_agent;
    touched = true;
    console.log('  obsoleto  default_agent "orchestrator" de v1 retirado de opencode.json');
  }
  if (touched) saveOpencodeConfig(dir, cfg, { dryRun: DRY, log: (m) => console.log(`  ${m}`), backup: backupFile });
}

/**
 * Plugin settings: if missing, the template is copied; if present it is kept and only the
 * missing new keys are added (what the user has is never overwritten).
 *
 * The list of keys to merge IS the template (`Object.keys(plantilla)`): there is no
 * hand-written list that could fall short. When a key is added to
 * `opencode/abliterated-optimizer.json` or `pi/abliterated-optimizer.json` it is merged on its own into
 * existing installations (guarded by `tests/migration-smoke.mjs`, block D2).
 */
function ensureSettings(destination, templateRel) {
  const templatePath = path.join(SRC_ROOT, templateRel);
  if (!exists(destination)) {
    copyAsset(templateRel, destination, { withBackup: false });
    return;
  }
  const template = readJsonTolerant(templatePath) ?? {};
  const current = readJsonTolerant(destination);
  if (!current || typeof current !== "object") {
    console.log(`  aviso: ${destination} no es JSON válido; se deja intacto (revísalo a mano)`);
    return;
  }
  const missing = Object.keys(template).filter((k) => !(k in current));
  if (!missing.length) {
    console.log(`  sin cambios ${destination}`);
    return;
  }
  backupFile(destination);
  for (const k of missing) current[k] = template[k];
  if (DRY) {
    console.log(`  [dry-run] fusionar ${missing.join(", ")} -> ${destination}`);
    return;
  }
  fs.writeFileSync(destination, JSON.stringify(current, null, 2) + "\n", "utf8");
  console.log(`  fusionado ${destination} (+${missing.join(", ")})`);
}

/**
 * Replaces a previous installation with v3: reports, backs up each
 * code file that is going to be replaced, deletes obsolete leftovers and keeps the user's
 * data (delegations.json, destinations.json, session-context.json, plans/, settings).
 */
function migrateInstallation(label, dir, { esOpencode: isOpencode = false } = {}) {
  const detected = detectInstallation(dir);
  if (detected.type === "ninguna") return detected;
  if (detected.type === "v3") {
    console.log(`  instalación v3 detectada (huella ${FINGERPRINT_NAME}); se actualiza sin tocar datos`);
    return detected;
  }

  const version = detected.version ? `v${detected.version}` : "";
  console.log(
    `\nInstalación anterior detectada: ${detected.type}${version ? ` (huella v${detected.version})` : ""} ` +
      `(${detected.ficheros.length} ficheros). Se va a sustituir por v${VERSION}.`,
  );
  for (const rel of detected.ficheros) console.log(`  - ${rel.replace(/\\/g, "/")}`);

  // 1) Backup of all the code that is going to be replaced.
  let copied = 0;
  for (const rel of CODE_PATHS) {
    const fileName = path.join(dir, rel);
    if (exists(fileName) && !isDir(fileName)) {
      backupFile(fileName);
      copied++;
    }
  }
  if (!copied) console.log("  (no hay ficheros de código que copiar)");

  // 2) Obsolete leftovers that v3 no longer uses.
  let leftovers = 0;
  for (const rel of OBSOLETE_PATHS) {
    const fileName = path.join(dir, rel);
    if (exists(fileName)) {
      console.log(`  obsoleto  ${rel.replace(/\\/g, "/")}`);
      removeFile(fileName);
      leftovers++;
    }
  }
  if (!leftovers) console.log("  sin restos obsoletos de v1/v2 que borrar");

  // 3) Leftovers inside opencode.json (orchestrator agent and default_agent from v1).
  if (isOpencode) cleanOrchestratorAgent(dir);

  // 4) User data: kept (delegations.json, destinations.json, plans/...).
  for (const userItem of ["delegations.json", "destinations.json", "session-context.json"]) {
    if (exists(path.join(dir, userItem))) console.log(`  se conserva ${userItem}`);
  }
  if (isDir(path.join(dir, "plans"))) console.log("  se conserva plans/");

  console.log(`  (${label}: datos del usuario intactos; copias .bak-<timestamp> de lo reemplazado)`);
  return detected;
}

/**
 * Decides the installation targets.
 *
 * Rules (the explicit one always wins):
 *   1. --all / --opencode / --pi.
 *   2. --opencode-dir implies OpenCode ONLY; --pi-dir implies Pi ONLY. If both are given, both.
 *      (Previously, --opencode-dir on a nonexistent folder with Pi installed ended up installing
 *      into Pi and touching its real configuration.)
 *   3. Autodetection: OpenCode if its folder exists; Pi if its own exists. If NEITHER exists,
 *      OpenCode only (a clean PC need not have Pi, and creating ~/.pi/agent without permission
 *      is an unpleasant surprise). Pi is installed with --pi or --all.
 */
function resolveTargets() {
  if (flag("--all")) return { opencode: true, pi: true };
  if (flag("--opencode") || flag("--pi")) {
    return { opencode: flag("--opencode"), pi: flag("--pi") };
  }
  if (OPENCODE_DIR_ARG !== undefined || PI_DIR_ARG !== undefined) {
    return { opencode: OPENCODE_DIR_ARG !== undefined, pi: PI_DIR_ARG !== undefined };
  }
  const hasOC = fs.existsSync(DEFAULT_OPENCODE_DIR);
  const hasPi = fs.existsSync(DEFAULT_PI_DIR);
  if (!hasOC && !hasPi) {
    console.log(
      "No hay OpenCode ni Pi en las rutas por defecto: se instala solo OpenCode (para Pi: --pi).",
    );
    return { opencode: true, pi: false };
  }
  return { opencode: hasOC, pi: hasPi };
}

function printStatus(label, dir, pluginFile) {
  const cfgPath = path.join(dir, "abliterated-optimizer.json");
  const installed = fs.existsSync(cfgPath) || fs.existsSync(pluginFile);
  const detected = detectInstallation(dir);
  console.log(`[${label}] ${dir}`);
  console.log(`  instalado: ${installed ? "sí" : "no"}`);
  console.log(
    `  versión instalada: ${
      detected.type === "v3"
        ? VERSION
        : detected.type === "ninguna"
          ? "ninguna (no hay huella)"
          : `anterior/desconocida (${detected.type}${detected.version ? ` v${detected.version}` : ""})`
    }`,
  );
  if (detected.type !== "v3" && detected.type !== "ninguna") {
    console.log(`  instalación previa: ${detected.type} (${detected.ficheros.length} ficheros)`);
  }
  if (!installed) return;
  const cfg = readJson(cfgPath, {});
  console.log(`  activo:    ${cfg.enabled === false ? "NO (desactivado)" : "SÍ"}`);
  console.log(`  marca:     "${cfg.marca ?? "abliterated"}"`);
  console.log(`  defecto:   ${cfg.subagenteDefecto ?? "executor"}`);
  if (Array.isArray(cfg.respetarAgentes) && cfg.respetarAgentes.length) {
    console.log(`  respeta:   ${cfg.respetarAgentes.join(", ")}`);
  }
  if (cfg.pares && typeof cfg.pares === "object") {
    for (const [m, a] of Object.entries(cfg.pares)) {
      console.log(`  par:       ${m} -> ${a}`);
    }
  }
  // delegations.json rules (OpenCode only). Read separately so --status does not break
  // if the user is editing the file.
  const rulesPath = path.join(dir, "delegations.json");
  if (fs.existsSync(rulesPath)) {
    try {
      const doc = JSON.parse(fs.readFileSync(rulesPath, "utf8").replace(/^\uFEFF/, ""));
      const list = Array.isArray(doc?.rules) ? doc.rules : [];
      const active = list.filter((r) => r?.enabled !== false).length;
      console.log(`  reglas:    ${list.length} en delegations.json (${active} activas)`);
    } catch {
      console.log("  reglas:    delegations.json no se puede leer (revisa el JSON)");
    }
  }
}

function toggleEnabled(label, dir, enabled) {
  const cfgPath = path.join(dir, "abliterated-optimizer.json");
  if (!fs.existsSync(cfgPath)) {
    console.log(`[${label}] no instalado en ${dir} (se omite)`);
    return;
  }
  const cfg = readJson(cfgPath, {});
  cfg.enabled = enabled;
  console.log(`[${label}] ${enabled ? "Activando" : "Desactivando"} en ${cfgPath}`);
  writeFile(cfgPath, JSON.stringify(cfg, null, 2) + "\n", { withBackup: false });
}

function installOpenCode(dir) {
  console.log(`\n=== OpenCode (${dir}) ===`);
  // opencode.json or opencode.jsonc: applyOpencodeModels reads and rewrites the same file
  // (JSONC: strips comments and trailing commas to parse; the originals stay in .bak-*).
  // If there is neither, opencode.json is created.

  // If there is a previous installation (v1/v2), it is reported, what gets
  // replaced is backed up and obsolete leftovers are deleted before anything is written.
  migrateInstallation("OpenCode", dir, { esOpencode: true });

  // The provider (npm/name/options/models) is written by the refresh; here it is only ensured.
  try {
    applyOpencodeModels(dir, MODELS, { dryRun: DRY, log: (m) => console.log(`  ${m}`), backup: backupFile });
  } catch (err) {
    fail(`No se pudo preparar provider.refuseless en la config de ${dir}: ${err.message}`);
  }

  // OpenCode supports `agent/` and `agents/`. It writes into those that already exist (if both
  // exist, in both, so neither is left with an old version); if there is none, it creates
  // `agents/`, which is the form v3 uses. A folder the user does not have is never invented.
  const agentSubdirs = ["agent", "agents"].filter((sub) => fs.existsSync(path.join(dir, sub)));
  if (!agentSubdirs.length) agentSubdirs.push("agents");
  for (const file of AGENT_FILES) {
    for (const sub of agentSubdirs) {
      copyAsset(path.join("opencode", "agents", file), path.join(dir, sub, file));
    }
  }
  copyAsset(
    path.join("opencode", "plugins", "abliterated-optimizer.js"),
    path.join(dir, "plugins", "abliterated-optimizer.js"),
  );
  // Plugin settings: template only if there is none; if there is, it is kept and new keys are added.
  ensureSettings(path.join(dir, "abliterated-optimizer.json"), path.join("opencode", "abliterated-optimizer.json"));

  // Path coordination tool between agents (independent of OpenCode/Pi).
  copyAsset("coordination.mjs", path.join(dir, "coordination.mjs"), { withBackup: false });
  copyAsset("coordination.cmd", path.join(dir, "coordination.cmd"), { withBackup: false });
  copyAsset("COORDINATION.md", path.join(dir, "COORDINATION.md"), { withBackup: false });

  // Delegation rules CLI (delegations.json): the executable is always updated,
  // but the user's rules file is NEVER overwritten.
  copyAsset("delegations.mjs", path.join(dir, "delegations.mjs"), { withBackup: false });
  copyAsset("delegations.cmd", path.join(dir, "delegations.cmd"), { withBackup: false });
  // Shared core: needed by the CLI and the visual interface.
  copyAsset(path.join("lib", "delegations-core.mjs"), path.join(dir, "lib", "delegations-core.mjs"), {
    withBackup: false,
  });
  // Modules imported by ui/server.mjs (which in turn use the core). Without them, a
  // clean installation starts up but /api/estado and /api/conversaciones respond 500.
  copyAsset(path.join("lib", "threads.mjs"), path.join(dir, "lib", "threads.mjs"), { withBackup: false });
  copyAsset(path.join("lib", "context.mjs"), path.join(dir, "lib", "context.mjs"), { withBackup: false });
  // Plans as .md files (one task = one .md): used by the plugin and the UI.
  copyAsset(path.join("lib", "plans.mjs"), path.join(dir, "lib", "plans.mjs"), { withBackup: false });
  // Model capabilities: the plugin mirror uses them offline-first on first start.
  copyAsset(path.join("lib", "capabilities.mjs"), path.join(dir, "lib", "capabilities.mjs"), { withBackup: false });
  // T3 plans for any provider (outside OpenCode): the watcher that runs in the
  // interface server, the "delegaciones" MCP server (registered in T3 as a user
  // MCP) and the Claude Code "Planificar antes de ejecutar" hook.
  copyAsset(path.join("lib", "plan-t3.mjs"), path.join(dir, "lib", "plan-t3.mjs"), { withBackup: false });
  // T3 update detection for the native panel (notice and rebuild with confirmation).
  copyAsset(path.join("lib", "t3-native.mjs"), path.join(dir, "lib", "t3-native.mjs"), { withBackup: false });
  copyAsset(path.join("mcp", "delegations-mcp.mjs"), path.join(dir, "mcp", "delegations-mcp.mjs"), { withBackup: false });
  copyAsset(path.join("hooks", "claude-plan-hook.mjs"), path.join(dir, "hooks", "claude-plan-hook.mjs"), { withBackup: false });
  // Visual interface (server + static files). Generated files and dist/ are not copied.
  copyAsset("delegations-ui.mjs", path.join(dir, "delegations-ui.mjs"), { withBackup: false });
  copyAsset(path.join("ui", "server.mjs"), path.join(dir, "ui", "server.mjs"), { withBackup: false });
  for (const fileName of ["index.html", "app.js", "styles.css"]) {
    copyAsset(path.join("ui", "public", fileName), path.join(dir, "ui", "public", fileName), { withBackup: false });
  }
  // (The start+stop lifecycle with T3 lives inside the plugin, the delegations-ui.mjs
  // launcher and ui/server.mjs: copying them already leaves it configured. The
  // `apagarConT3` setting is merged on its own into abliterated-optimizer.json via ensureSettings.)
  // "manage-delegations" skill: T3 Code / OpenCode load the skills in <dir>/skills/ and the
  // model discovers them by their description. It documents the plugin's tools for managing
  // delegation from the chat (abrir_ui + preview_open -> T3's Browser panel).
  copyAsset(
    path.join("opencode", "skills", "manage-delegations", "SKILL.md"),
    path.join(dir, "skills", "manage-delegations", "SKILL.md"),
  );
  // T3 Code integration: synchronizer for T3's own frontend and the script that puts
  // "Delegaciones" in its right panel (used by the plugin on startup; see t3/frontend-t3.mjs).
  copyAsset(path.join("t3", "frontend-t3.mjs"), path.join(dir, "t3", "frontend-t3.mjs"), { withBackup: false });
  copyAsset(path.join("t3", "delegations-t3.js"), path.join(dir, "t3", "delegations-t3.js"), { withBackup: false });
  // UI state (persistent port + token): created at install time so the URL
  // is stable from the start (the server and the plugin's autostart reuse it).
  // If it already exists, it is NOT touched: the URL the user already has wins.
  const uiState = path.join(dir, "delegations-ui.json");
  if (!DRY && !fs.existsSync(uiState)) {
    const g = saveUiState(dir, newUiState(UI_DEFAULT_PORT));
    console.log(
      g.ok
        ? `  creado    ${uiState} (puerto ${UI_DEFAULT_PORT} y token persistentes de la UI)`
        : `  aviso: no pude crear ${uiState} (${g.error}); se creará en el primer arranque`,
    );
  }
  const rulesDest = path.join(dir, "delegations.json");
  if (fs.existsSync(rulesDest)) {
    console.log(`  se respeta  ${rulesDest} (reglas del usuario)`);
  } else {
    copyAsset(path.join("opencode", "delegations.json"), rulesDest, { withBackup: false });
  }

  // Version fingerprint: records that a v3 installation is here.
  writeFingerprint(dir);
}

function installPi(dir) {
  console.log(`\n=== Pi (${dir}) ===`);
  migrateInstallation("Pi", dir);
  try {
    applyPiModels(dir, MODELS, { dryRun: DRY, log: (m) => console.log(`  ${m}`) });
  } catch (err) {
    fail(`No se pudo preparar providers.refuseless en ${path.join(dir, "models.json")}: ${err.message}`);
  }

  for (const file of AGENT_FILES) {
    copyAsset(path.join("pi", "agents", file), path.join(dir, "agents", file));
  }
  copyAsset(
    path.join("pi", "extensions", "abliterated-optimizer.ts"),
    path.join(dir, "extensions", "abliterated-optimizer.ts"),
  );
  copyAsset(
    path.join("pi", "extensions", "subagent", "agents.ts"),
    path.join(dir, "extensions", "subagent", "agents.ts"),
  );
  copyAsset(
    path.join("pi", "extensions", "subagent", "index.ts"),
    path.join(dir, "extensions", "subagent", "index.ts"),
  );
  ensureSettings(path.join(dir, "abliterated-optimizer.json"), path.join("pi", "abliterated-optimizer.json"));
  // Capabilities map (same shared module as in OpenCode).
  copyAsset(path.join("lib", "capabilities.mjs"), path.join(dir, "lib", "capabilities.mjs"), { withBackup: false });

  // Path coordination tool between agents (for consistency: it does not depend on Pi).
  copyAsset("coordination.mjs", path.join(dir, "coordination.mjs"), { withBackup: false });
  copyAsset("coordination.cmd", path.join(dir, "coordination.cmd"), { withBackup: false });
  copyAsset("COORDINATION.md", path.join(dir, "COORDINATION.md"), { withBackup: false });

  writeFingerprint(dir);
}

/**
 * Prepares <dir>/t3-frontend: the T3 Code interface with "Delegaciones" built in. Only with
 * the default folder (it touches the user's T3 install, though only to read it).
 */
async function prepareT3Frontend(dir) {
  console.log("\n=== Integración en T3 Code ===");
  if (DRY) {
    console.log(`  [dry-run] se prepararía ${path.join(dir, "t3-frontend")}`);
    return;
  }
  const r = await sincronizarFrontendT3({ dir });
  if (!r.ok) {
    console.log(`  omitido: ${r.motivo}`);
    if (r.espera) {
      console.log("  T3 Code no está instalado: no se reintenta cada 5 min; se detectará cuando exista.");
    }
    return;
  }
  console.log(
    r.cambios
      ? `  preparado ${r.destination} (${r.escritos} ficheros escritos, ${r.borrados} borrados)`
      : `  sin cambios ${r.destination}`,
  );
  if (r.active === true) {
    console.log("  T3 ya usa esta carpeta: recarga sola.");
  } else {
    console.log("  Para activarlo (una sola vez): en T3 Code, View -> Use Custom Frontend…");
    console.log(`  y elige ${r.destination}`);
    console.log("  Se deshace con View -> Restore Bundled Frontend.");
  }
}

// ------------------------------------------------------------------ Claude Code hook

const CLAUDE_SETTINGS = path.join(os.homedir(), ".claude", "settings.json");
// Only the work tools go through the hook: the read ones do not launch any process.
const HOOK_CLAUDE_MATCHER =
  "Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell|Agent|Task|mcp__t3-code__delegate_task|mcp__t3-code__t3_thread_launch|mcp__t3-code__create_threads";

function claudeHookCommand(dir) {
  // ABSOLUTE Node (process.execPath), not a bare "node": with nvm/fnm/portable Node the PATH
  // that Claude Code sees may not have the node that installed this. It is the same criterion
  // used by refresh.cmd. The quotes cover paths with spaces.
  return `"${process.execPath}" "${path.join(dir, "hooks", "claude-plan-hook.mjs")}"`;
}

/** Is it the hooks entry that this installer puts? (recognized by the script). */
function isOurHook(entry) {
  return (entry?.hooks ?? []).some((h) => String(h?.command ?? "").includes("claude-plan-hook.mjs"));
}

/**
 * "Planificar antes de ejecutar" in T3's Claude threads: adds (or updates) a PreToolUse
 * hook in ~/.claude/settings.json. Outside T3 or with the setting off the hook does
 * nothing. Keeps the rest of the file and leaves a .bak-* copy. `--no-hook-claude` skips it.
 */
function installClaudeHook(dir) {
  console.log("\n=== Hook de Claude Code (planificar antes de ejecutar en hilos de Claude) ===");
  let doc = {};
  if (fs.existsSync(CLAUDE_SETTINGS)) {
    try {
      doc = JSON.parse(fs.readFileSync(CLAUDE_SETTINGS, "utf8").replace(/^\uFEFF/, ""));
    } catch (e) {
      console.log(`  omitido: ${CLAUDE_SETTINGS} no es JSON válido (${e.message}); no se toca`);
      return;
    }
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      console.log(`  omitido: ${CLAUDE_SETTINGS} no es un objeto; no se toca`);
      return;
    }
  }
  const hooks = doc.hooks && typeof doc.hooks === "object" ? { ...doc.hooks } : {};
  const previousEntries = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse.filter((e) => !isOurHook(e)) : [];
  hooks.PreToolUse = [
    ...previousEntries,
    { matcher: HOOK_CLAUDE_MATCHER, hooks: [{ type: "command", command: claudeHookCommand(dir), timeout: 15 }] },
  ];
  writeFile(CLAUDE_SETTINGS, JSON.stringify({ ...doc, hooks }, null, 2) + "\n");
}

/** Removes this installer's hook from ~/.claude/settings.json (the rest is kept). */
function removeClaudeHook(dir) {
  if (!fs.existsSync(CLAUDE_SETTINGS) || path.resolve(dir) !== STANDARD_OPENCODE_DIR) return;
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(CLAUDE_SETTINGS, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return;
  }
  const list = doc?.hooks?.PreToolUse;
  if (!Array.isArray(list) || !list.some(isOurHook)) return;
  const hooks = { ...doc.hooks, PreToolUse: list.filter((e) => !isOurHook(e)) };
  if (!hooks.PreToolUse.length) delete hooks.PreToolUse;
  writeFile(CLAUDE_SETTINGS, JSON.stringify({ ...doc, hooks }, null, 2) + "\n");
}

// ------------------------------------------------------ "delegaciones" MCP in T3 Code
//
// T3 Code stores user MCP servers in <T3CODE_HOME>/userdata/settings.json
// (default ~/.t3). The "delegaciones" server gives the task plan to ANY thread of
// T3, not just OpenCode ones, so it is registered here: before, only the command was printed
// and it had to be copied by hand. A .bak-* copy is made and the other mcpServers are NOT touched.

/** MCP entry that T3 expects (stdio transport, absolute node). */
function t3McpEntry(dir) {
  return {
    enabled: true,
    transport: {
      type: "stdio",
      command: process.execPath,
      args: [path.join(dir, "mcp", "delegations-mcp.mjs")],
      env: [],
    },
  };
}

/** Is there a T3 to touch? (settings.json, data folder or a redirected T3CODE_HOME). */
function t3Available() {
  return fs.existsSync(T3_SETTINGS) || fs.existsSync(T3_HOME) || T3_HOME_REDIRECTED;
}

/** Manual registration instructions (when there is no T3 or the file is broken). */
function printManualMcp(dir, reason) {
  if (reason) console.log(`  ${reason}`);
  console.log("  Regístralo una vez en T3 (Settings -> MCP servers, o pídeselo a un agente con t3_mcp_server_update):");
  console.log(`    nombre: delegaciones   comando: "${process.execPath}"`);
  console.log(`    args:   ${path.join(dir, "mcp", "delegations-mcp.mjs")}`);
}

/**
 * Registers (or updates) the "delegaciones" MCP server in T3 Code's settings.
 * Keeps the rest of the file and of the servers; if it was already identical, it does not rewrite it.
 * @returns {boolean} true if it ended up registered
 */
function registerT3Mcp(dir) {
  console.log("\n=== MCP «delegaciones» para todos los hilos de T3 ===");
  if (DRY) {
    console.log(`  [dry-run] registraría «delegaciones» en ${T3_SETTINGS}`);
    return false;
  }
  if (!t3Available()) {
    console.log("  T3 Code no está instalado: se omite (el registro se puede repetir luego).");
    printManualMcp(dir, null);
    return false;
  }
  let doc = {};
  if (fs.existsSync(T3_SETTINGS)) {
    try {
      doc = JSON.parse(fs.readFileSync(T3_SETTINGS, "utf8").replace(/^\uFEFF/, ""));
    } catch (e) {
      printManualMcp(dir, `omitido: ${T3_SETTINGS} no es JSON válido (${e.message}); no se toca`);
      return false;
    }
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      printManualMcp(dir, `omitido: ${T3_SETTINGS} no es un objeto; no se toca`);
      return false;
    }
  }
  const servers =
    doc.mcpServers && typeof doc.mcpServers === "object" && !Array.isArray(doc.mcpServers)
      ? { ...doc.mcpServers }
      : {};
  const previousServer = servers.delegaciones;
  const base = previousServer && typeof previousServer === "object" && !Array.isArray(previousServer) ? previousServer : {};
  const updated = t3McpEntry(dir);
  const previousTransport =
    base.transport && typeof base.transport === "object" && !Array.isArray(base.transport) ? base.transport : {};
  servers.delegaciones = {
    ...base,
    enabled: base.enabled !== false,
    transport: {
      ...previousTransport,
      ...updated.transport,
      // The user's environment (if any) is kept; ours does not need any.
      env: Array.isArray(previousTransport.env) ? previousTransport.env : updated.transport.env,
    },
  };
  const before = JSON.stringify(previousServer ?? null);
  const after = { ...doc, mcpServers: servers };
  writeFile(T3_SETTINGS, JSON.stringify(after, null, 2) + "\n");
  if (before === JSON.stringify(servers.delegaciones)) {
    console.log("  el servidor «delegaciones» ya estaba al día");
  } else {
    console.log(`  registrado «delegaciones» en ${T3_SETTINGS} (reinicia T3 para que lo cargue)`);
  }
  return true;
}

/** Removes the "delegaciones" MCP server from T3 if it points to this installation. */
function removeT3Mcp(dir) {
  if (!fs.existsSync(T3_SETTINGS)) return;
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(T3_SETTINGS, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return;
  }
  const servers = doc?.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return;
  const entry = servers.delegaciones;
  const args = Array.isArray(entry?.transport?.args) ? entry.transport.args : [];
  const ours = args.some((a) => String(a).replace(/\\/g, "/").endsWith("/mcp/delegations-mcp.mjs"));
  if (!ours) return;
  const rest = { ...servers };
  delete rest.delegaciones;
  const updated = { ...doc, mcpServers: rest };
  writeFile(T3_SETTINGS, JSON.stringify(updated, null, 2) + "\n");
}

// ------------------------------------------------------------------ Refuseless key
//
// With `--api-key`/`--set-key` the key does NOT stay in an argument of this run:
//   1. it is verified against the API (if there is network),
//   2. it is saved where the runtime and the refresh read it: OpenCode's `auth.json` and
//      Pi's `models.json` `providers.refuseless.apiKey` (see lib/refuseless-models.mjs),
//   3. it is persisted in the user environment (setx on Windows; export in the profile on Unix)
//      so that `{env:REFUSELESS_API_KEY}` in opencode.json also resolves after a restart.
// That way there is no need to run `setx` by hand on a freshly prepared PC.

/** Is the key acceptable at a glance? (avoids pasting line breaks or spaces) */
function sanitizeKey(apiKey) {
  return String(apiKey ?? "").trim();
}

/** Saves REFUSELESS_API_KEY for the user. Only with standard targets and without --dry-run. */
function persistEnv(apiKey) {
  if (!SAVE_ENV) {
    console.log("  (--no-env: no se persiste REFUSELESS_API_KEY en el entorno del usuario)");
    return false;
  }
  if (DRY || NON_STANDARD_TARGET) {
    console.log(
      `  (no se guarda REFUSELESS_API_KEY en el entorno: ${DRY ? "dry-run" : "destination personalizado"})`,
    );
    return false;
  }
  process.env.REFUSELESS_API_KEY = apiKey;
  if (process.platform === "win32") {
    const r = spawnSync("setx", ["REFUSELESS_API_KEY", apiKey], { encoding: "utf8", windowsHide: true });
    if (r.status === 0) {
      console.log("  variable REFUSELESS_API_KEY guardada para el usuario (setx)");
      console.log("  (los procesos abiertos no la ven: reinicia OpenCode/T3 Code)");
      return true;
    }
    console.log(`  aviso: setx falló (${(r.stderr || r.stdout || "").trim() || r.status}); exporta la clave a mano`);
    return false;
  }
  // Unix: it is left in the shell profile that already exists (no files are invented).
  const profiles = [".bashrc", ".zshrc", ".profile"].map((f) => path.join(os.homedir(), f));
  const destination = profiles.find((f) => exists(f));
  if (!destination) {
    console.log("  aviso: no encuentro ~/.bashrc, ~/.zshrc ni ~/.profile; exporta REFUSELESS_API_KEY a mano");
    return false;
  }
  const current = fs.readFileSync(destination, "utf8");
  if (/^\s*export\s+REFUSELESS_API_KEY=/m.test(current)) {
    console.log(`  ya hay REFUSELESS_API_KEY en ${destination} (no se toca)`);
    return false;
  }
  const line = `export REFUSELESS_API_KEY='${apiKey.replace(/'/g, `'\\''`)}'  # t3-orchestrator-optimizer`;
  writeFile(destino, `${current}${current.endsWith("\n") || !current ? "" : "\n"}\n${line}\n`, {
    withBackup: false,
  });
  return true;
}

/**
 * Verifies and persists the Refuseless key. Aborts if the API rejects it (401/403): saving
 * a bad key only hides the problem. Without network it warns and continues (the user is installing).
 * @returns {Promise<boolean>} whether it was saved
 */
async function saveKey(rawKey) {
  const apiKey = sanitizeKey(rawKey);
  console.log("\n=== Clave de Refuseless ===");
  if (!apiKey) {
    console.log("  aviso: la clave está vacía; no se guarda nada");
    return false;
  }
  if (OFFLINE) {
    console.log("  (--offline: no se verifica contra la API)");
  } else {
    const v = await verifyApiKey({ apiKey: apiKey, baseUrl: BASE_URL });
    if (v.ok) {
      console.log(`  clave verificada: la API devuelve ${v.models} models`);
    } else if (v.rechazada) {
      fail(`Refuseless rechazó la clave: ${v.error}`);
    } else {
      console.log(`  aviso: no se pudo verificar (${v.error}); se guarda igualmente`);
    }
  }
  const r = persistApiKey({
    key: apiKey,
    opencodeDir: DEFAULT_OPENCODE_DIR,
    piDir: DEFAULT_PI_DIR,
    targets,
    dryRun: DRY,
    log: (m) => console.log(`  ${m}`),
  });
  if (!r.ok) {
    console.log(`  aviso: no se pudo guardar la clave (${r.error})`);
    return false;
  }
  for (const f of r.archivos) console.log(`  clave guardada en ${f}`);
  persistEnv(apiKey);
  console.log("  (no se guarda en opencode.json: sigue usando {env:REFUSELESS_API_KEY})");
  return true;
}

/** Deletes <dir>/t3-frontend unless T3 is using it as its frontend. */
function removeT3Frontend(dir) {
  const folder = path.join(dir, "t3-frontend");
  if (!fs.existsSync(folder)) return;
  if (activeFrontend(folder) === true) {
    console.log(`  se conserva ${folder}: T3 Code lo usa como frontend.`);
    console.log("  Primero en T3: View -> Restore Bundled Frontend; luego puedes borrar la carpeta.");
    return;
  }
  if (DRY) {
    console.log(`  [dry-run] borrar -> ${folder}`);
    return;
  }
  fs.rmSync(folder, { recursive: true, force: true });
  console.log(`  borrado   ${folder}`);
}

function uninstallOpenCode(dir) {
  console.log(`\n=== Desinstalar OpenCode (${dir}) ===`);
  removeFile(path.join(dir, "plugins", "abliterated-optimizer.js"));
  removeFile(path.join(dir, "abliterated-optimizer.json"), { withBackup: false });
  // Path coordination tool.
  removeFile(path.join(dir, "coordination.mjs"));
  removeFile(path.join(dir, "coordination.cmd"));
  removeFile(path.join(dir, "COORDINATION.md"));
  // Rules CLI and its data file (a .bak-* copy is left in case the user wants them).
  removeFile(path.join(dir, "delegations.mjs"));
  removeFile(path.join(dir, "delegations.cmd"));
  removeFile(path.join(dir, "delegations.json"));
  // Shared core, server modules and visual interface.
  removeFile(path.join(dir, "lib", "delegations-core.mjs"));
  removeFile(path.join(dir, "lib", "threads.mjs"));
  removeFile(path.join(dir, "lib", "context.mjs"));
  removeFile(path.join(dir, "lib", "plans.mjs"));
  removeFile(path.join(dir, "lib", "capabilities.mjs"));
  removeFile(path.join(dir, "lib", "plan-t3.mjs"));
  removeFile(path.join(dir, "lib", "t3-native.mjs"));
  removeFile(path.join(dir, "mcp", "delegations-mcp.mjs"));
  removeFile(path.join(dir, "hooks", "claude-plan-hook.mjs"));
  removeClaudeHook(dir);
  removeFile(path.join(dir, "delegations-ui.mjs"));
  removeFile(path.join(dir, "ui", "server.mjs"));
  // Runtime state of the lifecycle with T3 (pid of the server that owns the UI).
  removeFile(path.join(dir, "delegations-ui-parent.json"), { withBackup: false });
  for (const fileName of ["index.html", "app.js", "styles.css"]) {
    removeFile(path.join(dir, "ui", "public", fileName));
  }
  // Management skill from the chat (manage-delegations).
  removeFile(path.join(dir, "skills", "manage-delegations", "SKILL.md"));
  // T3 Code integration. The t3-frontend folder is a regenerable copy of T3's
  // interface: it is deleted unless T3 is using it (it would be left without an interface on startup).
  removeFile(path.join(dir, "t3", "frontend-t3.mjs"), { withBackup: false });
  removeFile(path.join(dir, "t3", "delegations-t3.js"), { withBackup: false });
  removeT3Frontend(dir);
  for (const sub of ["agent", "agents"]) {
    for (const file of AGENT_FILES) {
      removeFile(path.join(dir, sub, file));
    }
  }
  removeFile(fingerprintPath(dir), { withBackup: false });
}

function uninstallPi(dir) {
  console.log(`\n=== Desinstalar Pi (${dir}) ===`);
  removeFile(path.join(dir, "extensions", "abliterated-optimizer.ts"));
  removeFile(path.join(dir, "extensions", "subagent", "agents.ts"));
  removeFile(path.join(dir, "extensions", "subagent", "index.ts"));
  removeFile(path.join(dir, "abliterated-optimizer.json"), { withBackup: false });
  removeFile(path.join(dir, "lib", "capabilities.mjs"));
  removeFile(path.join(dir, "coordination.mjs"));
  removeFile(path.join(dir, "coordination.cmd"));
  removeFile(path.join(dir, "COORDINATION.md"));
  for (const file of AGENT_FILES) {
    removeFile(path.join(dir, "agents", file));
  }
  removeFile(fingerprintPath(dir), { withBackup: false });
}

// --------------------------------------------------- automatic model refresh

function installRefresher() {
  // Copies the CLI and its lib to a stable folder, so the scheduled task does not depend
  // on this package staying where it is.
  copyAsset("refresh-models.mjs", REFRESHER_SCRIPT, { withBackup: false });
  copyAsset(
    path.join("lib", "refuseless-models.mjs"),
    path.join(REFRESHER_DIR, "lib", "refuseless-models.mjs"),
    { withBackup: false },
  );
  copyAsset(
    path.join("lib", "capabilities.mjs"),
    path.join(REFRESHER_DIR, "lib", "capabilities.mjs"),
    { withBackup: false },
  );

  if (process.platform === "win32") {
    // Uses the `node` from PATH if it exists (so it survives nvm/fnm changes) and, if not,
    // the absolute path it was installed with (portable Node, nvm without global shims...).
    const cmd = [
      "@echo off",
      "setlocal",
      'set "ABLITERATED_OPTIMIZER_NODE=node"',
      `where node >nul 2>nul || set "ABLITERATED_OPTIMIZER_NODE=${process.execPath}"`,
      '"%ABLITERATED_OPTIMIZER_NODE%" "' + REFRESHER_SCRIPT + '" --quiet',
      "",
    ].join("\r\n");
    writeFile(REFRESHER_CMD, cmd, { withBackup: false });
  }
}

/**
 * Runs a PowerShell script and returns {ok, salida}.
 * Used for the ScheduledTasks cmdlets, which allow S4U and battery settings (schtasks does not).
 */
function powershell(script) {
  const r = spawnSync(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { encoding: "utf8", windowsHide: true },
  );
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
  return { ok: r.status === 0, salida: output, status: r.status };
}

/** PowerShell single quotes (escaping ' as ''). */
function psQuote(text) {
  return `'${String(text).replace(/'/g, "''")}'`;
}

/**
 * Schedules the task with PowerShell (ScheduledTasks cmdlets).
 *
 * S4U is tried first (runs without a logged-in session and without storing the password). On a
 * machine without administrator privileges Windows answers "Access denied" when registering
 * S4U, so it retries with LogonType Interactive: it does not start without a session, but keeps
 * the battery settings and StartWhenAvailable (better than schtasks).
 *
 * In both cases: AllowStartIfOnBatteries + DontStopIfGoingOnBatteries + StartWhenAvailable +
 * MultipleInstances IgnoreNew.
 *
 * @returns {{ok:boolean, logonType?:string, error?:string}}
 */
function registerWithPowerShell() {
  const attempts = ["S4U", "Interactive"];
  let lastError = "";

  for (const logonType of attempts) {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      `$accion = New-ScheduledTaskAction -Execute ${psQuote(REFRESHER_CMD)}`,
      `$disparador = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) ` +
        `-RepetitionInterval (New-TimeSpan -Hours ${REFRESH_HOURS})`,
      `$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType ${logonType} -RunLevel Limited`,
      "$ajustes = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries " +
        "-StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 1)",
      `Register-ScheduledTask -TaskName ${psQuote(TASK_NAME)} -Action $accion -Trigger $disparador ` +
        "-Principal $principal -Settings $ajustes " +
        `-Description 'Refresca los modelos de Refuseless cada ${REFRESH_HOURS} h' -Force | Out-Null`,
      "Write-Output 'OK'",
    ].join("; ");

    const r = powershell(script);
    if (r.ok) return { ok: true, logonType };
    lastError = r.salida.split("\n")[0] || "sin detalle";
    if (logonType === "S4U") {
      console.log(`  aviso: S4U no disponible (${lastError}); se intenta LogonType Interactive`);
    }
  }
  console.log(`  aviso: PowerShell no pudo crear la tarea (${lastError})`);
  return { ok: false, error: lastError };
}

function registerScheduler() {
  if (DRY) {
    console.log(`  [dry-run] programaría el refresco cada ${REFRESH_HOURS} h (${TASK_NAME})`);
    return true;
  }
  if (process.platform === "win32") {
    const ps = registerWithPowerShell();
    if (ps.ok) {
      const detail =
        ps.logonType === "S4U" ? "S4U, corre sin sesión y con batería" : "Interactive, corre con batería";
      console.log(`  programado: tarea "${TASK_NAME}" cada ${REFRESH_HOURS} h (${detail})`);
      return true;
    }
    console.log('  aviso: probando con schtasks (quedará en "solo interactivo" y sin batería)');
    const r = spawnSync(
      "schtasks",
      ["/Create", "/F", "/TN", TASK_NAME, "/SC", "HOURLY", "/MO", String(REFRESH_HOURS), "/TR", `"${REFRESHER_CMD}"`],
      { encoding: "utf8", windowsHide: true },
    );
    if (r.status !== 0) {
      const msg = (r.stderr || r.stdout || "").trim().split("\n")[0];
      console.log(`  aviso: no pude programar la tarea (${msg || "schtasks fallo"})`);
      return false;
    }
    console.log(`  programado: tarea "${TASK_NAME}" cada ${REFRESH_HOURS} h (schtasks)`);
    return true;
  }
  try {
    const cur = spawnSync("crontab", ["-l"], { encoding: "utf8" });
    const lines = (cur.stdout || "")
      .split("\n")
      .filter(Boolean)
      .filter((l) => !l.includes(CRON_MARK));
    lines.push(`17 */${REFRESH_HOURS} * * * "${process.execPath}" "${REFRESHER_SCRIPT}" --quiet ${CRON_MARK}`);
    const r = spawnSync("crontab", ["-"], { input: lines.join("\n") + "\n", encoding: "utf8" });
    if (r.status !== 0) {
      console.log("  aviso: no pude escribir en crontab; programa a mano el refresco");
      return false;
    }
    console.log(`  programado: cron cada ${REFRESH_HOURS} h`);
    return true;
  } catch (err) {
    console.log(`  aviso: cron no disponible (${err.message})`);
    return false;
  }
}

function unregisterScheduler() {
  if (DRY) {
    console.log(`  [dry-run] quitaría la programación ${TASK_NAME}`);
    return;
  }
  if (process.platform === "win32") {
    const r = spawnSync("schtasks", ["/Delete", "/F", "/TN", TASK_NAME], { encoding: "utf8", windowsHide: true });
    console.log(r.status === 0 ? `  tarea "${TASK_NAME}" eliminada` : `  (la tarea "${TASK_NAME}" no existía)`);
    return;
  }
  try {
    const cur = spawnSync("crontab", ["-l"], { encoding: "utf8" });
    const lines = (cur.stdout || "")
      .split("\n")
      .filter(Boolean)
      .filter((l) => !l.includes(CRON_MARK));
    spawnSync("crontab", ["-"], { input: lines.join("\n") + "\n", encoding: "utf8" });
    console.log("  entrada de cron eliminada");
  } catch {}
}

function schedulerStatus() {
  if (process.platform === "win32") {
    // Queried with PowerShell so the real LogonType and battery state can be shown.
    const script = [
      `$t = Get-ScheduledTask -TaskName ${psQuote(TASK_NAME)} -ErrorAction SilentlyContinue`,
      "if (-not $t) { Write-Output 'NO' } else {",
      "  $i = Get-ScheduledTaskInfo -TaskName $t.TaskName",
      "  $s = $t.Settings",
      "  Write-Output ('SI|' + $t.Principal.LogonType + '|' + $s.DisallowStartIfOnBatteries + '|' + " +
        "$s.StopIfGoingOnBatteries + '|' + $t.State + '|' + $i.LastTaskResult + '|' + $i.LastRunTime)",
      "}",
    ].join("; ");
    const r = powershell(script);
    if (r.ok && r.salida.startsWith("NO")) {
      console.log(`  refresco automático: no programado (tarea "${TASK_NAME}")`);
      return;
    }
    if (r.ok && r.salida.startsWith("SI|")) {
      const [, logonType, disallowOnBattery, stopOnBattery, status, lastResult, lastRun] = r.salida.split("|");
      const battery =
        disallowOnBattery.toLowerCase() === "false" && stopOnBattery.toLowerCase() === "false"
          ? "corre con batería"
          : "NO arranca con batería";
      console.log(`  refresco automático: sí (tarea "${TASK_NAME}")`);
      console.log(`    inicio de sesión: ${logonType}${logonType === "S4U" ? " (sin sesión iniciada)" : ""}`);
      console.log(`    batería:          ${battery}`);
      console.log(`    estado:           ${status}`);
      console.log(`    último resultado: ${lastResult}${lastResult === "0" ? " (OK)" : ""} · ${lastRun}`);
      return;
    }
    // Without PowerShell: at least check that it exists.
    const q = spawnSync("schtasks", ["/Query", "/TN", TASK_NAME], { encoding: "utf8", windowsHide: true });
    console.log(`  refresco automático: ${q.status === 0 ? `sí (tarea "${TASK_NAME}")` : "no programado"}`);
    return;
  }
  try {
    const cur = spawnSync("crontab", ["-l"], { encoding: "utf8" });
    console.log(`  refresco automático: ${(cur.stdout || "").includes(CRON_MARK) ? "sí (cron)" : "no programado"}`);
  } catch {
    console.log("  refresco automático: desconocido");
  }
}

function printRefreshState(label, dir) {
  const state = readRefreshState(dir);
  if (!state.updatedAt) {
    console.log(`  [${label}] modelos: sin refresco registrado`);
    return;
  }
  console.log(`  [${label}] modelos: ${state.keys.length} gestionados · último refresco ${state.updatedAt}`);
}

// ------------------------------------------------ old package folders (v1/v2)

// v1 and v2 live as sibling folders of this one (opencode-orchestrator/delegar-abliterated-vN).
// v3 is never included in the list: it does not delete itself.
const PACKAGE_DIR = path.dirname(SRC_ROOT);
const OLD_PACKAGE_NAMES = ["delegar-abliterated-v1", "delegar-abliterated-v2"];

function oldFolders() {
  return OLD_PACKAGE_NAMES.map((n) => path.join(PACKAGE_DIR, n)).filter(
    (p) => p !== SRC_ROOT && isDir(p),
  );
}

/** By default it only warns: deleting them is up to the user (or --clean-packages). */
function warnOldFolders() {
  const list = oldFolders();
  if (!list.length) return;
  console.log(`\nHay versiones antiguas del paquete en:`);
  for (const p of list) console.log(`  - ${p}`);
  console.log("Puedes borrarlas o usar --clean-packages.");
}

function cleanPackages() {
  console.log("\n=== Carpetas antiguas del paquete ===");
  const list = oldFolders();
  if (!list.length) {
    console.log("  no hay carpetas delegar-abliterated-v1/-v2 junto a esta");
    return;
  }
  for (const p of list) {
    if (p === SRC_ROOT) continue;
    if (DRY) {
      console.log(`  [dry-run] borraría ${p}`);
      continue;
    }
    try {
      fs.rmSync(p, { recursive: true, force: true });
      console.log(`  borrada   ${p}`);
    } catch (err) {
      console.log(`  aviso: no pude borrar ${p} (${err.code ?? err.message}); ¿está en uso? Se omite`);
    }
  }
}

/** Offline-first capabilities.json: catalog/manifest/fallback list (no API). */
async function fallbackCapabilities(reason) {
  MODELS = FALLBACK_MODELS;
  if (reason) {
    console.log(`  aviso: ${reason}`);
    console.log("  usando la lista de respaldo incluida en el paquete (puede estar desactualizada)");
  }
  for (const dir of [targets.opencode ? DEFAULT_OPENCODE_DIR : null, targets.pi ? DEFAULT_PI_DIR : null].filter(Boolean)) {
    try {
      const cap = await updateCapabilities({
        dir,
        opencodeDir: DEFAULT_OPENCODE_DIR,
        apiModels: null,
        dryRun: DRY,
        log: (m) => console.log(`  ${m}`),
      });
      if (cap.ok) console.log(`  capacidades: ${cap.file}${cap.omitido ? " (ya existía)" : ""}`);
      else console.log(`  aviso capacidades: ${cap.error}`);
    } catch (err) {
      console.log(`  aviso capacidades: ${err.message}`);
    }
  }
}

// Updates the model list from the API; if that fails (or with --offline), it keeps the fallback one.
async function refreshModelList() {
  console.log("\n=== Modelos de Refuseless ===");
  if (OFFLINE) {
    console.log("  --offline: no se consulta la API (instalación sin red)");
    await fallbackCapabilities(null);
    return false;
  }
  const res = await refreshModels({
    opencodeDir: DEFAULT_OPENCODE_DIR,
    piDir: DEFAULT_PI_DIR,
    targets,
    apiKey: API_KEY_ARG,
    baseUrl: BASE_URL,
    dryRun: DRY,
    log: (m) => console.log(`  ${m}`),
    backup: backupFile,
  });

  if (!res.ok) {
    await fallbackCapabilities(res.error);
    return false;
  }

  MODELS = res.apiModels ?? FALLBACK_MODELS;
  console.log(`  ${res.models.length} modelos desde la API (clave: ${res.keySource})`);
  for (const [name, r] of Object.entries(res.results ?? {})) {
    if (name === "capacidades") continue;
    const label = name === "opencode" ? "OpenCode" : "Pi";
    if (r.error) console.log(`  ${label}: ERROR ${r.error}`);
    else console.log(`  ${label}: ${r.count} modelos${r.removed?.length ? ` · retirados: ${r.removed.join(", ")}` : ""}`);
  }
  for (const [dir, cap] of Object.entries(res.results?.capacidades ?? {})) {
    if (cap.ok) console.log(`  capacidades: ${cap.file}${cap.cambiado === false ? " (sin cambios)" : ""}`);
    else console.log(`  aviso capacidades: ${cap.error}`);
  }
  return true;
}

// ------------------------------------------------------------------ final verification

/** Files that an OpenCode installation must leave in its folder. */
const REQUIRED_OPENCODE = [
  path.join("plugins", "abliterated-optimizer.js"),
  "abliterated-optimizer.json",
  "delegations.mjs",
  "delegations.cmd",
  "delegations-ui.mjs",
  path.join("ui", "server.mjs"),
  path.join("ui", "public", "index.html"),
  path.join("ui", "public", "app.js"),
  path.join("ui", "public", "styles.css"),
  path.join("lib", "delegations-core.mjs"),
  path.join("lib", "threads.mjs"),
  path.join("lib", "context.mjs"),
  path.join("lib", "plans.mjs"),
  path.join("lib", "capabilities.mjs"),
  path.join("lib", "plan-t3.mjs"),
  path.join("lib", "t3-native.mjs"),
  path.join("mcp", "delegations-mcp.mjs"),
  path.join("hooks", "claude-plan-hook.mjs"),
  path.join("t3", "frontend-t3.mjs"),
  path.join("t3", "delegations-t3.js"),
  path.join("skills", "manage-delegations", "SKILL.md"),
  "coordination.mjs",
  "coordination.cmd",
  "COORDINATION.md",
  FINGERPRINT_NAME,
];

/** Files that a Pi installation must leave in its folder. */
const REQUIRED_PI = [
  path.join("extensions", "abliterated-optimizer.ts"),
  path.join("extensions", "subagent", "agents.ts"),
  path.join("extensions", "subagent", "index.ts"),
  "abliterated-optimizer.json",
  "coordination.mjs",
  "coordination.cmd",
  "COORDINATION.md",
  FINGERPRINT_NAME,
];

/** Modules whose JavaScript is checked with `node --check` (without running them). */
const MODULES_TO_CHECK = [
  "delegations.mjs",
  "delegations-ui.mjs",
  "coordination.mjs",
  path.join("ui", "server.mjs"),
  path.join("lib", "delegations-core.mjs"),
  path.join("lib", "threads.mjs"),
  path.join("lib", "context.mjs"),
  path.join("lib", "plans.mjs"),
  path.join("lib", "capabilities.mjs"),
  path.join("lib", "plan-t3.mjs"),
  path.join("lib", "t3-native.mjs"),
  path.join("mcp", "delegations-mcp.mjs"),
  path.join("hooks", "claude-plan-hook.mjs"),
  path.join("t3", "frontend-t3.mjs"),
  path.join("plugins", "abliterated-optimizer.js"),
];

/**
 * Checks the syntax of a file without running it. `.mjs` files go through `node --check`;
 * `.js` files are checked as ESM via stdin (inside ~/.config/opencode there is no
 * package.json saying "type: module", and the plugin uses import/export).
 */
function syntaxOk(fileName) {
  try {
    if (fileName.endsWith(".mjs")) {
      const r = spawnSync(process.execPath, ["--check", fileName], { encoding: "utf8", windowsHide: true });
      return { ok: r.status === 0, error: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n")[0] };
    }
    const r = spawnSync(process.execPath, ["--input-type=module", "--check"], {
      input: fs.readFileSync(fileName, "utf8"),
      encoding: "utf8",
      windowsHide: true,
    });
    return { ok: r.status === 0, error: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n")[0] };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * Closing verification: copied files, module syntax and capabilities.json with
 * Refuseless models. It does not run the plugin or start the UI (the suites do that).
 * @returns {boolean} true if there are no failures
 */
function verifyInstallation() {
  console.log("\n=== Verificación ===");
  let failures = 0;
  let checked = 0;
  const missing = [];
  const req = [];
  if (targets.opencode) req.push(...REQUIRED_OPENCODE);
  if (targets.pi) req.push(...REQUIRED_PI);
  const dirs = [targets.opencode ? DEFAULT_OPENCODE_DIR : null, targets.pi ? DEFAULT_PI_DIR : null].filter(Boolean);
  for (const rel of req) {
    checked++;
    // Agents are valid in agent/ or agents/.
    const candidates = rel.endsWith(".md") && /^agents?[\\/]/.test(rel)
      ? dirs.flatMap((d) => [path.join(d, "agent", path.basename(rel)), path.join(d, "agents", path.basename(rel))])
      : dirs.map((d) => path.join(d, rel));
    if (!candidates.some((p) => exists(p))) {
      failures++;
      missing.push(rel);
      console.log(`  FALTA     ${rel}`);
    }
  }
  if (!missing.length) console.log(`  ${checked} ficheros presentes`);

  let modulesOk = 0;
  const modules = [];
  if (targets.opencode) modules.push(...MODULES_TO_CHECK.map((rel) => path.join(DEFAULT_OPENCODE_DIR, rel)));
  for (const f of modules) {
    if (!exists(f)) continue;
    const r = syntaxOk(f);
    if (r.ok) modulesOk++;
    else {
      failures++;
      console.log(`  ERROR JS  ${path.relative(path.dirname(f), f)}: ${r.error}`);
    }
  }
  console.log(`  sintaxis: ${modulesOk}/${modules.length} módulos sin errores`);

  for (const dir of dirs) {
    const cap = loadCapabilities(dir);
    if (!cap.exists) {
      failures++;
      console.log(`  FALTA     ${cap.file} (capacidades de modelos)`);
      continue;
    }
    if (cap.corrupto) {
      failures++;
      console.log(`  ERROR     ${cap.file}: ${cap.error}`);
      continue;
    }
    const models = Object.keys(cap.doc?.models ?? {});
    const refuseless = models.filter((k) => k.startsWith("refuseless/")).length;
    if (!refuseless) {
      failures++;
      console.log(`  ERROR     ${cap.file} no contiene modelos refuseless/*`);
    } else {
      console.log(`  capacidades: ${refuseless} modelos refuseless en ${cap.file}`);
    }
  }

  if (failures) {
    console.log(`  ${checked} ficheros comprobados · ${failures} problema(s)`);
    return false;
  }
  console.log("  todo correcto");
  return true;
}

// ------------------------------------------------------------------ main
const targets = resolveTargets();
console.log(`Objetivos: OpenCode=${targets.opencode ? "sí" : "no"} · Pi=${targets.pi ? "sí" : "no"}${DRY ? "  (dry-run)" : ""}`);

if (flag("--status")) {
  console.log("");
  if (targets.opencode) {
    printStatus("OpenCode", DEFAULT_OPENCODE_DIR, path.join(DEFAULT_OPENCODE_DIR, "plugins", "abliterated-optimizer.js"));
    printRefreshState("OpenCode", DEFAULT_OPENCODE_DIR);
  }
  if (targets.pi) {
    printStatus("Pi", DEFAULT_PI_DIR, path.join(DEFAULT_PI_DIR, "extensions", "abliterated-optimizer.ts"));
    printRefreshState("Pi", DEFAULT_PI_DIR);
  }
  schedulerStatus();
  process.exit(0);
}

if (flag("--enable") || flag("--disable")) {
  const enable = flag("--enable");
  if (targets.opencode) toggleEnabled("OpenCode", DEFAULT_OPENCODE_DIR, enable);
  if (targets.pi) toggleEnabled("Pi", DEFAULT_PI_DIR, enable);
  console.log(`\nListo. Delegación ${enable ? "ACTIVADA" : "DESACTIVADA"} (sin necesidad de reiniciar).`);
  process.exit(0);
}

// --set-key: only verify and save the key (installs nothing else). Useful on a clean PC
// or to rotate the key without going through the whole installer again.
if (flag("--set-key")) {
  const ok = await saveKey(SET_KEY_ARG);
  console.log(ok ? "\nListo. Clave guardada." : "\nNo se pudo guardar la clave.");
  process.exit(ok ? 0 : 1);
}

if (flag("--refresh")) {
  const ok = await refreshModelList();
  process.exit(ok ? 0 : 1);
}

// Only (re)schedule the automatic refresh, without touching plugin or subagents.
// It is explicit: it is scheduled even if the target is custom (except --dry-run).
if (flag("--auto")) {
  console.log("\n=== Refresco automático ===");
  if (DRY) {
    console.log("  [dry-run] no se copia el CLI ni se programa nada");
    process.exit(0);
  }
  installRefresher();
  const ok = registerScheduler();
  process.exit(ok ? 0 : 1);
}

// Cleanup of the old package folders (siblings of v3). Independent action.
if (flag("--clean-packages") || flag("--limpiar-paquetes")) {
  cleanPackages();
  process.exit(0);
}

if (flag("--uninstall")) {
  if (targets.opencode) uninstallOpenCode(DEFAULT_OPENCODE_DIR);
  if (targets.pi) uninstallPi(DEFAULT_PI_DIR);
  if (targets.opencode && TOUCHES_T3) removeT3Mcp(DEFAULT_OPENCODE_DIR);
  if (TOUCHES_GLOBAL) {
    unregisterScheduler();
    removeFile(path.join(REFRESHER_DIR, "refresh-models.mjs"), { withBackup: false });
    removeFile(path.join(REFRESHER_DIR, "refresh.cmd"), { withBackup: false });
    removeFile(path.join(REFRESHER_DIR, "lib", "refuseless-models.mjs"), { withBackup: false });
    removeFile(path.join(REFRESHER_DIR, "lib", "capabilities.mjs"), { withBackup: false });
  } else {
    skipGlobal("toca el refresco automático global (tarea programada ni ~/.refuseless-models)");
  }
  console.log("\nDesinstalado (se conservaron opencode.json, models.json y copias .bak-*).");
  process.exit(0);
}

// 0) New key (if one was passed): verified and saved BEFORE the refresh, so that
//    the refresh and Pi already find it without depending on environment variables.
if (API_KEY_ARG !== undefined) await saveKey(API_KEY_ARG);

// 1) Models up to date (API -> opencode.json / models.json; or fallback list with --offline)
const refreshed = await refreshModelList();

// 2) Plugin, extension, subagents and settings
if (targets.opencode) installOpenCode(DEFAULT_OPENCODE_DIR);
if (targets.pi) installPi(DEFAULT_PI_DIR);

// 2b) "Delegaciones" inside T3 Code (T3's own frontend). Only in the default
// folder: with a custom target nothing outside it is touched.
if (targets.opencode && TOUCHES_GLOBAL && !flag("--no-t3")) await prepareT3Frontend(DEFAULT_OPENCODE_DIR);

// 2c) Plans in threads of any provider: Claude Code hook (planificarSiempre) and the
// "delegaciones" MCP server (registered in T3's settings, with backup).
if (targets.opencode && !flag("--no-t3")) {
  if (!flag("--no-hook-claude")) {
    if (TOUCHES_GLOBAL) installClaudeHook(DEFAULT_OPENCODE_DIR);
    else console.log("\n(no se toca ~/.claude/settings.json: destino personalizado o dry-run)");
  }
  if (TOUCHES_T3) {
    registerT3Mcp(DEFAULT_OPENCODE_DIR);
  } else if (!flag("--no-mcp-t3")) {
    console.log("\n=== MCP «delegaciones» para todos los hilos de T3 ===");
    printManualMcp(DEFAULT_OPENCODE_DIR, "no se registra automáticamente (dry-run o destino personalizado)");
  }
}

// 3) Automatic refresh, so it does not go stale again
if (flag("--no-auto")) {
  // explicit request not to schedule
} else if (!TOUCHES_GLOBAL) {
  console.log("\n=== Refresco automático ===");
  skipGlobal("programa el refresco automático global (usa --auto para forzarlo)");
} else {
  console.log("\n=== Refresco automático ===");
  installRefresher();
  registerScheduler();
}

// 4) Warning about old package folders (it only warns; deleting is --clean-packages).
warnOldFolders();

// 5) Final verification: that what was copied is there, that it parses and that capabilities.json has models.
let verificationOk = true;
if (!DRY) verificationOk = verifyInstallation();

console.log(`
Listo. Pasos finales:
  1. Reinicia OpenCode / Pi (o pulsa Refresh en T3 Code -> Settings -> Providers).
  2. Los modelos se actualizan solos cada ${REFRESH_HOURS} h. Para forzarlo ahora:
       node install.mjs --refresh
${refreshed ? "" : "\n  (aviso: esta vez se usó la lista de respaldo; revisa la credencial y vuelve a ejecutar --refresh)\n"}`);
if (!verificationOk) {
  console.log("  (la verificación encontró problemas: mira los FALTA/ERROR de arriba)\n");
  process.exit(1);
}
