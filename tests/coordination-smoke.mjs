#!/usr/bin/env node
// Existing assertions check the Spanish interface texts; checks for English set it themselves.
process.env.ABLITERATED_OPTIMIZER_LANG ??= "es";
// tests/coordination-smoke.mjs — smoke test of `coordination.mjs`, dependency-free.
//
// Each case uses its own temporary folder as the root and as the state folder
// (ABLITERATED_OPTIMIZER_COORDINATION_ROOT / ABLITERATED_OPTIMIZER_COORDINATION_DIR), so the cases do not step on
// each other and the package's real `.coordination/` is not touched.
//
// Covers: claim when free, exact conflict, prefix overlap, no overlap (`ui` vs `ui-x`),
// relative vs absolute paths of the same place, --wait, heartbeat, release by paths and
// --all, zombie by dead PID with age > ttl/2 (and alive if recent), zombie by TTL,
// --no-pid, reason of `status`, --force with note, `run` that propagates the exit code and
// releases (success and failure), real concurrency and clean mutex. Also: English/Spanish
// help, the legacy Spanish commands and flags, claim files with Spanish keys, and that the
// inline LEGACY_DATA_KEYS/migrateLegacyKeys copy matches lib/delegations-core.mjs.
//
// Usage:  node tests/coordination-smoke.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SCRIPT = path.join(PACKAGE_ROOT, "coordination.mjs");

let testCount = 0;
let failures = 0;

function ok(title, condition, detail) {
  testCount++;
  if (condition) console.log(`  ok    ${title}`);
  else {
    failures++;
    console.log(`  FAIL ${title}${detail ? `\n        -> ${detail}` : ""}`);
  }
}

/** Creates an isolated temporary root (with its own state folder). */
function newRoot(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `coord-${label}-`));
  fs.mkdirSync(path.join(root, "ui", "public"), { recursive: true });
  fs.mkdirSync(path.join(root, "ui-x"), { recursive: true });
  return {
    root: root,
    status: path.join(root, ".coordination"),
    claims: path.join(root, ".coordination", "claims"),
  };
}

function env(base, agent, extra = {}) {
  return {
    ...process.env,
    ...extra,
    ABLITERATED_OPTIMIZER_AGENT: agent,
    ABLITERATED_OPTIMIZER_COORDINATION_ROOT: base.root,
    ABLITERATED_OPTIMIZER_COORDINATION_DIR: base.status,
  };
}

/** Runs the CLI synchronously. */
function run(base, agent, args, { cwd, extraEnv } = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: cwd || base.root,
    env: env(base, agent, extraEnv),
    encoding: "utf8",
  });
  return { code: r.status, output: r.stdout || "", error: r.stderr || "" };
}

/** Runs the CLI in the background; returns a promise with { code, output, error }. */
function runAsync(base, agent, args, { cwd } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      cwd: cwd || base.root,
      env: env(base, agent),
    });
    let output = "";
    let error = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (error += d));
    child.on("close", (code) => resolve({ code: code, output: output, error }));
  });
}

function statusJson(base) {
  const r = run(base, "observer", ["status", "--json"]);
  try {
    return JSON.parse(r.output);
  } catch {
    return null;
  }
}

function writeManualClaim(base, data) {
  fs.mkdirSync(base.claims, { recursive: true });
  fs.writeFileSync(path.join(base.claims, `${data.id}.json`), JSON.stringify(data, null, 2));
}

