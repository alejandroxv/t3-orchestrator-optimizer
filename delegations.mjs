#!/usr/bin/env node
// delegations.mjs — CLI to manage the delegation rules of the "t3-orchestrator-optimizer" plugin.
//
// This file is only the text layer: all the logic lives in lib/delegations-core.mjs
// (the same one used by the web interface in ui/server.mjs). The output and exit codes are
// the usual ones: 0 ok, 1 data/file error, 2 usage error.
//
// What it is for:
//   The plugin pairs abliterated models with subagents using `pairs` and `mark` inside
//   abliterated-optimizer.json. That works for a few cases. This CLI maintains, separately, a
//   `delegations.json` file with MANY rules, one per model, and with three destination types:
//
//     agent    -> a local OpenCode subagent (executor-qwen4, executor-deepseek...)
//     model    -> a normal Refuseless model (same agent, but the work runs on it)
//     external -> another provider (T3 Code) through the `delegate_task` tool
//
//   (The old Spanish keys and values — reglas, tipo, destino, agente, modelo, externo… — are still read.)
//   The plugin reads `delegations.json` from the OpenCode configuration folder (next to
//   abliterated-optimizer.json). If it doesn't exist or is corrupt, the plugin keeps working
//   exactly as before (pairs + brand).
//
// File schema (version 1):
//
//   {
//     "version": 1,
//     "rules": [
//       { "id": "r-1a2b3c", "model": "refuseless/glm-5.3-abliterated",
//         "type": "model", "destination": "refuseless/deepseek-v4.1-flash-fast",
//         "enabled": true, "note": "" },
//       { "id": "r-4d5e6f", "model": "refuseless/qwen4-35b-abliterated",
//         "type": "agent", "destination": "executor-qwen4", "enabled": true },
//       { "id": "r-7a8b9c", "model": "refuseless/deepseek-v4.1-flash-abliterated",
//         "type": "external", "destination": "claudeAgent/claude-opus-5-5", "context": "brief",
//         "fallback": "executor-deepseek", "enabled": true }
//     ]
//   }
//
// Quick usage:
//   node delegations.mjs list
//   node delegations.mjs add --model refuseless/glm-5.3-abliterated \
//                            --type model --destination refuseless/deepseek-v4.1-flash-fast
//   node delegations.mjs disable --model refuseless/glm-5.3-abliterated
//   node delegations.mjs validate
//
// Conventions:
//   * Atomic write (tmp + rename) and a `.bak-<timestamp>` copy before overwriting.
//   * If the JSON is corrupt it is NOT overwritten: a warning is given and the exit code is != 0.
//   * `--dry-run` shows what it would do without touching the disk.
//   * `--json` gives script-friendly output.
//   * Without `--dir` the default configuration is used: if it doesn't match the cwd, the real path
//     is warned about on stderr (stdout and exit codes don't change).
//   * Exit codes: 0 ok, 1 data/file error, 2 usage error (arguments).

import path from "node:path";
import {
  SCHEMA_VERSION,
  add,
  setEnabled,
  load,
  loadDestinations,
  checkDestination,
  defaultDir,
  resolveT3Dir,
  exportRules,
  importRules,
  listRules,
  normalizeType,
  destinationOptions,
  remove,
  refreshDestinations,
  destinationsPath,
  validate,
  L,
} from "./lib/delegations-core.mjs";

// ------------------------------------------------------------------ options

// Canonical options (English) and their legacy Spanish aliases (accepted just the same).
const VALUE_OPTIONS = new Map([
  ["--dir", "dir"],
  ["--model", "model"],
  ["--type", "type"],
  ["--destination", "destination"],
  ["--context", "context"],
  ["--fallback", "fallback"],
  ["--note", "note"],
  ["--id", "id"],
  ["--check", "check"],
  // Legacy aliases
  ["--modelo", "model"],
  ["--tipo", "type"],
  ["--destino", "destination"],
  ["--contexto", "context"],
  ["--respaldo", "fallback"],
  ["--nota", "note"],
  ["--comprobar", "check"],
]);
const BOOLEAN_OPTIONS = new Map([
  ["--json", "json"],
  ["--dry-run", "dryRun"],
  ["--force", "force"],
  ["--refresh", "refresh"],
  ["--help", "help"],
  ["-h", "help"],
  // Legacy aliases
  ["--forzar", "force"],
  ["--refrescar", "refresh"],
]);

