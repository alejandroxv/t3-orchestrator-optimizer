#!/usr/bin/env node
// Existing assertions check the Spanish interface texts; checks for English set it themselves.
process.env.ABLITERATED_OPTIMIZER_LANG ??= "es";
// tests/coordinacion-smoke.mjs — smoke test of `coordination.mjs`, dependency-free.
//
// Each case uses its own temporary folder as the root and as the state folder
// (ABLITERATED_OPTIMIZER_COORDINATION_ROOT / ABLITERATED_OPTIMIZER_COORDINATION_DIR), so the cases do not step on
// each other and the package's real `.coordination/` is not touched.
//
// Covers: claim when free, exact conflict, prefix overlap, no overlap (`ui` vs `ui-x`),
// relative vs absolute paths of the same place, --espera, heartbeat, release by paths and
// --todo, zombie by dead PID with age > ttl/2 (and alive if recent), zombie by TTL,
// --sin-pid, reason of `estado`, --force with note, `ejecutar` that propagates the exit code and
// releases (success and failure), real concurrency and clean mutex.
//
// Uso:  node tests/coordinacion-smoke.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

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

function env(base, agent) {
  return {
    ...process.env,
    ABLITERATED_OPTIMIZER_AGENT: agent,
    ABLITERATED_OPTIMIZER_COORDINATION_ROOT: base.root,
    ABLITERATED_OPTIMIZER_COORDINATION_DIR: base.status,
  };
}

/** Runs the CLI synchronously. */
function run(base, agent, args, { cwd } = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: cwd || base.root,
    env: env(base, agent),
    encoding: "utf8",
  });
  return { code: r.status, output: r.stdout || "", error: r.stderr || "" };
}

/** Runs the CLI in the background; returns a promise with { codigo, salida, error }. */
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
  const r = run(base, "observador", ["estado", "--json"]);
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

// ---------------------------------------------------------------- P1. reclamar libre
console.log("\n=== P1) claim when free and status ===");
{
  const base = newRoot("libre");
  const r = run(base, "agente-a", ["reclamar", "ui/public", "--ttl", "120", "--nota", "refactor"]);
  ok("exit 0", r.code === 0, r.error || r.output);
  ok("prints id and path", /reclamada r-[a-z0-9]+ para agente-a: ui\/public/.test(r.output), r.output.trim());

  const list = statusJson(base);
  ok("estado --json with 1 claim", Array.isArray(list) && list.length === 1, JSON.stringify(list));
  ok("agent and note saved", list[0].agent === "agente-a" && list[0].note === "refactor", JSON.stringify(list[0]));
  ok("pid and host saved", list[0].pid === process.pid || Number.isInteger(list[0].pid), JSON.stringify(list[0]));
  ok("the mutex was not left behind", !fs.existsSync(path.join(base.status, ".mutex")));

  const text = run(base, "observador", ["estado"]);
  ok("readable table with header", /ID\s+AGENTE\s+RUTAS/.test(text.output), text.output.trim());
}

// ---------------------------------------------------------------- P2. conflicto exacto
console.log("\n=== P2) exact conflict ===");
{
  const base = newRoot("exacto");
  run(base, "agente-a", ["reclamar", "ui/public", "--nota", "trabajando aqui"]);
  const r = run(base, "agente-b", ["reclamar", "ui/public"]);
  ok("exit 3", r.code === 3, `codigo=${r.code}`);
  ok("says who holds it", r.error.includes("agente-a"), r.error.trim());
  ok("says since when", /desde hace \d+s/.test(r.error), r.error.trim());
  ok("says the note", r.error.includes("trabajando aqui"), r.error.trim());
}