// ---------------------------------------------------------------- P1. claim when free
console.log("\n=== P1) claim when free and status ===");
{
  const base = newRoot("libre");
  const r = run(base, "agente-a", ["claim", "ui/public", "--ttl", "120", "--note", "refactor"]);
  ok("exit 0", r.code === 0, r.error || r.output);
  ok("prints id and path", /reclamada r-[a-z0-9]+ para agente-a: ui\/public/.test(r.output), r.output.trim());

  const list = statusJson(base);
  ok("status --json with 1 claim", Array.isArray(list) && list.length === 1, JSON.stringify(list));
  ok("agent and note saved", list[0].agent === "agente-a" && list[0].note === "refactor", JSON.stringify(list[0]));
  ok("pid and host saved", list[0].pid === process.pid || Number.isInteger(list[0].pid), JSON.stringify(list[0]));
  ok("the mutex was not left behind", !fs.existsSync(path.join(base.status, ".mutex")));

  const text = run(base, "observer", ["status"]);
  ok("readable table with header", /ID\s+AGENTE\s+RUTAS/.test(text.output), text.output.trim());
}

// ---------------------------------------------------------------- P2. exact conflict
console.log("\n=== P2) exact conflict ===");
{
  const base = newRoot("exacto");
  run(base, "agente-a", ["claim", "ui/public", "--note", "trabajando aqui"]);
  const r = run(base, "agente-b", ["claim", "ui/public"]);
  ok("exit 3", r.code === 3, `code=${r.code}`);
  ok("says who holds it", r.error.includes("agente-a"), r.error.trim());
  ok("says since when", /desde hace \d+s/.test(r.error), r.error.trim());
  ok("says the note", r.error.includes("trabajando aqui"), r.error.trim());
}

// ---------------------------------------------------------------- P3. prefix overlap
console.log("\n=== P3) prefix overlap ===");
{
  const base = newRoot("prefijo");
  run(base, "agente-a", ["claim", "ui/public"]);
  const r = run(base, "agente-b", ["claim", "ui/public/app.js"]);
  ok("parent blocks the child (exit 3)", r.code === 3, `code=${r.code}`);

  const base2 = newRoot("prefijo2");
  run(base2, "agente-a", ["claim", "ui/public/app.js"]);
  const r2 = run(base2, "agente-b", ["claim", "ui/public"]);
  ok("child blocks the parent (exit 3)", r2.code === 3, `code=${r2.code}`);

  const base3 = newRoot("prefijo3");
  run(base3, "agente-a", ["claim", "ui/public/app.js"]);
  const r3 = run(base3, "agente-b", ["claim", "ui/public/styles.css"]);
  ok("siblings do not block each other (exit 0)", r3.code === 0, `code=${r3.code} ${r3.error}`);
}

// ---------------------------------------------------------------- P4. no overlap ui vs ui-x
console.log("\n=== P4) `ui` does not overlap with `ui-x` ===");
{
  const base = newRoot("nosolape");
  run(base, "agente-a", ["claim", "ui"]);
  const r = run(base, "agente-b", ["claim", "ui-x"]);
  ok("exit 0", r.code === 0, `code=${r.code} ${r.error.trim()}`);
}

// ---------------------------------------------------------------- P5. relative vs absolute
console.log("\n=== P5) relative vs absolute paths of the same place ===");
{
  const base = newRoot("absoluto");
  run(base, "agente-a", ["claim", "ui/public"]);
  const absolute = path.join(base.root, "ui", "public");
  const r = run(base, "agente-b", ["claim", absolute]);
  ok("same path by another route -> exit 3", r.code === 3, `code=${r.code} ${r.error.trim()}`);

  const base2 = newRoot("absoluto2");
  fs.mkdirSync(path.join(base2.root, "sub"), { recursive: true });
  run(base2, "agente-a", ["claim", "ui/public"]);
  const r2 = run(base2, "agente-b", ["claim", "../ui/public"], { cwd: path.join(base2.root, "sub") });
  ok("from another cwd with ../ -> exit 3", r2.code === 3, `code=${r2.code} ${r2.error.trim()}`);
}