function fail(msg) {
  console.error(`error: ${msg}`);
  process.exit(1);
}

function failUsage(msg) {
  console.error(`error: ${msg}`);
  console.error(L("use --help to see the commands and options", "usa --help para ver los comandos y opciones"));
  process.exit(2);
}

// ------------------------------------------------------------------ output

function ruleText(r) {
  const active = (r.enabled ?? r["habilitada"]) !== false;
  const model = String(r.model ?? r["modelo"] ?? "");
  const type = String(r.type ?? r["tipo"] ?? "");
  const destination = String(r.destination ?? r["destino"] ?? "");
  const context = r.context ?? r["contexto"];
  const fallback = r.fallback ?? r["respaldo"];
  return {
    active,
    status: active ? L("active", "activa") : "off",
    id: String(r.id ?? ""),
    model,
    type,
    destination,
    extra:
      type === "external"
        ? [context ? `ctx=${context}` : "", fallback ? `fallback=${fallback}` : ""].filter(Boolean).join(" ")
        : fallback
          ? `fallback=${fallback}`
          : "",
    note: String(r.note ?? r["nota"] ?? ""),
  };
}

function table(rows) {
  const header = [
    "ID",
    L("STATUS", "ESTADO"),
    L("MODEL", "MODELO"),
    L("TYPE", "TIPO"),
    L("DESTINATION", "DESTINO"),
    "EXTRA",
    L("NOTE", "NOTA"),
  ];
  const columns = ["id", "status", "model", "type", "destination", "extra", "note"];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((f) => String(f[columns[i]]).length), 0));
  const line = (values) =>
    values
      .map((v, i) => String(v).padEnd(widths[i]))
      .join("  ")
      .replace(/\s+$/, "");
  return [line(header), line(widths.map((n) => "-".repeat(n))), ...rows.map((f) => line(columns.map((c) => f[c])))].join(
    "\n",
  );
}

function emit(opts, data, text) {
  if (opts.json) console.log(JSON.stringify(data, null, 2));
  else if (text) console.log(text);
}

/**
 * Backup line for the text output. In `--dry-run` the concrete path is not announced
 * (nothing is created): it only says it would be created.
 */
function backupLine(res, opts) {
  if (!res?.backup) return "";
  return opts.dryRun ? L("[dry-run] would create a backup", "[dry-run] crearía backup") : `backup: ${res.backup}`;
}

// ------------------------------------------------------------------ commands

function cmdList(dir, opts) {
  const res = listRules(dir);
  const rows = res.rules.map(ruleText);
  if (opts.json) {
    emit(opts, {
      ok: true,
      file: res.file,
      exists: res.exists,
      version: res.version,
      total: rows.length,
      active: rows.filter((f) => f.active).length,
      rules: res.rules,
    });
    return 0;
  }
  if (!res.exists) {
    console.log(
      L(
        `(${res.file} does not exist; no rules: the plugin will use pairs + mark)`,
        `(no existe ${res.file}; sin reglas: el plugin usará pares + marca)`,
      ),
    );
  }
  console.log(L(`${res.file}  ·  ${rows.length} rule(s)`, `${res.file}  ·  ${rows.length} regla(s)`));
  if (!rows.length) return 0;
  console.log("");
  console.log(table(rows));
  return 0;
}

function cmdAdd(dir, opts) {
  const res = add(dir, opts, { dryRun: !!opts.dryRun });
  if (!res.ok) {
    if (res.problems) {
      for (const p of res.problems) console.error(`error: ${p}`);
      return 1;
    }
    fail(res.error);
  }
  emit(
    opts,
    {
      ok: true,
      action: "add",
      id: res.id,
      rule: res.rule,
      file: res.file,
      changed: res.changed,
      backup: res.backup,
      dryRun: !!opts.dryRun,
    },
    [
      L(
        `${opts.dryRun ? "[dry-run] would add" : "added"} rule ${res.id}: ${res.rule.model} → ${res.rule.destination} (${res.rule.type})`,
        `${opts.dryRun ? "[dry-run] añadiría" : "añadida"} regla ${res.id}: ${res.rule.model} → ${res.rule.destination} (${res.rule.type})`,
      ),
      backupLine(res, opts),
      L(`file: ${res.file}`, `archivo: ${res.file}`),
    ]
      .filter(Boolean)
      .join("\n"),
  );
  return 0;
}

