#!/usr/bin/env node
// delegations.mjs — CLI to manage the delegation rules of the "t3-orchestrator-optimizer" plugin.
//
// This file is only the text layer: all the logic lives in lib/delegations-core.mjs
// (the same one used by the web interface in ui/server.mjs). The output and exit codes are
// the usual ones: 0 ok, 1 data/file error, 2 usage error.
//
// What it is for:
//   The plugin pairs abliterated models with subagents using `pares` and `marca` inside
//   abliterated-optimizer.json. That works for a few cases. This CLI maintains, separately, a
//   `delegations.json` file with MANY rules, one per model, and with three destination types:
//
//     agente   -> a local OpenCode subagent (executor-qwen4, executor-deepseek...)
//     modelo   -> a normal Refuseless model (same agent, but the work runs on it)
//     externo  -> another provider (T3 Code) through the `delegate_task` tool
//
//   The plugin reads `delegations.json` from the OpenCode configuration folder (next to
//   abliterated-optimizer.json). If it doesn't exist or is corrupt, the plugin keeps working
//   exactly as before (pairs + brand).
//
// File schema (version 1):
//
//   {
//     "version": 1,
//     "reglas": [
//       { "id": "r-1a2b3c", "model": "refuseless/glm-5.3-abliterated",
//         "tipo": "model", "destino": "refuseless/deepseek-v4.1-flash-fast",
//         "habilitada": true, "nota": "" },
//       { "id": "r-4d5e6f", "model": "refuseless/qwen4-35b-abliterated",
//         "tipo": "agent", "destino": "executor-qwen4", "habilitada": true },
//       { "id": "r-7a8b9c", "model": "refuseless/deepseek-v4.1-flash-abliterated",
//         "tipo": "external", "destino": "claudeAgent/claude-opus-5-5", "contexto": "brief",
//         "fallback": "executor-deepseek", "habilitada": true }
//     ]
//   }
//
// Quick usage:
//   node delegations.mjs list
//   node delegations.mjs add --modelo refuseless/glm-5.3-abliterated \
//                            --tipo modelo --destino refuseless/deepseek-v4.1-flash-fast
//   node delegations.mjs disable --modelo refuseless/glm-5.3-abliterated
//   node delegations.mjs validate
//
// Convenciones:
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
} from "./lib/delegations-core.mjs";

// ------------------------------------------------------------------ opciones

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
  // Alias heredados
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
  // Alias heredados
  ["--forzar", "force"],
  ["--refrescar", "refresh"],
]);

function fail(msg) {
  console.error(`error: ${msg}`);
  process.exit(1);
}

function failUsage(msg) {
  console.error(`error: ${msg}`);
  console.error("usa --help para ver los comandos y opciones");
  process.exit(2);
}

// ------------------------------------------------------------------ salida

function ruleText(r) {
  const active = (r.enabled ?? r["habilitada"]) !== false;
  const model = String(r.model ?? r["model"] ?? "");
  const type = String(r.type ?? r["tipo"] ?? "");
  const destination = String(r.destination ?? r["destino"] ?? "");
  const context = r.context ?? r["contexto"];
  const fallback = r.fallback ?? r["respaldo"];
  return {
    status: active ? "activa" : "off",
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
  const header = ["ID", "ESTADO", "MODELO", "TIPO", "DESTINO", "EXTRA", "NOTA"];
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
  return opts.dryRun ? "[dry-run] crearía backup" : `backup: ${res.backup}`;
}

// ------------------------------------------------------------------ comandos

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
      activas: rows.filter((f) => f.status === "activa").length,
      rules: res.rules,
    });
    return 0;
  }
  if (!res.exists) console.log(`(no existe ${res.file}; sin reglas: el plugin usará pares + marca)`);
  console.log(`${res.file}  ·  ${rows.length} regla(s)`);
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
      accion: "add",
      id: res.id,
      regla: res.regla,
      file: res.file,
      cambiado: res.cambiado,
      backup: res.backup,
      dryRun: !!opts.dryRun,
    },
    [
      `${opts.dryRun ? "[dry-run] añadiría" : "añadida"} regla ${res.id}: ${res.regla.model} → ${res.regla.destination} (${res.regla.type})`,
      backupLine(res, opts),
      `archivo: ${res.file}`,
    ]
      .filter(Boolean)
      .join("\n"),
  );
  return 0;
}

function cmdRemove(dir, opts) {
  const res = remove(dir, opts, { dryRun: !!opts.dryRun });
  if (!res.ok) fail(res.error);
  const q = res.quitada;
  emit(
    opts,
    { ok: true, accion: "remove", quitada: q, file: res.file, backup: res.backup, dryRun: !!opts.dryRun },
    `${opts.dryRun ? "[dry-run] quitaría" : "quitada"} la regla ${q.id} (${q.model} → ${q.destination})`,
  );
  return 0;
}