// ---------------------------------------------------------------- P6. --wait
console.log("\n=== P6) --wait gets in when released ===");
{
  const base = newRoot("espera");
  run(base, "agente-a", ["claim", "ui/public", "--ttl", "60"]);
  const waiting = runAsync(base, "agente-b", ["claim", "ui/public", "--wait", "10"]);
  await new Promise((r) => setTimeout(r, 800));
  const release = run(base, "agente-a", ["release", "ui/public"]);
  ok("release exit 0", release.code === 0, release.error);
  const r = await waiting;
  ok("the one that was waiting gets in (exit 0)", r.code === 0, `code=${r.code} ${r.error.trim()}`);
  ok("agente-b is now the owner", /para agente-b/.test(r.output), r.output.trim());
}

// ---------------------------------------------------------------- P7. heartbeat
console.log("\n=== P7) heartbeat ===");
{
  const base = newRoot("heartbeat");
  const r1 = run(base, "agente-a", ["claim", "ui/public", "--ttl", "60"]);
  const id1 = (r1.output.match(/r-[a-z0-9]+/) || [])[0];
  const before = statusJson(base)[0].updatedAt;
  await new Promise((r) => setTimeout(r, 60));
  const r2 = run(base, "agente-a", ["claim", "ui/public", "--ttl", "120"]);
  const id2 = (r2.output.match(/r-[a-z0-9]+/) || [])[0];
  const list = statusJson(base);
  ok("same id", id1 && id1 === id2, `${id1} vs ${id2}`);
  ok("a single owner", list.length === 1 && list[0].agent === "agente-a", JSON.stringify(list));
  ok("updatedAt advanced", list[0].updatedAt > before, `${before} -> ${list[0].updatedAt}`);
  ok("ttl updated", list[0].ttl === 120, String(list[0].ttl));
}

// ---------------------------------------------------------------- P8. release
console.log("\n=== P8) release by paths and --all ===");
{
  const base = newRoot("release");
  run(base, "agente-a", ["claim", "ui/public"]);
  run(base, "agente-a", ["claim", "ui-x"]);
  run(base, "agente-b", ["claim", "docs"]);

  const r1 = run(base, "agente-a", ["release", "ui/public"]);
  ok("release one path (exit 0)", r1.code === 0, r1.error);
  let list = statusJson(base);
  ok("2 remain (ui-x and docs)", list.length === 2, JSON.stringify(list.map((c) => c.routes)));
  ok("the other agent's claim remains", list.some((c) => c.agent === "agente-b"), JSON.stringify(list.map((c) => c.agent)));

  const r2 = run(base, "agente-a", ["release", "--all"]);
  ok("release --all (exit 0)", r2.code === 0, r2.error);
  list = statusJson(base);
  ok("only agente-b's remains", list.length === 1 && list[0].agent === "agente-b", JSON.stringify(list));

  // Claim with several paths: releasing one updates the list.
  const base2 = newRoot("liberar-parcial");
  run(base2, "agente-a", ["claim", "ui/public", "ui-x"]);
  run(base2, "agente-a", ["release", "ui/public"]);
  const list2 = statusJson(base2);
  ok("partial list updated", list2.length === 1 && list2[0].routes.join(",") === "ui-x", JSON.stringify(list2));
}

// ---------------------------------------------------------------- P9. recently dead PID
console.log("\n=== P9) nonexistent PID but freshly created claim: still alive ===");
{
  const base = newRoot("zombipid-nueva");
  const now = new Date().toISOString();
  writeManualClaim(base, {
    id: "r-zombipid-nueva",
    agent: "agente-muerto",
    routes: ["ui/public"],
    createdAt: now,
    updatedAt: now,
    ttl: 900,
    pid: 999999,
    host: os.hostname(),
    note: "shell efímero que ya murió",
  });
  const row = statusJson(base)[0];
  ok("status does NOT mark it zombie", row.zombie === false, JSON.stringify(row));
  ok("reason free (within the ttl/2 grace)", row.reason === "free", JSON.stringify(row));
  const r = run(base, "agente-b", ["claim", "ui/public"]);
  ok("blocks the other agent (exit 3)", r.code === 3, `code=${r.code} ${r.error.trim()}`);
  ok("says who holds it", r.error.includes("agente-muerto"), r.error.trim());
}