function cmdRemove(dir, opts) {
  const res = remove(dir, opts, { dryRun: !!opts.dryRun });
  if (!res.ok) fail(res.error);
  const q = res.removed;
  emit(
    opts,
    { ok: true, action: "remove", removed: q, file: res.file, backup: res.backup, dryRun: !!opts.dryRun },
    L(
      `${opts.dryRun ? "[dry-run] would remove" : "removed"} rule ${q.id} (${q.model} → ${q.destination})`,
      `${opts.dryRun ? "[dry-run] quitaría" : "quitada"} la regla ${q.id} (${q.model} → ${q.destination})`,
    ),
  );
  return 0;
}

function cmdSetEnabled(dir, opts, enable) {
  const res = setEnabled(dir, opts, enable, { dryRun: !!opts.dryRun });
  if (!res.ok) fail(res.error);
  if (res.alreadyPresent) {
    emit(
      opts,
      { ok: true, action: enable ? "enable" : "disable", id: res.id, changed: false },
      enable
        ? L(`rule ${res.id} was already active`, `la regla ${res.id} ya estaba activa`)
        : L(`rule ${res.id} was already disabled`, `la regla ${res.id} ya estaba desactivada`),
    );
    return 0;
  }
  emit(
    opts,
    {
      ok: true,
      action: enable ? "enable" : "disable",
      id: res.id,
      rule: res.rule,
      changed: res.changed,
      backup: res.backup,
      dryRun: !!opts.dryRun,
    },
    `${opts.dryRun ? "[dry-run] " : ""}` +
      (enable
        ? L(`rule ${res.id} enabled (${res.rule.model})`, `regla ${res.id} activada (${res.rule.model})`)
        : L(`rule ${res.id} disabled (${res.rule.model})`, `regla ${res.id} desactivada (${res.rule.model})`)),
  );
  return 0;
}

function cmdValidate(dir, opts) {
  const res = validate(dir);
  if (opts.json) {
    emit(opts, {
      ok: res.problems.length === 0,
      file: res.file,
      exists: res.exists,
      total: res.total,
      active: res.active,
      problems: res.problems,
      warnings: res.warnings,
    });
    return res.problems.length ? 1 : 0;
  }
  console.log(
    L(
      `validating ${res.file}${res.exists ? "" : " (does not exist: treated as empty)"}`,
      `validando ${res.file}${res.exists ? "" : " (no existe: se considera vacío)"}`,
    ),
  );
  console.log(L(`  ${res.total} rule(s), ${res.active} active`, `  ${res.total} regla(s), ${res.active} activa(s)`));
  if (res.warnings.length) {
    console.log(
      L(
        `  ${res.warnings.length} warning(s) (they do not prevent using them):`,
        `  ${res.warnings.length} aviso(s) (no impiden usarlas):`,
      ),
    );
    for (const a of res.warnings) console.log(`   ~ ${a}`);
  }
  if (!res.problems.length) {
    console.log(L("  OK: no problems", "  OK: sin problemas"));
    return 0;
  }
  console.log(L(`  ${res.problems.length} problem(s):`, `  ${res.problems.length} problema(s):`));
  for (const p of res.problems) console.log(`   - ${p}`);
  return 1;
}

