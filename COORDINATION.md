# Agent coordination (per-path locks)

Two agents (or two sessions of the same agent) work in the same folder and step on each other:
one rewrites `ui/public/app.js` while the other is editing it, and the second commit wipes out
the first one's work. This CLI puts a **per-path** lock on disk so that doesn't happen.

It is not a distributed file system or a task manager: it is a cheap, dependency-free semaphore
that anyone can check before writing.

> Commands and flags are in English. The old Spanish ones are still accepted as aliases
> (`reclamar` = `claim`, `liberar` = `release`, `estado` = `status`, `ejecutar` = `run`,
> `limpiar` = `clean`; `--agente` = `--agent`, `--espera` = `--wait`, `--forzar` = `--force`,
> `--nota` = `--note`, `--sin-pid` = `--no-pid`, `--todo` = `--all`), and claim files written by
> older versions (Spanish keys) are still read. The output messages follow T3 Code's language
> (Spanish if T3 is in Spanish, English otherwise; override with `ABLITERATED_OPTIMIZER_LANG=es|en`).
> The README is in English ([README.md](README.md)) and Spanish ([README.es.md](README.es.md)); the
> full reference ([REFERENCE.md](REFERENCE.md)) is in English.

## Protocol (5 lines)

1. **Claim** the paths you are going to touch: `node coordination.mjs claim ui/public`.
2. **Work** (or use `run`, which releases on its own when it finishes).
3. **Commit** your changes.
4. **Release**: `node coordination.mjs release ui/public` (or `--all`).
5. If you get blocked: check `status`, wait with `--wait`, or talk to the owner.

```bash
# before editing the interface
node coordination.mjs claim ui/public --agent claude --ttl 1800 --note "app.js refactor"
# ... work ...
git commit -am "ui: app.js refactor"
node coordination.mjs release ui/public --agent claude
```

Claiming twice with the same `--agent` **refreshes the TTL** (heartbeat) and returns the same
id. On long jobs, claim again every few minutes so your claim doesn't expire:

```bash
node coordination.mjs claim ui/public --agent claude --ttl 1800
```

### What to always claim

Claim **before writing** any shared path. These four in particular are the ones agents step on
most and **must always be claimed**, even if the change looks small:

```bash
node coordination.mjs claim lib ui tests README.md --agent claude --ttl 1800
```

- `lib/` — modules shared by the CLI, plugin and UI (`delegations-core`, `plans`, …). A change
  here affects everything.
- `ui/` — server and static files (`ui/server.mjs`, `ui/public/*`). If you also rebuild, claim
  `dist/` or use `run`.
- `tests/` — the suites are the contract; two agents adding tests at the same time cause silent
  conflicts.
- `README.md` — the document everyone updates; two simultaneous passes produce duplicated or
  contradictory sections.

If you only touch one part, claim that part (`lib/plans.mjs`, `ui/public/app.js`), but don't skip
the step. The lock is by prefix: `lib` covers `lib/plans.mjs`.

> **Typical case.** Two agents edit `lib/`, `ui/` and `README.md` at the same time without
> claiming, and one of the commits wipes out the other's work. The lock exists for exactly this:
> claim first, release last.

### Don't kill `opencode` blindly

**Never** run `Stop-Process -Name opencode`, `taskkill /IM opencode.exe` or a generic `pkill`
while you work: you can kill **your own session** (the process that is running you) or another
agent's (an agent that runs `Stop-Process -Name opencode` kills itself). If you need to restart
OpenCode, do it from its own interface, or close only the specific process, by PID, that you know
is yours.

## Real examples

```bash
# wait up to 2 minutes for the other agent to release ui/public (otherwise exit 3)
node coordination.mjs claim ui/public --agent claude --wait 120

# no PID: the claim expires by TTL only (short-lived owner)
node coordination.mjs claim ui/public --agent claude --no-pid --ttl 600

# claim and run a build, releasing no matter what (success, error or Ctrl+C)
node coordination.mjs run ui/public dist --agent claude -- node build-exe.mjs

# see who holds what
node coordination.mjs status
node coordination.mjs status --json

# release everything of mine
node coordination.mjs release --all --agent claude

# clean up expired claims or claims from dead processes
node coordination.mjs clean
```

On Windows, `coordination.cmd` does the same, finding `node` on the PATH.

## Paths and overlaps

- Paths are normalized: they are resolved against the **cwd**, separators are unified, and
  `/**`, `/*` and the trailing `/` are stripped. `ui/public/**` and `ui/public/` are `ui/public`.
- They are stored **relative to the package root** (where `coordination.mjs` lives), so two
  agents with different cwds see each other. `ui/public` from the root and `../ui/public` from
  `ui/` are the same path.
- Overlap is by **path prefix**: `ui/public` overlaps with `ui/public/app.js` and with
  `ui/public/styles.css`, but `ui` does **not** overlap with `ui-x` (compared by segments, not by
  text).

## Zombies

A claim is **alive** if its TTL has not expired and, when there is a verifiable PID, its owner
has not been gone for too long. It is a **zombie** if:

- the **TTL expired** (nobody has sent a heartbeat in `ttl` seconds) — always a zombie, on any
  host; or