// ---------------------------------------------------------------- P9b. long-dead PID
console.log("\n=== P9b) nonexistent PID and age > ttl/2: zombie and claimable ===");
{
  const base = newRoot("zombipid");
  const old = new Date(Date.now() - 600_000).toISOString(); // 10 min > ttl/2 (900 s -> 450 s)
  writeManualClaim(base, {
    id: "r-zombipid",
    agent: "agente-muerto",
    routes: ["ui/public"],
    createdAt: old,
    updatedAt: old,
    ttl: 900,
    pid: 999999,
    host: os.hostname(),
    note: "proceso que ya no existe",
  });
  const row = statusJson(base)[0];
  ok("status marks it zombie", row.zombie === true, JSON.stringify(row));
  ok("reason pid", row.reason === "pid", JSON.stringify(row));
  const r = run(base, "agente-b", ["claim", "ui/public"]);
  ok("can be claimed (exit 0)", r.code === 0, `code=${r.code} ${r.error.trim()}`);
  ok("warns about the zombie", /zombi/.test(r.error), r.error.trim());
  const list = statusJson(base);
  ok("the zombie disappeared", list.length === 1 && list[0].agent === "agente-b", JSON.stringify(list));
}

// ---------------------------------------------------------------- P10. zombie by TTL
console.log("\n=== P10) zombie by TTL ===");
{
  const base = newRoot("zombittl");
  const old = new Date(Date.now() - 120_000).toISOString();
  writeManualClaim(base, {
    id: "r-zombittl",
    agent: "agente-dormido",
    routes: ["ui/public"],
    createdAt: old,
    updatedAt: old,
    ttl: 1,
    pid: process.pid,
    host: os.hostname(),
    note: "",
  });
  ok("status marks it zombie", statusJson(base)[0].zombie === true);
  const r = run(base, "agente-b", ["claim", "ui/public"]);
  ok("can be claimed (exit 0)", r.code === 0, `code=${r.code} ${r.error.trim()}`);

  const base2 = newRoot("clean");
  writeManualClaim(base2, {
    id: "r-vieja",
    agent: "agente-dormido",
    routes: ["ui-x"],
    createdAt: old,
    updatedAt: old,
    ttl: 1,
    pid: process.pid,
    host: os.hostname(),
    note: "",
  });
  const clean = run(base2, "agente-b", ["clean"]);
  ok("clean exit 0", clean.code === 0, clean.error);
  ok("clean removes the expired one", statusJson(base2).length === 0, JSON.stringify(statusJson(base2)));
}

// ---------------------------------------------------------------- P11. --force
console.log("\n=== P11) --force ===");
{
  const base = newRoot("forzar");
  run(base, "agente-a", ["claim", "ui/public", "--note", "dueño original"]);
  const r = run(base, "agente-b", ["claim", "ui/public", "--force", "--note", "lo necesito ya"]);
  ok("exit 0", r.code === 0, `code=${r.code} ${r.error.trim()}`);
  const list = statusJson(base);
  ok("new owner agente-b", list.length === 1 && list[0].agent === "agente-b", JSON.stringify(list));
  ok("note records it", /forzado sobre agente-a/.test(list[0].note), list[0].note);
  ok("keeps the new note", list[0].note.includes("lo necesito ya"), list[0].note);
}

