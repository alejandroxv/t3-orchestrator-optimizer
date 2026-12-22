#!/usr/bin/env node
// refresh-models.mjs — updates the Refuseless models from its API.
//
// Usage:
//   node refresh-models.mjs                 refreshes OpenCode and Pi (the detected ones)
//   node refresh-models.mjs --opencode      OpenCode only (and therefore T3 Code)
//   node refresh-models.mjs --pi            Pi only
//   node refresh-models.mjs --all           both, even if they don't exist yet
//   node refresh-models.mjs --dry-run       shows what it would do without writing
//   node refresh-models.mjs --json          JSON output (for scripts/cron)
//   node refresh-models.mjs --quiet         silent except for errors
//   node refresh-models.mjs --api-key K     forces the key (otherwise: env, T3 Code/OpenCode, auth.json)
//   node refresh-models.mjs --opencode-dir DIR / --pi-dir DIR
//
// The key is taken from the credential that T3 Code / OpenCode already have stored, so
// normally nothing needs to be passed.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  defaultOpencodeDir,
  defaultPiDir,
  refreshModels,
  readRefreshState,
  REFUSELESS_BASE_URL,
} from "./lib/refuseless-models.mjs";

// ------------------------------------------------------------------ interface language
// Same rules as uiLanguage() in lib/delegations-core.mjs.

const LANGUAGE_ENV = "ABLITERATED_OPTIMIZER_LANG";

function pickLanguage(locale) {
  return /^es(?:[-_]|$)/i.test(String(locale ?? "").trim()) ? "es" : "en";
}

let languageCache = { file: "", mtimeMs: -1, lang: "" };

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
  if (!chosen) {
    let locale = "";
    try {
      locale = Intl.DateTimeFormat().resolvedOptions().locale || "";
    } catch {
      locale = "";
    }
    chosen = pickLanguage(locale || process.env.LC_ALL || process.env.LANG || "");
  }
  languageCache = { file, mtimeMs, lang: chosen };
  return chosen;
}

/** Picks the text for the interface language: `L("Saved", "Guardado")`. */
function L(en, es) {
  return uiLanguage() === "es" ? es : en;
}


const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f) => {
  const i = args.indexOf(f);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith("--")) {
    console.error(L(`error: missing value for ${f}`, `error: falta el valor de ${f}`));
    process.exit(2);
  }
  return v;
};

if (has("--help") || has("-h")) {
  console.log(
    L(
      `Usage: node refresh-models.mjs [options]

  --opencode          OpenCode / T3 Code only
  --pi                Pi only
  --all               both (even if the folders do not exist yet)
  --api-key KEY       forces the Refuseless key
  --base-url URL      alternative endpoint (default ${REFUSELESS_BASE_URL})
  --opencode-dir DIR  OpenCode config (default ${defaultOpencodeDir()})
  --pi-dir DIR        Pi agent (default ${defaultPiDir()})
  --dry-run           simulates without writing
  --json              JSON output
  --quiet             no informational messages
  -h, --help          this help
`,
      `Uso: node refresh-models.mjs [opciones]

  --opencode          solo OpenCode / T3 Code
  --pi                solo Pi
  --all               ambos (aunque las carpetas no existan aún)
  --api-key CLAVE     fuerza la clave de Refuseless
  --base-url URL      endpoint alternativo (defecto ${REFUSELESS_BASE_URL})
  --opencode-dir DIR  config de OpenCode (defecto ${defaultOpencodeDir()})
  --pi-dir DIR        agente de Pi (defecto ${defaultPiDir()})
  --dry-run           simula sin escribir
  --json              salida JSON
  --quiet             sin mensajes informativos
  -h, --help          esta ayuda
`,
    ),
  );
  process.exit(0);
}

const opencodeDir = path.resolve(val("--opencode-dir") ?? defaultOpencodeDir());
const piDir = path.resolve(val("--pi-dir") ?? defaultPiDir());
const dryRun = has("--dry-run");
const quiet = has("--quiet");
const asJson = has("--json");

function resolveTargets() {
  if (has("--all")) return { opencode: true, pi: true };
  if (has("--opencode") || has("--pi")) return { opencode: has("--opencode"), pi: has("--pi") };
  const oc = fs.existsSync(opencodeDir);
  const pi = fs.existsSync(piDir);
  if (!oc && !pi) return { opencode: true, pi: true };
  return { opencode: oc, pi: pi };
}

const targets = resolveTargets();
const log = quiet || asJson ? () => {} : (m) => console.log(`  ${m}`);

const res = await refreshModels({
  opencodeDir,
  piDir,
  targets,
  apiKey: val("--api-key"),
  baseUrl: val("--base-url") ?? REFUSELESS_BASE_URL,
  dryRun,
  log,
});

if (asJson) {
  console.log(JSON.stringify({ ...res, targets, opencodeDir, piDir, dryRun }, null, 2));
} else if (!res.ok) {
  console.error(`error: ${res.error}`);
} else {
  console.log(L(`Refuseless: ${res.models.length} models from ${res.keySource}`, `Refuseless: ${res.models.length} modelos desde ${res.keySource}`));
  if (targets.opencode) {
    const r = res.results.opencode ?? {};
    console.log(
      r.error
        ? `  OpenCode: ERROR ${r.error}`
        : L(
            `  OpenCode: ${r.count} models -> ${r.path}${r.removed?.length ? ` (removed: ${r.removed.join(", ")})` : ""}`,
            `  OpenCode: ${r.count} modelos -> ${r.path}${r.removed?.length ? ` (retirados: ${r.removed.join(", ")})` : ""}`,
          ),
    );
  }
  if (targets.pi) {
    const r = res.results.pi ?? {};
    console.log(
      r.error
        ? `  Pi: ERROR ${r.error}`
        : L(
            `  Pi: ${r.count} models -> ${r.path}${r.removed?.length ? ` (removed: ${r.removed.join(", ")})` : ""}`,
            `  Pi: ${r.count} modelos -> ${r.path}${r.removed?.length ? ` (retirados: ${r.removed.join(", ")})` : ""}`,
          ),
    );
  }
  const state = readRefreshState(targets.opencode ? opencodeDir : piDir);
  if (state.updatedAt) console.log(L(`  updated: ${state.updatedAt}`, `  actualizado: ${state.updatedAt}`));
  for (const cap of Object.values(res.results?.capabilities ?? {})) {
    if (cap.ok) {
      console.log(
        L(
          `  capabilities: ${cap.file}${cap.changed === false ? " (no changes)" : ""}`,
          `  capacidades: ${cap.file}${cap.changed === false ? " (sin cambios)" : ""}`,
        ),
      );
    } else console.log(L(`  capabilities: WARNING ${cap.error}`, `  capacidades: AVISO ${cap.error}`));
  }
  if (!quiet) {
    console.log(
      L(
        "\nRestart OpenCode / Pi / T3 Code (or press Refresh in Providers) to see the changes.",
        "\nReinicia OpenCode / Pi / T3 Code (o pulsa Refresh en Providers) para ver los cambios.",
      ),
    );
  }
}

process.exit(res.ok ? 0 : 1);
