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
//   node install.mjs --clean-packages    deletes the delegar-abliterated-v1/-v2 folders next to this package
//                                        (old name --limpiar-paquetes, still accepted)
//   node install.mjs --opencode-dir DIR  OpenCode config folder (implies OpenCode only)
//   node install.mjs --pi-dir DIR        Pi agent folder (implies Pi only)
//   node install.mjs --native-panel      also build the native T3 panel (background, several minutes)
//   node install.mjs --t3-home DIR       T3 Code data folder (default: $T3CODE_HOME or ~/.t3)
//   node install.mjs --no-hook-claude    does not add the PreToolUse hook to ~/.claude/settings.json
//   node install.mjs --no-mcp-t3         does not register the "delegations" MCP server in T3 Code
//   node install.mjs --no-env            does not persist REFUSELESS_API_KEY in the user environment
//
// If the config folder has a previous installation (v1/v2), it is replaced by v3
// keeping the user's data and leaving .bak-<timestamp> copies of what was replaced.
// The installed version is recorded in <config>/abliterated-optimizer.version.json.
//
// Messages follow T3 Code's language (Spanish if T3 is in Spanish, English otherwise;
// ABLITERATED_OPTIMIZER_LANG=es|en overrides it).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import {
  REFUSELESS_BASE_URL,
  executorForModels,
  resolveApiKey,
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
import {
  UI_DEFAULT_PORT,
  newUiState,
  saveUiState,
  L,
  migrateLegacyKeys,
  translateKeys,
  LEGACY_SETTINGS_KEYS,
  LEGACY_DATA_KEYS,
  refreshDestinations,
} from "./lib/delegations-core.mjs";
import { launchRebuild, nativeState, publishState } from "./lib/t3-native.mjs";
import { askLine, initialSetup } from "./lib/setup.mjs";
import { canRestart, restartT3 } from "./lib/restart-t3.mjs";
import { OPENCODE_PACKAGE, ensureOpenCode, openCodeVersion, withOpenCodeProvider } from "./lib/opencode-cli.mjs";
import {
  sync as syncT3Frontend,
  activeFrontend,
  autoActivate as autoActivateT3Panel,
  activationMessage,
  spawnWaiter as spawnT3PanelWaiter,
  deactivate as deactivateT3Panel,
} from "./t3/frontend-t3.mjs";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name) => {
  const idx = args.indexOf(name);
  if (idx < 0) return undefined;
  const val = args[idx + 1];
  if (!val || val.startsWith("--")) fail(L(`Missing value for ${name}`, `Falta el valor para ${name}`));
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
  "--no-t3-panel",
  "--native-panel",
  "--no-opencode-cli",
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
  if (a.startsWith("-") && a !== "-" && !KNOWN_FLAGS.has(a)) {
    fail(L(`unknown option: ${a} (use --help to see the options)`, `opción desconocida: ${a} (usa --help para ver opciones)`));
  }
}

if (flag("--help") || flag("-h")) {
  console.log(
    L(
      `Usage: node install.mjs [options]

Options:
  --opencode          Install/manage OpenCode only
  --pi                Install/manage Pi only
  --all               Install/manage OpenCode and Pi
  --refresh           Only update the model list from the API and exit
  --offline           Do not query the API: use the included fallback list (installs without network)
  --enable            Enable delegation (immediate effect, no restart)
  --disable           Disable delegation (immediate effect, no restart)
  --status            Show status, pairings, installed version and last refresh
  --uninstall         Remove plugin/extension, settings, subagents and automatic refresh
  --auto              (Re)schedule the automatic model refresh and exit
  --no-auto           Do not schedule the automatic refresh when installing
  --no-t3             Do not prepare “Delegations” inside T3 Code (frontend, Claude hook and MCP)
  --no-mcp-t3         Do not register the “delegations” MCP server in T3 Code
  --no-t3-panel       Prepare the panel but do not switch T3 to it (activate it by hand)
  --no-opencode-cli   Do not install OpenCode if it is missing, nor enable its provider in T3 Code
  --native-panel      Also build the native T3 panel without asking (background, several minutes)
  --no-hook-claude    Do not add the Claude Code hook (alwaysPlan in T3's Claude threads)
  --no-env            Do not persist REFUSELESS_API_KEY in the user environment
  --api-key KEY       Refuseless key: it is verified and saved (auth.json / models.json + env)
  --set-key KEY       Only save and verify the key (install nothing else); - reads it from stdin
  --base-url URL      Refuseless endpoint (default ${REFUSELESS_BASE_URL})
  --dry-run           Simulate without modifying files
  --clean-packages    Delete the delegar-abliterated-v1/-v2 folders next to this package and exit
  --opencode-dir DIR  Custom path for OpenCode (default: ~/.config/opencode); implies OpenCode only
  --pi-dir DIR        Custom path for Pi (default: ~/.pi/agent); implies Pi only
  --t3-home DIR       T3 Code data folder (default: $T3CODE_HOME or ~/.t3)
`,
      `Uso: node install.mjs [opciones]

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
  --no-mcp-t3         No registrar el servidor MCP «delegations» en T3 Code
  --no-t3-panel       Preparar el panel pero no cambiar T3 a él (actívalo a mano)
  --no-opencode-cli   No instalar OpenCode si falta ni activar su proveedor en T3 Code
  --native-panel      Compilar también el panel nativo de T3 sin preguntar (segundo plano, varios minutos)
  --no-hook-claude    No añadir el hook de Claude Code (alwaysPlan en hilos de Claude de T3)
  --no-env            No persistir REFUSELESS_API_KEY en el entorno del usuario
  --api-key CLAVE     Clave de Refuseless: se verifica y se guarda (auth.json / models.json + env)
  --set-key CLAVE     Solo guardar y verificar la clave (sin instalar nada más); - la lee de stdin
  --base-url URL      Endpoint de Refuseless (defecto ${REFUSELESS_BASE_URL})
  --dry-run           Simular sin modificar archivos
  --clean-packages    Borrar las carpetas delegar-abliterated-v1/-v2 junto a este paquete y salir
  --opencode-dir DIR  Ruta personalizada para OpenCode (defecto: ~/.config/opencode); implica solo OpenCode
  --pi-dir DIR        Ruta personalizada para Pi (defecto: ~/.pi/agent); implica solo Pi
  --t3-home DIR       Carpeta de datos de T3 Code (defecto: $T3CODE_HOME o ~/.t3)
`,
    ),
  );
  process.exit(0);
}

if (flag("--enable") && flag("--disable")) {
  fail(L("--enable and --disable are incompatible", "--enable y --disable son incompatibles"));
}