// ---------------------------------------------------------------- P3. prefix overlap
console.log("\n=== P3) prefix overlap ===");
{
  const base = newRoot("prefijo");
  run(base, "agente-a", ["reclamar", "ui/public"]);
  const r = run(base, "agente-b", ["reclamar", "ui/public/app.js"]);
  ok("parent blocks the child (exit 3)", r.code === 3, `codigo=${r.code}`);

  const base2 = newRoot("prefijo2");
  run(base2, "agente-a", ["reclamar", "ui/public/app.js"]);
  const r2 = run(base2, "agente-b", ["reclamar", "ui/public"]);
  ok("child blocks the parent (exit 3)", r2.code === 3, `codigo=${r2.code}`);

  const base3 = newRoot("prefijo3");
  run(base3, "agente-a", ["reclamar", "ui/public/app.js"]);
  const r3 = run(base3, "agente-b", ["reclamar", "ui/public/styles.css"]);
  ok("siblings do not block each other (exit 0)", r3.code === 0, `codigo=${r3.code} ${r3.error}`);
}

// ---------------------------------------------------------------- P4. no solape ui vs ui-x
console.log("\n=== P4) `ui` does not overlap with `ui-x` ===");
{
  const base = newRoot("nosolape");
  run(base, "agente-a", ["reclamar", "ui"]);
  const r = run(base, "agente-b", ["reclamar", "ui-x"]);
  ok("exit 0", r.code === 0, `codigo=${r.code} ${r.error.trim()}`);
}

// ---------------------------------------------------------------- P5. relativo vs absoluto
console.log("\n=== P5) relative vs absolute paths of the same place ===");
{
  const base = newRoot("absoluto");
  run(base, "agente-a", ["reclamar", "ui/public"]);
  const absolute = path.join(base.root, "ui", "public");
  const r = run(base, "agente-b", ["reclamar", absolute]);
  ok("same path by another route -> exit 3", r.code === 3, `codigo=${r.code} ${r.error.trim()}`);

  const base2 = newRoot("absoluto2");
  fs.mkdirSync(path.join(base2.root, "sub"), { recursive: true });
  run(base2, "agente-a", ["reclamar", "ui/public"]);
  const r2 = run(base2, "agente-b", ["reclamar", "../ui/public"], { cwd: path.join(base2.root, "sub") });
  ok("from another cwd with ../ -> exit 3", r2.code === 3, `codigo=${r2.code} ${r2.error.trim()}`);
}

// ---------------------------------------------------------------- P6. --espera
console.log("\n=== P6) --espera gets in when released ===");
{
  const base = newRoot("espera");
  run(base, "agente-a", ["reclamar", "ui/public", "--ttl", "60"]);
  const waiting = runAsync(base, "agente-b", ["reclamar", "ui/public", "--espera", "10"]);
  await new Promise((r) => setTimeout(r, 800));
  const release = run(base, "agente-a", ["liberar", "ui/public"]);
  ok("release exit 0", release.code === 0, release.error);
  const r = await waiting;
  ok("the one that was waiting gets in (exit 0)", r.code === 0, `codigo=${r.code} ${r.error.trim()}`);
  ok("agente-b is now the owner", /para agente-b/.test(r.output), r.output.trim());
}

// ---------------------------------------------------------------- P7. heartbeat
console.log("\n=== P7) heartbeat ===");
{
  const base = newRoot("heartbeat");
  const r1 = run(base, "agente-a", ["reclamar", "ui/public", "--ttl", "60"]);
  const id1 = (r1.output.match(/r-[a-z0-9]+/) || [])[0];
  const before = statusJson(base)[0].updatedAt;
  await new Promise((r) => setTimeout(r, 60));
  const r2 = run(base, "agente-a", ["reclamar", "ui/public", "--ttl", "120"]);
  const id2 = (r2.output.match(/r-[a-z0-9]+/) || [])[0];
  const list = statusJson(base);
  ok("same id", id1 && id1 === id2, `${id1} vs ${id2}`);
  ok("a single owner", list.length === 1 && list[0].agent === "agente-a", JSON.stringify(list));
  ok("actualizado advanced", list[0].updatedAt > before, `${before} -> ${list[0].updatedAt}`);
  ok("ttl updated", list[0].ttl === 120, String(list[0].ttl));
}