function cmdDestinations(dir, opts) {
  // --check ID: validity check of a specific destination.
  if (opts.check !== undefined) {
    const r = checkDestination(dir, opts.check);
    if (opts.json) {
      emit(opts, r);
      return r.ok ? 0 : 1;
    }
    if (r.ok) {
      const shown = r.type === "external" ? `${r.providerInstanceId}/${r.model}` : r.agent;
      console.log(L(`OK: ${r.id} (${r.type}: ${shown}) is in the catalog`, `OK: ${r.id} (${r.type}: ${shown}) está en el catálogo`));
      return 0;
    }
    console.log(r.notice);
    return 1;
  }

  if (opts.refresh) {
    const r = refreshDestinations(dir, { dryRun: !!opts.dryRun });
    if (!r.ok) {
      if (opts.json) {
        emit(opts, { ok: false, error: r.error, file: r.file });
        return 1;
      }
      console.error(`error: ${r.error}`);
      return 1;
    }
    if (opts.json) {
      emit(opts, {
        ok: true,
        action: "refresh",
        file: r.file,
        changed: r.changed,
        backup: r.backup,
        t3Dir: r.t3Dir,
        warnings: r.warnings,
        destinations: r.doc,
      });
      return 0;
    }
    console.log(
      L(
        `${opts.dryRun ? "[dry-run] would generate" : "catalog updated"}: ` +
          `${r.doc.local.length} local, ${r.doc.external.length} external`,
        `${opts.dryRun ? "[dry-run] generaría" : "catálogo actualizado"}: ` +
          `${r.doc.local.length} local(es), ${r.doc.external.length} externo(s)`,
      ),
    );
    console.log(backupLine(r, opts));
    console.log(L(`file: ${r.file}`, `archivo: ${r.file}`));
    console.log(L(`source: T3 (${r.t3Dir})`, `fuente: T3 (${r.t3Dir})`));
    for (const a of r.warnings) console.log(`  ~ ${a}`);
    return 0;
  }

  const { exists, file, catalog, error } = loadDestinations(dir);
  const options = destinationOptions(catalog);
  if (opts.json) {
    emit(opts, {
      ok: true,
      file,
      exists,
      error,
      updatedAt: catalog.updatedAt,
      source: catalog.source,
      t3Dir: resolveT3Dir(),
      local: catalog.local,
      external: catalog.external,
      options,
    });
    return 0;
  }
  if (error) console.error(L(`warning: ${error}`, `aviso: ${error}`));
  if (!exists) {
    console.log(
      L(
        `(${file} does not exist; no catalog: the per-conversation selector is not offered)`,
        `(no existe ${file}; sin catálogo: el selector por conversación no se ofrece)`,
      ),
    );
  }
  console.log(
    L(
      `${file}  ·  ${catalog.local.length} local, ${catalog.external.length} external` +
        `${catalog.updatedAt ? `  ·  updated ${catalog.updatedAt}` : ""}`,
      `${file}  ·  ${catalog.local.length} local(es), ${catalog.external.length} externo(s)` +
        `${catalog.updatedAt ? `  ·  actualizado ${catalog.updatedAt}` : ""}`,
    ),
  );
  if (!options.length) return 0;
  const rows = options.map((o) => ({
    n: String(o.n),
    id: o.id,
    label: o.label,
    origin:
      o.type === "auto"
        ? "—"
        : (o.type === "agent"
            ? catalog.local.find((l) => `agent:${l.agent}` === o.id)
            : catalog.external.find((e) => `external:${e.providerInstanceId}/${e.model}` === o.id)
          )?.manual === true
          ? "manual"
          : "T3",
  }));
  console.log("");
  console.log(destinationsTable(rows));
  return 0;
}

/** Table of destination options (#, id, label, origin). */
function destinationsTable(rows) {
  const header = ["#", "ID", L("LABEL", "ETIQUETA"), L("ORIGIN", "ORIGEN")];
  const columns = ["n", "id", "label", "origin"];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((f) => String(f[columns[i]]).length), 0));
  const line = (values) =>
    values
      .map((v, i) => String(v).padEnd(widths[i]))
      .join("  ")
      .replace(/\s+$/, "");
  return [line(header), line(widths.map((n) => "-".repeat(n))), ...rows.map((f) => line(columns.map((c) => f[c])))].join("\n");
}