- it is on the **same host**, its **PID no longer exists** (`process.kill(pid, 0)` throws
  `ESRCH`) and its **age exceeds half the TTL**. The `ttl/2` grace is deliberate: `claim` is
  short-lived (an agent claims in one tool call and works in the next, so the shell that ran the
  command is already dead). Without that grace, a freshly created claim would be invalidated
  instantly and another agent would take it. With it, a long-lived process that dies (for
  example the one behind `run` after a crash) frees its claim as soon as half the TTL has
  passed.

Cases that are **not** zombies: a different host (from another machine the PID can't be checked,
so only the TTL counts) and a claim **without a PID**.

`--no-pid` does not store `pid` in the JSON: the claim depends **only on the TTL**. Use it when
you know the owner is short-lived and you don't want the PID check to invalidate your claim; the
trade-off is that if the process dies, the claim is not released until the TTL expires.

Zombies don't block: whoever arrives afterwards deletes them and claims, with a warning on
stderr. `clean` sweeps them all at once. `status` adds the **STATUS** (alive/zombie) and
**REASON** (`ttl`, `pid` or `free`) columns so you can see at a glance why a path is free or
not; `status --json` exposes `zombie` and `reason` on each row.

The stored `pid` is that of the CLI's parent process (the shell or agent that invokes it),
because the Node process that runs `claim` is short-lived; in `run` it is the process
itself, which lives as long as the command does. Even so, it is best to claim from a process that
stays alive during the work: if the shell that ran `claim` dies and more than half the TTL
passes, another agent may consider the claim a zombie and take it from you (or use `--no-pid` if
you prefer to depend only on the TTL).

## If you get blocked

The CLI prints something like this (in Spanish when T3 Code is in Spanish):

```
busy: could not claim ui/public
  held by claude (r-mxmd6l05cqldwu) for 3m12s [expires in 26m48s]
    paths: ui/public
    note:  app.js refactor
  wait for it to be released, use --wait SEC, or talk to the owner.
```

Options, in order:

1. `node coordination.mjs status` to see the full map (who, since when, note).
2. Retry with `--wait 120` (retries every 250–500 ms and gets in as soon as it's released).
3. Work in another area that doesn't overlap.
4. `--force` **only** if you know the owner is dead or has abandoned the claim: it breaks the
   lock and records it in the new owner's note (`forced over claude`).

## Why checking mtime isn't enough

The temptation is to wait for a file's `mtime` to "settle" (say, not change for 5 s) and assume
the other agent is done. It doesn't work:

- The mtime changes **also when the other agent only reads, formats or builds**, and stops
  changing as soon as it pauses to think: quiet doesn't mean finished.
- An agent can take minutes between two writes. A long pause looks "free".
- Conversely, a `git checkout`, a `build` or a formatter can touch the file without the owner
  having released anything.
- The mtime doesn't say **who** the owner is, since when, or whether they are still alive. There
  is nobody to ask and nobody to wait for.
- It doesn't cover paths that don't exist yet (creating `ui/public/new.js` has no prior mtime).

An explicit claim does tell you the owner, the intent (`note`), the age, the expiry and the
liveness (PID). That is the difference between guessing and knowing.

## Storage

```
.coordination/
├── .mutex/                  # critical-section lock (atomic mkdir)
└── claims/
    └── r-mxmd6l05cqldwu.json
```

Each claim is a JSON file:

```json
{
  "id": "r-mxmd6l05cqldwu",
  "agent": "claude",
  "routes": ["ui/public"],
  "createdAt": "2026-12-13T10:00:00.000Z",
  "updatedAt": "2026-12-13T10:04:12.000Z",
  "ttl": 1800,
  "pid": 4242,
  "host": "MY-PC",
  "note": "app.js refactor"
}
```

Claim files written by older versions (`agente`, `rutas`, `creado`, `actualizado`, `nota`) are
still read: the keys are migrated on read.

Writes are atomic (`.tmp-*` + `rename`) and happen under a directory mutex
(`.coordination/.mutex`, created with `fs.mkdir`, also atomic on NTFS). If the mutex is more than
10 s old it is considered orphaned and discarded. `.coordination/` is in `.gitignore`.

## Exit codes

| Code | Meaning |
| ---- | ------- |
| 0 | ok |
| 1 | error (usage, data, I/O) |
| 3 | busy: another agent holds the paths |
| 4 | `run` could not claim and ran nothing |

## Environment variables

- `ABLITERATED_OPTIMIZER_AGENT`: default agent name (if missing, `user@host`).
- `ABLITERATED_OPTIMIZER_COORDINATION_DIR`: state folder (default `<script>/.coordination`).
- `ABLITERATED_OPTIMIZER_COORDINATION_ROOT`: root that paths are made relative to (default: the
  script's folder).

## Tests

```bash
node --check coordination.mjs
node tests/coordination-smoke.mjs
```

The suite creates isolated temporary roots (it doesn't touch the real `.coordination/`) and
covers claiming, conflicts, overlaps, `--wait`, heartbeat, releasing, zombies, `--force`,
`run` and a real race between two processes.