// ---------------------------------------------------------------- P12. run
console.log("\n=== P12) run ===");
{
  const base = newRoot("ejecutar-ok");
  const r = run(base, "agente-a", ["run", "ui/public", "--", process.execPath, "-e", "process.exit(0)"]);
  ok("success propagates 0", r.code === 0, `code=${r.code} ${r.error.trim()}`);
  ok("releases after success", statusJson(base).length === 0, JSON.stringify(statusJson(base)));
  ok("leaves no mutex", !fs.existsSync(path.join(base.status, ".mutex")));

  const base2 = newRoot("ejecutar-fallo");
  const r2 = run(base2, "agente-a", ["run", "ui/public", "--", process.execPath, "-e", "process.exit(7)"]);
  ok("failure propagates 7", r2.code === 7, `code=${r2.code} ${r2.error.trim()}`);
  ok("releases after failure", statusJson(base2).length === 0, JSON.stringify(statusJson(base2)));

  const base3 = newRoot("ejecutar-ocupado");
  run(base3, "agente-a", ["claim", "ui/public"]);
  const r3 = run(base3, "agente-b", ["run", "ui/public", "--", process.execPath, "-e", "process.exit(0)"]);
  ok("does not claim -> exit 4", r3.code === 4, `code=${r3.code}`);
  ok("runs nothing", !r3.output.includes("liberada"), r3.output.trim());
}

// ---------------------------------------------------------------- P13. concurrency
console.log("\n=== P13) real concurrency: two agents at once ===");
{
  const base = newRoot("carrera");
  const [a, b] = await Promise.all([
    runAsync(base, "agente-a", ["claim", "ui/public"]),
    runAsync(base, "agente-b", ["claim", "ui/public"]),
  ]);
  const codes = [a.code, b.code].sort();
  ok("only one gets in (0 and 3)", codes[0] === 0 && codes[1] === 3, `codes=${codes.join(",")}`);
  const list = statusJson(base);
  ok("a single live claim", list.length === 1, JSON.stringify(list));
  ok("clean mutex after the race", !fs.existsSync(path.join(base.status, ".mutex")));
}

// ---------------------------------------------------------------- P14. --no-pid and reason
console.log("\n=== P14) --no-pid: TTL only, and status reports the reason ===");
{
  const base = newRoot("sinpid");
  const r = run(base, "agente-a", ["claim", "ui/public", "--no-pid", "--ttl", "600"]);
  ok("claim exit 0", r.code === 0, r.error || r.output);
  const files = fs.readdirSync(base.claims).filter((f) => f.endsWith(".json"));
  ok("one claim on disk", files.length === 1, files.join(","));
  const raw = JSON.parse(fs.readFileSync(path.join(base.claims, files[0]), "utf8"));
  ok("the JSON does not store a pid", !("pid" in raw), JSON.stringify(raw));

  const row = statusJson(base)[0];
  ok("status: alive", row.zombie === false, JSON.stringify(row));
  ok("status: reason free", row.reason === "free", JSON.stringify(row));

  // Without a PID, only the TTL decides: while it is fresh it blocks the other agent.
  const other = run(base, "agente-b", ["claim", "ui/public"]);
  ok("blocks by TTL (exit 3)", other.code === 3, `code=${other.code} ${other.error.trim()}`);

  // Same file with old `updatedAt`/`createdAt`: zombie by TTL, with no PID to check.
  const old = new Date(Date.now() - 120_000).toISOString();
  fs.writeFileSync(
    path.join(base.claims, files[0]),
    JSON.stringify({ ...raw, createdAt: old, updatedAt: old, ttl: 1 }, null, 2),
  );
  const oldRow = statusJson(base)[0];
  ok("status: zombie by TTL", oldRow.zombie === true && oldRow.reason === "ttl", JSON.stringify(oldRow));
  const free = run(base, "agente-b", ["claim", "ui/public"]);
  ok("claimable after the TTL expires (exit 0)", free.code === 0, `code=${free.code} ${free.error.trim()}`);

  // The text table includes the ESTADO and MOTIVO columns (Spanish interface).
  const text = run(base, "observer", ["status"]).output;
  ok("table with ESTADO/MOTIVO columns", /ESTADO\s+MOTIVO/.test(text), text.trim());
  ok("table says viva and libre", /viva\s+libre/.test(text), text.trim());
}