function cmdExport(dir, opts, destination) {
  if (!destination) return failUsage(L("missing the output path: export <path.json>", "falta la ruta de salida: export <ruta.json>"));
  const res = exportRules(dir, destination, { dryRun: !!opts.dryRun });
  emit(
    opts,
    {
      ok: true,
      action: "export",
      origin: res.origin,
      destination: res.destination,
      rules: res.rules,
      changed: res.changed,
      backup: res.backup,
      dryRun: !!opts.dryRun,
    },
    [
      L(
        `${opts.dryRun ? "[dry-run] would export" : res.changed ? "exported" : "no changes,"} ${res.rules} rule(s) to ${res.destination}`,
        `${opts.dryRun ? "[dry-run] exportaría" : res.changed ? "exportadas" : "sin cambios,"} ${res.rules} regla(s) a ${res.destination}`,
      ),
      backupLine(res, opts),
    ]
      .filter(Boolean)
      .join("\n"),
  );
  return 0;
}

function cmdImport(dir, opts, origin) {
  if (!origin) return failUsage(L("missing the input path: import <path.json>", "falta la ruta de entrada: import <ruta.json>"));
  const res = importRules(dir, origin, { dryRun: !!opts.dryRun });
  const filePath = path.resolve(origin);
  emit(
    opts,
    {
      ok: res.ok,
      action: "import",
      origin: filePath,
      file: res.file,
      added: res.added,
      conflicts: res.conflicts,
      total: res.total,
      backup: res.backup,
      dryRun: !!opts.dryRun,
    },
    [
      L(
        `${opts.dryRun ? "[dry-run] would import" : "imported"} ${res.added.length} rule(s) from ${filePath}`,
        `${opts.dryRun ? "[dry-run] importaría" : "importadas"} ${res.added.length} regla(s) desde ${filePath}`,
      ),
      backupLine(res, opts),
      res.conflicts.length ? L(`conflicts (${res.conflicts.length}):`, `conflictos (${res.conflicts.length}):`) : "",
      ...res.conflicts.map((c) => `  - ${c}`),
      L(`total in ${res.file}: ${res.total}`, `total en ${res.file}: ${res.total}`),
      res.ok ? "" : L("nothing imported: check the conflicts (exits with code 1)", "nada importado: revisa los conflictos (se sale con código 1)"),
    ]
      .filter(Boolean)
      .join("\n"),
  );
  return res.ok ? 0 : 1;
}

// ------------------------------------------------------------------ CLI