// ---------------------------------------------------------------- P8. liberar
console.log("\n=== P8) release by paths and --todo ===");
{
  const base = newRoot("liberar");
  run(base, "agente-a", ["reclamar", "ui/public"]);
  run(base, "agente-a", ["reclamar", "ui-x"]);
  run(base, "agente-b", ["reclamar", "docs"]);

  const r1 = run(base, "agente-a", ["liberar", "ui/public"]);
  ok("release one path (exit 0)", r1.code === 0, r1.error);
  let list = statusJson(base);
  ok("2 remain (ui-x and docs)", list.length === 2, JSON.stringify(list.map((c) => c.routes)));
  ok("the other agent's claim remains", list.some((c) => c.agent === "agente-b"), JSON.stringify(list.map((c) => c.agent)));

  const r2 = run(base, "agente-a", ["liberar", "--todo"]);
  ok("release --todo (exit 0)", r2.code === 0, r2.error);
  list = statusJson(base);
  ok("only agente-b's remains", list.length === 1 && list[0].agent === "agente-b", JSON.stringify(list));

  // Claim with several paths: releasing one updates the list.
  const base2 = newRoot("liberar-parcial");
  run(base2, "agente-a", ["reclamar", "ui/public", "ui-x"]);
  run(base2, "agente-a", ["liberar", "ui/public"]);
  const list2 = statusJson(base2);
  ok("partial list updated", list2.length === 1 && list2[0].routes.join(",") === "ui-x", JSON.stringify(list2));
}

// ---------------------------------------------------------------- P9. PID muerto reciente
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
  ok("estado does NOT mark it zombie", row.zombie === false, JSON.stringify(row));
  ok("reason libre (within the ttl/2 grace)", row.reason === "free", JSON.stringify(row));
  const r = run(base, "agente-b", ["reclamar", "ui/public"]);
  ok("blocks the other agent (exit 3)", r.code === 3, `codigo=${r.code} ${r.error.trim()}`);
  ok("says who holds it", r.error.includes("agente-muerto"), r.error.trim());
}

// ---------------------------------------------------------------- P9b. PID muerto antiguo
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
  ok("estado marks it zombie", row.zombie === true, JSON.stringify(row));
  ok("reason pid", row.reason === "pid", JSON.stringify(row));
  const r = run(base, "agente-b", ["reclamar", "ui/public"]);
  ok("can be claimed (exit 0)", r.code === 0, `codigo=${r.code} ${r.error.trim()}`);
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
  ok("estado marks it zombie", statusJson(base)[0].zombie === true);
  const r = run(base, "agente-b", ["reclamar", "ui/public"]);
  ok("can be claimed (exit 0)", r.code === 0, `codigo=${r.code} ${r.error.trim()}`);

  const base2 = newRoot("limpiar");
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
  const clean = run(base2, "agente-b", ["limpiar"]);
  ok("clean exit 0", clean.code === 0, clean.error);
  ok("clean removes the expired one", statusJson(base2).length === 0, JSON.stringify(statusJson(base2)));
}

// ---------------------------------------------------------------- P11. --force
console.log("\n=== P11) --force ===");
{
  const base = newRoot("forzar");
  run(base, "agente-a", ["reclamar", "ui/public", "--nota", "dueño original"]);
  const r = run(base, "agente-b", ["reclamar", "ui/public", "--forzar", "--nota", "lo necesito ya"]);
  ok("exit 0", r.code === 0, `codigo=${r.code} ${r.error.trim()}`);
  const list = statusJson(base);
  ok("new owner agente-b", list.length === 1 && list[0].agent === "agente-b", JSON.stringify(list));
  ok("note records it", /forzado sobre agente-a/.test(list[0].note), list[0].note);
  ok("keeps the new note", list[0].note.includes("lo necesito ya"), list[0].note);
}