// ---------------------------------------------------------------- P15. English and Spanish help
console.log("\n=== P15) help and messages in English and Spanish ===");
{
  const base = newRoot("idioma");
  const en = run(base, "agent-a", ["--help"], { extraEnv: { ABLITERATED_OPTIMIZER_LANG: "en" } });
  ok("--help (en) exit 0", en.code === 0, en.error);
  ok("--help (en) is English", /USAGE/.test(en.output) && /--wait SEC/.test(en.output) && /Exit codes/.test(en.output), en.output);
  ok("--help (en) shows only the new names", !/reclamar|--espera|--forzar|--sin-pid|--nota|--todo/.test(en.output), en.output);
  const es = run(base, "agent-a", ["--help"], { extraEnv: { ABLITERATED_OPTIMIZER_LANG: "es" } });
  ok("--help (es) is Spanish", /USO/.test(es.output) && /Códigos de salida/.test(es.output), es.output);
  ok("--help (es) shows the new command names", /coordination\.mjs claim/.test(es.output) && /--wait SEG/.test(es.output), es.output);

  const enClaim = run(base, "agent-a", ["claim", "ui/public"], { extraEnv: { ABLITERATED_OPTIMIZER_LANG: "en" } });
  ok("claim (en) message", /claimed r-[a-z0-9]+ for agent-a: ui\/public/.test(enClaim.output), enClaim.output.trim());
  const enBusy = run(base, "agent-b", ["claim", "ui/public"], { extraEnv: { ABLITERATED_OPTIMIZER_LANG: "en" } });
  ok("conflict (en) message", enBusy.code === 3 && /^busy: could not claim/.test(enBusy.error) && /held by agent-a .* for \d+s/.test(enBusy.error), enBusy.error.trim());
  const enTable = run(base, "observer", ["status"], { extraEnv: { ABLITERATED_OPTIMIZER_LANG: "en" } }).output;
  ok("table (en) headers", /ID\s+AGENT\s+PATHS/.test(enTable) && /STATE\s+REASON/.test(enTable), enTable.trim());
  ok("table (en) says alive and free", /alive\s+free/.test(enTable), enTable.trim());
  const unknown = run(base, "agent-a", ["frobnicate"], { extraEnv: { ABLITERATED_OPTIMIZER_LANG: "en" } });
  ok("unknown command (en) exit 1", unknown.code === 1 && /unknown command/i.test(unknown.error), unknown.error.trim());
}

// ---------------------------------------------------------------- P16. legacy Spanish names
console.log("\n=== P16) legacy Spanish commands and flags still work ===");
{
  const base = newRoot("alias");
  const r = run(base, "x", ["reclamar", "ui/public", "--agente", "agente-viejo", "--nota", "alias", "--sin-pid", "--ttl", "600"]);
  ok("reclamar --agente --nota --sin-pid (exit 0)", r.code === 0, r.error || r.output);
  const list = statusJson(base);
  ok("the aliases took effect", list.length === 1 && list[0].agent === "agente-viejo" && list[0].note === "alias", JSON.stringify(list));
  const raw = JSON.parse(fs.readFileSync(path.join(base.claims, `${list[0].id}.json`), "utf8"));
  ok("--sin-pid stores no pid", !("pid" in raw), JSON.stringify(raw));
  const legacyStatus = run(base, "observer", ["estado", "--json"]);
  ok("estado --json works", legacyStatus.code === 0 && JSON.parse(legacyStatus.output).length === 1, legacyStatus.output);

  const waiting = runAsync(base, "agente-b", ["reclamar", "ui/public", "--espera", "10"]);
  await new Promise((res) => setTimeout(res, 800));
  const rel = run(base, "agente-viejo", ["liberar", "--todo"]);
  ok("liberar --todo (exit 0)", rel.code === 0, rel.error);
  const w = await waiting;
  ok("--espera gets in", w.code === 0 && /para agente-b/.test(w.output), `${w.code} ${w.output} ${w.error}`);

  const forced = run(base, "agente-c", ["reclamar", "ui/public", "--forzar"]);
  ok("--forzar breaks the lock", forced.code === 0 && statusJson(base)[0].agent === "agente-c", forced.error);
  const exec = run(base, "agente-c", ["ejecutar", "docs", "--", process.execPath, "-e", "process.exit(5)"]);
  ok("ejecutar propagates the exit code", exec.code === 5, `code=${exec.code} ${exec.error.trim()}`);
  const clean = run(base, "agente-c", ["limpiar"]);
  ok("limpiar (exit 0)", clean.code === 0, clean.error);
}