// ------------------------------------------------ system requirements (preflight)
// Checked BEFORE writing anything: with an old Node the package does not even start properly.
{
  const [major, minor] = String(process.versions.node).split(".").map((n) => Number(n) || 0);
  if (major < 18) {
    fail(
      L(
        `Node ${process.versions.node} will not do: this package needs Node 18 or later ` +
          "(22.5+ recommended). Install a recent version from https://nodejs.org",
        `Node ${process.versions.node} no sirve: este paquete necesita Node 18 o superior ` +
          "(recomendado 22.5+). Instala una versión reciente desde https://nodejs.org",
      ),
    );
  }
  if (major < 22 || (major === 22 && minor < 5)) {
    console.log(
      L(
        `warning: Node ${process.versions.node}. Reading the credential stored by T3 Code/OpenCode ` +
          "needs node:sqlite (Node 22.5+). Without it, use --api-key or REFUSELESS_API_KEY.",
        `aviso: Node ${process.versions.node}. Para leer la credencial que guarda T3 Code/OpenCode ` +
          "hace falta node:sqlite (Node 22.5+). Sin eso, usa --api-key o REFUSELESS_API_KEY.",
      ),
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
  if (NON_STANDARD_TARGET) return L("custom destination (--opencode-dir/--pi-dir)", "destino personalizado (--opencode-dir/--pi-dir)");
  return "";
}
/** `action` (already in the interface language, via L()) describes what is not done. */
function skipGlobal(action) {
  if (noticeGlobal) return;
  noticeGlobal = true;
  console.log(
    L(
      `  (not ${action}: ${noGlobalReason()}; it only affects the real installation)`,
      `  (no se ${action}: ${noGlobalReason()}; afecta solo a la instalación real)`,
    ),
  );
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
/** An executor whose model Refuseless no longer offers gets another one (only with the API's list). */
const adaptExecutor = (text) => (MODELS === FALLBACK_MODELS ? text : executorForModels(text, MODELS.map((m) => m.id)));

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const normLF = (text) => text.replace(/\r\n/g, "\n");

// Version of this package. Recorded in <config>/abliterated-optimizer.version.json and used
// to tell a v3 install apart from an earlier one (v1/v2), which left no trace.
const VERSION = 3;
const FINGERPRINT_NAME = "abliterated-optimizer.version.json";
// Release of this package and options to repeat when it updates itself (lib/updates.mjs).
const PACKAGE_VERSION = readJson(path.join(SRC_ROOT, "package.json"), {}).version;
const LASTING_OPTIONS = [
  ...["--opencode", "--pi", "--all", "--no-auto", "--no-t3", "--no-mcp-t3", "--no-t3-panel", "--no-opencode-cli", "--no-hook-claude", "--no-env"].filter(flag),
  ...["--base-url", "--opencode-dir", "--pi-dir", "--t3-home"].flatMap((name) =>
    flag(name) ? [name, name === "--base-url" ? opt(name) : path.resolve(opt(name))] : [],
  ),
];

function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    fail(L(`Could not parse the JSON in ${file}: ${err.message}`, `No se pudo parsear JSON en ${file}: ${err.message}`));
  }
}

// Files already backed up in this run (avoids duplicate .bak-* when migrating and installing).
const alreadyBackedUp = new Set();

function backupFile(file) {
  if (!fs.existsSync(file)) return;
  // A single copy per run: the migration backs up the code before replacing it and
  // the installer goes through the same files again; two .bak-* are not needed.
  const resolved = path.resolve(file);
  if (alreadyBackedUp.has(resolved)) return;
  let dest = `${file}.bak-${stamp}`;
  for (let i = 1; fs.existsSync(dest); i++) dest = `${file}.bak-${stamp}-${i}`;
  if (DRY) {
    console.log(`  [dry-run] backup -> ${dest}`);
    alreadyBackedUp.add(resolved);
    return;
  }
  fs.copyFileSync(file, dest);
  alreadyBackedUp.add(resolved);
  console.log(`  backup    ${dest}`);
}

function writeFile(file, content, { withBackup = true } = {}) {
  if (fs.existsSync(file) && normLF(fs.readFileSync(file, "utf8")) === normLF(content)) {
    console.log(L(`  unchanged ${file}`, `  sin cambios ${file}`));
    return;
  }
  if (withBackup) backupFile(file);
  if (DRY) {
    console.log(L(`  [dry-run] write -> ${file}`, `  [dry-run] escribir -> ${file}`));
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
  console.log(L(`  written   ${file}`, `  escrito   ${file}`));
}

function copyAsset(relSrc, dest, { adapt = (text) => text, ...opts } = {}) {
  const srcPath = path.join(SRC_ROOT, relSrc);
  if (!fs.existsSync(srcPath)) fail(L(`Package file missing: ${srcPath}`, `Falta archivo del paquete: ${srcPath}`));
  writeFile(dest, adapt(fs.readFileSync(srcPath, "utf8")), opts);
}

function removeFile(file, { withBackup = true } = {}) {
  if (!fs.existsSync(file)) return;
  if (withBackup) backupFile(file);
  if (DRY) {
    console.log(L(`  [dry-run] delete -> ${file}`, `  [dry-run] borrar -> ${file}`));
    return;
  }
  fs.rmSync(file);
  console.log(L(`  deleted   ${file}`, `  borrado   ${file}`));
}

/** Removes a folder only if it is empty (never with --dry-run). */
function removeEmptyDir(folder) {
  if (DRY) return;
  try {
    if (fs.readdirSync(folder).length === 0) fs.rmdirSync(folder);
  } catch {
    // missing or not empty: left as is
  }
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
  const data = migrateLegacyKeys(readJsonTolerant(fingerprintPath(dir)));
  return data && typeof data === "object" ? data : null;
}

/** Records the installed version. Does not overwrite `installedAt` if it was already v3. */
function writeFingerprint(dir) {
  const previous = readFingerprint(dir);
  const data = {
    version: VERSION,
    installedAt:
      previous?.version === VERSION && typeof previous.installedAt === "string"
        ? previous.installedAt
        : new Date().toISOString(),
    packageDir: SRC_ROOT,
    origin: "install",
    packageVersion: PACKAGE_VERSION,
    options: LASTING_OPTIONS,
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
  path.join("lib", "archive.mjs"),
  path.join("lib", "refuseless-key.mjs"),
  path.join("lib", "restart-t3.mjs"),
  path.join("lib", "updates.mjs"),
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

/** The chat-management skill before 3.1 (Spanish folder name); now skills/manage-delegations. */
const LEGACY_SKILL = path.join("skills", "gestionar-delegaciones", "SKILL.md");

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
  LEGACY_SKILL,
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
 *   unknown      package files remain but do not fit the above (e.g. only
 *                lib/ or coordination.mjs, or a fingerprint with another version).
 *
 * @returns {{type:"none"|"v1"|"v2"|"v3"|"unknown", version?:number, files:string[]}}
 */
function detectInstallation(dir) {
  const fingerprint = readFingerprint(dir);
  if (fingerprint && Number(fingerprint.version) === VERSION) {
    return { type: "v3", version: VERSION, files: [FINGERPRINT_NAME] };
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
    return { type: "v2", files };
  }
  if (v1Markers.length) {
    return { type: "v1", files };
  }
  if (files.length) {
    return { type: "unknown", version: fingerprint?.version, files };
  }
  return { type: "none", files: [] };
}

/** Visible name of an installation type (detectInstallation). */
function installationLabel(type) {
  if (type === "none") return L("none", "ninguna");
  if (type === "unknown") return L("unknown", "desconocida");
  return type;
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
  const cfg = parsed.data;
  const orchestrator = cfg.agent?.orchestrator;
  const isFromV1 =
    orchestrator && orchestrator.mode === "primary" && typeof orchestrator.prompt === "string" && /Eres un orquestador/.test(orchestrator.prompt);
  let touched = false;
  if (isFromV1) {
    delete cfg.agent.orchestrator;
    if (cfg.agent && !Object.keys(cfg.agent).length) delete cfg.agent;
    touched = true;
    console.log(L("  obsolete  v1 agent.orchestrator removed from opencode.json", "  obsoleto  agent.orchestrator de v1 retirado de opencode.json"));
  }
  if (cfg.default_agent === "orchestrator") {
    delete cfg.default_agent;
    touched = true;
    console.log(L('  obsolete  v1 default_agent "orchestrator" removed from opencode.json', '  obsoleto  default_agent "orchestrator" de v1 retirado de opencode.json'));
  }
  if (touched) saveOpencodeConfig(dir, cfg, { dryRun: DRY, log: (m) => console.log(`  ${m}`), backup: backupFile });
}

/**
 * Plugin settings: if missing, the template is copied; if present it is kept and only the
 * missing new keys are added (what the user has is never overwritten).
 *
 * The list of keys to merge IS the template (`Object.keys(template)`): there is no
 * hand-written list that could fall short. When a key is added to
 * `opencode/abliterated-optimizer.json` or `pi/abliterated-optimizer.json` it is merged on its own into
 * existing installations (guarded by `tests/migration-smoke.mjs`, block D2).
 *
 * A key counts as present when the file has it under its old Spanish name (e.g. `marca` for `mark`):
 * adding the template's default would hide the user's value, because the English key wins on read.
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
    console.log(
      L(
        `  warning: ${destination} is not valid JSON; left untouched (check it by hand)`,
        `  aviso: ${destination} no es JSON válido; se deja intacto (revísalo a mano)`,
      ),
    );
    return;
  }
  const legacyNames = (key) =>
    [LEGACY_SETTINGS_KEYS, LEGACY_DATA_KEYS].flatMap((table) => Object.keys(table).filter((old) => table[old] === key));
  const missing = Object.keys(template).filter((k) => !(k in current) && !legacyNames(k).some((old) => old in current));
  if (!missing.length) {
    console.log(L(`  unchanged ${destination}`, `  sin cambios ${destination}`));
    return;
  }
  backupFile(destination);
  for (const k of missing) current[k] = template[k];
  if (DRY) {
    console.log(L(`  [dry-run] merge ${missing.join(", ")} -> ${destination}`, `  [dry-run] fusionar ${missing.join(", ")} -> ${destination}`));
    return;
  }
  fs.writeFileSync(destination, JSON.stringify(current, null, 2) + "\n", "utf8");
  console.log(L(`  merged    ${destination} (+${missing.join(", ")})`, `  fusionado ${destination} (+${missing.join(", ")})`));
}

/**
 * Replaces a previous installation with v3: reports, backs up each
 * code file that is going to be replaced, deletes obsolete leftovers and keeps the user's
 * data (delegations.json, destinations.json, session-context.json, plans/, settings).
 */
function migrateInstallation(label, dir, { isOpencode = false } = {}) {
  const detected = detectInstallation(dir);
  if (detected.type === "none") return detected;
  if (detected.type === "v3") {
    console.log(
      L(
        `  v3 installation detected (fingerprint ${FINGERPRINT_NAME}); updated without touching data`,
        `  instalación v3 detectada (huella ${FINGERPRINT_NAME}); se actualiza sin tocar datos`,
      ),
    );
    return detected;
  }

  const type = installationLabel(detected.type);
  const count = detected.files.length;
  console.log(
    L(
      `\nPrevious installation detected: ${type}${detected.version ? ` (fingerprint v${detected.version})` : ""} ` +
        `(${count} files). It is going to be replaced by v${VERSION}.`,
      `\nInstalación anterior detectada: ${type}${detected.version ? ` (huella v${detected.version})` : ""} ` +
        `(${count} ficheros). Se va a sustituir por v${VERSION}.`,
    ),
  );
  for (const rel of detected.files) console.log(`  - ${rel.replace(/\\/g, "/")}`);

  // 1) Backup of all the code that is going to be replaced.
  let copied = 0;
  for (const rel of CODE_PATHS) {
    const fileName = path.join(dir, rel);
    if (exists(fileName) && !isDir(fileName)) {
      backupFile(fileName);
      copied++;
    }
  }
  if (!copied) console.log(L("  (no code files to back up)", "  (no hay ficheros de código que copiar)"));

  // 2) Obsolete leftovers that v3 no longer uses.
  let leftovers = 0;
  for (const rel of OBSOLETE_PATHS) {
    const fileName = path.join(dir, rel);
    if (exists(fileName)) {
      console.log(L(`  obsolete  ${rel.replace(/\\/g, "/")}`, `  obsoleto  ${rel.replace(/\\/g, "/")}`));
      removeFile(fileName);
      leftovers++;
    }
  }
  if (!leftovers) console.log(L("  no obsolete v1/v2 leftovers to delete", "  sin restos obsoletos de v1/v2 que borrar"));

  // 3) Leftovers inside opencode.json (orchestrator agent and default_agent from v1).
  if (isOpencode) cleanOrchestratorAgent(dir);

  // 4) User data: kept (delegations.json, destinations.json, plans/...).
  for (const userItem of ["delegations.json", "destinations.json", "session-context.json"]) {
    if (exists(path.join(dir, userItem))) console.log(L(`  kept ${userItem}`, `  se conserva ${userItem}`));
  }
  if (isDir(path.join(dir, "plans"))) console.log(L("  kept plans/", "  se conserva plans/"));

  console.log(
    L(
      `  (${label}: user data untouched; .bak-<timestamp> copies of what was replaced)`,
      `  (${label}: datos del usuario intactos; copias .bak-<timestamp> de lo reemplazado)`,
    ),
  );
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
      L(
        "Neither OpenCode nor Pi in the default paths: installing OpenCode only (for Pi: --pi).",
        "No hay OpenCode ni Pi en las rutas por defecto: se instala solo OpenCode (para Pi: --pi).",
      ),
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
  console.log(L(`  installed: ${installed ? "yes" : "no"}`, `  instalado: ${installed ? "sí" : "no"}`));
  const typeLabel = installationLabel(detected.type);
  const previousVersion = `${typeLabel}${detected.version ? ` v${detected.version}` : ""}`;
  console.log(
    detected.type === "v3"
      ? L(`  installed version: ${VERSION}`, `  versión instalada: ${VERSION}`)
      : detected.type === "none"
        ? L("  installed version: none (no fingerprint)", "  versión instalada: ninguna (no hay huella)")
        : L(`  installed version: previous/unknown (${previousVersion})`, `  versión instalada: anterior/desconocida (${previousVersion})`),
  );
  if (detected.type !== "v3" && detected.type !== "none") {
    const count = detected.files.length;
    console.log(L(`  previous installation: ${typeLabel} (${count} files)`, `  instalación previa: ${typeLabel} (${count} ficheros)`));
  }
  if (!installed) return;
  // Canonical (English) keys; a file still written with the old Spanish keys is read the same way.
  const cfg = translateKeys(readJson(cfgPath, {}), LEGACY_SETTINGS_KEYS) ?? {};
  console.log(L(`  active:    ${cfg.enabled === false ? "NO (disabled)" : "YES"}`, `  activo:    ${cfg.enabled === false ? "NO (desactivado)" : "SÍ"}`));
  console.log(L(`  mark:      "${cfg.mark ?? "abliterated"}"`, `  marca:     "${cfg.mark ?? "abliterated"}"`));
  console.log(L(`  default:   ${cfg.defaultSubagent ?? "executor"}`, `  defecto:   ${cfg.defaultSubagent ?? "executor"}`));
  if (Array.isArray(cfg.respectedAgents) && cfg.respectedAgents.length) {
    console.log(L(`  respects:  ${cfg.respectedAgents.join(", ")}`, `  respeta:   ${cfg.respectedAgents.join(", ")}`));
  }
  if (cfg.pairs && typeof cfg.pairs === "object") {
    for (const [m, a] of Object.entries(cfg.pairs)) {
      console.log(L(`  pair:      ${m} -> ${a}`, `  par:       ${m} -> ${a}`));
    }
  }
  // delegations.json rules (OpenCode only). Read separately so --status does not break
  // if the user is editing the file.
  const rulesPath = path.join(dir, "delegations.json");
  if (fs.existsSync(rulesPath)) {
    try {
      const doc = JSON.parse(fs.readFileSync(rulesPath, "utf8").replace(/^\uFEFF/, ""));
      // `reglas` / `habilitada`: keys of files written before 3.1.
      const list = Array.isArray(doc?.rules) ? doc.rules : Array.isArray(doc?.["reglas"]) ? doc["reglas"] : [];
      const active = list.filter((r) => (r?.enabled ?? r?.["habilitada"]) !== false).length;
      console.log(
        L(
          `  rules:     ${list.length} in delegations.json (${active} active)`,
          `  reglas:    ${list.length} en delegations.json (${active} activas)`,
        ),
      );
    } catch {
      console.log(L("  rules:     delegations.json cannot be read (check the JSON)", "  reglas:    delegations.json no se puede leer (revisa el JSON)"));
    }
  }
}

function toggleEnabled(label, dir, enabled) {
  const cfgPath = path.join(dir, "abliterated-optimizer.json");
  if (!fs.existsSync(cfgPath)) {
    console.log(L(`[${label}] not installed in ${dir} (skipped)`, `[${label}] no instalado en ${dir} (se omite)`));
    return;
  }
  const cfg = readJson(cfgPath, {});
  cfg.enabled = enabled;
  console.log(
    enabled
      ? L(`[${label}] Enabling in ${cfgPath}`, `[${label}] Activando en ${cfgPath}`)
      : L(`[${label}] Disabling in ${cfgPath}`, `[${label}] Desactivando en ${cfgPath}`),
  );
  writeFile(cfgPath, JSON.stringify(cfg, null, 2) + "\n", { withBackup: false });
}

function installOpenCode(dir) {
  console.log(`\n=== OpenCode (${dir}) ===`);
  // opencode.json or opencode.jsonc: applyOpencodeModels reads and rewrites the same file
  // (JSONC: strips comments and trailing commas to parse; the originals stay in .bak-*).
  // If there is neither, opencode.json is created.

  // If there is a previous installation (v1/v2), it is reported, what gets
  // replaced is backed up and obsolete leftovers are deleted before anything is written.
  migrateInstallation("OpenCode", dir, { isOpencode: true });

  // The provider (npm/name/options/models) is written by the refresh; here it is only ensured.
  try {
    applyOpencodeModels(dir, MODELS, { dryRun: DRY, log: (m) => console.log(`  ${m}`), backup: backupFile });
  } catch (err) {
    fail(
      L(
        `Could not prepare provider.refuseless in the config of ${dir}: ${err.message}`,
        `No se pudo preparar provider.refuseless en la config de ${dir}: ${err.message}`,
      ),
    );
  }

  // OpenCode supports `agent/` and `agents/`. It writes into those that already exist (if both
  // exist, in both, so neither is left with an old version); if there is none, it creates
  // `agents/`, which is the form v3 uses. A folder the user does not have is never invented.
  const agentSubdirs = ["agent", "agents"].filter((sub) => fs.existsSync(path.join(dir, sub)));
  if (!agentSubdirs.length) agentSubdirs.push("agents");
  for (const file of AGENT_FILES) {
    for (const sub of agentSubdirs) {
      copyAsset(path.join("opencode", "agents", file), path.join(dir, sub, file), { adapt: adaptExecutor });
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
  // clean installation starts up but /api/state and /api/conversations respond 500.
  copyAsset(path.join("lib", "threads.mjs"), path.join(dir, "lib", "threads.mjs"), { withBackup: false });
  copyAsset(path.join("lib", "context.mjs"), path.join(dir, "lib", "context.mjs"), { withBackup: false });
  // Plans as .md files (one task = one .md): used by the plugin and the UI.
  copyAsset(path.join("lib", "plans.mjs"), path.join(dir, "lib", "plans.mjs"), { withBackup: false });
  // Model capabilities: the plugin mirror uses them offline-first on first start.
  copyAsset(path.join("lib", "capabilities.mjs"), path.join(dir, "lib", "capabilities.mjs"), { withBackup: false });
  // T3 plans for any provider (outside OpenCode): the watcher that runs in the
  // interface server, the "delegations" MCP server (registered in T3 as a user
  // MCP) and the Claude Code "plan before running" hook.
  copyAsset(path.join("lib", "plan-t3.mjs"), path.join(dir, "lib", "plan-t3.mjs"), { withBackup: false });
  // T3 update detection for the native panel (notice and rebuild with confirmation).
  copyAsset(path.join("lib", "t3-native.mjs"), path.join(dir, "lib", "t3-native.mjs"), { withBackup: false });
  // New releases of this package (asks and installs).
  copyAsset(path.join("lib", "archive.mjs"), path.join(dir, "lib", "archive.mjs"), { withBackup: false });
  // Refuseless key typed in the panel or the web interface.
  copyAsset(path.join("lib", "refuseless-key.mjs"), path.join(dir, "lib", "refuseless-key.mjs"), { withBackup: false });
  copyAsset(path.join("lib", "restart-t3.mjs"), path.join(dir, "lib", "restart-t3.mjs"), { withBackup: false });
  copyAsset(path.join("lib", "updates.mjs"), path.join(dir, "lib", "updates.mjs"), { withBackup: false });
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
  // `stopWithT3` setting is merged on its own into abliterated-optimizer.json via ensureSettings.)
  // "manage-delegations" skill: T3 Code / OpenCode load the skills in <dir>/skills/ and the
  // model discovers them by their description. It documents the plugin's tools for managing
  // delegation from the chat (open_ui + preview_open -> T3's Browser panel).
  copyAsset(
    path.join("opencode", "skills", "manage-delegations", "SKILL.md"),
    path.join(dir, "skills", "manage-delegations", "SKILL.md"),
  );
  // The same skill under its pre-3.1 Spanish folder (also on v3 installations): removed with backup,
  // otherwise the model would see two copies of it.
  if (exists(path.join(dir, LEGACY_SKILL))) {
    const rel = LEGACY_SKILL.replace(/\\/g, "/");
    console.log(L(`  obsolete  ${rel}`, `  obsoleto  ${rel}`));
    removeFile(path.join(dir, LEGACY_SKILL));
    removeEmptyDir(path.join(dir, path.dirname(LEGACY_SKILL)));
  }
  // T3 Code integration: synchronizer for T3's own frontend and the script that puts
  // "Delegations" in its right panel (used by the plugin on startup; see t3/frontend-t3.mjs).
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
        ? L(
            `  created   ${uiState} (persistent UI port ${UI_DEFAULT_PORT} and token)`,
            `  creado    ${uiState} (puerto ${UI_DEFAULT_PORT} y token persistentes de la UI)`,
          )
        : L(
            `  warning: could not create ${uiState} (${g.error}); it will be created on the first start`,
            `  aviso: no pude crear ${uiState} (${g.error}); se creará en el primer arranque`,
          ),
    );
  }
  const rulesDest = path.join(dir, "delegations.json");
  if (fs.existsSync(rulesDest)) {
    console.log(L(`  kept      ${rulesDest} (user rules)`, `  se respeta  ${rulesDest} (reglas del usuario)`));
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
    fail(
      L(
        `Could not prepare providers.refuseless in ${path.join(dir, "models.json")}: ${err.message}`,
        `No se pudo preparar providers.refuseless en ${path.join(dir, "models.json")}: ${err.message}`,
      ),
    );
  }

  for (const file of AGENT_FILES) {
    copyAsset(path.join("pi", "agents", file), path.join(dir, "agents", file), { adapt: adaptExecutor });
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
 * Prepares <dir>/t3-frontend: the T3 Code interface with "Delegations" built in. Only with
 * the default folder (it touches the user's T3 install, though only to read it).
 */
async function prepareT3Frontend(dir) {
  console.log(L("\n=== T3 Code integration ===", "\n=== Integración en T3 Code ==="));
  if (DRY) {
    console.log(L(`  [dry-run] would prepare ${path.join(dir, "t3-frontend")}`, `  [dry-run] se prepararía ${path.join(dir, "t3-frontend")}`));
    return;
  }
  const r = await syncT3Frontend({ dir });
  if (!r.ok) {
    console.log(L(`  skipped: ${r.reason}`, `  omitido: ${r.reason}`));
    if (r.wait) {
      console.log(
        L(
          "  T3 Code is not installed: it is not retried every 5 min; it will be detected when it exists.",
          "  T3 Code no está instalado: no se reintenta cada 5 min; se detectará cuando exista.",
        ),
      );
    }
    return;
  }
  console.log(
    r.changes
      ? L(
          `  prepared  ${r.destination} (${r.written} files written, ${r.removed} deleted)`,
          `  preparado ${r.destination} (${r.written} ficheros escritos, ${r.removed} borrados)`,
        )
      : L(`  unchanged ${r.destination}`, `  sin cambios ${r.destination}`),
  );
  if (r.active === true) {
    console.log(L("  T3 already uses this folder: it reloads by itself.", "  T3 ya usa esta carpeta: recarga sola."));
    return;
  }
  // T3 only reads its frontend choice when it starts and rewrites it from memory while it is
  // open: with T3 closed it is written now; with T3 open, a detached process waits for it to close.
  const a = flag("--no-t3-panel") ? { status: "none", code: "skipped" } : await autoActivateT3Panel({ dir });
  if (a.status === "pending") spawnT3PanelWaiter({ dir, script: path.join(dir, "t3", "frontend-t3.mjs") });
  if (a.code === "active") {
    console.log(L("  T3 already uses the Delegations panel.", "  T3 ya usa el panel Delegaciones."));
    return;
  }
  if (a.status !== "none") console.log(`  ${activationMessage(a)}`);
  else if (a.code !== "skipped") console.log(`  ${activationMessage(a)}`);
  if (a.status === "applied" || a.status === "pending") {
    console.log(L("  To undo it: View -> Restore Bundled Frontend (it is not activated again).", "  Para deshacerlo: View -> Restore Bundled Frontend (no se vuelve a activar)."));
    return;
  }
  console.log(L("  To activate it by hand: in T3 Code, View -> Use Custom Frontend…", "  Para activarlo a mano: en T3 Code, View -> Use Custom Frontend…"));
  console.log(L(`  and choose ${r.destination}`, `  y elige ${r.destination}`));
  console.log(L("  Undo it with View -> Restore Bundled Frontend.", "  Se deshace con View -> Restore Bundled Frontend."));
}

/** OpenCode itself: T3 runs the Refuseless models through it. Global (npm -g), so only in the real installation. */
function installOpenCodeCli() {
  console.log(L("\n=== OpenCode (program) ===", "\n=== OpenCode (programa) ==="));
  if (OFFLINE && !openCodeVersion()) {
    console.log(L(`  not installed, and --offline does not download it: npm install -g ${OPENCODE_PACKAGE}`, `  no está instalado, y --offline no lo descarga: npm install -g ${OPENCODE_PACKAGE}`));
    return;
  }
  const { status, version } = ensureOpenCode();
  const byHand = `npm install -g ${OPENCODE_PACKAGE}`;
  const messages = {
    present: L(`already installed: ${version}`, `ya estaba instalado: ${version}`),
    installed: L(`installed: ${version}`, `instalado: ${version}`),
    old: L(`warning: version ${version} found and 2.x is needed; it is not replaced. To do it: ${byHand}`, `aviso: hay una versión ${version} y hace falta la 2.x; no se sustituye. Para hacerlo: ${byHand}`),
    "no-npm": L(`warning: npm not found. Install Node with npm and run: ${byHand}`, `aviso: no encuentro npm. Instala Node con npm y ejecuta: ${byHand}`),
    failed: L(`warning: it could not be installed. By hand: ${byHand}`, `aviso: no se pudo instalar. A mano: ${byHand}`),
    "not-in-path": L("installed, but not in the PATH yet: restart T3 Code and the terminal", "instalado, pero aún no está en el PATH: reinicia T3 Code y la terminal"),
  };
  console.log(`  ${messages[status]}`);
}

/** Turns on the OpenCode provider in T3's settings (T3 picks the change up by itself). */
function enableT3OpenCode() {
  if (!fs.existsSync(T3_HOME)) return;
  console.log(L("\n=== OpenCode provider in T3 Code ===", "\n=== Proveedor OpenCode en T3 Code ==="));
  let doc = {};
  try {
    if (fs.existsSync(T3_SETTINGS)) doc = JSON.parse(fs.readFileSync(T3_SETTINGS, "utf8").replace(/^\uFEFF/, ""));
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error("not an object");
  } catch (e) {
    console.log(L(`  skipped: ${T3_SETTINGS} cannot be read (${e.message}); not touched`, `  omitido: no se puede leer ${T3_SETTINGS} (${e.message}); no se toca`));
    return;
  }
  const r = withOpenCodeProvider(doc);
  if (r.status === "enabled") writeFile(T3_SETTINGS, JSON.stringify(r.doc, null, 2) + "\n");
  const messages = {
    enabled: L("enabled", "activado"),
    already: L("it was already enabled", "ya estaba activado"),
    "user-off": L("you have it disabled: respected. Enable it in Settings -> Providers", "lo tienes desactivado: se respeta. Actívalo en Settings -> Providers"),
    legacy: L("it has settings from an older T3: check it in Settings -> Providers", "tiene ajustes de un T3 anterior: revísalo en Settings -> Providers"),
  };
  console.log(`  ${messages[r.status]}`);
}

/** Destination catalog (destinations.json), so the selectors have models from the first moment. */
function prepareDestinations(dir) {
  console.log(L("\n=== Destination catalog ===", "\n=== Catálogo de destinos ==="));
  const r = refreshDestinations(dir, { t3Dir: path.join(T3_HOME, "userdata") });
  if (!r.ok) {
    console.log(L(`  skipped: ${r.error}`, `  omitido: ${r.error}`));
    return;
  }
  console.log(
    L(
      `  ${r.doc.local.length} local, ${r.doc.external.length} external: ${r.file}`,
      `  ${r.doc.local.length} locales, ${r.doc.external.length} externos: ${r.file}`,
    ),
  );
  for (const w of r.warnings) console.log(`  ${L("warning", "aviso")}: ${w}`);
}

/**
 * The native panel has to be built (it downloads T3's source), so it is never done unasked: with
 * --native-panel, or with a "yes" in an interactive terminal. Otherwise it says how to do it.
 */
async function offerNativePanel(dir) {
  const state = nativeState({ dir });
  if (!state.canRebuild || !state.t3Version || (state.exists && state.active && !state.needsRebuild)) return;
  console.log(L("\n=== Native T3 panel (optional) ===", "\n=== Panel nativo de T3 (opcional) ==="));
  if (state.active) console.log(`  ${state.reason}`);
  else console.log(
    L(
      "  T3 uses the web panel, laid over its interface. The native one is a real tab. Building it downloads\n" +
        "  T3's source code (about 150 MB) and its dependencies, and takes several minutes. It does not need git.",
      "  T3 usa el panel web, superpuesto a su interfaz. El nativo es una pestaña real. Compilarlo descarga\n" +
        "  el código de T3 (unos 150 MB) y sus dependencias, y tarda varios minutos. No necesita git.",
    ),
  );
  let yes = flag("--native-panel");
  if (!yes && process.stdin.isTTY && process.stdout.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      yes = /^(y|yes|s|si|sí)$/i.test((await rl.question(L("  Build it now? [y/N] ", "  ¿Compilarlo ahora? [s/N] "))).trim());
    } finally {
      rl.close();
    }
  }
  if (!yes) {
    console.log(L(`  To build it: node "${path.join(SRC_ROOT, "t3", "native", "build.mjs")}"`, `  Para compilarlo: node "${path.join(SRC_ROOT, "t3", "native", "build.mjs")}"`));
    return;
  }
  const r = launchRebuild({ dir });
  console.log(r.ok ? L("  Building in the background.", "  Compilando en segundo plano.") : `  error: ${r.error}`);
}

// ------------------------------------------------------------------ Claude Code hook

const CLAUDE_SETTINGS = path.join(os.homedir(), ".claude", "settings.json");
// Only the work tools go through the hook: the read ones do not launch any process.
const HOOK_CLAUDE_MATCHER =
  "Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell|Agent|Task|mcp__t3-code__delegate_task|mcp__t3-code__t3_thread_launch|mcp__t3-code__create_threads";

function claudeHook(dir) {
  // ABSOLUTE Node (process.execPath), not a bare "node": with nvm/fnm/portable Node the PATH
  // that Claude Code sees may not have the node that installed this. It is the same criterion
  // used by refresh.cmd. With `args` Claude Code starts Node directly: as a single command line it
  // goes through a shell, and on Windows without Git Bash that is PowerShell, where a quoted path
  // followed by another is a syntax error and every tool call ended up blocked.
  return {
    type: "command",
    command: process.execPath,
    args: [path.join(dir, "hooks", "claude-plan-hook.mjs")],
    onFailure: "block",
    timeout: 15,
  };
}

/** Is it the hooks entry that this installer puts? (recognized by the script, in `args` or, before, in `command`). */
function isOurHook(entry) {
  return (entry?.hooks ?? []).some((h) =>
    [h?.command, ...(Array.isArray(h?.args) ? h.args : [])].some((v) => String(v ?? "").includes("claude-plan-hook.mjs")),
  );
}

/**
 * "Plan before running" in T3's Claude threads: adds (or updates) a PreToolUse
 * hook in ~/.claude/settings.json. Outside T3 or with the setting off the hook does
 * nothing. Keeps the rest of the file and leaves a .bak-* copy. `--no-hook-claude` skips it.
 */
function installClaudeHook(dir) {
  console.log(
    L(
      "\n=== Claude Code hook (plan before running in Claude threads) ===",
      "\n=== Hook de Claude Code (planificar antes de ejecutar en hilos de Claude) ===",
    ),
  );
  let doc = {};
  if (fs.existsSync(CLAUDE_SETTINGS)) {
    try {
      doc = JSON.parse(fs.readFileSync(CLAUDE_SETTINGS, "utf8").replace(/^\uFEFF/, ""));
    } catch (e) {
      console.log(
        L(
          `  skipped: ${CLAUDE_SETTINGS} is not valid JSON (${e.message}); not touched`,
          `  omitido: ${CLAUDE_SETTINGS} no es JSON válido (${e.message}); no se toca`,
        ),
      );
      return;
    }
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      console.log(L(`  skipped: ${CLAUDE_SETTINGS} is not an object; not touched`, `  omitido: ${CLAUDE_SETTINGS} no es un objeto; no se toca`));
      return;
    }
  }
  const hooks = doc.hooks && typeof doc.hooks === "object" ? { ...doc.hooks } : {};
  const previousEntries = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse.filter((e) => !isOurHook(e)) : [];
  hooks.PreToolUse = [
    ...previousEntries,
    { matcher: HOOK_CLAUDE_MATCHER, hooks: [claudeHook(dir)] },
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

// ------------------------------------------------------ "delegations" MCP in T3 Code
//
// T3 Code stores user MCP servers in <T3CODE_HOME>/userdata/settings.json
// (default ~/.t3). The "delegations" server gives the task plan to ANY thread of
// T3, not just OpenCode ones, so it is registered here: before, only the command was printed
// and it had to be copied by hand. A .bak-* copy is made and the other mcpServers are NOT touched.
// Before 3.1 the server was registered as "delegaciones": if that entry points to this installation
// it is replaced by "delegations" (same settings), and uninstalling removes both.

const MCP_NAME = "delegations";
const LEGACY_MCP_NAME = "delegaciones";
/** Server script names: the current one and the pre-3.1 one. */
const MCP_SCRIPTS = ["delegations-mcp.mjs", "delegaciones-mcp.mjs"];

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

/** Arguments of an MCP entry (strings), or [] if it has none. */
function mcpArgs(entry) {
  return Array.isArray(entry?.transport?.args) ? entry.transport.args.map((a) => String(a)) : [];
}

/** Does the entry run this package's MCP server (any installation)? */
function isOurMcpEntry(entry) {
  return mcpArgs(entry).some((a) => MCP_SCRIPTS.some((name) => a.replace(/\\/g, "/").endsWith(`/mcp/${name}`)));
}

/** Does the entry run the MCP server of THIS installation (<dir>/mcp/...)? */
function mcpPointsTo(entry, dir) {
  const norm = (p) => {
    const resolved = path.resolve(p);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const scripts = MCP_SCRIPTS.map((name) => norm(path.join(dir, "mcp", name)));
  return mcpArgs(entry).some((a) => scripts.includes(norm(a)));
}

/** Is there a T3 to touch? (settings.json, data folder or a redirected T3CODE_HOME). */
function t3Available() {
  return fs.existsSync(T3_SETTINGS) || fs.existsSync(T3_HOME) || T3_HOME_REDIRECTED;
}

/** Manual registration instructions (when there is no T3 or the file is broken). */
function printManualMcp(dir, reason) {
  if (reason) console.log(`  ${reason}`);
  console.log(
    L(
      "  Register it once in T3 (Settings -> MCP servers, or ask an agent to do it with t3_mcp_server_update):",
      "  Regístralo una vez en T3 (Settings -> MCP servers, o pídeselo a un agente con t3_mcp_server_update):",
    ),
  );
  console.log(L(`    name: ${MCP_NAME}   command: "${process.execPath}"`, `    nombre: ${MCP_NAME}   comando: "${process.execPath}"`));
  console.log(`    args:   ${path.join(dir, "mcp", "delegations-mcp.mjs")}`);
}

/** Title of the MCP section (shared by registerT3Mcp and the manual fallback). */
function mcpSectionTitle() {
  return L(`\n=== “${MCP_NAME}” MCP for all T3 threads ===`, `\n=== MCP «${MCP_NAME}» para todos los hilos de T3 ===`);
}

/**
 * Registers (or updates) the "delegations" MCP server in T3 Code's settings.
 * Keeps the rest of the file and of the servers; if it was already identical, it does not rewrite it.
 * An old "delegaciones" entry of this installation is replaced (its settings are kept).
 * @returns {boolean} true if it ended up registered
 */
function registerT3Mcp(dir) {
  console.log(mcpSectionTitle());
  if (DRY) {
    console.log(L(`  [dry-run] would register “${MCP_NAME}” in ${T3_SETTINGS}`, `  [dry-run] registraría «${MCP_NAME}» en ${T3_SETTINGS}`));
    return false;
  }
  if (!t3Available()) {
    console.log(
      L(
        "  T3 Code is not installed: skipped (the registration can be repeated later).",
        "  T3 Code no está instalado: se omite (el registro se puede repetir luego).",
      ),
    );
    printManualMcp(dir, null);
    return false;
  }
  let doc = {};
  if (fs.existsSync(T3_SETTINGS)) {
    try {
      doc = JSON.parse(fs.readFileSync(T3_SETTINGS, "utf8").replace(/^\uFEFF/, ""));
    } catch (e) {
      printManualMcp(
        dir,
        L(
          `skipped: ${T3_SETTINGS} is not valid JSON (${e.message}); not touched`,
          `omitido: ${T3_SETTINGS} no es JSON válido (${e.message}); no se toca`,
        ),
      );
      return false;
    }
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      printManualMcp(dir, L(`skipped: ${T3_SETTINGS} is not an object; not touched`, `omitido: ${T3_SETTINGS} no es un objeto; no se toca`));
      return false;
    }
  }
  const servers =
    doc.mcpServers && typeof doc.mcpServers === "object" && !Array.isArray(doc.mcpServers)
      ? { ...doc.mcpServers }
      : {};
  const previousServer = servers[MCP_NAME];
  const legacyServer = servers[LEGACY_MCP_NAME];
  const replacesLegacy =
    Boolean(legacyServer) && typeof legacyServer === "object" && !Array.isArray(legacyServer) && mcpPointsTo(legacyServer, dir);
  // The old entry's settings (enabled, env…) carry over when there is no new one yet.
  const source = previousServer ?? (replacesLegacy ? legacyServer : undefined);
  const base = source && typeof source === "object" && !Array.isArray(source) ? source : {};
  const updated = t3McpEntry(dir);
  const previousTransport =
    base.transport && typeof base.transport === "object" && !Array.isArray(base.transport) ? base.transport : {};
  if (replacesLegacy) delete servers[LEGACY_MCP_NAME];
  servers[MCP_NAME] = {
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
  if (replacesLegacy) {
    console.log(
      L(
        `  the old “${LEGACY_MCP_NAME}” entry was replaced by “${MCP_NAME}” (restart T3 so it loads it)`,
        `  la entrada antigua «${LEGACY_MCP_NAME}» se sustituyó por «${MCP_NAME}» (reinicia T3 para que lo cargue)`,
      ),
    );
  } else if (before === JSON.stringify(servers[MCP_NAME])) {
    console.log(L(`  the “${MCP_NAME}” server was already up to date`, `  el servidor «${MCP_NAME}» ya estaba al día`));
  } else {
    console.log(
      L(
        `  registered “${MCP_NAME}” in ${T3_SETTINGS} (restart T3 so it loads it)`,
        `  registrado «${MCP_NAME}» en ${T3_SETTINGS} (reinicia T3 para que lo cargue)`,
      ),
    );
  }
  return true;
}

/** Removes the "delegations" MCP server (and the old "delegaciones" one) from T3 if they are ours. */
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
  const ours = [MCP_NAME, LEGACY_MCP_NAME].filter((name) => isOurMcpEntry(servers[name]));
  if (!ours.length) return;
  const rest = { ...servers };
  for (const name of ours) delete rest[name];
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
    console.log(L("  (--no-env: REFUSELESS_API_KEY is not persisted in the user environment)", "  (--no-env: no se persiste REFUSELESS_API_KEY en el entorno del usuario)"));
    return false;
  }
  if (DRY || NON_STANDARD_TARGET) {
    console.log(
      L(
        `  (REFUSELESS_API_KEY is not saved in the environment: ${DRY ? "dry-run" : "custom destination"})`,
        `  (no se guarda REFUSELESS_API_KEY en el entorno: ${DRY ? "dry-run" : "destino personalizado"})`,
      ),
    );
    return false;
  }
  process.env.REFUSELESS_API_KEY = apiKey;
  if (process.platform === "win32") {
    const r = spawnSync("setx", ["REFUSELESS_API_KEY", apiKey], { encoding: "utf8", windowsHide: true });
    if (r.status === 0) {
      console.log(L("  REFUSELESS_API_KEY variable saved for the user (setx)", "  variable REFUSELESS_API_KEY guardada para el usuario (setx)"));
      console.log(L("  (open processes do not see it: restart OpenCode/T3 Code)", "  (los procesos abiertos no la ven: reinicia OpenCode/T3 Code)"));
      return true;
    }
    const why = (r.stderr || r.stdout || "").trim() || r.status;
    console.log(L(`  warning: setx failed (${why}); export the key by hand`, `  aviso: setx falló (${why}); exporta la clave a mano`));
    return false;
  }
  // Unix: it is left in the shell profile that already exists (no files are invented).
  const profiles = [".bashrc", ".zshrc", ".profile"].map((f) => path.join(os.homedir(), f));
  const destination = profiles.find((f) => exists(f));
  if (!destination) {
    console.log(
      L(
        "  warning: ~/.bashrc, ~/.zshrc and ~/.profile not found; export REFUSELESS_API_KEY by hand",
        "  aviso: no encuentro ~/.bashrc, ~/.zshrc ni ~/.profile; exporta REFUSELESS_API_KEY a mano",
      ),
    );
    return false;
  }
  const current = fs.readFileSync(destination, "utf8");
  const line = `export REFUSELESS_API_KEY='${apiKey.replace(/'/g, `'\\''`)}'  # t3-orchestrator-optimizer`;
  const ours = /^export REFUSELESS_API_KEY=.*# t3-orchestrator-optimizer$/m;
  if (ours.test(current)) {
    writeFile(destination, current.replace(ours, () => line), { withBackup: false });
    return true;
  }
  if (/^\s*export\s+REFUSELESS_API_KEY=/m.test(current)) {
    console.log(L(`  REFUSELESS_API_KEY is already in ${destination} (not touched)`, `  ya hay REFUSELESS_API_KEY en ${destination} (no se toca)`));
    return false;
  }
  writeFile(destination, `${current}${current.endsWith("\n") || !current ? "" : "\n"}\n${line}\n`, {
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
  console.log(L("\n=== Refuseless key ===", "\n=== Clave de Refuseless ==="));
  if (!apiKey) {
    console.log(L("  warning: the key is empty; nothing is saved", "  aviso: la clave está vacía; no se guarda nada"));
    return false;
  }
  if (OFFLINE) {
    console.log(L("  (--offline: not verified against the API)", "  (--offline: no se verifica contra la API)"));
  } else {
    const v = await verifyApiKey({ apiKey, baseUrl: BASE_URL });
    if (v.ok) {
      console.log(L(`  key verified: the API returns ${v.models} models`, `  clave verificada: la API devuelve ${v.models} modelos`));
    } else if (v.rejected) {
      fail(L(`Refuseless rejected the key: ${v.error}`, `Refuseless rechazó la clave: ${v.error}`));
    } else {
      console.log(L(`  warning: could not verify it (${v.error}); it is saved anyway`, `  aviso: no se pudo verificar (${v.error}); se guarda igualmente`));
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
    console.log(L(`  warning: could not save the key (${r.error})`, `  aviso: no se pudo guardar la clave (${r.error})`));
    return false;
  }
  for (const f of r.files) console.log(L(`  key saved in ${f}`, `  clave guardada en ${f}`));
  persistEnv(apiKey);
  console.log(
    L(
      "  (not saved in opencode.json: it keeps using {env:REFUSELESS_API_KEY})",
      "  (no se guarda en opencode.json: sigue usando {env:REFUSELESS_API_KEY})",
    ),
  );
  return true;
}

/** After saving a key: T3 Code only sees it once restarted. Asks, and only if there is someone to answer. */
async function offerRestart() {
  if (DRY || NON_STANDARD_TARGET || !process.stdin.isTTY || !process.stdout.isTTY || !canRestart()) return;
  const answer = await askLine(
    L(
      "\nRestart T3 Code now to apply the changes? Threads that are working will be interrupted. [y/N] ",
      "\n¿Reiniciar T3 Code ahora para aplicar los cambios? Los hilos que estén trabajando se interrumpirán. [s/N] ",
    ),
  );
  if (!/^(y|yes|s|si|sí)$/i.test((answer ?? "").trim())) return;
  const r = restartT3();
  console.log(r.ok ? L("  Restarting T3 Code…", "  Reiniciando T3 Code…") : `  error: ${r.error}`);
}

/** Deletes <dir>/t3-frontend unless T3 is using it as its frontend. */
function removeT3Frontend(dir) {
  const folder = path.join(dir, "t3-frontend");
  // With T3 closed, T3 goes back to its own interface first (only if it uses one of our folders).
  if (!DRY) {
    const d = deactivateT3Panel({ dir });
    if (d.status === "removed") {
      console.log(L("  T3 Code will open with its original interface again.", "  T3 Code volverá a abrir con su interfaz original."));
    }
    // A reinstall activates the panel again on its own.
    fs.rmSync(path.join(dir, "t3-frontend-auto.json"), { force: true });
  }
  if (!fs.existsSync(folder)) return;
  if (activeFrontend(folder) === true) {
    console.log(L(`  kept ${folder}: T3 Code uses it as its frontend.`, `  se conserva ${folder}: T3 Code lo usa como frontend.`));
    console.log(
      L(
        "  First in T3: View -> Restore Bundled Frontend; then you can delete the folder.",
        "  Primero en T3: View -> Restore Bundled Frontend; luego puedes borrar la carpeta.",
      ),
    );
    return;
  }
  if (DRY) {
    console.log(L(`  [dry-run] delete -> ${folder}`, `  [dry-run] borrar -> ${folder}`));
    return;
  }
  fs.rmSync(folder, { recursive: true, force: true });
  console.log(L(`  deleted   ${folder}`, `  borrado   ${folder}`));
}

function uninstallOpenCode(dir) {
  console.log(L(`\n=== Uninstall OpenCode (${dir}) ===`, `\n=== Desinstalar OpenCode (${dir}) ===`));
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
  removeFile(path.join(dir, "lib", "archive.mjs"));
  removeFile(path.join(dir, "lib", "refuseless-key.mjs"));
  removeFile(path.join(dir, "lib", "restart-t3.mjs"));
  removeFile(path.join(dir, "t3-restart-request.json"), { withBackup: false });
  removeFile(path.join(dir, "refuseless-key-request.json"), { withBackup: false });
  removeFile(path.join(dir, "lib", "updates.mjs"));
  removeFile(path.join(dir, "update-check.json"), { withBackup: false });
  removeFile(path.join(dir, "update.log"), { withBackup: false });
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
  removeFile(path.join(dir, LEGACY_SKILL));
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
  console.log(L(`\n=== Uninstall Pi (${dir}) ===`, `\n=== Desinstalar Pi (${dir}) ===`));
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
  // Both modules above import the core.
  copyAsset(
    path.join("lib", "delegations-core.mjs"),
    path.join(REFRESHER_DIR, "lib", "delegations-core.mjs"),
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
 * Runs a PowerShell script and returns {ok, output}.
 * Used for the ScheduledTasks cmdlets, which allow S4U and battery settings (schtasks does not).
 */
function powershell(script) {
  const r = spawnSync(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { encoding: "utf8", windowsHide: true },
  );
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
  return { ok: r.status === 0, output, status: r.status };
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
      `$action = New-ScheduledTaskAction -Execute ${psQuote(REFRESHER_CMD)}`,
      `$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) ` +
        `-RepetitionInterval (New-TimeSpan -Hours ${REFRESH_HOURS})`,
      `$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType ${logonType} -RunLevel Limited`,
      "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries " +
        "-StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 1)",
      `Register-ScheduledTask -TaskName ${psQuote(TASK_NAME)} -Action $action -Trigger $trigger ` +
        "-Principal $principal -Settings $settings " +
        `-Description ${psQuote(L(`Refreshes the Refuseless models every ${REFRESH_HOURS} h`, `Refresca los modelos de Refuseless cada ${REFRESH_HOURS} h`))} -Force | Out-Null`,
      "Write-Output 'OK'",
    ].join("; ");

    const r = powershell(script);
    if (r.ok) return { ok: true, logonType };
    lastError = r.output.split("\n")[0] || L("no detail", "sin detalle");
    if (logonType === "S4U") {
      console.log(
        L(
          `  warning: S4U not available (${lastError}); trying LogonType Interactive`,
          `  aviso: S4U no disponible (${lastError}); se intenta LogonType Interactive`,
        ),
      );
    }
  }
  console.log(L(`  warning: PowerShell could not create the task (${lastError})`, `  aviso: PowerShell no pudo crear la tarea (${lastError})`));
  return { ok: false, error: lastError };
}

function registerScheduler() {
  if (DRY) {
    console.log(
      L(
        `  [dry-run] would schedule the refresh every ${REFRESH_HOURS} h (${TASK_NAME})`,
        `  [dry-run] programaría el refresco cada ${REFRESH_HOURS} h (${TASK_NAME})`,
      ),
    );
    return true;
  }
  if (process.platform === "win32") {
    const ps = registerWithPowerShell();
    if (ps.ok) {
      const detail =
        ps.logonType === "S4U"
          ? L("S4U, runs without a session and on battery", "S4U, corre sin sesión y con batería")
          : L("Interactive, runs on battery", "Interactive, corre con batería");
      console.log(
        L(
          `  scheduled: task "${TASK_NAME}" every ${REFRESH_HOURS} h (${detail})`,
          `  programado: tarea "${TASK_NAME}" cada ${REFRESH_HOURS} h (${detail})`,
        ),
      );
      return true;
    }
    console.log(
      L(
        '  warning: trying schtasks (it will be "interactive only" and without battery)',
        '  aviso: probando con schtasks (quedará en "solo interactivo" y sin batería)',
      ),
    );
    const r = spawnSync(
      "schtasks",
      ["/Create", "/F", "/TN", TASK_NAME, "/SC", "HOURLY", "/MO", String(REFRESH_HOURS), "/TR", `"${REFRESHER_CMD}"`],
      { encoding: "utf8", windowsHide: true },
    );
    if (r.status !== 0) {
      const msg = (r.stderr || r.stdout || "").trim().split("\n")[0];
      const why = msg || L("schtasks failed", "schtasks fallo");
      console.log(L(`  warning: could not schedule the task (${why})`, `  aviso: no pude programar la tarea (${why})`));
      return false;
    }
    console.log(
      L(
        `  scheduled: task "${TASK_NAME}" every ${REFRESH_HOURS} h (schtasks)`,
        `  programado: tarea "${TASK_NAME}" cada ${REFRESH_HOURS} h (schtasks)`,
      ),
    );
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
      console.log(
        L("  warning: could not write to crontab; schedule the refresh by hand", "  aviso: no pude escribir en crontab; programa a mano el refresco"),
      );
      return false;
    }
    console.log(L(`  scheduled: cron every ${REFRESH_HOURS} h`, `  programado: cron cada ${REFRESH_HOURS} h`));
    return true;
  } catch (err) {
    console.log(L(`  warning: cron not available (${err.message})`, `  aviso: cron no disponible (${err.message})`));
    return false;
  }
}

function unregisterScheduler() {
  if (DRY) {
    console.log(L(`  [dry-run] would remove the schedule ${TASK_NAME}`, `  [dry-run] quitaría la programación ${TASK_NAME}`));
    return;
  }
  if (process.platform === "win32") {
    const r = spawnSync("schtasks", ["/Delete", "/F", "/TN", TASK_NAME], { encoding: "utf8", windowsHide: true });
    console.log(
      r.status === 0
        ? L(`  task "${TASK_NAME}" deleted`, `  tarea "${TASK_NAME}" eliminada`)
        : L(`  (the task "${TASK_NAME}" did not exist)`, `  (la tarea "${TASK_NAME}" no existía)`),
    );
    return;
  }
  try {
    const cur = spawnSync("crontab", ["-l"], { encoding: "utf8" });
    const lines = (cur.stdout || "")
      .split("\n")
      .filter(Boolean)
      .filter((l) => !l.includes(CRON_MARK));
    spawnSync("crontab", ["-"], { input: lines.join("\n") + "\n", encoding: "utf8" });
    console.log(L("  cron entry deleted", "  entrada de cron eliminada"));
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
      "  Write-Output ('YES|' + $t.Principal.LogonType + '|' + $s.DisallowStartIfOnBatteries + '|' + " +
        "$s.StopIfGoingOnBatteries + '|' + $t.State + '|' + $i.LastTaskResult + '|' + $i.LastRunTime)",
      "}",
    ].join("; ");
    const r = powershell(script);
    if (r.ok && r.output.startsWith("NO")) {
      console.log(L(`  automatic refresh: not scheduled (task "${TASK_NAME}")`, `  refresco automático: no programado (tarea "${TASK_NAME}")`));
      return;
    }
    if (r.ok && r.output.startsWith("YES|")) {
      const [, logonType, disallowOnBattery, stopOnBattery, status, lastResult, lastRun] = r.output.split("|");
      const battery =
        disallowOnBattery.toLowerCase() === "false" && stopOnBattery.toLowerCase() === "false"
          ? L("runs on battery", "corre con batería")
          : L("does NOT start on battery", "NO arranca con batería");
      const ok = lastResult === "0" ? " (OK)" : "";
      console.log(L(`  automatic refresh: yes (task "${TASK_NAME}")`, `  refresco automático: sí (tarea "${TASK_NAME}")`));
      console.log(
        L(
          `    logon:            ${logonType}${logonType === "S4U" ? " (no session needed)" : ""}`,
          `    inicio de sesión: ${logonType}${logonType === "S4U" ? " (sin sesión iniciada)" : ""}`,
        ),
      );
      console.log(L(`    battery:          ${battery}`, `    batería:          ${battery}`));
      console.log(L(`    state:            ${status}`, `    estado:           ${status}`));
      console.log(L(`    last result:      ${lastResult}${ok} · ${lastRun}`, `    último resultado: ${lastResult}${ok} · ${lastRun}`));
      return;
    }
    // Without PowerShell: at least check that it exists.
    const q = spawnSync("schtasks", ["/Query", "/TN", TASK_NAME], { encoding: "utf8", windowsHide: true });
    console.log(
      q.status === 0
        ? L(`  automatic refresh: yes (task "${TASK_NAME}")`, `  refresco automático: sí (tarea "${TASK_NAME}")`)
        : L("  automatic refresh: not scheduled", "  refresco automático: no programado"),
    );
    return;
  }
  try {
    const cur = spawnSync("crontab", ["-l"], { encoding: "utf8" });
    console.log(
      (cur.stdout || "").includes(CRON_MARK)
        ? L("  automatic refresh: yes (cron)", "  refresco automático: sí (cron)")
        : L("  automatic refresh: not scheduled", "  refresco automático: no programado"),
    );
  } catch {
    console.log(L("  automatic refresh: unknown", "  refresco automático: desconocido"));
  }
}

function printRefreshState(label, dir) {
  const state = readRefreshState(dir);
  if (!state.updatedAt) {
    console.log(L(`  [${label}] models: no refresh recorded`, `  [${label}] modelos: sin refresco registrado`));
    return;
  }
  console.log(
    L(
      `  [${label}] models: ${state.keys.length} managed · last refresh ${state.updatedAt}`,
      `  [${label}] modelos: ${state.keys.length} gestionados · último refresco ${state.updatedAt}`,
    ),
  );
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
  console.log(L("\nThere are old versions of the package in:", "\nHay versiones antiguas del paquete en:"));
  for (const p of list) console.log(`  - ${p}`);
  console.log(L("You can delete them or use --clean-packages.", "Puedes borrarlas o usar --clean-packages."));
}

function cleanPackages() {
  console.log(L("\n=== Old package folders ===", "\n=== Carpetas antiguas del paquete ==="));
  const list = oldFolders();
  if (!list.length) {
    console.log(L("  no delegar-abliterated-v1/-v2 folders next to this one", "  no hay carpetas delegar-abliterated-v1/-v2 junto a esta"));
    return;
  }
  for (const p of list) {
    if (p === SRC_ROOT) continue;
    if (DRY) {
      console.log(L(`  [dry-run] would delete ${p}`, `  [dry-run] borraría ${p}`));
      continue;
    }
    try {
      fs.rmSync(p, { recursive: true, force: true });
      console.log(L(`  deleted   ${p}`, `  borrada   ${p}`));
    } catch (err) {
      const why = err.code ?? err.message;
      console.log(L(`  warning: could not delete ${p} (${why}); is it in use? Skipped`, `  aviso: no pude borrar ${p} (${why}); ¿está en uso? Se omite`));
    }
  }
}

/** Offline-first capabilities.json: catalog/manifest/fallback list (no API). */
async function fallbackCapabilities(reason) {
  MODELS = FALLBACK_MODELS;
  if (reason) {
    console.log(L(`  warning: ${reason}`, `  aviso: ${reason}`));
    console.log(
      L(
        "  using the fallback list included in the package (it may be out of date)",
        "  usando la lista de respaldo incluida en el paquete (puede estar desactualizada)",
      ),
    );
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
      if (cap.ok) {
        console.log(L(`  capabilities: ${cap.file}${cap.skipped ? " (already existed)" : ""}`, `  capacidades: ${cap.file}${cap.skipped ? " (ya existía)" : ""}`));
      } else console.log(L(`  capabilities warning: ${cap.error}`, `  aviso capacidades: ${cap.error}`));
    } catch (err) {
      console.log(L(`  capabilities warning: ${err.message}`, `  aviso capacidades: ${err.message}`));
    }
  }
}

// Updates the model list from the API; if that fails (or with --offline), it keeps the fallback one.
async function refreshModelList() {
  console.log(L("\n=== Refuseless models ===", "\n=== Modelos de Refuseless ==="));
  if (OFFLINE) {
    console.log(L("  --offline: the API is not queried (installation without network)", "  --offline: no se consulta la API (instalación sin red)"));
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
  console.log(L(`  ${res.models.length} models from the API (key: ${res.keySource})`, `  ${res.models.length} modelos desde la API (clave: ${res.keySource})`));
  for (const [name, r] of Object.entries(res.results ?? {})) {
    // Only the per-target results (capabilities and pairResults are reported apart).
    if (name !== "opencode" && name !== "pi") continue;
    const label = name === "opencode" ? "OpenCode" : "Pi";
    if (r.error) console.log(`  ${label}: ERROR ${r.error}`);
    else {
      console.log(
        L(
          `  ${label}: ${r.count} models${r.removed?.length ? ` · removed: ${r.removed.join(", ")}` : ""}`,
          `  ${label}: ${r.count} modelos${r.removed?.length ? ` · retirados: ${r.removed.join(", ")}` : ""}`,
        ),
      );
    }
  }
  for (const cap of Object.values(res.results?.capabilities ?? {})) {
    if (cap.ok) {
      console.log(
        L(
          `  capabilities: ${cap.file}${cap.changed === false ? " (no changes)" : ""}`,
          `  capacidades: ${cap.file}${cap.changed === false ? " (sin cambios)" : ""}`,
        ),
      );
    } else console.log(L(`  capabilities warning: ${cap.error}`, `  aviso capacidades: ${cap.error}`));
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
  path.join("lib", "archive.mjs"),
  path.join("lib", "refuseless-key.mjs"),
  path.join("lib", "restart-t3.mjs"),
  path.join("lib", "updates.mjs"),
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
  path.join("lib", "archive.mjs"),
  path.join("lib", "refuseless-key.mjs"),
  path.join("lib", "restart-t3.mjs"),
  path.join("lib", "updates.mjs"),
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
  console.log(L("\n=== Verification ===", "\n=== Verificación ==="));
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
      console.log(L(`  MISSING   ${rel}`, `  FALTA     ${rel}`));
    }
  }
  if (!missing.length) console.log(L(`  ${checked} files present`, `  ${checked} ficheros presentes`));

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
  console.log(L(`  syntax: ${modulesOk}/${modules.length} modules without errors`, `  sintaxis: ${modulesOk}/${modules.length} módulos sin errores`));

  for (const dir of dirs) {
    const cap = loadCapabilities(dir);
    if (!cap.exists) {
      failures++;
      console.log(L(`  MISSING   ${cap.file} (model capabilities)`, `  FALTA     ${cap.file} (capacidades de modelos)`));
      continue;
    }
    if (cap.corrupt) {
      failures++;
      console.log(`  ERROR     ${cap.file}: ${cap.error}`);
      continue;
    }
    const models = Object.keys(cap.doc?.models ?? {});
    const refuseless = models.filter((k) => k.startsWith("refuseless/")).length;
    if (!refuseless) {
      failures++;
      console.log(L(`  ERROR     ${cap.file} contains no refuseless/* models`, `  ERROR     ${cap.file} no contiene modelos refuseless/*`));
    } else {
      console.log(L(`  capabilities: ${refuseless} refuseless models in ${cap.file}`, `  capacidades: ${refuseless} modelos refuseless en ${cap.file}`));
    }
  }

  if (failures) {
    console.log(L(`  ${checked} files checked · ${failures} problem(s)`, `  ${checked} ficheros comprobados · ${failures} problema(s)`));
    return false;
  }
  console.log(L("  all correct", "  todo correcto"));
  return true;
}

// ------------------------------------------------------------------ main
const targets = resolveTargets();
console.log(
  L(
    `Targets: OpenCode=${targets.opencode ? "yes" : "no"} · Pi=${targets.pi ? "yes" : "no"}${DRY ? "  (dry-run)" : ""}`,
    `Objetivos: OpenCode=${targets.opencode ? "sí" : "no"} · Pi=${targets.pi ? "sí" : "no"}${DRY ? "  (dry-run)" : ""}`,
  ),
);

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
  console.log(
    enable
      ? L("\nDone. Delegation ENABLED (no restart needed).", "\nListo. Delegación ACTIVADA (sin necesidad de reiniciar).")
      : L("\nDone. Delegation DISABLED (no restart needed).", "\nListo. Delegación DESACTIVADA (sin necesidad de reiniciar)."),
  );
  process.exit(0);
}

// --set-key: only verify and save the key (installs nothing else). Useful on a clean PC
// or to rotate the key without going through the whole installer again.
if (flag("--set-key")) {
  // `--set-key -` reads it from stdin: that way it is not visible in the list of processes.
  const ok = await saveKey(SET_KEY_ARG === "-" ? fs.readFileSync(0, "utf8") : SET_KEY_ARG);
  console.log(ok ? L("\nDone. Key saved.", "\nListo. Clave guardada.") : L("\nThe key could not be saved.", "\nNo se pudo guardar la clave."));
  if (ok) await offerRestart();
  process.exit(ok ? 0 : 1);
}

if (flag("--refresh")) {
  const ok = await refreshModelList();
  process.exit(ok ? 0 : 1);
}

// Only (re)schedule the automatic refresh, without touching plugin or subagents.
// It is explicit: it is scheduled even if the target is custom (except --dry-run).
if (flag("--auto")) {
  console.log(L("\n=== Automatic refresh ===", "\n=== Refresco automático ==="));
  if (DRY) {
    console.log(L("  [dry-run] the CLI is not copied and nothing is scheduled", "  [dry-run] no se copia el CLI ni se programa nada"));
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
    removeFile(path.join(REFRESHER_DIR, "lib", "delegations-core.mjs"), { withBackup: false });
  } else {
    skipGlobal(
      L(
        "touching the global automatic refresh (scheduled task or ~/.refuseless-models)",
        "toca el refresco automático global (tarea programada ni ~/.refuseless-models)",
      ),
    );
  }
  console.log(
    L(
      "\nUninstalled (opencode.json, models.json and .bak-* copies were kept).",
      "\nDesinstalado (se conservaron opencode.json, models.json y copias .bak-*).",
    ),
  );
  process.exit(0);
}

// 0) New key (if one was passed): verified and saved BEFORE the refresh, so that
//    the refresh and Pi already find it without depending on environment variables.
let keyChanged = false;
if (API_KEY_ARG !== undefined) keyChanged = await saveKey(API_KEY_ARG);
// 0a) Initial setup: provider and key, if there is a terminal to ask in and no key yet.
else if (
  process.stdin.isTTY && process.stdout.isTTY && !DRY && !OFFLINE &&
  !(await resolveApiKey({ opencodeDir: DEFAULT_OPENCODE_DIR, piDir: DEFAULT_PI_DIR }))
) {
  ({ saved: keyChanged } = await initialSetup({ verify: (apiKey) => verifyApiKey({ apiKey, baseUrl: BASE_URL }), save: saveKey }));
}

// 0b) OpenCode, if it is missing.
if (targets.opencode && TOUCHES_GLOBAL && !flag("--no-opencode-cli")) installOpenCodeCli();

// 1) Models up to date (API -> opencode.json / models.json; or fallback list with --offline)
const refreshed = await refreshModelList();

// 2) Plugin, extension, subagents and settings
if (targets.opencode) installOpenCode(DEFAULT_OPENCODE_DIR);
if (targets.pi) installPi(DEFAULT_PI_DIR);

// The T3 panel shows the initial setup if there is no key: it learns it from this file.
if (targets.opencode && !DRY) {
  try {
    publishState(DEFAULT_OPENCODE_DIR);
  } catch {}
}

// 2b) "Delegations" inside T3 Code (T3's own frontend). Only in the default
// folder: with a custom target nothing outside it is touched.
if (targets.opencode && TOUCHES_GLOBAL && !flag("--no-t3")) await prepareT3Frontend(DEFAULT_OPENCODE_DIR);

if (targets.opencode && !DRY && !flag("--no-t3") && (TOUCHES_GLOBAL || T3_HOME_REDIRECTED)) {
  if (!flag("--no-opencode-cli")) enableT3OpenCode();
  prepareDestinations(DEFAULT_OPENCODE_DIR);
}

// 2c) Plans in threads of any provider: Claude Code hook (alwaysPlan) and the
// "delegations" MCP server (registered in T3's settings, with backup).
if (targets.opencode && !flag("--no-t3")) {
  if (!flag("--no-hook-claude")) {
    if (TOUCHES_GLOBAL) installClaudeHook(DEFAULT_OPENCODE_DIR);
    else {
      console.log(
        L(
          "\n(~/.claude/settings.json is not touched: custom destination or dry-run)",
          "\n(no se toca ~/.claude/settings.json: destino personalizado o dry-run)",
        ),
      );
    }
  }
  if (TOUCHES_T3) {
    registerT3Mcp(DEFAULT_OPENCODE_DIR);
  } else if (!flag("--no-mcp-t3")) {
    console.log(mcpSectionTitle());
    printManualMcp(
      DEFAULT_OPENCODE_DIR,
      L("not registered automatically (dry-run or custom destination)", "no se registra automáticamente (dry-run o destino personalizado)"),
    );
  }
}

// 3) Automatic refresh, so it does not go stale again
if (flag("--no-auto")) {
  // explicit request not to schedule
} else if (!TOUCHES_GLOBAL) {
  console.log(L("\n=== Automatic refresh ===", "\n=== Refresco automático ==="));
  skipGlobal(
    L(
      "scheduling the global automatic refresh (use --auto to force it)",
      "programa el refresco automático global (usa --auto para forzarlo)",
    ),
  );
} else {
  console.log(L("\n=== Automatic refresh ===", "\n=== Refresco automático ==="));
  installRefresher();
  registerScheduler();
}

// 4) Warning about old package folders (it only warns; deleting is --clean-packages).
warnOldFolders();

// 5) Final verification: that what was copied is there, that it parses and that capabilities.json has models.
let verificationOk = true;
if (!DRY) verificationOk = verifyInstallation();

// 6) Native panel: last, because it goes on in the background.
if (verificationOk && targets.opencode && TOUCHES_GLOBAL && !flag("--no-t3") && !flag("--no-t3-panel")) {
  await offerNativePanel(DEFAULT_OPENCODE_DIR);
}

console.log(
  L(
    `
Done. Final steps:
  1. Restart OpenCode / Pi (or press Refresh in T3 Code -> Settings -> Providers).
  2. The models update by themselves every ${REFRESH_HOURS} h. To force it now:
       node install.mjs --refresh
${refreshed ? "" : "\n  (warning: this time the fallback list was used; check the credential and run --refresh again)\n"}`,
    `
Listo. Pasos finales:
  1. Reinicia OpenCode / Pi (o pulsa Refresh en T3 Code -> Settings -> Providers).
  2. Los modelos se actualizan solos cada ${REFRESH_HOURS} h. Para forzarlo ahora:
       node install.mjs --refresh
${refreshed ? "" : "\n  (aviso: esta vez se usó la lista de respaldo; revisa la credencial y vuelve a ejecutar --refresh)\n"}`,
  ),
);
if (!verificationOk) {
  console.log(
    L(
      "  (the verification found problems: see the MISSING/ERROR lines above)\n",
      "  (la verificación encontró problemas: mira los FALTA/ERROR de arriba)\n",
    ),
  );
  process.exit(1);
}
if (keyChanged) await offerRestart();