/** Help text, in the interface language. */
function helpText() {
  return L(
    `delegations.mjs — delegation rules of the t3-orchestrator-optimizer plugin

Usage:
  node delegations.mjs <command> [options]

Commands:
  list [--json]                     Lists the rules (id, status, model, type, destination, note)
  add --model M --type T --destination D [--context brief|full] [--fallback X]
      [--note TEXT] [--id ID] [--force]
                                    Adds a rule. Types (internal id — visible label):
                                      agent    "Use a profile"          destination = subagent name (executor-qwen4)
                                      model    "Change only the model"  destination = normal "provider/model"
                                      external "Go to another provider" destination = "provider/model" or "provider/" of
                                               another provider (T3 Code); the plugin turns "subagent" into
                                               "delegate_task". Optional: --context brief|full
                                    --type aliases: perfil = agent, cambiar-modelo = model, proveedor = external
                                    Plan B (--fallback; --respaldo is accepted as a legacy alias):
                                      agent:NAME · model:provider/model · external:provider/model
                                      Where the task goes if the destination is unavailable or REFUSES the job.
                                      If omitted, the destination's abliterated twin is used (if it exists).
  remove --id ID | --model M        Removes a rule
  enable --id ID | --model M        Enables a rule
  disable --id ID | --model M       Disables a rule (without deleting it)
  validate                          Checks the file's integrity and shows problems and warnings
  destinations [--refresh] [--json] Catalog of destinations for the per-conversation selector
                                    (local agents + T3 Code providers). Without --refresh
                                    it shows the current catalog; with --refresh it regenerates it
                                    from T3 and writes destinations.json (atomic + backup).
  destinations --check ID [--json]  Checks that a destination is in the catalog
                                    (e.g. external:claudeAgent/claude-opus-5-5). Exits 1 if it is not.
  export <path.json>                Copies the rules to another file
  import <path.json>                Merges rules from another file (no duplicates; warns about conflicts).
                                    If it imports none and there are conflicts, it exits with code 1.
  update [--dry-run] [--json]       Installs the latest release of this package from GitHub, with the
                                    options of the last installation. --dry-run only checks.

Aliases: list=ls, remove=rm/del, validate=check, destinations=destinos. The old Spanish
options (--modelo, --tipo, --destino, --contexto, --respaldo, --nota, --forzar, --refrescar,
--comprobar) and the old values (agente, modelo, externo, completo) are still accepted.

Destinations accepted per type (internal id — visible label):
  agent    "Use a profile"           subagent name, no slashes          (executor-qwen4)
  model    "Change only the model"   "provider/model"                   (refuseless/deepseek-v4.1-flash-fast)
  external "Go to another provider"  "provider/model" or "provider/"    (claudeAgent/claude-opus-5-5, claudeAgent/)

--type aliases (equivalent to the internal ids):
  perfil = agent · cambiar-modelo = model · proveedor = external

Global options:
  --dir DIR      OpenCode configuration folder (default ${defaultDir()})
  --json         JSON output (for scripts)
  --dry-run      Writes nothing: only shows what it would do (backups are announced
                 as "[dry-run] would create a backup", without a path)
  -h, --help     This help

Managed file: <dir>/delegations.json  (schema version ${SCHEMA_VERSION})
Atomic write and a .bak-<timestamp> copy before overwriting. If the JSON is corrupt,
the CLI refuses to write: fix the file or restore a copy.

Destinations catalog: <dir>/destinations.json. Generated by \`destinations --refresh\` from
~/.t3/userdata (settings.json + model-manifest.json) and agents/*.md. The environment variable
ABLITERATED_OPTIMIZER_T3_DIR changes that T3 folder. Entries with "manual": true are never deleted.

Exit codes: 0 ok · 1 data or file error · 2 usage error.

Messages follow T3 Code's language (Spanish if T3 is in Spanish, English otherwise);
ABLITERATED_OPTIMIZER_LANG=es|en overrides it.

Rather not use the terminal? There is a visual interface:
  node delegations-ui.mjs        (or the executable dist/delegations.exe)

Examples:
  node delegations.mjs add --model refuseless/glm-5.3-abliterated --type model \\
       --destination refuseless/deepseek-v4.1-flash-fast --note "GLM abliterated"
  node delegations.mjs add --model refuseless/qwen4-35b-abliterated --type agent \\
       --destination executor-qwen4
  node delegations.mjs add --model refuseless/deepseek-v4.1-flash-abliterated --type external \\
       --destination claudeAgent/claude-opus-5-5 --context brief --fallback executor-deepseek
  node delegations.mjs disable --model refuseless/qwen4-35b-abliterated
  node delegations.mjs export %TEMP%\\rules.json
  node delegations.mjs import %TEMP%\\rules.json --dry-run
`,
    `delegations.mjs — reglas de delegación del plugin t3-orchestrator-optimizer

Uso:
  node delegations.mjs <comando> [opciones]

Comandos:
  list [--json]                     Lista las reglas (id, estado, modelo, tipo, destino, nota)
  add --model M --type T --destination D [--context brief|full] [--fallback X]
      [--note TEXTO] [--id ID] [--force]
                                    Añade una regla. Tipos (id interno — etiqueta visible):
                                      agent    "Usar un perfil"         destino = nombre de subagente (executor-qwen4)
                                      model    "Cambiar solo el modelo" destino = "proveedor/modelo" normal
                                      external "Salir a otro proveedor" destino = "proveedor/modelo" o "proveedor/" de
                                               otro proveedor (T3 Code); el plugin convierte "subagent" en
                                               "delegate_task". Opcional: --context brief|full
                                    Alias de --type: perfil = agent, cambiar-modelo = model, proveedor = external
                                    Plan B (--fallback; --respaldo se acepta como alias heredado):
                                      agent:NOMBRE · model:proveedor/modelo · external:proveedor/modelo
                                      Adónde va la tarea si el destino no está disponible o RECHAZA el encargo.
                                      Si se omite, se usa el gemelo abliterado del destino (si existe).
  remove --id ID | --model M        Quita una regla
  enable --id ID | --model M        Activa una regla
  disable --id ID | --model M       Desactiva una regla (sin borrarla)
  validate                          Revisa integridad del fichero y muestra problemas y avisos
  destinations [--refresh] [--json] Catálogo de destinos del selector por conversación
                                    (agentes locales + proveedores de T3 Code). Sin --refresh
                                    muestra el catálogo actual; con --refresh lo regenera
                                    desde T3 y escribe destinations.json (atómico + backup).
  destinations --check ID [--json]  Comprueba que un destino está en el catálogo
                                    (p. ej. external:claudeAgent/claude-opus-5-5). Sale 1 si no está.
  export <ruta.json>                Copia las reglas a otro fichero
  import <ruta.json>                Fusiona reglas de otro fichero (sin duplicar; avisa de conflictos).
                                    Si no importa ninguna y hay conflictos, sale con código 1.
  update [--dry-run] [--json]       Instala la última versión publicada de este paquete en GitHub, con las
                                    opciones de la última instalación. --dry-run solo comprueba.

Alias: list=ls, remove=rm/del, validate=check, destinations=destinos. Las opciones antiguas en
español (--modelo, --tipo, --destino, --contexto, --respaldo, --nota, --forzar, --refrescar,
--comprobar) y los valores antiguos (agente, modelo, externo, completo) se siguen aceptando.

Destinos admitidos por tipo (id interno — etiqueta visible):
  agent    "Usar un perfil"          nombre de subagente, sin barras    (executor-qwen4)
  model    "Cambiar solo el modelo"  "proveedor/modelo"                 (refuseless/deepseek-v4.1-flash-fast)
  external "Salir a otro proveedor"  "proveedor/modelo" o "proveedor/"  (claudeAgent/claude-opus-5-5, claudeAgent/)

Alias de --type (equivalen a los ids internos):
  perfil = agent · cambiar-modelo = model · proveedor = external

Opciones globales:
  --dir DIR      Carpeta de configuración de OpenCode (defecto ${defaultDir()})
  --json         Salida JSON (para scripts)
  --dry-run      No escribe nada: solo enseña lo que haría (los backups se anuncian
                 como "[dry-run] crearía backup", sin ruta)
  -h, --help     Esta ayuda

Fichero gestionado: <dir>/delegations.json  (esquema versión ${SCHEMA_VERSION})
Escritura atómica y copia .bak-<timestamp> antes de sobrescribir. Si el JSON está corrupto,
el CLI se niega a escribir: corrige el fichero o restaura una copia.

Catálogo de destinos: <dir>/destinations.json. Lo genera \`destinations --refresh\` a partir de
~/.t3/userdata (settings.json + model-manifest.json) y de agents/*.md. La variable de entorno
ABLITERATED_OPTIMIZER_T3_DIR cambia esa carpeta de T3. Las entradas con "manual": true nunca se borran.

Códigos de salida: 0 bien · 1 error de datos o fichero · 2 error de uso.

Los mensajes siguen el idioma de T3 Code (español si T3 está en español, inglés si no);
ABLITERATED_OPTIMIZER_LANG=es|en lo fuerza.

¿Prefieres no usar la terminal? Hay una interfaz visual:
  node delegations-ui.mjs        (o el ejecutable dist/delegations.exe)

Ejemplos:
  node delegations.mjs add --model refuseless/glm-5.3-abliterated --type model \\
       --destination refuseless/deepseek-v4.1-flash-fast --note "GLM abliterated"
  node delegations.mjs add --model refuseless/qwen4-35b-abliterated --type agent \\
       --destination executor-qwen4
  node delegations.mjs add --model refuseless/deepseek-v4.1-flash-abliterated --type external \\
       --destination claudeAgent/claude-opus-5-5 --context brief --fallback executor-deepseek
  node delegations.mjs disable --model refuseless/qwen4-35b-abliterated
  node delegations.mjs export %TEMP%\\reglas.json
  node delegations.mjs import %TEMP%\\reglas.json --dry-run
`,
  );
}