// ---------------------------------------------------------------- P17. claim files with Spanish keys
console.log("\n=== P17) claim files written with the old Spanish keys ===");
{
  const base = newRoot("legado");
  const now = new Date().toISOString();
  writeManualClaim(base, {
    id: "r-legado",
    agente: "agente-antiguo",
    rutas: ["ui/public"],
    creado: now,
    actualizado: now,
    ttl: 900,
    pid: process.pid,
    host: os.hostname(),
    nota: "fichero viejo",
  });
  const row = (statusJson(base) || [])[0] || {};
  ok("read with English keys", row.agent === "agente-antiguo" && row.note === "fichero viejo", JSON.stringify(row));
  ok("routes and dates migrated", Array.isArray(row.routes) && row.routes[0] === "ui/public" && row.updatedAt === now, JSON.stringify(row));
  ok("still alive", row.zombie === false, JSON.stringify(row));
  const r = run(base, "agente-b", ["claim", "ui/public"]);
  ok("the legacy claim still blocks (exit 3)", r.code === 3 && r.error.includes("agente-antiguo"), r.error.trim());
  const rel = run(base, "agente-antiguo", ["release", "ui/public"]);
  ok("its owner can release it", rel.code === 0 && statusJson(base).length === 0, rel.error || rel.output);
}

// ---------------------------------------------------------------- P18. inline copy == core
console.log("\n=== P18) inline LEGACY_DATA_KEYS/migrateLegacyKeys match lib/delegations-core.mjs ===");
{
  const core = await import(pathToFileURL(path.join(PACKAGE_ROOT, "lib", "delegations-core.mjs")).href);
  const source = fs.readFileSync(SCRIPT, "utf8");
  const table = source.match(/\nconst LEGACY_DATA_KEYS = (\{[\s\S]*?\n\});\n/);
  const fn = source.match(/\nfunction migrateLegacyKeys\([\s\S]*?\n\}\n/);
  ok("found the inline table", !!table);
  ok("found the inline function", !!fn);
  if (table && fn) {
    const inline = new Function(`const LEGACY_DATA_KEYS = ${table[1]};\n${fn[0]}\nreturn { LEGACY_DATA_KEYS, migrateLegacyKeys };`)();
    const a = JSON.stringify(Object.entries(inline.LEGACY_DATA_KEYS).sort());
    const b = JSON.stringify(Object.entries(core.LEGACY_DATA_KEYS).sort());
    ok(
      "same LEGACY_DATA_KEYS as the core",
      a === b,
      `inline ${Object.keys(inline.LEGACY_DATA_KEYS).length} keys, core ${Object.keys(core.LEGACY_DATA_KEYS).length}`,
    );
    const sample = { nota: "x", creado: "y", note: "keep", lista: [{ ruta: "a", activa: true }], otro: 1 };
    ok(
      "migrateLegacyKeys gives the same result",
      JSON.stringify(inline.migrateLegacyKeys(sample)) === JSON.stringify(core.migrateLegacyKeys(sample)),
      `${JSON.stringify(inline.migrateLegacyKeys(sample))} vs ${JSON.stringify(core.migrateLegacyKeys(sample))}`,
    );
  }
}

// ---------------------------------------------------------------- summary
console.log(`\n${testCount - failures}/${testCount} tests passed`);
if (failures) {
  console.log(`${failures} FAILED`);
  process.exit(1);
}
console.log("all OK");
