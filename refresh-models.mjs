#!/usr/bin/env node
// refresh-models.mjs — updates the Refuseless models from its API.
//
// Uso:
//   node refresh-models.mjs                 refreshes OpenCode and Pi (the detected ones)
//   node refresh-models.mjs --opencode      OpenCode only (and therefore T3 Code)
//   node refresh-models.mjs --pi            Pi only
//   node refresh-models.mjs --all           both, even if they don't exist yet
//   node refresh-models.mjs --dry-run       shows what it would do without writing
//   node refresh-models.mjs --json          JSON output (for scripts/cron)
//   node refresh-models.mjs --quiet         silencioso salvo errores
//   node refresh-models.mjs --api-key K     forces the key (otherwise: env, T3 Code/OpenCode, auth.json)
//   node refresh-models.mjs --opencode-dir DIR / --pi-dir DIR
//
// The key is taken from the credential that T3 Code / OpenCode already have stored, so
// normally nothing needs to be passed.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  defaultOpencodeDir,
  defaultPiDir,
  refreshModels,
  readRefreshState,
  REFUSELESS_BASE_URL,
} from "./lib/refuseless-models.mjs";

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f) => {
  const i = args.indexOf(f);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith("--")) {
    console.error(`error: falta el valor de ${f}`);
    process.exit(2);
  }
  return v;
};

if (has("--help") || has("-h")) {
  console.log(`Uso: node refresh-models.mjs [opciones]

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
`);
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
  console.log(`Refuseless: ${res.models.length} modelos desde ${res.keySource}`);
  if (targets.opencode) {
    const r = res.results.opencode ?? {};
    console.log(
      r.error
        ? `  OpenCode: ERROR ${r.error}`
        : `  OpenCode: ${r.count} modelos -> ${r.path}${r.removed?.length ? ` (retirados: ${r.removed.join(", ")})` : ""}`,
    );
  }
  if (targets.pi) {
    const r = res.results.pi ?? {};
    console.log(
      r.error
        ? `  Pi: ERROR ${r.error}`
        : `  Pi: ${r.count} modelos -> ${r.path}${r.removed?.length ? ` (retirados: ${r.removed.join(", ")})` : ""}`,
    );
  }
  const state = readRefreshState(targets.opencode ? opencodeDir : piDir);
  if (state.updatedAt) console.log(`  actualizado: ${state.updatedAt}`);
  for (const cap of Object.values(res.results?.capacidades ?? {})) {
    if (cap.ok) console.log(`  capacidades: ${cap.file}${cap.cambiado === false ? " (sin cambios)" : ""}`);
    else console.log(`  capacidades: AVISO ${cap.error}`);
  }
  if (!quiet) console.log("\nReinicia OpenCode / Pi / T3 Code (o pulsa Refresh en Providers) para ver los cambios.");
}

process.exit(res.ok ? 0 : 1);