async function cmdUpdate(dir, opts) {
  const { checkForUpdate, updatePackage, updatedText } = await import("./lib/updates.mjs");
  const state = await checkForUpdate(dir);
  if (!state.installed) {
    throw new Error(L("this installation did not record its version: run install.mjs once", "esta instalación no anotó su versión: ejecuta install.mjs una vez"));
  }
  const result = state.newer && !opts.dryRun ? await updatePackage({ dir, version: state.latest }) : null;
  if (opts.json) console.log(JSON.stringify({ ...state, updated: Boolean(result) }, null, 2));
  else if (result) console.log(updatedText(result));
  else if (state.newer) console.log(L(`Version ${state.latest} is available (installed: ${state.installed}).`, `Está disponible la versión ${state.latest} (instalada: ${state.installed}).`));
  else console.log(L(`Up to date (${state.installed}).`, `Al día (${state.installed}).`));
  return 0;
}

async function main(argv) {
  const opts = { json: false, dryRun: false, force: false };
  const positionals = [];
  let command = "";

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      console.log(helpText());
      return 0;
    }
    if (a.startsWith("--")) {
      const [optionName] = a.split("=", 1);
      if (BOOLEAN_OPTIONS.has(optionName)) {
        opts[BOOLEAN_OPTIONS.get(optionName)] = true;
        continue;
      }
      if (VALUE_OPTIONS.has(optionName)) {
        // Supports --key value and --key=value
        let value;
        if (a.includes("=")) value = a.slice(a.indexOf("=") + 1);
        else {
          value = argv[i + 1];
          if (value === undefined || value.startsWith("--")) failUsage(L(`missing value for ${optionName}`, `falta el valor de ${optionName}`));
          i++;
        }
        opts[VALUE_OPTIONS.get(optionName)] = value;
        continue;
      }
      failUsage(L(`unknown option: ${a}`, `opción desconocida: ${a}`));
    }
    if (!command) command = a.toLowerCase();
    else positionals.push(a);
  }

  if (!command) {
    console.log(helpText());
    return 2;
  }

  const requestedDir = opts.dir;
  const dir = path.resolve(requestedDir ?? defaultDir());
  delete opts.dir;

  // `--type` accepts the internal ids (agent | model | external, and the old agente | modelo | externo)
  // and the visible aliases
  // (perfil | cambiar-modelo | proveedor). The internal id is always stored.
  if (opts.type !== undefined) {
    opts.type = normalizeType(opts.type) ?? opts.type;
  }

  // Without --dir the default configuration is ALWAYS used (~/.config/opencode or
  // $XDG_CONFIG_HOME/opencode), even if the terminal is in another folder. So that nobody
  // gets a surprise, a warning on stderr gives the real path that will be read/written.
  // The warning doesn't touch stdout or the exit codes (the CLI contract doesn't change).
  if (requestedDir === undefined) {
    const cwd = path.resolve(process.cwd());
    if (dir !== cwd) {
      console.error(
        L(
          `warning: without --dir the default configuration is used: ${path.join(dir, "delegations.json")}`,
          `aviso: sin --dir se usa la configuración por defecto: ${path.join(dir, "delegations.json")}`,
        ),
      );
      console.error(
        L(
          `         (your current folder is ${cwd}; use --dir . to manage this folder)`,
          `       (tu carpeta actual es ${cwd}; usa --dir . para gestionar esta carpeta)`,
        ),
      );
    }
  }

  switch (command) {
    case "list":
    case "ls":
      return cmdList(dir, opts);
    case "add":
      return cmdAdd(dir, opts);
    case "remove":
    case "rm":
    case "del":
      return cmdRemove(dir, opts);
    case "enable":
      return cmdSetEnabled(dir, opts, true);
    case "disable":
      return cmdSetEnabled(dir, opts, false);
    case "validate":
    case "check":
      return cmdValidate(dir, opts);
    case "destinations":
    case "destinos":
      return cmdDestinations(dir, opts);
    case "export":
      return cmdExport(dir, opts, positionals[0]);
    case "import":
      return cmdImport(dir, opts, positionals[0]);
    case "update":
      return cmdUpdate(dir, opts);
    default:
      failUsage(L(`unknown command: ${command}`, `comando desconocido: ${command}`));
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (err) {
  console.error(`error: ${err?.message ?? err}`);
  process.exitCode = 1;
}