// ---------------------------------------------------------------- P12. ejecutar
console.log("\n=== P12) ejecutar ===");
{
  const base = newRoot("ejecutar-ok");
  const r = run(base, "agente-a", ["ejecutar", "ui/public", "--", process.execPath, "-e", "process.exit(0)"]);
  ok("success propagates 0", r.code === 0, `codigo=${r.code} ${r.error.trim()}`);
  ok("releases after success", statusJson(base).length === 0, JSON.stringify(statusJson(base)));
  ok("leaves no mutex", !fs.existsSync(path.join(base.status, ".mutex")));

  const base2 = newRoot("ejecutar-fallo");
  const r2 = run(base2, "agente-a", ["ejecutar", "ui/public", "--", process.execPath, "-e", "process.exit(7)"]);
  ok("failure propagates 7", r2.code === 7, `codigo=${r2.code} ${r2.error.trim()}`);
  ok("releases after failure", statusJson(base2).length === 0, JSON.stringify(statusJson(base2)));

  const base3 = newRoot("ejecutar-ocupado");
  run(base3, "agente-a", ["reclamar", "ui/public"]);
  const r3 = run(base3, "agente-b", ["ejecutar", "ui/public", "--", process.execPath, "-e", "process.exit(0)"]);
  ok("does not claim -> exit 4", r3.code === 4, `codigo=${r3.code}`);
  ok("runs nothing", !r3.output.includes("liberada"), r3.output.trim());
}

// ---------------------------------------------------------------- P13. concurrencia
console.log("\n=== P13) real concurrency: two agents at once ===");
{
  const base = newRoot("carrera");
  const [a, b] = await Promise.all([
    runAsync(base, "agente-a", ["reclamar", "ui/public"]),
    runAsync(base, "agente-b", ["reclamar", "ui/public"]),
  ]);
  const codes = [a.code, b.code].sort();
  ok("only one gets in (0 and 3)", codes[0] === 0 && codes[1] === 3, `codigos=${codes.join(",")}`);
  const list = statusJson(base);
  ok("a single live claim", list.length === 1, JSON.stringify(list));
  ok("clean mutex after the race", !fs.existsSync(path.join(base.status, ".mutex")));
}

// ---------------------------------------------------------------- P14. --sin-pid and reason
console.log("\n=== P14) --sin-pid: TTL only, and estado reports the reason ===");
{
  const base = newRoot("sinpid");
  const r = run(base, "agente-a", ["reclamar", "ui/public", "--sin-pid", "--ttl", "600"]);
  ok("claim exit 0", r.code === 0, r.error || r.output);
  const files = fs.readdirSync(base.claims).filter((f) => f.endsWith(".json"));
  ok("one claim on disk", files.length === 1, files.join(","));
  const raw = JSON.parse(fs.readFileSync(path.join(base.claims, files[0]), "utf8"));
  ok("the JSON does not store a pid", !("pid" in raw), JSON.stringify(raw));

  const row = statusJson(base)[0];
  ok("estado: alive", row.zombie === false, JSON.stringify(row));
  ok("estado: reason libre", row.reason === "free", JSON.stringify(row));

  // Without a PID, only the TTL decides: while it is fresh it blocks the other agent.
  const other = run(base, "agente-b", ["reclamar", "ui/public"]);
  ok("blocks by TTL (exit 3)", other.code === 3, `codigo=${other.code} ${other.error.trim()}`);

  // Same file with old `actualizado`/`creado`: zombie by TTL, with no PID to check.
  const old = new Date(Date.now() - 120_000).toISOString();
  fs.writeFileSync(
    path.join(base.claims, files[0]),
    JSON.stringify({ ...raw, createdAt: old, updatedAt: old, ttl: 1 }, null, 2),
  );
  const oldRow = statusJson(base)[0];
  ok("estado: zombie by TTL", oldRow.zombie === true && oldRow.reason === "ttl", JSON.stringify(oldRow));
  const free = run(base, "agente-b", ["reclamar", "ui/public"]);
  ok("claimable after the TTL expires (exit 0)", free.code === 0, `codigo=${free.code} ${free.error.trim()}`);

  // The text table includes the STATE_DIR and MOTIVO columns.
  const text = run(base, "observador", ["estado"]).output;
  ok("table with ESTADO/MOTIVO columns", /ESTADO\s+MOTIVO/.test(text), text.trim());
  ok("table says viva and libre", /alive\s+free/.test(text), text.trim());
}

// ---------------------------------------------------------------- resumen
console.log(`\n${testCount - failures}/${testCount} tests passed`);
if (failures) {
  console.log(`${failures} FAILED`);
  process.exit(1);
}
console.log("all OK");