function cmdSetEnabled(dir, opts, enable) {
  const res = setEnabled(dir, opts, enable, { dryRun: !!opts.dryRun });
  if (!res.ok) fail(res.error);
  if (res.yaEstaba) {
    emit(
      opts,
      { ok: true, accion: enable ? "enable" : "disable", id: res.id, cambiado: false },
      `la regla ${res.id} ya estaba ${enable ? "activa" : "desactivada"}`,
    );
    return 0;
  }
  emit(
    opts,
    {
      ok: true,
      accion: enable ? "enable" : "disable",
      id: res.id,
      regla: res.regla,
      cambiado: res.cambiado,
      backup: res.backup,
      dryRun: !!opts.dryRun,
    },
    `${opts.dryRun ? "[dry-run] " : ""}regla ${res.id} ${enable ? "activada" : "desactivada"} (${res.regla.model})`,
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
      activas: res.activas,
      problems: res.problems,
      warnings: res.warnings,
    });
    return res.problems.length ? 1 : 0;
  }
  console.log(`validando ${res.file}${res.exists ? "" : " (no exists: se considera vacío)"}`);
  console.log(`  ${res.total} regla(s), ${res.activas} activa(s)`);
  if (res.warnings.length) {
    console.log(`  ${res.warnings.length} aviso(s) (no impiden usarlas):`);
    for (const a of res.warnings) console.log(`   ~ ${a}`);
  }
  if (!res.problems.length) {
    console.log("  OK: sin problemas");
    return 0;
  }
  console.log(`  ${res.problems.length} problema(s):`);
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
      console.log(`OK: ${r.id} (${r.type}: ${shown}) está en el catálogo`);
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
        accion: "refrescar",
        file: r.file,
        cambiado: r.cambiado,
        backup: r.backup,
        t3Dir: r.t3Dir,
        warnings: r.warnings,
        destinations: r.doc,
      });
      return 0;
    }
    console.log(
      `${opts.dryRun ? "[dry-run] generaría" : "catálogo updatedAt"}: ` +
        `${r.doc.local.length} local(es), ${r.doc.external.length} externo(s)`,
    );
    console.log(backupLine(r, opts));
    console.log(`archivo: ${r.file}`);
    console.log(`fuente: T3 (${r.t3Dir})`);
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
  if (error) console.error(`aviso: ${error}`);
  if (!exists) console.log(`(no existe ${file}; sin catálogo: el selector por conversación no se ofrece)`);
  console.log(
    `${file}  ·  ${catalog.local.length} local(es), ${catalog.external.length} externo(s)` +
      (catalog.updatedAt ? `  ·  actualizado ${catalog.updatedAt}` : ""),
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

/** Tabla de opciones de destino (#, id, etiqueta, origen). */
function destinationsTable(rows) {
  const header = ["#", "ID", "ETIQUETA", "ORIGEN"];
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
  if (!destination) return failUsage("falta la ruta de salida: export <ruta.json>");
  const res = exportRules(dir, destination, { dryRun: !!opts.dryRun });
  emit(
    opts,
    {
      ok: true,
      accion: "export",
      origin: res.origin,
      destination: res.destination,
      rules: res.rules,
      cambiado: res.cambiado,
      backup: res.backup,
      dryRun: !!opts.dryRun,
    },
    [
      `${opts.dryRun ? "[dry-run] exportaría" : res.cambiado ? "exportadas" : "sin cambios,"} ${res.rules} regla(s) a ${res.destination}`,
      backupLine(res, opts),
    ]
      .filter(Boolean)
      .join("\n"),
  );
  return 0;
}

function cmdImport(dir, opts, origin) {
  if (!origin) return failUsage("falta la ruta de entrada: import <ruta.json>");
  const res = importRules(dir, origin, { dryRun: !!opts.dryRun });
  const filePath = path.resolve(origin);
  emit(
    opts,
    {
      ok: res.ok,
      accion: "import",
      origin: filePath,
      file: res.file,
      added: res.added,
      conflicts: res.conflicts,
      total: res.total,
      backup: res.backup,
      dryRun: !!opts.dryRun,
    },
    [
      `${opts.dryRun ? "[dry-run] importaría" : "importadas"} ${res.added.length} regla(s) desde ${filePath}`,
      backupLine(res, opts),
      res.conflicts.length ? `conflictos (${res.conflicts.length}):` : "",
      ...res.conflicts.map((c) => `  - ${c}`),
      `total en ${res.file}: ${res.total}`,
      res.ok ? "" : "nada importado: revisa los conflictos (se sale con código 1)",
    ]
      .filter(Boolean)
      .join("\n"),
  );
  return res.ok ? 0 : 1;
}

// ------------------------------------------------------------------ CLI

const HELP = `delegations.mjs — reglas de delegación del plugin t3-orchestrator-optimizer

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

¿Prefieres no usar la terminal? Hay una interfaz visual:
  node delegations-ui.mjs        (o el ejecutable dist/delegaciones.exe)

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
`;

function main(argv) {
  const opts = { json: false, dryRun: false, forzar: false };
  const positionals = [];
  let command = "";

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      console.log(HELP);
      return 0;
    }
    if (a.startsWith("--")) {
      const [optionName] = a.split("=", 1);
      if (BOOLEAN_OPTIONS.has(optionName)) {
        opts[BOOLEAN_OPTIONS.get(optionName)] = true;
        continue;
      }
      if (VALUE_OPTIONS.has(optionName)) {
        // Soporta --clave valor y --clave=valor
        let value;
        if (a.includes("=")) value = a.slice(a.indexOf("=") + 1);
        else {
          value = argv[i + 1];
          if (value === undefined || value.startsWith("--")) failUsage(`falta el valor de ${optionName}`);
          i++;
        }
        opts[VALUE_OPTIONS.get(optionName)] = value;
        continue;
      }
      failUsage(`opción desconocida: ${a}`);
    }
    if (!command) command = a.toLowerCase();
    else positionals.push(a);
  }

  if (!command) {
    console.log(HELP);
    return 2;
  }

  const requestedDir = opts.dir;
  const dir = path.resolve(requestedDir ?? defaultDir());
  delete opts.dir;

  // `--tipo` accepts the internal ids (agente | modelo | externo) and the visible aliases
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
      console.error(`aviso: sin --dir se usa la configuración por defecto: ${path.join(dir, "delegations.json")}`);
      console.error(`       (tu carpeta actual es ${cwd}; usa --dir . para gestionar esta carpeta)`);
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
    default:
      failUsage(`comando desconocido: ${command}`);
  }
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (err) {
  console.error(`error: ${err?.message ?? err}`);
  process.exitCode = 1;
}
