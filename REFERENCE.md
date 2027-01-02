# t3-orchestrator-optimizer — full reference

> This document is the **detailed reference** (every option, file, flow and limit).
> To get started, read the [README](README.md) ([en español](README.es.md)): what it is, installation,
> T3 Code integration and uninstalling, in a few steps.
>
> **Key requirements:** for now it only works with **Refuseless** models, and it needs
> **OpenCode** installed (T3 Code runs those models through its OpenCode provider). The only
> exception is Pi, with its own extension and fewer features.
>
> **Names.** The project used to be called `delegar-abliterated` and used Spanish names for its
> files, tools, routes and settings. All of them are English now: internal files
> (`abliterated-optimizer.js/.json`, `delegations.json`, `delegations.mjs`, `session-context.json`,
> `capabilities.json`, `destinations.json`, `delegations-ui.json`, `plans/`), settings and rule keys,
> the MCP server (`delegations`) and its tools, the plugin tools, the web routes and the CLI flags.
> The installer and the loaders themselves **migrate** old installations (names and keys)
> automatically and keep accepting the old Spanish names and keys as aliases, so you lose no rules,
> plans or settings. Text that a person reads follows T3 Code's language (see
> [Interface language](#interface-language)); prompts and everything a model reads are English.

An all-in-one package for **OpenCode (v2.x, tested on 2.5.1)** and **Pi (v1.9+, tested on
pi-coding-agent 1.10)** that adds the **Refuseless** models and turns on automatic
**abliterated → normal** pairing:

- When the main session uses a Refuseless **abliterated** model, it only plans/coordinates and
  delegates every working tool (`read`, `grep`, `write`, `edit`, `shell`, MCPs...) to its
  equivalent normal model.
- When you use **any normal model** (such as `qwen4-35b` or `deepseek-v4.1-flash-fast`) or any
  other provider, it works normally without blocking anything.
- Subagents are never blocked recursively.

> In OpenCode 2.5.1 the command tool is called **`shell`** (not `bash`). The plugin does not
> compare names for equality, so it does not matter how it arrives: `shell`, `bash` or namespaced.

### Why work is delegated to a subagent **without the full context**

Refuseless **abliterated** ("uncensored") models are the uncensored variants of the normal
models: they cost considerably more per token than their **normal** twin (censored, standard),
which does the same work for a fraction of the price. The optimizer exploits that difference in
two ways:

1. **Expensive work goes to the cheap model.** The main (abliterated) session plans and
   coordinates; the working tools (`read`, `grep`, `write`, `edit`, `shell`, MCPs…) run on the
   equivalent normal model.
2. **The subagent does not drag the history along.** The subagent starts with a fresh context: it
   receives a concrete prompt with the minimum context and **not** the full conversation or the
   files already read. Advantages:
   - expensive outputs (file contents, command output, tool results) stay **inside the
     subagent** and do not inflate the context of the main model, which is the expensive one
     (≈ 5× to ≈ 70× more per token depending on the model);
   - the main model's context stays **small and focused** on planning, coordinating and
     synthesizing → fewer tokens paid to the expensive model on every turn;
   - **several lines of work can run in parallel** without multiplying the main model's cost;
   - if a subagent gets stuck or refuses, only that point is relaunched with the abliterated model
     or with the rule's Plan B, and the rest stays on the cheap model.

In short: the subagent gets concrete instructions and minimal context; that is why delegating is
cheaper than doing the work yourself with the whole history in context.

---

## Contents

1. [What it does (and what it doesn't)](#what-it-does)
2. [Interface language](#interface-language)
3. [Quick start (30 seconds)](#quick-start)
4. [Full installation](#installation)
   - [Installing on any PC (portable package)](#portable)
   - [What it writes where](#installation)
   - [Pause or enable instantly](#installation)
   - [Upgrading from v1 or v2](#upgrading)
5. [Models: they update themselves](#models)
   - [Where does it get the key?](#credentials)
   - [Custom aliases, `.refuseless-models.json` and the fallback list](#aliases-fallback)
   - [Automatic refresh: the scheduled task](#scheduled-task)
6. [Delegation rules](#rules)
   - [Default pairing (`pairs`)](#pairs)
   - [Priority](#priority)
   - [The three rule types](#types)
   - [`respectedAgents`](#respected-agents)
   - [MCP namespaces](#mcp)
   - [External delegation (Claude via T3 Code)](#claude)
   - [Choosing a destination when the chat starts](#conversation-destination)
   - [Conversations, hot switching and task plans](#conversations)
   - [Fallback after a refusal](#refusal)
   - [What Pi supports and what it doesn't](#pi)
   - [Debugging](#debugging)
7. [CLI: full reference](#cli)
   - [`delegations.mjs`](#cli-delegations)
   - [`install.mjs`](#cli-install)
   - [`package.mjs`](#cli-package)
   - [`refresh-models.mjs`](#cli-refresh)
   - [`build-exe.mjs`](#cli-build)
   - [`coordination.mjs`](#cli-coordination)
8. [Visual interface](#ui)
9. [The portable executable (`.exe` / `.vbs`)](#exe)
10. [Coordination between agents](#coordination)
11. [Verification: what is tested and what isn't](#verification)
12. [Troubleshooting](#troubleshooting)
13. [Uninstalling](#uninstall)
14. [What about an `.msi` installer?](#msi)
15. [Repository layout](#repo-structure)
16. [License and status](#license)

---

<a id="what-it-does"></a>
## What it does (and what it doesn't)

**It does:**

- Adds the `refuseless` provider to `opencode.json` (OpenCode/T3 Code) and to `models.json` (Pi),
  with the model list read from its API.
- Installs four executor subagents (`executor`, `executor-deepseek`, `executor-qwen4`,
  `executor-kimi`) whose frontmatter pins the normal model of the pair.
- Installs a plugin (OpenCode) and an extension (Pi) that block the working tools when the main
  session is an abliterated model, forcing it to delegate.
- Installs a CLI (`delegations.mjs`) and a local web interface to manage per-model rules.
- Ships a **per-conversation destination picker** (optional, `askDestination`): on the first
  turn it asks which destination to delegate to (a local agent or a T3 Code provider), and that
  choice overrides the rules for that session.
- Ships a **"Plan before executing"** mode (optional, `alwaysPlan`): the orchestrator has to
  propose a plan and you pick the agent for each task before anything runs.
- Schedules a model refresh every 6 hours.

**It doesn't:**

- Write your API key into `opencode.json`: it is resolved on the fly (and, if you store it with
  `--api-key`, it goes to `auth.json`/`models.json` and to the user environment, never to the repo
  or the ZIP).
- Modify the models you added by hand to `opencode.json` / `models.json`.
- Block subagents (nor its own executors).
- Send telemetry: the interface is local and uses no CDN.

---

<a id="interface-language"></a>
## Interface language

Who reads the text decides its language:

- **Text a person reads** (web interface, native T3 panel, CLI and installer console output,
  validation errors shown in the interface or the CLI, notices the plugin shows verbatim in the
  chat or as toasts, `--help`) follows **T3 Code's language**: Spanish if T3 Code is set to
  Spanish, English otherwise. The language is read from T3's `client-settings.json`
  (`language`) at the moment the text is produced, so changing T3's language applies without
  restarting anything.
- **Operating system language:** when T3's `language` is `auto`, or there is no T3, the system is
  asked directly. On Windows that is the display language in the registry
  (`HKCU\Control Panel\Desktop` `PreferredUILanguages`, then `MuiCached`
  `MachinePreferredUILanguages`, then `International` `LocaleName`). On macOS it is
  `defaults read -g AppleLanguages`. Then come `LC_ALL`, `LC_MESSAGES` and `LANG`, and finally
  `Intl`, which alone is not reliable, because some runtimes always report `en-US`. Any Spanish
  variant (`es`, `es-ES`, `es_MX`, `es-419`…) gives Spanish, and so do Catalan/Valencian (`ca`),
  Basque (`eu`) and Galician (`gl`). Anything else gives English.
- **Override:** `ABLITERATED_OPTIMIZER_LANG=es` or `ABLITERATED_OPTIMIZER_LANG=en` forces one
  language (useful for tests and scripts).
- **Text a model reads** (system and agent prompts, injected chat instructions, MCP/plugin tool
  descriptions and results, block messages, plan prompts sent to T3 threads, agent `.md` files,
  `SKILL.md`) is **English only**. Where the model then talks to the person, it is told to reply in
  the user's language.

The examples of console output in this document are shown in English; with T3 Code in Spanish
you will see the Spanish version of the same messages.

---

<a id="quick-start"></a>
## Quick start (30 seconds)

Requirements: **Node.js 18+**. **Node 22.5+** recommended (reading the credential stored by
T3 Code/OpenCode needs `node:sqlite`; without it, use `REFUSELESS_API_KEY`). On a clean PC you
can use the portable package launcher (`install.cmd` / `./install.sh`): see
[Installing on any PC](#portable).

```bash
# 1) In the package folder
node install.mjs

# 2) Restart OpenCode / Pi / T3 Code (or press Refresh in Settings → Providers)

# 3) Pick an abliterated model as the main one and ask for work: you will see it delegate.
```

If you only want to see what it would do, without writing anything:

```bash
node install.mjs --dry-run --no-auto
```

---

<a id="portable"></a>
## Installing on any PC (portable package)

The package is designed to be **copied to another PC and work without touching anything on this
machine**: it has no npm dependencies, stores no local paths, and the installer creates the
folders that are missing (`~/.config/opencode`, `auth.json`, T3 settings…).

### Target PC requirements

| Requirement | Detail |
|---|---|
| **Node.js >= 18** | **22.5+** recommended (without `node:sqlite` it cannot read the credential stored by T3 Code/OpenCode; then use `--api-key`). The installer warns if the version is old and refuses to continue below 18. |
| **OpenCode 2.x** (tested on 2.5.1) | It is the default target. If its folder does not exist, the installer creates it. |
| **T3 Code** (optional) | If it is installed, the installer prepares the frontend with "Delegations", adds the Claude hook and **registers the `delegations` MCP** in `~/.t3/userdata/settings.json` (with a `.bak-*` copy and without overwriting other servers). |
| **Pi 1.9+** (optional) | Only touched with `--pi` or `--all`. |
| **Refuseless key** | Optional if T3 Code already has it stored: the installer reuses it. Otherwise pass it with `--api-key` or `--set-key`. |

### Quick way: the portable ZIP

1. Build the package on this machine:

   ```bash
   node package.mjs
   # -> dist/t3-orchestrator-optimizer-<version>/  and  dist/t3-orchestrator-optimizer-<version>.zip
   ```

   The ZIP is written with Node (no `zip` or PowerShell), re-read to check the CRC and bytes of
   each entry, and **does not include** tests, `dist/`, `docs/`, `.git`, `node_modules`, `.bak-*`
   copies or your data (`session-context.json`, `capabilities.json`, `destinations.json`,
   `auth.json`, `delegations-ui.json`).

2. On the other PC: unzip it and double-click (or run):

   ```bat
   :: Windows
   install.cmd
   install.cmd --api-key YOUR_KEY
   :: macOS / Linux (once: chmod +x install.sh)
   ./install.sh --all
   ```

   The launchers check that Node is there (with a clear error if it is missing), pass the
   arguments you give them on to `install.mjs` and, on Windows, keep the window open when they
   finish (`pause`).

3. Or without a launcher, as always:

   ```bash
   node install.mjs --opencode            # OpenCode only (what install.cmd does with no arguments)
   node install.mjs --all                 # OpenCode + Pi
   node install.mjs --api-key YOUR_KEY    # install and keep the key stored
   node install.mjs --set-key YOUR_KEY    # only verify and store the key
   node install.mjs --offline             # no network: use the fallback model list
   ```

### What the installer resolves by itself (and what it doesn't)

- **Target**: `--opencode-dir DIR` implies **OpenCode only** and `--pi-dir DIR` **Pi only**; if
  there is no configuration at all on the machine, it installs **OpenCode only** (it never
  creates `~/.pi/agent` on its own; for Pi, use `--pi` or `--all`). `OPENCODE_CONFIG_DIR` and
  `PI_CODING_AGENT_DIR` are honoured just like `~/.config/opencode` and `~/.pi/agent`.
- **`opencode.jsonc`**: if your config is JSONC (comments and trailing commas), it is parsed and
  rewritten in the same file (valid JSON with a header), leaving a `.bak-*` copy with the original
  comments. It does not create a parallel `opencode.json`.
- **Key**: with `--api-key`/`--set-key` it is verified against `https://api.refuseless.com/v1/models`
  (if the API rejects it, the installer aborts) and stored in `<config>/auth.json` (OpenCode) and
  in `providers.refuseless.apiKey` of `models.json` (Pi), and is also persisted as the user's
  `REFUSELESS_API_KEY` (`setx` on Windows; `export` in `~/.bashrc`/`~/.zshrc`/`~/.profile` on Unix,
  without duplicating lines). `opencode.json` keeps using `{env:REFUSELESS_API_KEY}`: the key is
  never written there in plain text. With `--no-env` the environment is left alone.
- **Claude hook and refresh**: they use Node's absolute path (`process.execPath`), so they work
  with nvm/fnm/portable Node. `refresh.cmd` uses the `node` on the PATH if there is one, and the
  stored path otherwise.
- **T3 Code**: the `delegations` MCP is registered in `$T3CODE_HOME/userdata/settings.json` (or
  `~/.t3`), with `--t3-home DIR` for tests/portable installs. `--no-mcp-t3` skips it and
  `--uninstall` removes it. The rest of `mcpServers` and of the file is preserved. An older
  `delegaciones` entry that points to this installation is replaced by `delegations` (with a
  backup).
- **Final check**: after installing, it checks that every file is present, runs `node --check` on
  the copied modules and requires `capabilities.json` to contain `refuseless/*` models. If
  something is missing, it exits with code 1 and lists it.

**Left to you** (only once; it cannot be automated from outside):

1. **Restart OpenCode / Pi / T3 Code** (or `Refresh` in T3 → Settings → Providers) so they load
   the plugin and the key.
2. If T3 Code was open during the install, close it and open it again: the "Delegations" panel
   is switched on when T3 closes (see below).
3. If you install by hand on macOS/Linux, make the launcher executable: `chmod +x install.sh`.
4. Review the scheduler permissions if Windows asks when the refresh task is registered (without
   administrator rights it is registered in `Interactive` mode).

---

<a id="installation"></a>
## Full installation

Unzip the ZIP (or copy the folder), open a terminal inside it and run:

```bash
node install.mjs
```

By default it automatically detects whether you have **OpenCode** (`~/.config/opencode`), **Pi**
(`~/.pi/agent`) or both. If it finds neither, it installs **OpenCode only**. You can also choose:

```bash
node install.mjs --opencode   # OpenCode only
node install.mjs --pi         # Pi only
node install.mjs --all        # both
```

`--opencode-dir DIR` sets the OpenCode folder and **implies OpenCode only**; `--pi-dir DIR`
implies **Pi only** (if you give both, both). `OPENCODE_CONFIG_DIR` and `PI_CODING_AGENT_DIR`
replace the default paths without passing options.

### What it writes where

**OpenCode** (`~/.config/opencode`, or `--opencode-dir`):

| Path | Contents |
|---|---|
| `opencode.json` | `provider.refuseless` with models, `npm`, `options.baseURL` and `options.apiKey = "{env:REFUSELESS_API_KEY}"` |
| `plugins/abliterated-optimizer.js` | the plugin |
| `agents/` (or `agent/` if it already exists) | `executor*.md` |
| `abliterated-optimizer.json` | plugin settings |
| `delegations.json` | rules (only created if it doesn't exist; your rules are never overwritten) |
| `delegations.mjs`, `delegations.cmd` | rules CLI |
| `lib/delegations-core.mjs` | core shared by the CLI and the UI (rules, validation, settings, catalog, refusal detection) |
| `lib/context.mjs`, `lib/threads.mjs`, `lib/plans.mjs` | per-session state, reading T3/OpenCode, and the plan as `.md` files |
| `coordination.mjs`, `coordination.cmd`, `COORDINATION.md` | per-path locking CLI between agents (see [Coordination](#coordination)) |
| `mcp/delegations-mcp.mjs` | `delegations` MCP server (plans in any T3 thread) |
| `hooks/claude-plan-hook.mjs` | Claude Code PreToolUse hook (`alwaysPlan`) |
| `t3/frontend-t3.mjs`, `t3/delegations-t3.js` | "Delegations" integration in the T3 frontend |
| `skills/manage-delegations/SKILL.md` | skill to manage delegation from the chat |
| `auth.json` | **only with `--api-key`/`--set-key`**: the `refuseless` credential (never goes into the portable ZIP) |
| `capabilities.json` | model capability map (also created offline) |
| `delegations-ui.mjs`, `ui/server.mjs`, `ui/public/*` | visual interface |
| `abliterated-optimizer.version.json` | version fingerprint (`version: 3`, date, package path); used by `--status` and by the migration |
| `plans/<ses>/*.md` + `session-context.json` | **created when you use the interface** (plan per conversation), not at install time |

> **`agent/` or `agents/`: both are fine.** OpenCode accepts both folders for subagents.
> The installer respects whichever already exists, writes to both if both are there (so it does
> not leave a stale copy in the one that is not updated) and only creates `agents/` when there is
> neither. Seeing `agent/` in an installation that comes from v1 **is not an error** and does not
> need renaming: the plugin, the interface and the catalog read both and do not duplicate agents
> when they coexist.

**Pi** (`~/.pi/agent`, or `--pi-dir`):

| Path | Contents |
|---|---|
| `models.json` | `providers.refuseless.models`, `baseUrl`, `api`, `apiKey` |
| `extensions/abliterated-optimizer.ts` | the extension |
| `extensions/subagent/{agents,index}.ts` | Pi's `subagent` tool (copied from the package, with a backup) |
| `agents/executor*.md` | subagents |
| `abliterated-optimizer.json` | extension settings |
| `abliterated-optimizer.version.json` | version fingerprint (used by `--status` and by the migration) |

If you don't use T3 Code and prefer an environment variable (or don't want the installer to store
the key), the installer itself can set it:

```bash
node install.mjs --set-key YOUR_KEY    # verifies it and stores it in auth.json/models.json + environment
```

or by hand:

```powershell
setx REFUSELESS_API_KEY "your_key_here"    # Windows; open a new terminal afterwards
```
```bash
echo 'export REFUSELESS_API_KEY="your_key_here"' >> ~/.bashrc   # macOS / Linux
```

### Pause or enable instantly (no restart)

Both the OpenCode plugin and the Pi extension re-read `abliterated-optimizer.json` on the fly:

```bash
node install.mjs --disable   # pauses the blocking instantly (no restart)
node install.mjs --enable    # turns it back on
node install.mjs --status    # status, pairs, rules, installed version and last refresh
```

Or set `enabled: false` by hand in:
- OpenCode: `~/.config/opencode/abliterated-optimizer.json`
- Pi: `~/.pi/agent/abliterated-optimizer.json`

<a id="upgrading"></a>
### Upgrading from v1 or v2

If you already had an earlier version of the package installed, **there is nothing to
uninstall**: `node install.mjs` (or `--all`) detects the previous installation and replaces it
with v3. To see it before anything is touched:

```bash
node install.mjs --status     # "installed version: 3" or "previous/unknown (v1|v2)"
node install.mjs --dry-run    # shows what it would do, without writing
```

**How it detects the version** (the first one that matches):

| Type | Signals in the config folder |
|---|---|
| `v3` | `abliterated-optimizer.version.json` exists with `version: 3` |
| `v2` | there is `delegations.json`, `delegations-ui.mjs` or a non-empty `ui/` (in Pi, `extensions/abliterated-optimizer.ts`), without a v3 fingerprint |
| `v1` | there is `plugins/abliterated-optimizer.js`, `abliterated-optimizer.json` or `agent(s)/executor*.md`, without the v2 files or a fingerprint |
| `unknown` | package files remain (e.g. only `lib/`, `coordination.mjs` or a fingerprint from another version) that don't match the above |

With that it prints a block such as `Previous installation detected: v2 (12 files). It will be
replaced by v3.` and the list of paths found.

**What gets replaced** (with a `.bak-<timestamp>` copy of each file before touching it): the
plugin, `agent(s)/executor*.md`, `delegations.mjs`/`.cmd`, `delegations-ui.mjs`, `ui/`, `lib/*`,
`coordination.mjs`/`.cmd` + `COORDINATION.md` and the Pi extension. The scheduled task stays as it
is and `refresh-models.mjs` is rewritten in `~/.refuseless-models`.

**What is kept as is**: `delegations.json` (your rules, **byte for byte**), `destinations.json`,
`session-context.json`, `plans/` and `opencode.json`/`models.json` (only the provider and the
models are added to them). None of that is overwritten.

**What gets merged**: `abliterated-optimizer.json`. Whatever you have is respected and only the
missing new keys are added (`askDestination`, `refusalFallback`, `refusalPatterns`,
`respectedAgents`, `defaultPairs`, `defaultSubagent`, `pairs`…), leaving a `.bak-<timestamp>` of
the original first. The list is not hand-written: it is **the package's own template**, so any key
added to `opencode/abliterated-optimizer.json` (or to `pi/abliterated-optimizer.json`) is merged
automatically into existing installations. If the file is not valid JSON, you are warned and it is
left untouched. Older files with the Spanish keys keep working: they are read as their English
equivalents.

**What gets deleted** (leftovers that v3 no longer uses, also with a backup): the loose
`abliterated-optimizer.js` in the config root (left there by the v1 ZIP), `agent(s)/orchestrator.md`
if some variant wrote it as a file, and Pi extensions copied to `plugins/` or `extensions/` with
the wrong extension. Also, if v1 added the primary agent `orchestrator` and `default_agent` to
`opencode.json`, they are removed (with a backup). `.bak-*` files are **never** touched. If there
are no leftovers, it says so: `no obsolete v1/v2 leftovers to delete`.

At the end the fingerprint `abliterated-optimizer.version.json` is written
(`{ version: 3, installedAt, packageDir, origin: "install", packageVersion, options }`), which
`--uninstall` deletes.

### Updates of this package

`lib/updates.mjs` compares `packageVersion` with the latest GitHub release (drafts and prereleases do
not count). The `delegations` MCP launches it in the background when a T3 thread opens, at most every
12 hours (`update-check.json`). If there is a newer one, a dialog asks (Windows and macOS). "No" is
remembered for that version; a failed update is offered again. "Yes" downloads the release into
`%LOCALAPPDATA%\delegations-t3\package\vX.Y.Z` (`~/.local/share/delegations-t3/package` on macOS and
Linux), never into your clone, and runs its `install.mjs` with the recorded `options` (those of the last
installation, without keys). The output is in `update.log`. If T3 uses the native panel and its sources
changed, it is rebuilt too (unless `autoRebuildPanel` is `false`).

`node delegations.mjs update` does the same without asking; with `--dry-run` it only checks.
`"checkUpdates": false` or `ABLITERATED_OPTIMIZER_NO_T3_NOTICE=1` turns the automatic check off.
Installations before 3.1 do not have it: they have to be updated by hand once.

**Old package folders.** If `delegar-abliterated-v1` and `delegar-abliterated-v2` still sit next
to this folder, the installer only **warns**. To delete them:

```bash
node install.mjs --clean-packages            # deletes them (never the v3 folder)
node install.mjs --clean-packages --dry-run  # only lists them
```

If a folder is in use by a process, you are warned and it carries on with the others.

> Legacy names (still accepted): fingerprint keys `instaladoEn`, `paquete`; settings keys
> `preguntarDestino`, `respaldoRechazo`, `patronesRechazo`, `respetarAgentes`, `paresPorDefecto`,
> `subagenteDefecto`, `pares`; `--limpiar-paquetes` for `--clean-packages`.

---

<a id="models"></a>
## Models: they update themselves

The model list is **no longer hand-written**. It is read from the Refuseless API
(`/v1/models`) and applied to:

- **OpenCode / T3 Code** → `provider.refuseless.models` in `opencode.json`
- **Pi** → `providers.refuseless.models` in `models.json`

These are copied automatically: context, maximum output, reasoning, vision and effort levels. New
models that Refuseless publishes show up without touching anything, and the ones it retires are
removed.

There is **no fixed number** of models: the list grows or shrinks as Refuseless publishes or
retires models, so don't compare it with a number written here. The refresh deduplicates by
internal `id`, not by visible name: two similar ids (for example `kimi-k3.1-pro` and
`kimi-3.1-pro-fast`) are different models and coexist without being merged.

<a id="credentials"></a>
### Where does it get the key? (the 5 sources)

**It is not written into `opencode.json`** (that file keeps `{env:REFUSELESS_API_KEY}`). It is
resolved on the fly, in this order:

1. `--api-key KEY` (if you pass it by hand that time)
2. the `REFUSELESS_API_KEY` environment variable
3. **the credential T3 Code / OpenCode already have stored** (`opencode.db`, table
   `credential`, integration `refuseless`; needs `node:sqlite`, Node 22.5+)
4. OpenCode's `auth.json`
5. the literal `apiKey` in Pi's `models.json` (if it is not a `$ENV` reference)

On a normal installation with T3 Code there is nothing to configure: source 3 already works.
The output of `--refresh`/`--json` says which source it came from (`keySource`).

If the PC has no T3 Code (or you want to pin the key), `--api-key`/`--set-key` **verify** it
against the API and **store** it in `auth.json` (OpenCode) and in `models.json` (Pi), and also
persist it as the user's `REFUSELESS_API_KEY` (`setx` on Windows; `export` in your shell profile on
macOS/Linux). That way source 2 works after a restart without doing anything by hand. A rejected
key (HTTP 401/403) aborts the installation instead of being stored. `--no-env` avoids touching the
environment and `--offline` stores it without verifying (to install without a network).
`--set-key -` reads the key from stdin, so it does not show in the list of processes.

**Initial setup** (`lib/setup.mjs`). Two steps, provider and key, while none of the sources above has a key:
the installer asks if it runs in a terminal (not with `--api-key`, `--offline` or `--dry-run`), and the T3
panel and the web interface show it when they open. "Not now" hides it until the next time. Another
provider has to be added to `SETUP_PROVIDERS` there, to the panel and to `ui/public/index.html`.

**From the panel or the web interface** (Settings → Refuseless key). The web interface runs
`--set-key -` and `--refresh` (`lib/refuseless-key.mjs`; API: `GET /api/refuseless-key`, which only says
whether there is a key, and `POST /api/refuseless-key` with `{"key": "…"}`). The T3 panel cannot call it,
so it leaves the key in `refuseless-key-request.json`; the web interface takes it out of the file as soon
as it sees it (2 s) and writes the result there, without the key. If nobody takes it in 20 s the panel
removes it from the file.

**Restart.** Open programs keep the old environment, so after saving a key the panel, the web interface
and the installer (in a terminal) ask whether to restart T3 Code (`lib/restart-t3.mjs`; Windows and macOS).
With a yes, a process outside T3 asks it to close, waits up to 60 s and opens it again; it never kills it.
The panel leaves the request in `t3-restart-request.json`, valid for 60 s; API: `POST /api/t3-restart` with
`{"confirm": true}`. If T3 is not open or on Linux, it only says that it has to be reopened.

**Executors without a model.** When Refuseless stops offering the model of an `executor*.md`, the refresh
and the installer change it to `deepseek-v4.1-flash-fast` or, if that one is missing too, to the first
normal model of the API.

<a id="aliases-fallback"></a>
### Custom aliases, `.refuseless-models.json` and the fallback list

- If you have a custom alias pointing to a real model (for example
  `deepseek-v4.1-flash-1017` → `deepseek-v4.1-flash-fast`), **it is kept** and only its limits and
  capabilities are updated. The entry is not duplicated.
- The script records what it manages in `<config>/.refuseless-models.json`
  (`keys`, `ids`, `updatedAt`, `source`, `removed`). It only deletes what it added itself and
  Refuseless no longer serves; your inherited aliases are respected.
- If there is no credential or no network at install time, it uses a **fallback list shipped in
  the package** and warns (`using the fallback list shipped in the package`).

```bash
node install.mjs --refresh   # force it now
node install.mjs --auto      # (re)schedule the automatic refresh and exit
node install.mjs --no-auto   # install without scheduling the refresh
node install.mjs --status    # see whether it is scheduled and when the last refresh was
```

You can also use the CLI directly, without installing anything:

```bash
node refresh-models.mjs --opencode      # OpenCode / T3 Code only
node refresh-models.mjs --pi            # Pi only
node refresh-models.mjs --dry-run       # see what it would do
node refresh-models.mjs --json          # output for scripts
```

After a refresh, **restart OpenCode / Pi or press Refresh in T3 Code → Settings → Providers**
so the interface picks it up.

<a id="scheduled-task"></a>
### Automatic refresh: the scheduled task

Installing schedules a refresh **every 6 hours**:

- **Windows:** scheduled task `Refuseless-Models-Refresh`.
- **Linux/macOS:** a `cron` line tagged `# refuseless-models-refresh` (`17 */6 * * *`).

The CLI is copied to `~/.refuseless-models/` (with its `lib/` and, on Windows, `refresh.cmd`),
so the task keeps working even if you move or delete this package.

#### What it looks like on Windows

It is registered with the PowerShell cmdlets (`Register-ScheduledTask`), not with `schtasks`, so
that it **does start on battery** and runs on resume if the machine was off:

| Setting | Value |
|---|---|
| `AllowStartIfOnBatteries` / `DontStopIfGoingOnBatteries` | enabled (runs on battery) |
| `StartWhenAvailable` | yes (if the machine was off, it runs on resume) |
| `MultipleInstances` | `IgnoreNew` (no overlapping runs) |
| `ExecutionTimeLimit` | 1 hour |

Order of attempts when registering:

1. **`LogonType S4U`** — runs without a logged-on session and without storing the password.
   **Needs administrator rights**; without them Windows answers *"Access is denied"*.
2. **`LogonType Interactive`** — needs your session to be open, but keeps the battery settings.
   Used automatically if S4U fails.
3. **`schtasks`** — last resort (ends up "interactive only" and without battery); it warns.

Real output from an administrator session:

```
scheduled: task "Refuseless-Models-Refresh" every 6 h (S4U, runs without a session and on battery)
```

#### Checking it

```powershell
Get-ScheduledTask -TaskName Refuseless-Models-Refresh |
  Select-Object State, @{n='LogonType';e={$_.Principal.LogonType}}
(Get-ScheduledTask -TaskName Refuseless-Models-Refresh).Settings |
  Select-Object DisallowStartIfOnBatteries, StopIfGoingOnBatteries, StartWhenAvailable
Get-ScheduledTaskInfo -TaskName Refuseless-Models-Refresh |
  Select-Object LastRunTime, LastTaskResult, NextRunTime
```

Or, shorter:

```powershell
node install.mjs --status
```

which summarizes logon type, battery, state and last result (`0` = OK). Real example:

```
automatic refresh: yes (task "Refuseless-Models-Refresh")
  logon:        S4U (no session needed)
  battery:      runs on battery
  state:        Ready
  last result:  0 (OK) · ...
```

On Linux/macOS it depends on `cron` and on the state of the machine.

#### Removing it

```powershell
# Option 1: the installer (also deletes the CLI copied to ~/.refuseless-models)
node install.mjs --uninstall

# Option 2: only the task
Unregister-ScheduledTask -TaskName Refuseless-Models-Refresh -Confirm:$false
# or, if it was registered with schtasks:
schtasks /Delete /TN Refuseless-Models-Refresh /F
```

On Linux/macOS: delete the line with `# refuseless-models-refresh` from `crontab -e`.

---

<a id="rules"></a>
## Delegation rules

`pairs` is enough for a few cases. To have **many rules**, one per model and with different
destinations, the plugin also reads `delegations.json` (in the same configuration folder):

```json
{
  "version": 1,
  "rules": [
    { "id": "r-1a2b3c", "model": "refuseless/qwen4-35b-abliterated",
      "type": "agent", "destination": "executor-qwen4", "enabled": true },

    { "id": "r-4d5e6f", "model": "refuseless/glm-5.3-abliterated",
      "type": "model", "destination": "refuseless/deepseek-v4.1-flash-fast",
      "enabled": true, "note": "GLM abliterated" },

    { "id": "r-7a8b9c", "model": "refuseless/deepseek-v4.1-flash-1017-abliterated",
      "type": "external", "destination": "claudeAgent/claude-opus-5-5", "context": "brief",
      "fallback": "agent:executor-deepseek", "enabled": true }
  ]
}
```

If `delegations.json` does not exist or is corrupt, the plugin behaves **exactly** as before
(`pairs` + `mark`). It is re-read on the fly (mtime), without restarting OpenCode.

> Legacy names (still accepted): rule keys `reglas`, `modelo`, `tipo`, `destino`, `contexto`,
> `respaldo`, `habilitada`, `nota`; types `agente`, `modelo`, `externo`; context `completo`
> (= `full`). Files are always written with the English names.

<a id="pairs"></a>
### Default pairing (`pairs`) — by alias **and** by id

| Main model | Assigned subagent | Model that runs the tasks |
|---|---|---|
| `refuseless/qwen4-35b-abliterated` | `executor-qwen4` | `refuseless/qwen4-35b` |
| `refuseless/deepseek-v4.1-flash-1017-abliterated` (alias) | `executor-deepseek` | `refuseless/deepseek-v4.1-flash-fast` |
| `refuseless/deepseek-v4.1-flash-abliterated` (**id** of the previous one) | `executor-deepseek` | `refuseless/deepseek-v4.1-flash-fast` |
| `refuseless/deepseek-v4.1-flash-abliterated-fast` | `executor-deepseek` | `refuseless/deepseek-v4.1-flash-fast` |
| `refuseless/kimi-k3.1-pro-abliterated` | `executor-kimi` | `refuseless/kimi-k3.1-pro` |
| `refuseless/glm-5.3-abliterated` / `glm-5.3-flash-abliterated` *(or any other with the mark)* | `executor` | `refuseless/deepseek-v4.1-flash-fast` |

**Why there are two entries for DeepSeek.** `pairs` is indexed by the **model the host
reports**, and the host reports the model's `id`, not the key under which you declare it in
`opencode.json`. In practice:

- in `opencode.json` the alias is `deepseek-v4.1-flash-1017-abliterated`;
- the host reports the `id` `deepseek-v4.1-flash-abliterated`.

Before, only the alias entry existed, so the pair **did not match** and the session fell back to
the generic one (`defaultSubagent`). Now there are entries **by alias and by id** in the plugin, in
`opencode/abliterated-optimizer.json`, in `pi/abliterated-optimizer.json` and in this table.
If you add your own pairs, include both forms when they differ.

<a id="priority"></a>
### Priority

**exact rule for the model** (case-insensitive) → **`pairs`** → **`mark`**.

The rule can be written as `provider/model` or as the bare id: the plugin compares against both.
With an active rule, any `agent` that requests the model is rewritten to the destination (before,
only `executor`, `executor-*`, `general` and `explore` were touched; the rest was silently
ignored).

<a id="types"></a>
### Which conversations a rule applies to

The conversation model can be any model of the providers T3 Code has installed and enabled: the list is T3's
own, so a new provider shows up by itself. It is written as `provider/model`: `refuseless/…` for OpenCode's,
`claudeAgent/claude-opus-5-5`, `codex/…` (the T3 provider instance) for the others. Who applies the rule:

| Conversation in | Who applies it | |
| --- | --- | --- |
| **OpenCode** | the plugin | enforced |
| **Claude in T3** | the Claude Code hook | enforced: work tools are blocked and `delegate_task` must go to the destination or its Plan B |
| **Others in T3** (Codex, Antigravity…) | the `delegations` MCP, in its instructions | **not enforced**: the model may ignore it |

Subagents are never delegated again, and a confirmed plan decides its own destinations. Outside OpenCode,
`agent:` and `model:` destinations run in OpenCode with that model.

### The three rule types

The file stores the internal ids `agent`, `model` and `external`; the interface and the CLI show
them with a clearer name. `--type` accepts the id or the visible alias.

| id | Visible name | `destination` | What it does |
|---|---|---|---|
| `agent` | **Use a profile** | subagent name (`executor-qwen4`) | The work is delegated to that local subagent. The rule **always applies**. |
| `model` | **Change only the model** | normal `provider/model` (`refuseless/deepseek-v4.1-flash-fast`) | It does not change the agent: the `subagent` call carries `model: "provider/model"`. |
| `external` | **Go to another provider** | `provider/model` or `provider/` of another provider (`claudeAgent/claude-opus-5-5`) | The `subagent` call becomes a `delegate_task` of the `t3-code` MCP. |

Error messages and `validate` name the visible type with its id in parentheses
(`"Use a profile" (agent)`), so you never have to guess what was stored. With T3 Code in Spanish
the visible names are the Spanish ones.

**OpenCode:** all three work as they are.
**Pi:** `agent` works; `model` and `external` are resolved locally (see [Pi](#pi)).

> Legacy names (still accepted): `--type` aliases `perfil` = `agent`, `cambiar-modelo` = `model`,
> `proveedor` = `external`, and the old ids `agente`, `modelo`, `externo`; the English id is
> always the one stored.

<a id="respected-agents"></a>
### Exceptions: `respectedAgents`

If there are special agents you don't want overwritten, list them in `abliterated-optimizer.json`;
with an active rule they are respected as they are:

```json
{ "respectedAgents": ["reviewer", "general-fast"] }
```

If the requested agent already is the rule's destination, it isn't touched either (no-op). Pi
applies the same list.

> Legacy name (still accepted): `respetarAgentes`.

<a id="mcp"></a>
### MCP namespaces (`mcp__server__tool`)

In OpenCode 2.5.1 MCP tools don't arrive with their short name: they arrive as
`mcp__<server>__<tool>` (for example `mcp__t3-code-abc__delegate_task`). The plugin never
compares names for exact equality:

- **`allowed`** is compared by short name, so `mcp__x__read` counts as `read`.
- The tools the plugin registers itself (`propose_plan`, `mark_task`, `cancel_plan`…) are
  **always added** to `allowed`: even if `abliterated-optimizer.json` is old and doesn't list
  them, the orchestrator never loses the ability to propose, mark or cancel its plan. An old tool
  name in `allowed` counts as its new name.
- For `delegate_task` it looks in the catalog (`api.tool.list()`) and uses **the real name** (the
  namespaced one) when switching tools; otherwise the host would fail with
  *"Tool is not available for this request"*.
- A manual call to `delegate_task` (even if it arrives namespaced) is recognized and not blocked.
- The plan tools are recognized under both MCP server names and both tool names, e.g.
  `mcp__delegations__propose_plan` and `mcp__delegaciones__proponer_plan`.

> Legacy names (still accepted): setting `permitidas`; MCP server `delegaciones`; tools
> `proponer_plan`, `ver_plan`, `marcar_tarea`, `cancelar_plan`, `ver_destinos`.

<a id="claude"></a>
### External delegation (Claude via T3 Code)

```powershell
node delegations.mjs add --model refuseless/deepseek-v4.1-flash-1017-abliterated `
     --type external --destination claudeAgent/claude-opus-5-5 --context brief --fallback agent:executor-deepseek
```

- `destination` is split at the **first** slash: `providerInstanceId` + `model`
  (`claudeAgent/claude-opus-5-5` pins the real manifest slug; `claudeAgent/` uses the provider's
  default model).
- **Use the real manifest slug** (`claude-opus-5-5`, `claude-sonnet-5-5`,
  `claude-haiku-5-5`, `claude-fable-5-2`). The short legacy aliases (`opus`, `sonnet`, `haiku`,
  `fable`) are still accepted: the plugin resolves them to their slug with the `aliases` field of
  T3's manifest/cache, but they are no longer listed as catalog entries of their own. With
  `claudeAgent/` (empty model) the plugin **omits** the `model` field instead of sending it
  empty, because `model: ""` is **rejected**.
- `driverType` is ignored; the real MCP key is `driverKind` (optional).
- `context: "brief"` (the default) prefixes the brief with a short block of safeguards and trims
  it to ~4000 characters at a word boundary. `delegate_task` does not carry the parent's history,
  so the child only sees that text.
- `context: "full"` neither prefixes nor trims: the prompt is sent as it is.
- `fallback` is the Plan B: if `delegate_task` is not available in the request (the `t3-code` MCP
  isn't loaded), the `subagent` call stays as it is and the agent is rewritten to the fallback's;
  the block message mentions it too.
- If you call `delegate_task` by hand, your `task` is respected and only the `target` is forced.

**Transient `parent_not_active` error.** Sometimes `delegate_task` answers
`provider_not_...` / `parent_not_active` (*"The calling provider no longer owns an active thread
run"*). It is not a rule failure: **retrying the same call once works**. The plugin mentions this
in the delegated brief and in the block message, so the orchestrator doesn't give up at the first
attempt.

<a id="conversation-destination"></a>
### Choosing a destination when the chat starts

By default **the rules** decide (model rule → pair → mark → `executor`). If you turn on the
**`askDestination`** setting, on the **first turn** of each conversation the plugin asks which
destination to delegate to, and that choice **overrides the rules for that session only**.

```powershell
# 1) Generate the destinations catalog (once, and whenever you change providers in T3 Code)
node delegations.mjs destinations --refresh

# 2) Turn it on in Settings (interface) or by hand in abliterated-optimizer.json:
#    { "askDestination": true }
```

**The flow, in order:**

1. The main session (abliterated model) tries to use a working tool (`bash`, `edit`, MCP…). It
   is blocked, as always. **It also counts if the first action is delegating**
   (`subagent`/`task`/`delegate_task`): the call is stopped before it runs.
2. **On that first relevant action — and only the first one of the conversation —** the error
   message asks the model to use the `question` tool (or `ask_question`) with the question
   "Which destination should I delegate to in this conversation?" and these numbered options:

   ```
   0. Automatic (use the rules)                       -> id: auto
   1. executor-qwen4 · refuseless/qwen4-35b            -> id: agent:executor-qwen4
   2. claudeAgent · Claude Opus 5.5                    -> id: external:claudeAgent/claude-opus-5-5
   ```

   **Local** destinations are OpenCode subagents (they come from `agents/*.md`); **external**
   ones are T3 Code providers, labelled `Provider · Model`.
3. The model returns the **internal id as is** (`agent:…` / `external:…`) in `agent` (or just the
   agent name). If that destination is in the catalog, it is accepted as the **session
   override** and remembered for the rest of the conversation.
4. From then on **every delegation in that session is rewritten to that destination**, ignoring
   rules and pairs. Repeating the same destination is a no-op. Option `0` keeps the normal
   behaviour: the rules keep deciding.
5. The override is **not inherited** across conversations: each session asks once.

**The catalog (`destinations.json`)** lives in the OpenCode configuration folder:

```json
{ "version": 1, "updatedAt": "2026-12-13T22:29:48.328Z", "source": "t3",
  "local":    [ { "agent": "executor-qwen4", "model": "refuseless/qwen4-35b" } ],
  "external": [ { "providerInstanceId": "claudeAgent", "model": "claude-opus-5-5", "label": "Claude Opus 5.5" } ] }
```

- It is generated from **`~/.t3/userdata/settings.json`** (`providerInstances` with
  `enabled !== false`; `driver`/`displayName`), the providers T3 turns on by default, which are not
  in that file (`~/.t3/caches/<provider>.json` with `enabled` and `installed`), and **`~/.t3/userdata/model-manifest.json`**
  (`providers[driver].models[]` with `status: "current"`), plus the agents in `agents/`.
- The **`ABLITERATED_OPTIMIZER_T3_DIR`** variable changes that T3 folder (useful for testing or for
  another installation).
- **`claudeAgent` aliases**: the catalog **no longer** lists `opus`, `sonnet`, `haiku` or `fable`
  as entries of their own; the canonical id is the manifest slug (`claude-opus-5-5`, …). Legacy
  references still present in rules, `session-context.json` or `destinations.json` are resolved at
  runtime with the manifest's `aliases` field and, as a fallback, with
  `~/.t3/caches/claudeAgent.json`. That way `claudeAgent/opus` and `claudeAgent/fable` keep
  working, but they are always sent to T3 as `claude-opus-5-5` and `claude-fable-5-2`.
- Entries with **`"manual": true`** are yours: `--refresh` **always** keeps them and never deletes
  them. If `destinations.json` is corrupt, the refresh **does not overwrite it** (it exits with
  code 1).
- You can add entries by hand by editing the JSON (mark them `"manual": true` so they survive).

**Limits:**

- It only acts on the **first relevant action** of each conversation (working tool or
  delegation) and **only if `askDestination` is on**; when it is off, the behaviour is exactly
  the usual one.
- If `destinations.json` is missing or corrupt, the message **warns** about it and the rules keep
  applying (it never breaks the session). Regenerate it with
  `node delegations.mjs destinations --refresh`. On a **delegation** the call is not cut off: the
  warning is only recorded and the delegation carries on with the rules.
- An external destination **must be in the catalog** to be usable:
  `node delegations.mjs destinations --check external:claudeAgent/claude-opus-5-5` (exits 1 if it
  isn't) and `validate` warns about `external` rules that point outside the catalog.
- **Pi has no picker**: its API exposes no question tool equivalent to
  `question`/`ask_question` (see `TODO(api)` in `pi/extensions/abliterated-optimizer.ts`). In Pi
  only the rules decide.
- The picker override is **per process**: if you restart OpenCode in the middle of a
  conversation, it is lost. To make it survive restarts, set the destination from the
  **Conversations** tab (it is stored in `session-context.json`; see [Conversations, hot
  switching and task plans](#conversations)).

> Legacy names (still accepted): setting `preguntarDestino`; destination prefixes `agente:`,
> `modelo:`, `externo:`; catalog command `destinos`.

<a id="conversations"></a>
### Conversations, hot switching and task plans

The interface's **Conversations** tab reads your T3 Code threads (and OpenCode's cost/tokens)
and leaves two decisions per conversation: **which destination it delegates to** and **which task
plan** it follows. The destination is stored in `session-context.json`; the plan, in real `.md`
files. The plugin applies them **from the next delegation on**, without restarting OpenCode.

**It goes step by step**, one at a time, so it fits in T3's panel:

1. **Conversation**: project and list of chats (title, model, time, branches, active).
2. **What to do**: the **branch** (the main one or a subagent) and five actions: *Task plan*,
   *Add a task*, *Run the plan*, *Session destination* and *Cost and messages*. Each one shows its
   state (e.g. "3 tasks · Draft").
3. **The chosen action**. The step bar at the top lets you go back at any time.

A new task is written in a form with **Cancel** (or Escape), which leaves no trace. If there are
no other pending changes, "Add" saves it right away. **Run plan** saves whatever is unsaved first.
**Discard changes** goes back to the saved plan, and **Cancel plan** (something else: the whole
plan stops running) only shows up when there is a plan.

**The plan is `.md` files.** One task = one file you can edit by hand:

```
<config>/plans/<shortSessionId>/plan.json        manifest (order, status and path of each task)
<config>/plans/<shortSessionId>/t01-read-pdf.md  frontmatter + prompt (the body IS the prompt)
<config>/plans/<shortSessionId>/t02-write-up.md
```

```markdown
---
id: t1
title: Read the PDF
session: ses_xxx
destination: external:antigravity/gemini-4-carbon
fallback: agent:executor-deepseek
status: pending
order: 1
createdAt: 2026-12-13T23:40:00.000Z
---

Read the PDF and extract the tables. When you finish, write `tables.csv`.
```

The **body of the `.md` is the source of truth**: if you edit it by hand, the interface and the
plugin read the file, not a copy. `session-context.json` only keeps the index (path and status of
each task) so the hook doesn't walk the folder on every block.

**Plan states**: `draft` → `confirmed` → `running` → `finished` (or `cancelled`). **Task states**:
`pending`, `running`, `done`, `error`, `cancelled`.
While it is a **draft** the plugin **blocks the work and also `subagent`**: nothing runs until you
confirm it. **Editing any task of an already confirmed plan sends it back to draft** (and clears
`confirmedAt`): the plan doesn't run again until you confirm it once more. On confirmation, the
plugin starts the session by itself (it calls
`api.session.prompt({ sessionID, text, resume: true })`, with a 30 s backoff and without
repeating if a task is already `running`); in the web interface you will see "on confirmation it
starts by itself in a few seconds". If the start fails, the plan stores the error and the
interface shows it.

There is no switch to skip the confirmation: **every plan is born as a draft** and has to be
confirmed (from the web interface, with **Confirm**). That is the guarantee that a plan proposed
by the model doesn't run without you reviewing it.

**Plugin tools** so the orchestrator can also drive the plan:

| Tool | What it does |
|---|---|
| `propose_plan` | Creates `plans/<ses>/tNN-slug.md` and `plan.json` as a **draft**. The user confirms it in the web interface (or the native panel). |
| `mark_task` | Marks a task `pending`, `running`, `done` or `cancelled` (updates the `.md`, the manifest and the index). |
| `cancel_plan` | Cancels the conversation's plan (or the one of `sessionID`): it becomes `cancelled` and the watchdog ignores it. Useful to discard a draft without depending on the UI. |

**Destination priority.** With the plan confirmed or running, **the destination of the current
task** (the first pending one; if none is left, the one in progress) decides the delegation: the
agent you pick for each task in Conversations is applied, not just suggested. If that task is on
`auto`, the destination set on the conversation decides, and it ranks **above the rules, the
pairs and the `askDestination` picker**. If that one is `auto` too, everything works as usual.

**"Plan before executing" (`alwaysPlan`).** A switch in **Settings** (off by default). When it is
on, it applies to the conversations governed by the rules (abliterated orchestrator) and also to
**any session that doesn't resolve a destination** (another provider, a model without a rule or
pair): the switch belongs to the user and doesn't depend on the rules — before, it did not apply
to those sessions (bug fixed).

1. Without a plan, the orchestrator **can neither work nor delegate**: the block asks it for
   `propose_plan`. The plan tools, the allowed ones (`todowrite`, `question`…) and subagents always
   go through. **Reading is not working**: `read`, `glob`, `grep`, `list`, `webfetch`,
   `todowrite`/`todoread`/`todo` go through without a plan, so it can inspect the project before
   proposing one (same criterion as the Claude hook). With a **draft** plan they are blocked: what
   has to happen is confirming it.
2. The plan stays as a **draft** (already blocked as usual). In **Conversations → Plan** you pick
   the agent for each task and press **"Run plan"**.
3. When it runs, each delegation goes to its task's agent, in order.
4. With the plan **finished** or **cancelled**, new work asks for a new plan again.

When it is off, delegation follows the configuration directly (rules, pairs and the
conversation's destination) and **a draft plan doesn't block**: the orchestrator can work and
delegate normally while the plan waits for confirmation (the draft only holds it back with the
switch on). It can be changed at any time; it applies from the next call.

```jsonc
// abliterated-optimizer.json
{ "alwaysPlan": true }
```

**The plan in the block message.** If the session has tasks, the block adds:

> Plan defined by the user: 1) Read the PDF → Claude Opus 5.5; 2) Write the summary → automatic
> (the rules). Run each task with its destination, in order.

**Limits, stated plainly:**

- The change **applies from the next delegation** of that session; the one in progress is not
  rewritten halfway.
- The plan **is executed by the model**: the plugin puts it in the message and starts the
  session, but if the model skips a task, the plugin doesn't mark it as done.
- The data comes from `~/.t3/userdata/statev2.sqlite` and `~/.local/share/opencode/opencode.db`,
  **opened read-only and closed after each query**. **T3 has to be writing to its database** for
  you to see changes.
- The session ↔ thread correlation is done through `active_provider_thread_id`
  (`…native-thread:ses_…`); when the root thread doesn't have a native session yet
  (`pending:run:…`), the `ses_` is looked up in `orchestration_v2_projection_provider_threads`.
- **Measured cost:** reading the tree and the state of a conversation takes about **~25 ms end to
  end** (read-only SQLite, no persistent cache), so the tab refreshes without you noticing.
- Without `session-context.json` or `plans/`, the plugin behaves **exactly** as before. A corrupt
  file breaks nothing: you are warned and the rules keep deciding.
- If a node has no associated OpenCode session, you see its tree and its state, but there is no
  cost, tokens or destination to set.

**Inside T3 Code: each task is a T3 subagent (`planT3Threads`, on by default).**
If the conversation is a T3 thread, the watchdog doesn't create OpenCode child sessions: it
launches each task with `delegate_task` **as the thread itself**. That way:

- the task shows up in T3's **Subagents** panel, like any subagent;
- it can go to **any provider**: `external:claudeAgent/…`, Codex, Antigravity… directly, and
  `agent:X` / `model:…` as an OpenCode thread with the agent's model (T3 doesn't let you choose
  the OpenCode agent, so its model is used);
- a task on `auto` inherits the **conversation's fixed destination** (before, it ignored it and
  fell back to the rules) and, if that is `auto` too, the rules;
- T3 wakes the parent thread up with each subagent's result.
- Each `delegate_task` carries an explicit `interactionMode: "default"`: if the thread is in T3's
  Plan mode, the children would come out read-only and T3 would reject the work
  (`interaction_mode_escalation_denied`). Children always execute.

How it works inside (details and tests in `docs/t3-thread-research.md`):

- T3 gives each thread its own MCP server `t3-code-<sha256(thread)[:16]>` with its credential. The
  plugin reads it with `api.mcp.transform` (without modifying anything) and knows which one
  belongs to each session through its permission rule `allow t3-code-<hash>_*`.
- `delegate_task` requires the parent to have an active turn or pending subagents
  (`parent_not_active`). If needed, the watchdog opens a parent turn with a notice ("the plugin is
  launching the tasks… don't delegate") and launches the tasks inside that turn.
- Each task stores `childSession: "t3:<taskId>"` (with a temporary marker while it is being
  launched). The anti-duplicate block and the UI ("Running in T3 subagent …") work the same as
  with child sessions.
- The watchdog queries `task_status` every 45 s as a safety net: `completed` → `done`; `failed`,
  `cancelled` or `interrupted` → `error`, with the reason in `planError`. T3 tasks don't expire
  through the idle timeout: a long task is not an abandoned task.
- A destination that T3 rejects (`model_unavailable`, `capability_denied`…) leaves the task in
  `error` with the reason, so you can fix it in the plan; it is not relaunched in a loop.
- Outside T3 (standalone OpenCode, Pi), or with `planT3Threads: false`, the child sessions
  described below are used. If the session belongs to T3 but this plugin instance doesn't have its
  credential (another folder), it launches nothing: the instance that does have it will.

**In any T3 thread, not only OpenCode ones (Claude, Antigravity, Pi…).** The plan no longer
depends on OpenCode. Three pieces, all outside it:

1. **The `delegations` MCP** (`mcp/delegations-mcp.mjs`, stdio, no dependencies). It is registered
   in T3 as a user MCP server and T3 gives it to **every** agent. The installer does it by itself
   when it detects T3 (`~/.t3/userdata/settings.json`, or `$T3CODE_HOME`/`--t3-home`), with a
   `.bak-*` copy and without touching the other `mcpServers`; `--no-mcp-t3` skips it and
   `--uninstall` removes it. Tools: `propose_plan`, `get_plan`, `list_destinations`, `mark_task`
   and `cancel_plan`. It gets the owning thread from `T3CODE_THREAD_ID`, which T3 puts in the
   agents' environment and which their MCPs inherit (if it is missing, the tools ask for
   `thread`). Inside OpenCode it offers no tools: the plugin's are there. If the interface isn't
   running, it starts it (without a browser, detached from the MCP).
2. **T3 watchdog** (`lib/plan-t3.mjs`), inside the interface server. The plans of these threads
   are stored under the key `t3:<threadId>` (folder `plans/t3-<id>`); OpenCode ones keep their
   `ses_…` and are handled by the plugin, which ignores the `t3:` ones so nothing is launched
   twice. When the plan is confirmed (native panel, web interface or API):
   - it picks the batch (tasks that don't overlap run in parallel; serially with
     `parallelPlan:false`);
   - it sends the thread, with `t3 thread send`, the order to launch each task with
     `delegate_task`, with the exact title (`[plan t1] …`), `target` (the chosen destination) and
     text. The text starts with a marker `[plan-id <folder>/<task>/r<retry>]`. If the thread is
     waiting for an answer to a question or for an approval, the order waits: it doesn't sneak in
     as the answer;
   - it follows the subagents **in T3's database** (read-only, subagents table): the one carrying
     the marker, or the title `[plan tN]`, is the task's. `completed` → `done`;
     `failed`/`interrupted` → retry (up to `planMaxRetries`) or `error`; `cancelled` → `error`. It
     also recognizes the provider's native subagents (e.g. Claude's Agent tool) if they carry the
     marker. **It doesn't depend on the model marking anything.**
   - a task with no subagent after `planIdleMs` is sent again or goes to `error`.
3. **Claude Code hook** (`hooks/claude-plan-hook.mjs`, PreToolUse in `~/.claude/settings.json`,
   set up by the installer). With "Plan before executing" (`alwaysPlan`) on, in a T3 Claude thread
   it blocks the working tools (edit, shell, Agent, `delegate_task`…) until there is a confirmed
   plan, just like the plugin in OpenCode. Outside T3, with the setting off or in a subagent, it
   does nothing. It also applies the delegation rules of Claude models (see "Which conversations a rule
   applies to"). It is registered with `command` (Node) and `args` (the script), without a shell, so
   it does not need Git Bash on Windows. Antigravity and Pi have no hooks: there the plan works but is not enforced.

**How the plan is enforced in each provider** (the same thing, through different paths):

| Provider | Who enforces it | What happens without a confirmed plan |
| --- | --- | --- |
| **OpenCode** (thread or standalone session) | the **plugin** (`execute.before`) | the plugin blocks the work and delegates as usual; it can read to prepare the plan |
| **Claude in T3** (`claudeAgent`) | Claude Code's **PreToolUse hook** + T3's **Plan mode** | the hook denies the working tools with the plan notice; in T3's Plan mode the agent is already read-only and the notice asks it to switch the thread to normal mode to execute |
| **Antigravity / Pi** (and any other) | only the **`delegations` MCP** | the plan exists and the watchdog launches it, but it is **not enforced**: the model can work without a plan (there are no hooks) |

Details that matter:

- **Children never inherit Plan mode.** The watchdog's order asks for `delegate_task` with an
  explicit `interactionMode: "default"` on each task: if the parent thread is in Plan mode,
  without it the subagents would come out read-only and T3 would reject any escalation
  (`interaction_mode_escalation_denied`).
- **T3 threads in Plan mode without a plan**: the hook never fires (the agent doesn't even try to
  write), so the **watchdog** sends them a notice: propose the plan with `propose_plan` and **tell
  the user that the thread is in T3's Plan mode** and has to be switched to normal mode to
  execute. It is sent **once per thread and state** (recorded in `plans/avisos-plan.json`), only
  with `alwaysPlan` on and never while the thread is waiting for an answer. The mode cannot be
  changed through the API on a live thread: the user changes it.
- **Fail closed**: with `alwaysPlan` on, the watchdog sends no batch if the plan isn't
  `confirmed`/`running`, and if `abliterated-optimizer.json` can't be read **it launches nothing**
  (better a stalled plan than running without the filter you asked for).
- **The hook is loaded from `~/.claude/settings.json`**: T3 launches the real Claude Code CLI with
  `settingSources: [user, project, local]`. If you configure a **custom `CLAUDE_CONFIG_DIR`** in
  the provider (Settings → Claude → "CLAUDE_CONFIG_DIR path"), T3 stops loading the user
  settings and the hook **doesn't apply**: install it (or copy `hooks/claude-plan-hook.mjs` and
  its `PreToolUse` entry) in that directory.

Destinations: `external:prov/model` goes straight to that provider; `agent:X` and
`model:prov/model`, to OpenCode with that model; `auto` uses the conversation's fixed destination
and, if there is none either, the subagent inherits the thread's provider and model.

Limit: an external process cannot create a thread's subagents (`delegate_task` acts on behalf of
the thread that calls it). That is why, outside OpenCode, the order is carried out by the thread's
model; the watchdog only decides what and how, and checks in T3 that it was done. In OpenCode
threads the plugin does have the thread's credential and launches the tasks itself (above).

Tested with real T3: a Claude thread proposed the plan with the MCP and it was confirmed. The
watchdog sent the order, the model launched `[plan t1] …` on `claudeAgent/claude-haiku-5-5` and
the plan ended up `finished` without anyone marking it.

Also verified, piece by piece, the **plan hook in real T3**: the installed hook, run with the
`T3CODE_THREAD_ID` of a freshly created real thread (`t3 thread start`), answers with
`permissionDecision: "deny"` and the plan notice (exit 0), and T3 launches the Claude CLI with
`settingSources: [user, project, local]` and passes it `T3CODE_THREAD_ID` in the environment,
which is what the hook needs. **Still to be observed**: the denial inside a real Claude turn. To
check it:

```bash
t3 thread start . "Create hello.txt with the text hello" --provider claudeAgent --model claude-haiku-5-5 --json
t3 thread show <threadId> --json   # the "Plan before executing" notice must show up
```

**Parallel execution: child sessions and the anti-duplicate block.** With `parallelPlan` (on by
default) the watchdog doesn't start one task and wait: it launches **at once** every pending task
that doesn't overlap, **each in its own child session** (`api.session.create({ parentID, … })`).
Two tasks that mention the same path or file in their prompt are serialized.

Each task launched this way is linked to its child in `plan.json`, in `session-context.json` and in
its `.md` (`childSession: ses_…`, `viaChild: true`). With that:

- **It is visible**: the web interface (Conversations → Plan) and the native panel show "Running
  in child session <short id>" next to the task, and "Run by child session …" once it has
  finished.
- **It is not duplicated**: while there is a `running` task **with `childSession`**,
  `execute.before` **blocks** the parent orchestrator's `subagent`/`task`/`delegate_task` with an
  explicit message ("The plan is being run by child sessions in parallel; don't delegate by hand —
  wait for them to finish or check the panel"). It doesn't depend on the model remembering.
- **Only on the parallel path**: in serial mode the running task does **not** have a
  `childSession` (the orchestrator itself runs it when the watchdog asks), so the parent keeps
  delegating normally. The working tools (blocked or allowed by the rules) don't change because of
  this.
- **When it finishes**, the child marks its task (`mark_task` with the plan's `sessionID`): the
  task goes to `done` **keeping** which child did it (trace) and the block is lifted as soon as no
  child is still running. If the task goes back to the queue (retry after abandonment, reopening
  the plan), the previous child is forgotten: a stale `childSession` would block the parent over a
  duplicate that no longer exists.

Known limit: between a child finishing and the watchdog launching the next pending task (up to
5 s of its cycle) no child is running, so that instant isn't blocked. If the parent delegates right
then, the plugin marks that task `running` and the watchdog doesn't relaunch it while it stays in
progress (the recovery of abandoned tasks, 10 min, still applies as before).

> Legacy names (still accepted): settings `planificarSiempre`, `planParalelo`, `planHilosT3`,
> `planSinActividadMs`, `planMaxReintentos`; plan/task keys `titulo`, `sesion`, `destino`,
> `respaldo`, `estado`, `orden`, `creada`, `confirmadoEn`, `enCursoDesde`, `reintentos`,
> `sesionHija`, `viaHija`; plan states `borrador`, `confirmado`, `ejecutando`, `terminado`,
> `cancelado`; task states `pendiente`, `en_curso`, `hecha`, `error`, `cancelada`; tool argument
> `sesionID`; MCP argument `hilo`.

<a id="refusal"></a>
### Fallback after a refusal

Sometimes a subagent doesn't do the task: it answers "I can't…" because of its guardrails. The
plugin detects it in `execute.after` (ES/EN heuristic with a guard: only a **short** text with a
refusal phrase counts as a refusal; a **long** text — an explanation or a report, whether or not it
shows signs of work — is left alone) and **replaces the result** with an order to retry the
**same** task with the Plan B.

- **Plan B of a rule or task**: `fallback`, in the form `agent:NAME`, `model:provider/model` or
  `external:provider/model`.
- **Without an explicit Plan B**: the destination's **abliterated twin** is used if it exists in
  the catalog (e.g. `deepseek-v4.1-flash-1017` → `deepseek-v4.1-flash-abliterated`).
- **`refusalFallback`** in Settings: `auto` (retries), `ask` (asks for confirmation with
  `question`) or `off` (leaves the result alone).
- **At most 2 retries** per task (signature = hash of the prompt + agent). On the third it asks the
  user to step in instead of retrying in a loop.
- The retry **is not blocked**: `before` recognizes that this call is already going to the Plan B
  and lets it through as is (if it rewrote it, it would go back to the model that refused).
- `refusalPatterns` lets you add your own phrases (a list of texts or regexes).

Known limit: with `external` the call is turned into `delegate_task` and the result arrives
asynchronously from the child thread, so there is no refusal detection there.

> Legacy names (still accepted): `respaldo` (Plan B), `respaldoRechazo` (with the value
> `preguntar` = `ask`), `patronesRechazo`.

<a id="pi"></a>
### What Pi supports and what it doesn't

The Pi extension reads `abliterated-optimizer.json` and also `delegations.json` (in
`~/.pi/agent/`, next to the settings) with **the same format and the same priority** as the
OpenCode plugin: exact rule for the model → `pairs` → `mark`. If the file doesn't exist or is
corrupt, it behaves as always (`pairs` + `mark`). It also honours `respectedAgents`.
Both files are re-read on the fly (mtime).

| Aspect | Pi |
|---|---|
| `agent` rules | Yes: `agent`, `tasks[].agent` and `chain[].agent` are rewritten. |
| `model` rules | **No per-call `model`**: it delegates to the `fallback` or to a subagent whose `.md` has that `model:` in its frontmatter. |
| `external` rules | **There is no `delegate_task`**: the `fallback` or a subagent with that model is used; another provider is never called. |
| No applicable destination | The call is left as it is and the block message explains how to create the subagent. |
| Subagents | Never blocked: the child is launched in another `pi` process with `PI_ABLITERATED_OPTIMIZER_SUBAGENT=1` and the extension disables itself there. |
| Default `allowed` | `subagent`, `task`, `todowrite`, `todoread`, `todo`, `question`, `ask_question`. |
| `askDestination` / `alwaysPlan` / `refusalFallback` | **Don't apply**: Pi has no question tool nor the plan tools (`propose_plan`), and doesn't retry the task on its own. Pi's file carries `refusalFallback` only so the format is the same as OpenCode's. |
| Debugging | `PI_ABLITERATED_OPTIMIZER_DEBUG=<path>` (zero cost when unset). |

Reason: the schema of Pi's `subagent` tool is
`{ agent, task, tasks, chain, agentScope, confirmProjectAgents, cwd }` and **doesn't accept
`model`**. The child's model comes from `agent.model` in its `.md` or from the parent's model.

<a id="debugging"></a>
### Debugging

```powershell
$env:OPENCODE_ABLITERATED_OPTIMIZER_DEBUG = "$env:TEMP\delegations.log"     # OpenCode; no cost without the variable
$env:PI_ABLITERATED_OPTIMIZER_DEBUG       = "$env:TEMP\delegations-pi.log"  # Pi
```

The decisions are logged: loaded settings, session model, applied rule, rewrites, blocks and
catalog errors.

---

<a id="cli"></a>
## CLI: full reference

Everything below comes from each script's real `--help` (verified in this version).

<a id="cli-delegations"></a>
### `delegations.mjs` — delegation rules

```bash
node delegations.mjs <command> [options]
```

| Command | Alias | What it does | Own options |
|---|---|---|---|
| `list` | `ls` | Table of rules (id, status, model, type, destination, extra, note) | `--json` |
| `add` | — | Adds a rule | `--model` `--type` `--destination` `[--context]` `[--fallback]` `[--note]` `[--id]` `[--force]` |
| `remove` | `rm`, `del` | Removes a rule | `--id` or `--model` |
| `enable` | — | Enables a rule | `--id` or `--model` |
| `disable` | — | Disables it without deleting it | `--id` or `--model` |
| `validate` | `check` | File integrity + warnings | `--json` |
| `destinations` | — | Catalog for the per-conversation picker (local + external) | `[--refresh]` `[--check ID]` `[--json]` |
| `export` | — | Copies the rules to another file | `<path.json>` |
| `import` | — | Merges rules without duplicating | `<path.json>` |

| Global option | Effect |
|---|---|
| `--dir DIR` | OpenCode configuration folder (default `~/.config/opencode`). |
| `--json` | JSON output for scripts (every command). |
| `--dry-run` | Writes nothing; announces `[dry-run] would create backup` without a path. |
| `-h`, `--help` | Help, exit 0. |

Notes:

- Both `--key value` and `--key=value` are accepted.
- `--type` accepts the id (`agent`, `model`, `external`) or one of its aliases; the English id is
  always the one stored.
- `--force` only makes sense with `add` (allows exact `model` + `type` duplicates).
- **`--fallback` is the Plan B** (`agent:NAME`, `model:prov/model` or `external:prov/model`). If
  it is omitted, the destination's abliterated twin is used when it exists. `--context`
  (`brief`/`full`) only applies to `external`.
- **Without `--dir`** the CLI uses the default configuration **even if you are in another
  folder**. Since this version it warns on `stderr` about the real path it is going to read/write
  and suggests `--dir .`. It doesn't change `stdout` or the exit codes.
- **Atomic** writes (temp file + rename) and a `.bak-<timestamp>` copy before overwriting.
- If the JSON is corrupt **it is not overwritten**: it warns and exits with code 1.

> Legacy names (still accepted): command `destinos`; options `--modelo`, `--tipo`, `--destino`,
> `--contexto`, `--respaldo`, `--nota`, `--forzar`, `--refrescar`, `--comprobar`; types and type
> aliases `agente`, `modelo`, `externo`, `perfil`, `cambiar-modelo`, `proveedor`.

**Exit codes**

| Code | Meaning |
|---|---|
| `0` | OK (also `validate` with warnings, or a repeated `disable`). |
| `1` | Data or file error (missing rule, duplicate, corrupt JSON, `import` with nothing to merge and with conflicts). |
| `2` | Usage error (unknown command/option, missing value, `export`/`import` without a path). |

Examples:

```powershell
node delegations.mjs list
node delegations.mjs add --model refuseless/qwen4-35b-abliterated `
     --type agent --destination executor-qwen4
node delegations.mjs add --model refuseless/glm-5.3-abliterated `
     --type model --destination refuseless/deepseek-v4.1-flash-fast --note "GLM abliterated"
node delegations.mjs disable --model refuseless/glm-5.3-abliterated   # also --id
node delegations.mjs enable  --id r-4d5e6f
node delegations.mjs remove  --model refuseless/qwen4-35b-abliterated
node delegations.mjs validate
node delegations.mjs destinations                       # current catalog
node delegations.mjs destinations --refresh             # regenerates it from ~/.t3 and agents/
node delegations.mjs destinations --check external:claudeAgent/claude-opus-5-5
node delegations.mjs export "$env:TEMP\rules.json"
node delegations.mjs import "$env:TEMP\rules.json"     # merges without duplicating
node delegations.mjs list --json
node delegations.mjs update                             # installs the latest release
node delegations.mjs add ... --dry-run                 # writes nothing
```

On Windows there is also `delegations.cmd` (same usage: `delegations.cmd list`).

<a id="cli-install"></a>
### `install.mjs` — installer

| Option | Effect |
|---|---|
| `--opencode` / `--pi` / `--all` | Forces the target (by default it autodetects; if there is none, OpenCode only). |
| `--refresh` | Only updates the models from the API and exits (0/1). |
| `--offline` | Doesn't query the API: uses the shipped fallback list (install without a network). |
| `--enable` / `--disable` | Turns delegation on or off on the fly. |
| `--status` | Status, pairs, rules, refresh, scheduled task and **installed version** (v3 or previous/unknown). |
| `--uninstall` | Removes the plugin/extension, settings, subagents, CLI/UI, refresh, the T3 MCP and the version fingerprint. |
| `--auto` | (Re)schedules the automatic refresh and exits. |
| `--no-auto` | Installs without scheduling the refresh. |
| `--api-key KEY` | Verifies and stores the key (`auth.json` / `models.json` / environment) and carries on installing. |
| `--set-key KEY` | Only verifies and stores the key, without installing anything else. `-` reads it from stdin. |
| `--no-env` | Doesn't persist `REFUSELESS_API_KEY` in the user environment. |
| `--base-url URL` | Alternative endpoint (default `https://api.refuseless.com/v1`). |
| `--dry-run` | Simulates without writing or scheduling anything (also lists the old folders). |
| `--clean-packages` | Deletes the sibling `delegar-abliterated-v1`/`-v2` folders of v3 and exits (never v3). Legacy alias: `--limpiar-paquetes`. |
| `--no-t3` | Doesn't prepare the T3 Code integration (frontend, Claude hook or MCP). |
| `--no-mcp-t3` | Doesn't register the `delegations` MCP server in T3 Code. |
| `--no-t3-panel` | Prepares `t3-frontend` but doesn't switch T3 Code to it (activate it by hand). |
| `--no-hook-claude` | Doesn't add the PreToolUse hook to `~/.claude/settings.json` ("Plan before executing" in T3 Claude threads). It is added with a `.bak-*` copy, keeps your other hooks, and `--uninstall` removes it. |
| `--t3-home DIR` | T3 Code data folder (default `$T3CODE_HOME` or `~/.t3`); lets you test the MCP registration without touching the real T3. |
| `--opencode-dir DIR` | Custom OpenCode config. **Implies OpenCode only.** |
| `--pi-dir DIR` | Custom Pi agent folder. **Implies Pi only.** |
| `-h`, `--help` | Help, exit 0. |

With `--opencode-dir`/`--pi-dir` or `--dry-run`, the installer does **not** touch anything global:
it doesn't delete `~/.refuseless-models`, doesn't touch the scheduled task, doesn't modify
`~/.claude` or `~/.t3` (unless you redirect T3 with `--t3-home`/`T3CODE_HOME`) and, when
installing, doesn't create them either. To force the automatic refresh, run
`node install.mjs --auto` explicitly.

At the end, the **verification** checks the copied files, the syntax of the modules
(`node --check`) and that `capabilities.json` contains `refuseless/*` models; if something is
missing, it exits with code 1.

<a id="cli-package"></a>
### `package.mjs` — portable package for any PC

| Option | Effect |
|---|---|
| (none) | Generates `dist/t3-orchestrator-optimizer-<version>/` and its `.zip`. |
| `--no-zip` | Only the folder (no `.zip`). |
| `--out DIR` | Another output folder (default `dist/`). |
| `--force` | Rebuilds the target if it already exists. |
| `-h`, `--help` | Help. |

It includes exactly what `install.mjs` needs (including `install.cmd`/`install.sh`,
`package.json` and `LICENSE`) and excludes tests, `docs/`, `dist/`, `.git`, `node_modules`,
`.bak-*` copies and user data. The ZIP is written with Node (`zlib`) and **verified by reading it
back** (CRC and bytes of each entry). It carries no paths from this machine: the packager warns if
it finds any.

> Legacy names (still accepted): `--sin-zip`, `--salida`, `--forzar`.

<a id="cli-refresh"></a>
### `refresh-models.mjs` — model refresh

| Option | Effect |
|---|---|
| `--opencode` / `--pi` / `--all` | Targets. |
| `--api-key KEY` / `--base-url URL` | Credential/endpoint. |
| `--opencode-dir DIR` / `--pi-dir DIR` | Custom paths. |
| `--dry-run` | Simulates without writing. |
| `--json` | JSON output (`ok`, `keySource`, `models`, `results`, paths). |
| `--quiet` | No informational messages (for cron). |
| `-h`, `--help` | Help. |

It exits with `0` if the refresh went fine and `1` otherwise (no credential, no network, non-OK
HTTP).

<a id="cli-build"></a>
### `build-exe.mjs` — building the executable

| Option | Effect |
|---|---|
| `--bun` | Forces bun (fails if it isn't on the PATH). |
| `--sea` | Forces Node SEA. |
| `--no-embed` | Doesn't regenerate `ui/public.generated.mjs`. |
| `--clean` | Deletes `dist/` before building. |
| `-h`, `--help` | Help. |

<a id="cli-coordination"></a>
### `coordination.mjs` — per-path locks between agents

```bash
node coordination.mjs claim   <path...> [--agent NAME] [--ttl SEC] [--wait SEC] [--force] [--no-pid] [--note TEXT]
node coordination.mjs release [<path...>] [--agent NAME] [--all]
node coordination.mjs status  [--json]
node coordination.mjs run     <path...> -- <command...>
node coordination.mjs clean
```

| Command | What it does |
|---|---|
| `claim` | Takes the lock on one or more paths. If they are already taken, it exits with `3` (or retries with `--wait`). |
| `release` | Releases your paths (or all of them with `--all`). |
| `status` | Table of live/zombie claims (agent, paths, age, TTL, reason). `--json` for scripts. |
| `run` | Claims, runs the command and releases no matter what (success, error or Ctrl+C). |
| `clean` | Sweeps expired claims or claims from dead processes. |

| Option | Effect |
|---|---|
| `--agent NAME` | Who claims (default `$ABLITERATED_OPTIMIZER_AGENT` or `user@host`). |
| `--ttl SEC` | Lifetime of the claim without a heartbeat (default `900`). |
| `--wait SEC` | Retries for up to N seconds before giving up (`exit 3`). |
| `--force` | Breaks a live lock; the new owner's note records it. |
| `--no-pid` | Doesn't store the PID: the claim only expires through the TTL (ephemeral owner). |
| `--note TEXT` | Short description of what you are going to do. |
| `--all` | Releases all of the agent's claims. |
| `--json` | JSON output (`status`). |

**Zombie criterion.** A claim is alive if its TTL hasn't expired and its PID still exists. It is a
zombie if (a) **the TTL expired**, on any host, or (b) it is on the **same host**, its **PID no
longer exists** and its **age exceeds half the TTL** (`ttl/2`, so a claim just created from an
ephemeral shell isn't invalidated). Zombies don't block: whoever comes next sweeps them.
Claiming twice with the same `--agent` refreshes the TTL and returns the same id.

Exit codes: `0` ok · `1` error · `3` busy · `4` `run` couldn't claim. The full details (paths,
overlaps, storage, environment variables) are in [`COORDINATION.md`](COORDINATION.md).

> Legacy names (still accepted): commands `reclamar`, `liberar`, `estado`, `ejecutar`, `limpiar`;
> flags `--agente`, `--espera`, `--forzar`, `--nota`, `--sin-pid`, `--todo`.

---

<a id="ui"></a>
## Visual interface

So you don't have to edit JSON or remember commands. It is a local web page: a server on
`127.0.0.1` that serves a page with the rules, the settings and the catalog. Its text follows
T3 Code's language (see [Interface language](#interface-language)); the labels below are the
English ones.

### Starting it with Node

```powershell
node delegations-ui.mjs                     # opens the browser by itself
node delegations-ui.mjs --no-open           # without opening the browser
node delegations-ui.mjs --port 7900         # requires a specific port
node delegations-ui.mjs --no-token          # no token (only for trusted environments)
node delegations-ui.mjs --reset-token       # regenerates token and port
node delegations-ui.mjs --dir "$env:TEMP\oc-test"   # another configuration folder
node delegations-ui.mjs --idle-timeout 30   # shuts down after 30 min without use
```

| Option | Effect |
|---|---|
| `--dir DIR` | Configuration folder (default `~/.config/opencode`). |
| `--port N` | **Exact** port (default: the persisted one; `7801` the first time). If the persisted port is taken by another process, the next free one is used and persisted. |
| `--no-open` | Doesn't open the browser. |
| `--no-token` | Doesn't ask for a token (the Host/Origin/Content-Type checks and loopback stay). |
| `--reset-token` | Regenerates token and port (deletes the persisted state). |
| `--idle-timeout MIN` | Shuts down after N minutes without use (0 = never). |
| `--watch-parent` | Shuts the interface down if the owning OpenCode server (`delegations-ui-parent.json`) dies: the UI goes down together with T3 Code. The plugin uses it when it auto-starts the UI. Legacy alias: `--vigilar-padre`. |
| `-h`, `--help` | Help. |

On startup it prints the full URL, the folder path and the path of the state file:

```
Delegations visual interface
  -------------------------------
  URL:     http://127.0.0.1:7801/?t=<32-character-token>
  Folder:  C:\Users\your-user\.config\opencode
  Token:   <32-character-token>
  State:   C:\Users\your-user\.config\opencode\delegations-ui.json

  Ctrl+C to close.
```

**The URL never changes.** Port and token are generated the first time and stored in
`delegations-ui.json` (atomic write, user state). Bookmark the URL in your browser and it will keep
working on every start. If the file is corrupt, it is regenerated without breaking (the URL will
change); `--reset-token` forces a new URL. If you launch the UI twice at the same time, the second
one detects that the first is already running (same port and token), prints its URL and exits
without opening a second server.

### Lifecycle with T3 Code: automatic start and shutdown

The interface **starts and stops by itself together with T3 Code** (as long as the `stopWithT3`
setting is on, which is the default):

- **Start**: the OpenCode plugin (which T3 loads into its `opencode serve`) runs, in its
  `setup()` and at most every 5 minutes on each tool call, a cheap **health check** against the
  persisted port (`GET /api/state` with the token from `delegations-ui.json`).
- If it doesn't answer, it launches `delegations-ui.mjs --no-open --watch-parent` in the
  background (detached, no window). **It doesn't open the browser**: the URL is stable and you have
  it bookmarked; that way there is no pop-up on every T3 start.
- It is **idempotent**: if the UI is already running, the health check passes and nothing is
  launched. Several OpenCode processes at once don't duplicate it either (the second attempt hits
  `EADDRINUSE`, it is checked by token and it simply exits).
- **Shutdown**: the plugin records its pid in `delegations-ui-parent.json` (in `setup()` and on
  each round of its 60 s watchdog). The launcher, with `--watch-parent`, checks every 5 s whether
  that pid is still alive; if the OpenCode server dies (closing T3 Code, a crash or an OS kill),
  the interface shuts itself down after a 10 s grace period — in case T3 is restarting: the new
  server refreshes the file before the grace period expires and the UI survives.
- **Complement (best effort)**: the plugin's `setup()` returns a cleanup function that asks for
  shutdown through `POST /api/shutdown` (with the token). OpenCode v2 runs it when unloading the
  plugin on a **graceful** close (`opencode service stop`, reload); with forced kills — as T3 Code
  does on Windows — it doesn't run, and that is where the reverse watchdog above steps in.
- No failure in any of this breaks the session: with no launcher, no Node or an impossible spawn,
  the plugin logs it (if you define `OPENCODE_ABLITERATED_OPTIMIZER_DEBUG`) and carries on.
- A launcher started **by hand** without `--watch-parent` never shuts down with T3: the UI
  survives until you close it (or its `--idle-timeout`).

Settings in `abliterated-optimizer.json` (kept when saving from the UI):

| Key | Default | Effect |
|---|---|---|
| `autoUi` | `true` | `false` disables auto-start from the plugin. |
| `openUi` | `false` | `true` makes auto-start also open the browser. |
| `stopWithT3` | `true` | `false` disables the joint shutdown: the UI outlives the OpenCode server. |
| `autoRebuildPanel` | `true` | Native panel: rebuild it by itself when T3 is updated. `false`: ask first. |
| `checkUpdates` | `true` | Look for new releases of this package and ask whether to install them. |
| `cleanupAfter` | `"never"` | Automatic cleanup of what is completed: `"30d"` (days), `"12h"` (hours) or `"never"`. |

**What `cleanupAfter` deletes** (also in Settings → "Delete what is completed"), once it has gone
that long without activity:

- OpenCode subtasks (child sessions) whose last run ended well. The plugin deletes them through
  OpenCode's own API, at most once an hour, while OpenCode is running.
- Plans that finished or were cancelled: their folder in `plans/` and their entry in
  `session-context.json`. The interface server does it, so it also works without OpenCode.

It never deletes main conversations, forks, T3 threads, or anything that failed, was interrupted
or is still running; a subtask with a descendant that must stay is kept too. **There is no undo.**
An invalid value counts as `"never"`.

Requirement: `install.mjs` must have copied the launcher (`delegations-ui.mjs` + `ui/` + `lib/`)
into the configuration folder; if it is missing, auto-start is silently skipped.

> Legacy names (still accepted): settings `abrirUi`, `apagarConT3`; routes `/api/estado`,
> `/api/apagar`.

### Inside T3 Code: "Delegations" in the right panel

T3 Code doesn't support extensions with their own interface, but it can load **its own interface
from a folder** (the official "Custom frontend" feature). The installer takes advantage of that:
`t3/frontend-t3.mjs` copies the interface that ships with T3 (`resources/server.asar`, read
without touching anything in the installation) to `<config>/t3-frontend` and adds
`t3/delegations-t3.js` to it.

**Turning it on is automatic.** T3 saves its choice in `~/.t3/userdata/desktop-settings.json`
(`customFrontend.directory`), but it reads that file only when it starts and, while it runs,
rewrites the whole file from memory. So the setting is written **only while T3 Code is closed**:

- The installer writes it right away if T3 is closed. If T3 is open, it leaves a small detached
  process (`frontend-t3.mjs --auto-activate --wait`) that checks every 3 s whether T3 is still
  running and writes it once T3 closes. The next time T3 starts, the panel is there. On Windows
  that process is started through WMI (`Win32_Process.Create`): T3 kills every process started
  inside it when it closes, even detached ones, and the plugin and Claude's terminal run inside T3.
- Before waiting, that process asks **once** with a Yes/No system dialog (Windows and macOS)
  whether to restart T3 now. *Yes* closes T3 the normal way (as if its window were closed, never
  forced), writes the setting and opens T3 again. *No* is remembered (`declinedAt`) and the setting
  is written when the user closes T3. `DELEGATIONS_NO_ASK=1` skips the question.
- The plugin does the same when the OpenCode service starts, so it also works if T3 was
  installed later. Only one waiting process runs at a time (`.t3-frontend-auto.lock`), and it
  stops if the package is uninstalled.
- It saves the folder's real path, which T3 checks, and keeps T3's other settings. Before the
  first change it backs up the file as `desktop-settings.json.delegations-bak`.

Rules: it never replaces a custom frontend that is not ours, or a development server, and it
switches T3 on its own **only once** (`<config>/t3-frontend-auto.json`). If you go back with View
→ **Restore Bundled Frontend**, that choice is respected. If T3 still points at the old
`t3-frontend-nativo` folder, the folder is renamed to `t3-frontend-native` and T3 follows it.
After `t3/native/build.mjs`, T3 is switched from the injected panel to the native one.

Turning it off: `"frontendT3": false` in `abliterated-optimizer.json`, or install with
`--no-t3-panel`. By hand: `node ~/.config/opencode/t3/frontend-t3.mjs --activate` switches it on,
even after a restore, and `--deactivate` (with T3 closed) goes back to T3's interface. The
uninstaller does that by itself when T3 is closed. The manual way still works: **View → Use Custom
Frontend…** (or the "Custom frontend" action of the command palette) and choose
`~/.config/opencode/t3-frontend`. **Undoing it:** View → **Restore Bundled Frontend**. T3's error
screen also offers to go back to the original interface.

What shows up:

- **"Delegations" in the surface launcher** of the right panel ("Open a surface"; “Delegaciones”
  when T3 is in Spanish), with its key (`G`, or the first free one), next to Browser, Files, Side
  chat…
- When you pick it, the full interface (rules, settings, models, conversations, destinations)
  fills that panel with **the colours of T3's theme**, and follows them if you change it. Header
  with reload, open in the browser and close.
- **Ctrl+Alt+D** opens or closes it from anywhere, as a side panel on the right.

How it is kept up to date: the plugin syncs the folder again when the OpenCode service starts
and, in the checks every 5 min, when it detects that T3's `server.asar` changed (because T3 was
updated). If nothing changed, it writes nothing. When something did, it writes `index.html` last
and T3 reloads the window by itself. It is disabled with `"frontendT3": false` in
`abliterated-optimizer.json`, and the installer skips it with `--no-t3`. By hand:
`node ~/.config/opencode/t3/frontend-t3.mjs [--force|--status]` (legacy aliases: `--forzar`,
`--estado`, and `--destino` for `--destination`).

Security: the UI only allows itself to be embedded by T3's desktop app
(`frame-ancestors t3code: t3code-dev:`), so no website can put it in an iframe. The script only
acts with `window.desktopBridge`, that is, in the desktop app and not from other devices. The
theme is exchanged through `postMessage` (message type `delegations:theme`), checking the origin
in both directions.

#### Native variant: a real T3 tab (`t3/native/`)

Instead of being overlaid, "Delegations" can be one more surface of the right panel: its own tab
that closes, reorders and is remembered like the others, with the `G` key in the launcher and an
entry in the "+" menu. That requires building T3's interface with our changes. The repo only holds
those changes: `surface.patch` (on T3 files, including the en/es translations) and
`DelegationsPanel.tsx`.

```
node t3/native/build.mjs
```

It reads the version of the installed T3 and downloads that code, only what `apps/web` needs, into
`%LOCALAPPDATA%\delegations-t3\t3code`, outside the repo. The cache is left with push disabled.
Without git (or with `--no-git`) `source.mjs` downloads the tag's `.tar.gz` instead, into
`t3code-archive` next to it, and applies the patch without a 3-way merge: moved code is found, but
changed code is a conflict. Then it installs dependencies (the pnpm T3 asks for, through `corepack`
or, if it is missing, `npx`), builds like
the official release (no telemetry) and leaves the result in
`~/.config/opencode/t3-frontend-native`, and T3 switches to that folder by itself (when it is
closed). To
change the surface, edit it in the cache and dump the changes with `--save-patch`.

**When T3 is updated.** The build stays on the T3 version it was made for. `build.mjs` leaves a
fingerprint in the folder (`.delegations-native.json`: T3 version and hash of the patch and the
panel) and `lib/t3-native.mjs` compares it with the installed T3. When they differ:

- **Automatic rebuild.** When a thread opens, the `delegations` MCP checks in the background; if T3
  changed version and is using the panel, the rebuild starts without asking, once per version (one
  that fails is not repeated by itself). With `"autoRebuildPanel": false` in
  `abliterated-optimizer.json`, or if T3 is back on its own interface, a "Rebuild the panel now?"
  dialog asks first (Windows and macOS), also once per version.
  `ABLITERATED_OPTIMIZER_NO_T3_NOTICE=1` disables both.
- **Web interface.** The notice shows up at the top with "Rebuild the panel…" (asks for
  confirmation), follows the build with its log and shows the result. API: `GET /api/t3-native` and
  `POST /api/t3-native/rebuild` with `{"confirm": true}`.
- **T3 panel.** If the version of T3's server isn't the one of the built panel, it says so at the
  top ("View" button). The **"T3 panel"** tab shows the running T3 version and the panel's,
  whether a rebuild is needed, and "Rebuild the panel…" with inline confirmation, progress, log and
  result. Since the panel can't call the web interface, it leaves the request in
  `t3-native-request.json` (`{"status":"pending","confirmed":true,"requested":<ISO>}`) and the web
  interface, which polls that file every 2 s, handles it and marks it (launched, error, or expired
  if it is more than 10 minutes old). The web interface also publishes `t3-native-state.json`
  (state, and whether there are package improvements not yet installed) for the panel to read.
  The web interface has to be running: it starts by itself when a thread opens with the
  `delegations` MCP.
- **CLI.** `node t3/native/build.mjs --check [--json]` (exits 3 if a rebuild is advisable);
  `--launch` starts the rebuild in the background with the progress window.
- **Progress window (Windows).** However the rebuild was requested, a native window
  (`t3/native/progress-window.ps1`) shows the five steps with their times, the live log and the
  result or the error, with Retry, Open log and Copy log. It runs outside T3's process job, so it
  stays open if T3 closes; if that interrupts the build, it says so. It replaces the final dialog.
  `ABLITERATED_OPTIMIZER_NO_WINDOW=1` disables it.
- **Settings backup.** Before building, rules, settings, destinations, conversation context and the
  web interface's port and token are copied to `<config>/backups/t3-rebuild-<date>/` (the last 10
  are kept; if the copy fails, nothing is built). When it finishes, files that are missing or
  unreadable are restored; readable ones are left as they are, since you may have changed them
  meanwhile. Rules that a panel from before 3.1 saved in `delegaciones.json` later than the current
  `delegations.json` are imported, and settings or destinations that only exist with their old name
  are copied to the current one. T3's own settings are not touched by the rebuild.
- **After Restore Bundled Frontend.** If the panel had been activated, T3 is on its own interface
  and the build is for another T3 version, the rebuild is offered too (an old panel may not load in
  a new T3). With the panel up to date, or with another custom frontend, nothing is offered.

The rebuild adapts by itself to whatever can be adapted: if the patch doesn't apply cleanly, a
3-way merge is tried; if only the translations clash (both sides add keys), they are merged
automatically and the patch is saved already adapted. If T3 changed something the panel uses (a
function that no longer exists, files it hooks into), the rebuild stops **without touching the
installed panel** and says what needs adapting. Meanwhile, if T3 failed with the old panel:
Ctrl+K → "Custom frontend" → "Restore bundled frontend".

The panel's **"Web interface"** tab shows whether the interface responds, the port, the token and
the **full URL** with the token (copy / open in the browser), and lets you **change the port**
(1024–65535) and regenerate the token. Both only rewrite `delegations-ui.json`: the running web
interface watches that file and, if the port or the token change, restarts itself with them (if
the new port is taken, it uses the next free one and records it). That watching is turned on by
`delegations-ui.mjs` and `ui/server.mjs` when started from the command line; whoever uses
`start()` as a library asks for it with `watchFiles`.

The panel asks `GET /t3/session` for the port and token. Only T3 can read the response (CORS for
`t3code://app`). It is accepted without `Origin`, because T3 strips it from its http requests; any
website, which always sends it, gets 403 without a token.

> Legacy names (still accepted): `build.mjs` flags `--avisar` (`--notify`), `--ayuda` (`--help`),
> `--comprobar` (`--check`), `--destino` (`--destination`), `--guardar-parche` (`--save-patch`),
> `--mapas` (`--sourcemaps`), `--trabajo` (`--job`); request keys `estado`, `confirmado`, `pedido`
> and body `{"confirmar": true}`; route `/t3/sesion`; message `delegaciones:tema`.

### Managing from the T3 Code chat (plugin tools)

Besides auto-start, the plugin registers **management tools** the orchestrator can call from the
T3 Code chat itself, without leaving the thread or depending on an external web window (same
mechanism as `propose_plan`/`mark_task`: `api.tool.transform`):

| Tool | What it does | Modifies? |
|---|---|---|
| `open_ui` | Health check of the UI; if it isn't running, it starts it (even if `autoUi` is `false`: it is an explicit request) and returns the **URL with the token**. Its description tells the model to call `preview_open` right after with that URL to show it **inside T3 Code's Browser panel**. | No (launches the UI) |
| `list_rules` | Lists `delegations.json` with id, model, destination, type and enabled/disabled. | No |
| `list_capabilities` | Lists the model capability map (`capabilities.json`). | No |
| `list_destinations` | Lists the catalog (`destinations.json`) with the picker's internal ids (`auto`, `agent:<name>`, `external:<prov/model>`). | No |
| `get_plan` | Shows the session's plan (status, tasks, destination of each one). | No |
| `set_rule_enabled` | Enables/disables a rule by id (omit `enabled` to toggle). `.bak-*` copy and hot reload. | Yes |
| `set_destination` | Sets the conversation's destination (`session-context.json`); `auto` hands control back to the rules. Validates the format like the UI and canonicalizes legacy aliases. | Yes |

All of them are in `INTERNAL_ALLOWED` (plugin and core): the orchestrator never blocks itself when
calling them, not even with a draft plan (configuring delegation is not "work"). The writes
replicate the core's semantics (`lib/delegations-core.mjs` and `lib/context.mjs`): validation,
alias normalization, backup and atomic write.

**`preview_open` and T3's Browser panel**: `preview_open` is a T3 Code tool (not an OpenCode
service tool), exposed to the runtime as `mcp__t3-code__preview_open`; its contract accepts `url`
as "Absolute http(s) URL, or a bare host (https; **http for loopback**)", so the URL
`http://127.0.0.1:<port>/?t=<token>` is valid. Since the model's catalog already contains T3's MCP
tools (the `subagent` → `delegate_task` transformation lives off them), chaining
`open_ui` → `preview_open` is structurally supported; end-to-end verification with T3's real chat
is still pending (see "Known limits"). If `preview_open` doesn't make it into the catalog,
`open_ui` returns the URL anyway: it can be opened by hand or bookmarked.

The installer also copies a **skill** (`skills/manage-delegations/SKILL.md` in the config folder,
a root that T3/OpenCode scan) that documents for the model which tools to use, in what order, and
that the web interface remains the source of truth for the overall view.

> Legacy names (still accepted): tools `abrir_ui`, `ver_reglas`, `ver_capacidades`,
> `ver_destinos`, `ver_plan`, `activar_regla` (argument `habilitar`), `fijar_destino`.

### Tabs and what each one does

- **Rules**: a table in two groups. First **Your rules**, with plain-language columns
  ("Active", "Conversation model", "Destination", "How", "Context", "Plan B", "Note") and a "?"
  help button in each header. Below, **Default**: the dimmed rows that show what already happens
  without rules (pairs and mark → `executor`), with the label "default" and a link to Settings; if
  one of your rules overrides a pair, the row says so ("Replaced by your rule r-…"). Create and
  edit in a form with live validation (same messages as the CLI), delete with confirmation, and
  autocompletion of models and agents.
- **Plugin settings**: `enabled`, `provider`, `mark`, `defaultSubagent`, model → agent pairs, chips
  for `respectedAgents` and `allowed`, and **"If the destination refuses the task"**
  (`refusalFallback`: `auto` / `ask` / `off`). It writes `abliterated-optimizer.json` with an
  atomic backup (`.bak-<timestamp>` + rename). Each field explains what it is and what it is for.
  **Switches save themselves** when you change them and send **only their field** (the PUT
  accepts partial keys and the rest of the file is kept): a tab with a stale form can't revert
  what was saved in another window. If the write fails, the switch **reverts** to the file's value
  (what you see is what applies) and you are warned; the native panel does the same and also
  disables them while a save is in flight.
  The factory pairs live in **`defaultPairs`** (the same list in `opencode/` and in `pi/`), which
  is the single source of truth: if the file doesn't define `pairs`, the UI shows those rows as
  "default" and the plugin applies those pairs; if there is no `defaultPairs` either (old file),
  the plugin falls back to its internal list `DEFAULT_PAIRS` and the UI to the same list from the
  core. That way the table never shows a "default" different from what the plugin applies.
- **Models and agents**: read-only. Models per provider from `opencode.json` and agents from
  `agents/` (or `agent/`) with the model from their frontmatter. Feeds the autocompletion.
- **Destinations**: the per-conversation picker's catalog (`destinations.json`). A table with the
  **local** destinations (agent + model) and the **external** ones (provider, model, label),
  numbered as in the plugin's question, and the **Origin** column (`T3` or `manual`). The
  **Refresh from T3** button regenerates it from `~/.t3/userdata` and `agents/` without deleting
  your `manual` entries; if the file is corrupt it says so and doesn't overwrite it. The **Ask for
  a destination at the start** switch (in Settings) turns the whole flow on or off.
- **Conversations**: step by step (conversation → what to do → action). It lets you pick the
  branch, see cost, tokens and latest messages, set the **session destination** and manage the
  **task plan** (see [Conversations, hot switching and task plans](#conversations)). The plan
  shows its state (**Draft / Confirmed / Running / Finished / Cancelled**), lets you edit each
  task's title, prompt, destination and Plan B, and offers **Run plan**, **Reopen** and **Cancel
  plan**, plus the path of each task's `.md`.
  **Update** button and gentle polling every 5 s only while the tab is visible (no websockets).

In the top bar: file path, status, **Check rules** (problems in red, informational warnings in
amber), **Import…**, **Export**, **Reload files** and **Open folder**; each button has a `title`
that says what it does.

### Responsive: from 320 px to 1440 px, no horizontal scroll

The interface adapts to the window without **any horizontal scrolling**, neither of the page nor
inside the tables. Checked in Chromium with worst-case data (long ids and models, notes over 80
characters, Plan B `model:provider/long-model`, a 16-level tree) at **320, 360, 420, 480, 600,
720, 768, 900, 1024, 1150, 1280 and 1440 px**, on the five tabs, with the rule modal open and the
plan expanded: `scrollWidth === clientWidth` in every case.

The Rules table has **three modes** that don't overlap (the mode is decided by the real width of
the container, not of the window, with a container query; so neither the vertical scrollbar nor
`main`'s padding have any influence):

| Mode | Container width | Window (15 px scrollbar) | What you see |
|---|---|---|---|
| **Full** | ≥ 1000 px | ≥ 1091 px | All 9 columns. |
| **Medium** | 600 – 999 px | 667 – 1090 px | ID, Context, Plan B and Note are hidden; each row has **"Details"** (`aria-expanded` / `aria-controls`, opens with Enter or Space) with that data. |
| **Cards** | < 600 px | ≤ 666 px | One card per rule, with field labels, and "Details" too. |

- **Destinations** uses two modes: table (≥ 480 px of container, ≥ 540 px of window) and cards.
- **Conversations** shows one step at a time at any width; the branch is picked from a dropdown
  (one line even with dozens of subagents). Inside T3, the top bar hides title and path and
  compacts its buttons.
- **Task plan** uses container queries: below 560 px the fields go full-width in a single column
  and the textareas take 100 %.
- **Rule modal**: below 600 px it becomes a full-screen sheet with a fixed title and action
  footer.
- The **top bar** and the tabs wrap onto several rows instead of scrolling.

Light and dark themes, visible focus, AA contrast, `prefers-reduced-motion` and `forced-colors`
are kept. The details of the thresholds and measurements are in the comment of the "tables
without horizontal scroll" block in `ui/public/styles.css`.

### Built-in help (without getting in the way)

The interface explains its own concepts, in layers: the minimum always visible and the details
only on request.

- **Fixed legend** above the Rules table, a single sentence that reads like the template of any
  rule: "When the **Model** model is in charge, send the work to **Destination** in this
  **Type** way." The three words are chips and match the columns.
- **"How it works" disclosure**, closed by default and the first one in the Rules tab: a
  three-step diagram (main session → is there a rule? → destination), the priority order
  (**your rule → pair → `abliterated` mark → `executor`**) and a plain-language glossary of
  *Conversation model*, *subagent*, *pair*, `executor` versus `executor-*`, *child thread*,
  *context*, *Plan B* and *default*. It is what explains why `executor` exists.
- **"What is this?" disclosure**, closed by default, with the table of the three types (what it
  does, destination format, example), three worked cases (Qwen4 → `agent`, GLM → `model`,
  Kimi → `external`) and the two clarifications people ask about most: `external` uses T3 Code's
  `providerInstanceId` (not `refuseless`), and `context`/`fallback` only exist for `external`
  (rules are optional: with none, the default behaviour applies).
- **Contextual help in the modal**: each field says what it is for (`Model`, `Type`, `Context`,
  `Fallback`). The `Type` block and the `Destination` help change when you pick the type
  (`aria-live="polite"`), as does the destination's `placeholder`, so the expected format is
  visible without opening anything else. All the help is linked with `aria-describedby`.

### The form explains itself

- **Destination suggestion based on the model.** When you type the orchestrating model, a
  suggestion with its reason and a "Use…" button appears under the "Goes to" field: if the model
  contains `qwen4`, `kimi` or `deepseek` it proposes its `executor-*` (or the exact pair from
  Settings, if there is one); `glm` and any other abliterated model propose `executor` ("it has no
  pair of its own"). The destination is **not** filled in automatically: it explains why it is
  suggested.
- **Live preview.** Under the form the rule reads in natural language, updated as you type:
  "When you use *X*, the work will go to *Y* through *Z*", plus the context, the Plan B and the
  state (active/off). For `external` without a Plan B it says what really happens: if the
  provider isn't available (there is no `delegate_task`), the work goes to the reserve subagent;
  it isn't left without a route.

### Screenshots

The screenshots are in `docs/screenshots/` (English interface, used by `README.md`) and
`docs/screenshots/es/` (the same shots with the interface in Spanish, used by `README.es.md`). They are
versioned with the repo and were made with **demo data** (folders `C:\demo\en\opencode` and
`C:\demo\es\opencode`, made-up conversations and plan), not with real data:

| File | What it shows |
|---|---|
| `ui-01-rules-light.png` | **Rules** tab, light theme, 1280 px: your rules and the "default" rows |
| `ui-02-rules-dark.png` | The same tab in dark theme |
| `ui-03-how-it-works.png` | "How it works" disclosure open (diagram, priority and glossary) |
| `ui-04-external-modal.png` | "New rule" modal on "Go to another provider" (`external`) with context and Plan B |
| `ui-05-settings.png` | **Plugin settings** tab |
| `ui-06-destinations.png` | **Destinations** tab: local + external catalog, origin `T3`/`manual` |
| `ui-07-conversations.png` | **Conversations** tab, step 1: list of T3 Code threads |
| `ui-08-plan.png` | **Task plan** as a draft: destination and Plan B per task, path of each `.md` |
| `ui-09-mobile-420.png` | **Rules** tab at 420 px: cards, no horizontal scroll |
| `ui-10-actions.png` | Conversations, step 2: what to do with the chosen conversation |

> **Static files and bundle: how what you see is served.** In **development**, `ui/server.mjs`
> always serves `ui/public` (HTML, CSS and JS from disk), even if a generated
> `ui/public.generated.mjs` exists: if that bundle is stale, it warns on stderr and keeps serving
> from disk, so an old bundle never hides new code. The **`.exe`** carries the bundle embedded and
> doesn't read the disk. That is why `node build-exe.mjs` regenerates `ui/public.generated.mjs`
> before building, and `tests/ui-smoke.mjs` checks that the bundle matches the three files in
> `ui/public` **byte for byte** (or, if there is no bundle, that the disk is served): if someone
> edits the UI and forgets to rebuild, the suite says so instead of passing silently. When it
> serves `index.html` (from disk or from the bundle), the server writes `<html lang="es">` or
> `<html lang="en">` according to T3 Code's language.

### Port, token and privacy

- It listens **only** on `127.0.0.1`; it isn't reachable from the network.
- The **port is fixed** (`7801` by default; if another process holds it, the next free one is used
  and persisted) and the **token is persistent**: they are generated the first time and live in
  `delegations-ui.json` (user state, atomic write). The URL doesn't change between starts: it can
  be bookmarked, and the plugin starts the UI by itself when T3 Code opens.
- The token goes in the page URL and in the `X-Token` header of requests; without it, `/api/*`
  **and the main page** answer `401` (the static `app.js`/`styles.css` carry no data and are
  served separately). `--no-token` turns validation off if you want it gone entirely
  (Host/Origin/Content-Type stay); `--reset-token` regenerates token and port.
- Requests with a `Host` or `Origin` that isn't this server are rejected (`403`), as are bodies
  with a `Content-Type` other than `application/json` (`415`). There are no CORS headers.
- Everything goes with `Cache-Control: no-store`. **There is no telemetry** and no requests to the
  internet: the interface works offline and uses no CDN or external fonts.

#### API routes

The canonical routes are English; the old Spanish route is still accepted as an alias.

| Route | Legacy alias |
|---|---|
| `GET /api/state` | `/api/estado` |
| `GET /api/validate` | `/api/validar` |
| `GET /api/catalog` | `/api/catalogo` |
| `GET /api/tools` | — |
| `GET /api/destinations` | `/api/destinos` |
| `POST /api/destinations/refresh` | `/api/destinos/refrescar` |
| `GET /api/t3-native` ; `POST /api/t3-native/rebuild` | — |
| `GET /api/refuseless-key` ; `POST /api/refuseless-key` | — |
| `POST /api/t3-restart` | — |
| `GET /api/capabilities` | `/api/capacidades` |
| `POST /api/capabilities/refresh` | `/api/capacidades/refrescar` |
| `GET /api/export` | `/api/exportar` |
| `GET /api/conversations` (`?project=`, `?limit=`) | `/api/conversaciones` (`?proyecto=`, `?limite=`) |
| `GET /api/conversations/:threadId` | `/api/conversaciones/:threadId` |
| `/api/session/:id` | `/api/sesion/:id` |
| `/api/session/:id/plan[/confirm\|/cancel\|/reopen\|/status]` | `/api/sesion/:id/plan[/confirmar\|/cancelar\|/reabrir\|/estado]` |
| `/api/session/:id/task/:taskId` | `/api/sesion/:id/tarea/:taskId` |
| `POST /api/rule` | `/api/regla` |
| `/api/rule/:id[/status]` | `/api/regla/:id[/estado]` |
| `POST /api/import` | `/api/importar` |
| `PUT /api/settings` | `/api/ajustes` |
| `POST /api/open-folder` | `/api/abrir-carpeta` |
| `POST /api/shutdown` | `/api/apagar` |
| `GET /t3/session` | `/t3/sesion` |

Request and response JSON keys are English.

---

<a id="exe"></a>
## The portable executable (`.exe` / `.vbs`)

```powershell
node build-exe.mjs          # generates dist\delegations.exe
build-exe.cmd               # the same, with a double click
```

Two paths, in this order:

1. **bun** on the PATH → `bun build --compile --minify --target=bun-windows-x64`
   (fast and small; no console window thanks to `--windows-hide-console`; if your bun version
   doesn't support that flag, the script retries without it and the binary will open a console).
2. **Node SEA** if there is no bun → CommonJS bundle (`dist/sea-main.cjs`) + `--experimental-sea-config`
   + a copy of `node.exe` + `npx --yes postject@1.0.0-alpha.6` to inject the blob.
   **The first time it needs a network** to download `postject`; without one the script explains
   it and suggests installing bun or using `node delegations-ui.mjs`.

Result verified on this machine: `dist/delegations.exe` of **~94 MB** (94,395,904 bytes, Node
SEA), self-contained. It carries the HTML, the CSS and the JS inside (`ui/public.generated.mjs` is
generated during the build, and the UI suite checks that it is up to date). It can be **copied on
its own** to any folder and works without Node and without the package next to it;
`delegations.exe --help` answers without any other files.

**Console.** The Node SEA `.exe` opens a console window (that is where you see the logs and the
URL with the token). The build also generates `dist\delegations.vbs` next to it, which starts the
same binary with the window hidden: use the `.exe` if you want to see logs, and the `.vbs` to open
it cleanly.

It accepts `--dir`, `--port`, `--no-open`, `--no-token`, `--reset-token`, `--idle-timeout`,
`--watch-parent` and `--help` (the same as `delegations-ui.mjs`). Port and token are persistent
too: the `.exe` uses the same `delegations-ui.json` in the configuration folder, so the `.exe`'s
URL and the Node launcher's are the same.

> Legacy names: earlier versions built `dist/delegaciones.exe` and `dist/delegaciones.vbs`;
> `--vigilar-padre` is still accepted as an alias of `--watch-parent`.

---

<a id="coordination"></a>
## Coordination between agents (per-path locks)

When **two agents — or two sessions of the same agent —** work in the same folder, they step on
each other: one rewrites `ui/public/app.js` while the other is editing it and the second commit
wipes out the first one's work. `coordination.mjs` puts a **per-path** lock on disk to prevent
that. It is a cheap semaphore, with no dependencies, that anyone checks before writing; it is
**not** a distributed system or a task manager.

```powershell
# claim before touching; work; commit; release
node coordination.mjs claim ui/public --agent claude --ttl 1800 --note "app.js refactor"
# ... work ...
git commit -am "ui: app.js refactor"
node coordination.mjs release ui/public --agent claude

# wait for the other one to let go (exit 3 if it doesn't happen)
node coordination.mjs claim ui/public --agent claude --wait 120

# claim + run + release no matter what
node coordination.mjs run ui/public dist --agent claude -- node build-exe.mjs

# see the map, release everything of mine and sweep zombies
node coordination.mjs status
node coordination.mjs release --all --agent claude
node coordination.mjs clean
```

- **Paths are normalized and relative to the package root**, so two agents with different `cwd`
  see each other (`ui/public` from the root and `../ui/public` from `ui/` are the same path).
  Overlap is **by segments**: `ui/public` overlaps with `ui/public/app.js`, but `ui` does **not**
  overlap with `ui-x`.
- **Zombies:** a claim is alive if its TTL hasn't expired and its PID exists. It is a zombie if the
  TTL expired, or if on the **same host** its PID no longer exists and its **age exceeds half the
  TTL** (`ttl/2`, a deliberate grace period so a claim just created from an ephemeral shell isn't
  invalidated). `--no-pid` doesn't store a PID: it only expires through the TTL.
- If it blocks you: `status`, `--wait SEC` or `--force` (only if the owner is dead or gave up;
  it leaves a record in the note). Codes: `0` ok · `1` error · `3` busy · `4` `run` couldn't
  claim.
- State in `.coordination/` (ignored by git). The full guide is in
  [`COORDINATION.md`](COORDINATION.md).

> **House rule.** Any agent about to touch `lib/`, `ui/`, `tests/` or `README.md` must claim them
> first with `coordination.mjs` and release them when done: two agents editing the same files at
> the same time is exactly what the lock prevents.

> Legacy names (still accepted): commands `reclamar`, `liberar`, `estado`, `ejecutar`, `limpiar`;
> flags `--agente`, `--espera`, `--forzar`, `--nota`, `--sin-pid`, `--todo`.

---

<a id="verification"></a>
## Verification: what is tested and what isn't

### Automated suites (nothing installed)

Everything happens in the system's temporary folders; your real configuration isn't touched. They
need **Node 22.5+** (they use `node:sqlite`).

| Suite | Command | Tests |
|---|---|---|
| CLI + installer + portable | `node tests/smoke.mjs` | 240 |
| OpenCode plugin | `node tests/plugin-smoke.mjs` | 539 |
| Interface | `node tests/ui-smoke.mjs` | 405 |
| T3 Code integration | `node tests/t3-smoke.mjs` | 154 |
| T3 plans (any provider) | `node tests/plan-t3-smoke.mjs` | 148 |
| v1/v2 → v3 migration | `node tests/migration-smoke.mjs` | 113 |
| Coordination | `node tests/coordination-smoke.mjs` | 67 |
| Pi extension | `node tests/pi-smoke.mjs` | 52 |
| Model capabilities | `node tests/capabilities-smoke.mjs` | 46 |
| Threads (T3/OpenCode) | `node tests/threads-smoke.mjs` | 39 |
| T3 native panel | `node tests/t3-native-smoke.mjs` | 37 |
| Updates | `node tests/updates-smoke.mjs` | 43 |
| Watchdog audit | `node tests/audit-watchdog-smoke.mjs` | 9 |
| **Total** (`npm run test:all`) | | **1849** |

`tests/smoke.mjs` also covers the CLI's output contract (exact stdout, stderr and codes), the
atomic backups, the corrupt JSON, the warnings, the `--type` aliases, the destinations catalog
(`destinations`, `--refresh` with a synthetic `~/.t3` via `ABLITERATED_OPTIMIZER_T3_DIR`, `manual`
entries, `--json`, `--check`) and that the sandboxed installer doesn't touch anything global. The
clean install is tested for real: it installs into `%TEMP%`, starts `delegations-ui.mjs` on port
7911 and requires `200` on `/`, `/api/state`, `/api/conversations` and `/api/destinations`.

**Portability** is tested too (block A23 of `tests/smoke.mjs`): a PC without OpenCode or Pi
installs OpenCode only, `--opencode-dir` doesn't touch an existing Pi folder, `opencode.jsonc` is
parsed and rewritten without aborting, `--api-key` leaves the key in `auth.json`/`models.json`
without writing it into `opencode.json`, the `delegations` MCP is registered in a synthetic
`--t3-home` (keeping other `mcpServers` and with `.bak-*`) and the package generated by
`package.mjs` really installs from its own folder.

`tests/migration-smoke.mjs` tests the replacement of previous installations with synthetic configs
in `%TEMP%`: detection (`none`/`v1`/`v2`/`v3`/`unknown`), migration of v1 and v2 (backups,
obsolete leftovers, `delegations.json` intact byte for byte), merging of an old
`abliterated-optimizer.json` — including a generic test that walks the OpenCode and Pi templates
and requires **all** their keys to end up in the target with their default value, without
overwriting the user's — reinstalling v3-over-v3 without new backups, `--uninstall` deleting the
fingerprint, and `--clean-packages` (with and without `--dry-run`) on fake v1/v2 folders.

To test the installer without writing:

```powershell
node install.mjs --opencode --opencode-dir "$env:TEMP\oc-test" --dry-run --no-auto
```

### End-to-end tests (real OpenCode and live Claude)

Run with `opencode --standalone` and an isolated `XDG_CONFIG_HOME`:

| Case | Result |
|---|---|
| Abliterated model + working tool | Blocks and delegates to `executor-deepseek`; the child executes. |
| Rewritten delegation (`general` → `executor-deepseek`) | Real child with `refuseless/deepseek-v4.1-flash-fast`. |
| Normal model (`qwen4-35b`) | Runs without blocking. |
| `model` rule | Block and execution on the destination model. |
| `external` rule without the `t3-code` MCP | Falls back to the `fallback` (or to the reserve subagent if there is none) and explains it. |
| Subagents | No nested blocks. |
| Name of the working tool | In 2.5.1 it is `shell` (not `bash`); the block covers it all the same. |
| Claude `claudeAgent` + aliases `opus`/`sonnet`/`haiku` | Works. |
| Claude `claudeAgent/` (no `model`) | Works: the field is omitted. |
| Claude `model: ""` | Rejected (that is why it is omitted). |
| Claude `driverType` | Ignored; the real key is `driverKind` (optional). |
| `parent_not_active` | Retrying once works. |
| Scheduled task | Registered with `LogonType S4U`, battery OK, `LastTaskResult = 0`. |
| Isolated `.exe` | Copied alone to `%TEMP%`, `--help` and startup OK. |

### Known limits

- **S4U needs administrator rights.** Without privileges it is registered as `Interactive`
  (needs an open session) or, as a last resort, with `schtasks` (no battery).
- **The Node SEA `.exe` opens a console.** To open it without a window, use `delegations.vbs`.
- **The interface is verified by the suites and with screenshots.** The suites test the API,
  token, Origin, mutations, the built-in help (legend, both disclosures, the modal's contextual
  help and that the `aria-describedby` point to existing nodes) and the freshness of the bundle.
  The screenshots in `docs/screenshots/` document the look (light/dark, narrow, modal, validate,
  settings, "How it works", "default" rows and preview).
- **Pi doesn't accept a per-call `model`.** `model`/`external` rules can only point to a local
  subagent (through `fallback`, through the reserve subagent for `external`, or through the
  `model:` in its `.md`).
- **Claude ids** come from T3's manifest: today it carries real slugs and explicit `aliases`. The
  catalog only lists slugs; the short aliases (`opus`/`sonnet`/`haiku`/`fable`) are still valid as
  legacy references and are normalized to their slug before delegating.
- **The T3 Code credential** needs `node:sqlite` (Node 22.5+); otherwise, use
  `REFUSELESS_API_KEY`.
- **`bun` produces a different binary** (no console) from Node SEA; the size and the console
  behaviour depend on the path used.
- **Chaining `open_ui` → `preview_open` is verified structurally, not end to end.**
  `preview_open` is a T3 Code tool (not an OpenCode service tool) and the plugin's tools live in
  the service: both end up in the model's catalog (the `subagent` → `delegate_task` transformation
  lives off T3's MCP tools, `mcp__t3-code__*`, and `propose_plan` shows up in T3's chat), but it
  hasn't been tested with a real T3 chat. Also, T3 may expose its tools in *deferred* mode (only
  `tool_search`/`tool_call` declared directly), in which `preview_open` would need an extra step.
  That is why `open_ui` **always** returns the URL: if `preview_open` is out of reach, the URL is
  handed to the user (open it by hand / bookmark it).

---

<a id="troubleshooting"></a><a id="problemas"></a>
## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| The new models don't show up | The interface caches, or the refresh didn't run | `node install.mjs --refresh` and restart OpenCode/Pi (or Refresh in T3 Code). Check `keySource`. |
| `no credential found` | No `--api-key`, no `REFUSELESS_API_KEY`, no credential in T3 Code | Define `REFUSELESS_API_KEY` or pass `--api-key`. |
| Delegation doesn't kick in | The model doesn't match: alias ≠ id, or `enabled: false` | Check `node install.mjs --status`; add the pair/rule by **id and alias**; check `provider` and `mark`. |
| It blocks but doesn't rewrite the agent | `respectedAgents` includes that agent, or it already is the destination | Remove the agent from `respectedAgents`; review the rule. |
| `delegate_task` doesn't exist | The `t3-code` MCP isn't loaded in that request | Load the MCP or define `fallback` in the `external` rule. |
| `parent_not_active` | Transient error of the external provider | Retry the same call **once**. |
| `Tool is not available for this request` | The short name of an MCP tool was used | Don't edit the plugin: it already resolves the real name from the catalog; update to this version. |
| The CLI wrote to `~/.config/opencode` and not to my folder | `--dir` was omitted (the CLI uses the default config) | Use `--dir .`; the current version already warns on `stderr` with the real path. |
| `delegations.json is not valid JSON` (exit 1) | Corrupt JSON: the CLI does **not** overwrite it | Fix the file or restore a `.bak-<timestamp>`. |
| The scheduled task doesn't run | Registered as `Interactive` without a session, or battery disabled | `node install.mjs --status`; if you need S4U, run `node install.mjs --auto` **as administrator**. |
| The UI answers `401` | The token is missing from the URL (or you switched `delegations-ui.json`) | Open the full URL with `?t=...` printed at startup, or read the token from `<config>\delegations-ui.json`. If you lost the URL: `node delegations-ui.mjs --reset-token` regenerates token and port. |
| The UI doesn't start when T3 Code opens | The launcher is missing, or `autoUi: false`, or the port is taken by another process | Check that `<config>\delegations-ui.mjs` exists; start it by hand (`node delegations-ui.mjs`) and set `autoUi: true` in `abliterated-optimizer.json`. |
| `403 Host/Origin not allowed` | Access through another host/proxy | Use `http://127.0.0.1:<port>`. |

Error messages appear in T3 Code's language; the table shows the English wording.

---

<a id="uninstall"></a>
## Uninstalling

```bash
node install.mjs --uninstall
```

It removes the plugin/extension, `abliterated-optimizer.json`, `delegations.mjs`/`.cmd`/`.json`,
`delegations-ui.mjs`, the `lib/` modules (`delegations-core`, `threads`, `context`, `plans`…),
`ui/` (server and static files), the skill `skills/manage-delegations/SKILL.md`,
`coordination.mjs`/`.cmd`/`COORDINATION.md`, the `executor*.md` files, the
`abliterated-optimizer.version.json` fingerprint, the Claude hook, T3's `delegations` MCP (and an
older `delegaciones` entry; only if they point to this installation) and the automatic refresh
(scheduled task / cron and `~/.refuseless-models`), making a `.bak-*` backup first.
**It doesn't delete your models** in `opencode.json` or `models.json`, nor your plans in `plans/` /
`session-context.json`, nor the UI's user state (`delegations-ui.json`, `tools-catalog.json`): if
you install again, you get the same URL back.

**It only touches global things on the real installation.** With `--opencode-dir`/`--pi-dir`
(custom target) or `--dry-run`, the installer does **not** delete `~/.refuseless-models`, doesn't
touch the scheduled task and, when installing, doesn't create it either: that way a test in a
temporary folder doesn't reschedule the machine. To force it, run `node install.mjs --auto`
explicitly.

---

<a id="msi"></a>
## What about an `.msi` installer?

There isn't one: the binary is **portable** on purpose (a single file, no registry, no
uninstaller). If you need an MSI, `dist/delegations.exe` can be wrapped with
[WiX](https://wixtoolset.org/) or [Inno Setup](https://jrsoftware.org/isinfo.php) in a few
minutes; it isn't included so as not to tie the package to a Windows toolchain.

---

<a id="repo-structure"></a><a id="estructura"></a>
## Repository layout

Versioned files (generated ones are in `.gitignore`):

```
install.mjs                     installer (models, plugin, subagents, rules, UI, refresh)
package.mjs                     generates dist/t3-orchestrator-optimizer-<version>/ + portable .zip
install.cmd                     one-click launcher for Windows (checks Node and runs)
install.sh                      one-click launcher for macOS/Linux (chmod +x)
package.json                    npm metadata (version, engines >=18, bin `t3-orchestrator-optimizer`, files)
LICENSE                         MIT license
refresh-models.mjs              model refresh CLI (also copied to ~/.refuseless-models)
delegations.mjs                 delegation rules CLI (delegations.json)
delegations.cmd                 Windows wrapper for the CLI above
delegations-ui.mjs              starts the visual interface (local server + browser)
build-exe.mjs                   builds dist/delegations.exe (bun or Node SEA)
build-exe.cmd                   double-click to build
README.md                       overview, installation, T3 Code and uninstalling (English)
README.es.md                    the same in Spanish
REFERENCE.md                    this document (full reference)
SECURITY.md                     what data it touches, where it keeps the key and how to report a bug
CHANGELOG.md                    changes per version
CONTRIBUTING.md                 how to contribute (people and agents)
COORDINATION.md                 guide to the per-path lock between agents
coordination.mjs                per-path locking CLI (keeps two agents from stepping on each other)
coordination.cmd                Windows wrapper for the CLI above
.gitignore                      ignores dist/, ui/public.generated.mjs, *.bak-*, *.tmp-*,
                                .refuseless-models.json, *.log, node_modules/ and .coordination/

lib/delegations-core.mjs        shared core: rules, validation, settings, catalog, refusal, language
lib/context.mjs                 per-session state (fixed destination + plan index)
lib/plans.mjs                   plan as .md files (one task = one .md) + manifest
lib/threads.mjs                 reading T3 Code threads and OpenCode sessions
lib/plan-t3.mjs                 plan watchdog for T3 threads of any provider (key t3:<thread>)
mcp/delegations-mcp.mjs         "delegations" MCP server (plans in any T3 thread)
hooks/claude-plan-hook.mjs      Claude Code PreToolUse hook (alwaysPlan in Claude threads)
lib/refuseless-models.mjs       core: key, API, mapping to OpenCode/Pi, merging and pruning
lib/capabilities.mjs            model capability map (capabilities.json)
lib/t3-native.mjs               compares the built native panel with the installed T3
lib/setup.mjs                   initial setup in the terminal: provider and key
lib/restart-t3.mjs              closes T3 Code and opens it again, after the user's yes
lib/refuseless-key.mjs          Refuseless key typed in the panel or the web interface
lib/updates.mjs                 new releases of this package: check, question and installation
lib/archive.mjs                 download and extraction of GitHub's .tar.gz archives

opencode/plugins/abliterated-optimizer.js   OpenCode plugin
opencode/abliterated-optimizer.json         default settings (pairs and defaultPairs by alias and id)
opencode/delegations.json                   example rules (empty)
opencode/agents/executor.md                 generic subagent
opencode/agents/executor-deepseek.md        normal DeepSeek subagent
opencode/agents/executor-qwen4.md           normal Qwen subagent
opencode/agents/executor-kimi.md            normal Kimi subagent
opencode/skills/manage-delegations/SKILL.md
                                            skill: manage delegation from the chat (copied to <config>/skills/)

pi/extensions/abliterated-optimizer.ts      Pi extension
pi/extensions/subagent/index.ts             Pi's `subagent` tool
pi/extensions/subagent/agents.ts            Pi agent discovery
pi/abliterated-optimizer.json               default settings for Pi
pi/agents/executor.md                       generic subagent
pi/agents/executor-deepseek.md              normal DeepSeek subagent
pi/agents/executor-qwen4.md                 normal Qwen subagent
pi/agents/executor-kimi.md                  normal Kimi subagent

ui/server.mjs                   local HTTP server for the interface (token, 127.0.0.1)
ui/public/index.html            page (tabs Rules, Plugin settings, Models and agents, Conversations and Destinations)
ui/public/app.js                page logic (no frameworks)
ui/public/styles.css            styles (light/dark, no CDN)
ui/public.generated.mjs         GENERATED at build time: embedded static files for the .exe
t3/frontend-t3.mjs              copies T3 Code's interface to t3-frontend with "Delegations" built in
t3/delegations-t3.js            script injected into T3: launcher entry, panel and theme
t3/native/build.mjs             builds T3 with "Delegations" as a native surface
t3/native/progress-window.ps1   native Windows window that follows the rebuild
t3/native/surface.patch         changes to T3 files (store, launcher, tab, translations)
t3/native/DelegationsPanel.tsx  React panel of the native surface

tests/smoke.mjs                 CLI + installer + output contract
tests/plugin-smoke.mjs          OpenCode plugin (2.5.1 contract)
tests/ui-smoke.mjs              interface (API, token, mutations)
tests/t3-smoke.mjs              T3 Code integration (asar, sync, injection)
tests/pi-smoke.mjs              Pi extension
tests/coordination-smoke.mjs    per-path locks between agents
tests/threads-smoke.mjs         T3 Code threads and OpenCode sessions
tests/migration-smoke.mjs       detection and replacement of v1/v2 installations
tests/plan-t3-smoke.mjs         plans in T3 threads of any provider (MCP, watchdog, hook)
tests/capabilities-smoke.mjs    model capability map
tests/audit-watchdog-smoke.mjs  plan watchdog audit
tests/t3-native-smoke.mjs       version detection and rebuild of the native panel
tests/updates-smoke.mjs         new releases: check, question and installation

docs/screenshots/               interface screenshots with demo data (see "Screenshots")
docs/t3-thread-research.md      technical notes: how T3 Code creates and tracks subagents

dist/                           build artifacts and portable packages (ignored by git):
                                delegations.exe, delegations.vbs, sea-main.cjs,
                                sea-config.json, sea-prep.blob and
                                t3-orchestrator-optimizer-<version>/ + .zip (package.mjs)
```

---

<a id="license"></a>
## License and status

- **Status:** working and in use. Version: see `package.json`. The fourteen suites
  (`npm run test:all`) pass.
- **License:** [MIT](LICENSE).
- **Tested compatibility:** OpenCode 2.5.1, `pi-coding-agent` 1.10 and desktop T3 Code
  (Windows). The plugin API may change between major versions; the suites in `tests/` are the
  reference for what is expected.
- Independent project: not affiliated with OpenCode, Pi, T3 Code, Refuseless or Anthropic.
