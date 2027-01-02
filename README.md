# t3-orchestrator-optimizer

**English** · [Español](README.es.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js >= 18](https://img.shields.io/badge/node-%3E%3D18-339933.svg)
![No dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)
![T3 Code · OpenCode · Pi](https://img.shields.io/badge/for-T3%20Code%20%C2%B7%20OpenCode%20%C2%B7%20Pi-6f42c1.svg)
![Provider: Refuseless](https://img.shields.io/badge/provider-Refuseless-orange.svg)

**Cuts the cost of *abliterated* (uncensored) models.** The abliterated models from
[Refuseless](https://refuseless.com) are the **uncensored** versions of the regular models: they
cost considerably more per token than their "normal" twins (censored, standard), which do exactly
the same work for a fraction of the price. With this optimizer the abliterated model **only plans
and coordinates**, and all the token-heavy work (reading files, editing, running commands, MCP
tools…) is delegated automatically to the equivalent, cheaper normal model, to another subagent or
to another T3 Code provider (Claude, Codex…). It includes per-model rules, a local web interface,
task plans that you confirm before they run, and T3 Code integration.

> [!IMPORTANT]
> **Two requirements before you start:**
>
> 1. **For now it only works with [Refuseless](https://refuseless.com).** The models, the
>    abliterated → normal pairs and the API key are Refuseless's. With models from other providers
>    nothing is blocked or delegated (although they can be the *destination* of a delegation).
> 2. **You need [OpenCode](https://opencode.ai) installed.** The optimizer is, above all, an
>    OpenCode plugin: T3 Code runs Refuseless models through its OpenCode provider, and the rules,
>    the interface and the plans live in the OpenCode folder. Without OpenCode it does not work in
>    T3 Code. (The only exception is Pi, which has its own extension with fewer features.)

> [!NOTE]
> **Language.** The code, the developer docs and the full reference ([REFERENCE.md](REFERENCE.md))
> are in English. The interface follows T3 Code's language (see
> [Interface language](#interface-language)); the screenshots below show the Spanish version.

![Rules tab of the interface](docs/screenshots/ui-01-rules-light.png)

---

## Contents

1. [Why: how much you save](#savings)
2. [How it works](#how-it-works)
3. [What's included](#whats-included)
4. [Requirements](#requirements)
5. [Installation](#installation)
6. [The Refuseless key](#api-key)
7. [T3 Code integration](#t3-code)
8. [Daily use](#usage)
9. [Uninstalling](#uninstall)
10. [Privacy and security](#security)
11. [Troubleshooting](#troubleshooting)
12. [Development and tests](#development)
13. [Interface language](#interface-language)
14. [License](#license)

The **full reference** (every option, file, flow and limit) is in [REFERENCE.md](REFERENCE.md).

---

<a id="savings"></a>
## Why: how much you save

In a coding agent, most tokens are not spent "thinking" but **working**: the contents of the files
it reads, the output of commands, tool results… All of that enters the context of the model that
runs the tool. If that model is the abliterated one, you pay its rate for every line it reads.

With the optimizer, that work ends up in the context of the **normal model**, and the abliterated
one only sees the plan and the summaries the subagents send back. Refuseless API prices (USD per
million tokens, December 2026; they change over time, and the interface's **Capabilities** tab shows
the current ones):

| Abliterated model (orchestrates) | Input / output | Delegates by default to | Input / output | Cheaper input |
|---|---|---|---|---|
| `deepseek-v4.1-flash-abliterated` | 0.11 / 0.38 | `deepseek-v4.1-flash-fast` | 0.014 / 0.09 | ≈ 8× |
| `kimi-k3.1-pro-abliterated` | 1.40 / 2.80 | `kimi-k3.1-pro` | 0.25 / 2.50 | ≈ 5.6× |
| `glm-5.3-abliterated` | 1.00 / 2.00 | `deepseek-v4.1-flash-fast` | 0.014 / 0.09 | ≈ 70× |
| `glm-5.3-flash-abliterated` | 0.12 / 0.50 | `glm-5.3-flash` (its twin) | — | its twin |
| `qwen4-35b-abliterated` | 0.05 / 0.16 | `qwen4-35b` | 0.04 / 0.14 | ≈ 1.25× |

**DeepSeek caveat.** The preconfigured pair sends the work to `deepseek-v4.1-flash-fast` (the 1017
version), which is the cheapest: ≈ 8×. Its **exact twin** is `deepseek-v4.1-flash-1214`
(0.04 / 0.12): delegating to it would save ≈ 2.75×, less than `-fast`, so `-fast` stays the default
destination. If you prefer model fidelity over price, create a rule that points to
`model:refuseless/deepseek-v4.1-flash-1214`.

**Qwen caveat.** `qwen4-35b-abliterated` barely gets cheaper (≈ 1.25×): the normal twin costs
almost the same, so the real saving on Qwen is small.

**Automatic pairs.** Every time the model list is refreshed (when T3 starts and in the 6-hour
scheduled task), the pairs of **all** `*-abliterated` models are recomputed: the exact normal twin
is looked up (`X-abliterated` → `X`); if it does not exist, the cheapest model of its family, and
failing that, the cheapest model available. A new model gets a pair without you touching anything.
Pairs written by hand in the settings take precedence over the automatic ones.

How much you save overall depends on how much work each conversation delegates, but the more the
agent reads and runs, the more it shows. You can also delegate specific tasks to other T3 Code
providers (for example, to your Claude subscription) with an `external` rule.

### Why the subagent starts without the full context

The saving does not come only from "using a cheaper model", but from **not giving the expensive
model everything that has happened in the conversation**. Delegating to a subagent that **does
not have the full context** has these advantages:

- **A fresh, clean context.** The subagent starts with a fresh context: the main model hands it a
  concrete prompt with the bare minimum; it does not forward the whole conversation or the files it
  has already read. That way the expensive work is not dragged from one turn to the next.
- **The expensive outputs stay in the subagent.** File contents, command output and tool results
  are read and processed **in the cheap model**, and never enter the context of the main model,
  which is the expensive one (abliterated models cost between ≈ 5× and ≈ 70× more per token than
  their normal twin, according to the table above).
- **The main model's context stays small and focused.** It is dedicated to **planning,
  coordinating and summarizing** — deciding what to do, whom to delegate it to and what to
  conclude — which is exactly what needs judgment. Every turn therefore pays fewer tokens of the
  expensive model.
- **Parallel lines of work without multiplying the cost.** Several subtasks can run at the same
  time in different subagents: work happens in parallel, but the main model's spend does not
  multiply, because its context stays small.
- **A contained plan B.** If a subagent gets stuck or refuses the task, only that step is relaunched
  with the abliterated model (or with the rule's plan B) and the rest of the work stays on the cheap
  model. The unblocking is local, not global.

In short: the subagent receives **concrete instructions and the minimum context**, and that is why
delegating is much cheaper than doing the work yourself with the whole history in front of you. The
main model stops being the one that reads, searches and runs, and becomes the one that decides.

<a id="how-it-works"></a>
## How it works

```mermaid
flowchart LR
    U[Your request] --> O["Main session<br/>abliterated model"]
    O -- "read / edit / shell / MCP" --> B{{"Plugin: blocked<br/>“delegate this”"}}
    B --> R{"Which destination?"}
    R -- "1. your rule for the model" --> D
    R -- "2. default pair" --> D
    R -- "3. “abliterated” mark" --> D
    D["Destination"] --> A["Local subagent<br/>(executor-deepseek…)"]
    D --> M["Same agent,<br/>another model"]
    D --> X["Another T3 Code provider<br/>(Claude, Codex…)"]
```

1. You choose an **abliterated** Refuseless model as the main model (for example
   `refuseless/deepseek-v4.1-flash-abliterated`).
2. When it tries to use a work tool, the plugin **blocks** it and tells it whom to delegate to.
   Coordination tools (`todowrite`, `question`, the plan…) stay available.
3. The destination comes, in this order, from **your rule for that model**, from the **default
   pair** (abliterated → its normal twin) or from the generic `executor` subagent.
4. With any **normal model** or another provider nothing is blocked: everything works as usual.
   Subagents are never blocked.

There are three ways to delegate (the rule "types"):

| Type | In the interface | What it does | Destination example |
|---|---|---|---|
| `agent` | Use a profile | Delegates to a local subagent | `executor-qwen4` |
| `model` | Change only the model | Same agent, another model | `refuseless/deepseek-v4.1-flash-fast` |
| `external` | Go to another provider | Opens a thread in another T3 Code provider (`delegate_task`) | `claudeAgent/claude-opus-5-5` |

<a id="whats-included"></a>
## What's included

- **OpenCode plugin** and **Pi extension** that enforce the delegation, reload the configuration
  live (no restart) and can be paused with `node install.mjs --disable`.
- **Per-model rules** (`delegations.json`), managed from the interface or with the
  `delegations.mjs` CLI.
- **Local web interface** (`http://127.0.0.1:7801`, token-protected): rules, settings, models,
  destinations, T3 Code conversations and task plans. It starts and stops together with T3 Code.
- **Task plans** ("Plan before executing"): the orchestrator proposes
  a plan, you choose the destination of each task and confirm it; every task is an editable `.md`
  file.
- **Per-conversation destination selector** (optional): on the first turn it asks whom to delegate
  to.
- **Fallback on refusals**: if a subagent refuses the task, it is retried with a plan B.
- **Fallback on unavailable models**: if the destination model returns `503 model_unavailable`, it
  is detected as a provider failure, that model is quarantined for a few minutes and the task is
  retried on a healthy destination (plan B, or a subagent whose model works), with a notice in the
  session.
- **Automatic pairs** for every `*-abliterated` model, recomputed on each model refresh (also when
  T3 starts): a new model finds its normal twin without any configuration.
- **T3 Code integration**: the `delegations` MCP server, a "Delegations" panel in the sidebar
  and a Claude Code hook.
- **Always up-to-date models**: the Refuseless model list is read from its API and refreshed when
  T3 starts and every 6 hours (scheduled task on Windows, `cron` on macOS/Linux).
- **Zero dependencies**: only Node modules. No `npm install`.

| | |
|---|---|
| ![Conversations](docs/screenshots/ui-07-conversations.png) | ![Task plan](docs/screenshots/ui-08-plan.png) |
| T3 Code **conversations** | **Task plan** with a destination per task |
| ![New rule](docs/screenshots/ui-04-external-modal.png) | ![Dark theme](docs/screenshots/ui-02-rules-dark.png) |
| Adding a "Go to another provider" (external) rule | Dark theme |

---

<a id="requirements"></a>
## Requirements

| Requirement | Details |
|---|---|
| **Node.js 18+** | **22.5+** recommended: `node:sqlite` is needed to read the credential T3 Code stores and for the Conversations tab. |
| **OpenCode 2.x** | **Required** (unless you only use Pi). Tested on 2.5.1. T3 Code runs Refuseless models through its OpenCode provider, so the installer installs it if it is missing (`npm install -g @opencode/cli`) and enables the OpenCode provider in T3 (`--no-opencode-cli` skips it). |
| **T3 Code** (recommended) | Desktop app. If it is installed, the installer sets up the integration. |
| **Pi 1.9+** (optional) | Tested on `pi-coding-agent` 1.10. Only with `--pi` or `--all`. An alternative to OpenCode with fewer features (no destination selector, plans or fallback on refusals). |
| **Refuseless account** | **Required**: for now it is the only supported model provider. See [The Refuseless key](#api-key). |
| System | Windows, macOS or Linux. The visual integration in T3 Code is tested on Windows. |

---

<a id="installation"></a>
## Installation

### From the repository

First, install [OpenCode](https://opencode.ai) and, if you use T3 Code, check that its
**OpenCode** provider is enabled (*Settings → Providers*).

```bash
git clone https://github.com/alejandroxv/t3-orchestrator-optimizer.git
cd t3-orchestrator-optimizer

node install.mjs --dry-run --no-auto   # optional: see what it would do, without writing anything
node install.mjs                       # install
```

Then **restart OpenCode / T3 Code** (or in T3: *Settings → Providers → Refresh*) and choose an
abliterated Refuseless model as the conversation model.

By default the installer detects what you have (OpenCode in `~/.config/opencode`, Pi in
`~/.pi/agent`) and, if it finds nothing, installs only OpenCode. Common options:

```bash
node install.mjs --opencode            # OpenCode only (and T3 Code)
node install.mjs --pi                  # Pi only
node install.mjs --all                 # OpenCode + Pi
node install.mjs --api-key YOUR_KEY    # install and store the Refuseless key
node install.mjs --offline             # no network: use the bundled model list
node install.mjs --no-t3               # without T3 Code integration
node install.mjs --no-t3-panel         # prepares the panel but does not switch T3 to it
node install.mjs --status              # status, rules, version and last refresh
node install.mjs --help                # every option
```

On Windows you can also double-click `install.cmd`; on macOS/Linux,
`chmod +x install.sh && ./install.sh`. Both check that Node is present and pass the arguments to
`install.mjs`.

### Updates

When you open a T3 Code thread, the plugin checks (at most every 12 hours) whether there is a new
[release](https://github.com/alejandroxv/t3-orchestrator-optimizer/releases) and asks whether to install
it; your rules and settings are kept. To do it by hand (the only way on Linux):

```bash
node ~/.config/opencode/delegations.mjs update            # --dry-run only checks
```

`"checkUpdates": false` in `abliterated-optimizer.json` turns the automatic check off.

### Portable package (another PC, no git)

```bash
node package.mjs    # creates dist/t3-orchestrator-optimizer-<version>.zip
node package.mjs --out ../builds --force   # another output folder, overwriting a previous build
node package.mjs --no-zip                  # only the folder, without compressing it
```

Copy the ZIP to the other machine, unzip it and run `install.cmd` (Windows) or `./install.sh`.
The ZIP contains no tests, none of your data and no credentials.

### What the installer touches

Always with a `.bak-<date>` backup before modifying an existing file:

| Where | What |
|---|---|
| `~/.config/opencode/` | `refuseless` provider in `opencode.json`, plugin, `executor*.md` subagents, settings, rules, CLI, web interface, MCP and hook |
| `~/.pi/agent/` | Only with `--pi`/`--all`: provider in `models.json`, extension, subagents and settings |
| `~/.t3/userdata/settings.json` | Registers the `delegations` MCP server (without touching your other servers; an older `delegaciones` entry of this install is replaced) |
| `~/.claude/settings.json` | Adds a `PreToolUse` hook (keeps your other hooks) |
| `~/.refuseless-models/` | Copy of the refresh script + `Refuseless-Models-Refresh` scheduled task (or a `cron` line) |

> **File names.** The internal artifacts are named in English, in line with the code:
> `abliterated-optimizer.js`/`.json` (plugin and settings), `delegations.json` (rules),
> `delegations.mjs` (CLI), `session-context.json`, `capabilities.json`, `destinations.json`,
> `delegations-ui.json` and the `plans/` folder. If you come from an earlier version (Spanish
> names: `delegar-abliterated.*`, `delegaciones.json`, `contexto-sesion.json`,
> `capacidades.json`, `planes/`), the installer and the plugin itself **migrate** the files on
> start and accept the old configuration keys during the transition; you lose no rules, plans or
> settings.

Your rules (`delegations.json`), your hand-added models and the rest of your settings are **never
overwritten**. If you already had an earlier version (v1/v2), it is detected and replaced while
keeping your data.

---

<a id="api-key"></a>
## The Refuseless key

The key is **not written to `opencode.json`** (it holds `{env:REFUSELESS_API_KEY}`). It is looked
up in this order:

1. `--api-key KEY` when running the installer or the refresh;
2. the `REFUSELESS_API_KEY` environment variable;
3. the credential **T3 Code / OpenCode already store** (requires Node 22.5+);
4. OpenCode's `auth.json`;
5. Pi's `models.json`.

If you already added Refuseless as a provider in T3 Code, you don't have to do anything. If not, the
**initial setup** asks for the OpenCode provider (only Refuseless for now) and its key: when installing from
a terminal, or when opening Delegations (T3 panel or web interface). The key is checked, saved and the model
list is refreshed. Then it asks whether to restart T3 Code to apply the changes. To change it: **Delegations → Settings →
Refuseless key**, or from the terminal:

```bash
node install.mjs --set-key YOUR_KEY   # verifies it against the API and stores it
```

It is stored in `auth.json` (OpenCode), `models.json` (Pi) and as the user variable
`REFUSELESS_API_KEY` (`setx` on Windows; `export` in your shell profile on macOS/Linux). With
`--no-env` the environment is left alone. A key rejected by the API aborts the installation.

---

<a id="t3-code"></a>
## T3 Code integration

T3 Code runs OpenCode under the hood, so **the plugin works in T3 without anything else** as soon
as you restart T3. There are also four optional pieces, from less to more integration:

### 1. `delegations` MCP server (automatic)

Gives **every** T3 agent (Claude, Codex, OpenCode, Pi…) the tools `propose_plan`, `get_plan`,
`list_destinations`, `mark_task` and `cancel_plan`, so any thread can carry a task plan. The installer registers it only if it detects
T3. If you installed with `--no-mcp-t3`, or want to do it by hand, add this to
`~/.t3/userdata/settings.json` inside `mcpServers` (adjust the paths):

```json
"delegations": {
  "enabled": true,
  "transport": {
    "type": "stdio",
    "command": "C:\\Program Files\\nodejs\\node.exe",
    "args": ["C:\\Users\\YOUR_USER\\.config\\opencode\\mcp\\delegations-mcp.mjs"],
    "env": []
  }
}
```

Use the **absolute** path of `node` (`where node` on Windows, `which node` on macOS/Linux).

### 2. "Delegations" panel inside T3 (recommended)

T3 can load its interface from a folder ("Custom frontend"). The installer prepares a copy of T3's
interface with "Delegations" added in `~/.config/opencode/t3-frontend` and **switches T3 to it by
itself**:

- If T3 Code is **closed** while you install, it is set up right away.
- If T3 Code is **open**, a window asks whether to restart T3 now. With *Yes*, T3 closes, the
  panel is set up and T3 opens again by itself (conversations that are working at that moment are
  interrupted). With *No*, it is set up the next time you close T3. T3 only reads this setting
  when it starts, and overwrites it while it is running.

Then you have:

- **"Delegations"** in the right panel's launcher ("Open a surface"), with the `G` key;
- **`Ctrl+Alt+D`** to open or close it from anywhere.

It never replaces a custom frontend of your own, and it does this only once. If you go back with
*View → Restore Bundled Frontend*, it is not switched on again. The panel uses T3's theme colors,
and when T3 updates, the plugin re-syncs the folder by itself.

To do it by hand instead: *View → Use Custom Frontend…* (or `Ctrl+K` → "Custom frontend") and
choose `~/.config/opencode/t3-frontend` (on Windows: `C:\Users\YOUR_USER\.config\opencode\t3-frontend`).
Install with `--no-t3-panel` to prepare the folder without switching T3 to it.
`node ~/.config/opencode/t3/frontend-t3.mjs --activate` switches it on again after a restore.

### 3. Native panel (advanced)

Instead of being an overlay, "Delegations" can be a real tab of the right panel (it closes,
reorders and is remembered like the others). It downloads T3's source code for the same
version you have installed (about 150 MB) and its dependencies. Only Node and npm are needed; **git**
is used if it is there, and then the patch adapts better to new T3 versions. The installer offers to
build it (`--native-panel` does it without asking), or by hand:

```bash
node t3/native/build.mjs              # builds into ~/.config/opencode/t3-frontend-native
node t3/native/build.mjs --check      # does it need rebuilding after a T3 update?
node t3/native/build.mjs --launch     # in the background, with a progress window (Windows)
```

When it finishes, T3 switches to `~/.config/opencode/t3-frontend-native` by itself (right away if
T3 is closed, otherwise when you close it). When T3 updates, the panel is rebuilt by itself when you open a thread, and the
window reloads when it finishes (`"autoRebuildPanel": false` in `abliterated-optimizer.json` makes it
ask first). On Windows a window shows the rebuild: steps, live log, errors and a Retry button. The native panel is built from a clone of this repository; the portable ZIP does not
include `t3/native/`.

### 4. Claude Code hook (automatic)

With "Plan before executing" enabled, the hook prevents a **Claude**
thread in T3 from editing or running anything until there is a confirmed plan. Outside T3, or with
the setting off, it does nothing. Skipped with `--no-hook-claude`.

> If you set your own `CLAUDE_CONFIG_DIR` for Claude in T3, T3 stops reading
> `~/.claude/settings.json` and the hook does not apply: copy the `PreToolUse` entry there.

### Opening the web interface

- It starts by itself when you open T3 (and stops with it). The URL with the token is printed
  when you start it by hand and is stored in `~/.config/opencode/delegations-ui.json`.
- By hand: `node ~/.config/opencode/delegations-ui.mjs` (opens the browser). The plugin starts it
  with `--watch-parent`, which shuts it down when the OpenCode server that owns it dies.
- From the chat: ask "open the delegations interface"; the `open_ui` tool returns the URL and the
  agent can open it in T3's built-in browser.
- Executable (optional, Windows): `node build-exe.mjs` builds the interface into a single
  self-contained `dist/delegations.exe` that needs no Node install.

---

<a id="usage"></a>
## Daily use

**Rules.** The easiest way is the interface's **Rules** tab. With the CLI:

```bash
cd ~/.config/opencode
node delegations.mjs list
node delegations.mjs add --model refuseless/qwen4-35b-abliterated --type agent --destination executor-qwen4
node delegations.mjs add --model refuseless/kimi-k3.1-pro-abliterated --type external \
     --destination claudeAgent/claude-opus-5-5 --fallback agent:executor-kimi
node delegations.mjs disable --model refuseless/qwen4-35b-abliterated
node delegations.mjs validate
```

**Task plans.** Turn on "Plan before executing" in *Settings*. The orchestrator will have to
propose a plan (`propose_plan`); you review it in *Conversations → Task plan*, choose the
destination of each task and press **Run plan**. The tasks are launched as T3 subagents and their
status is tracked automatically. A plan can be reopened from the same view to edit it again.

**From the chat** (OpenCode / T3): the plugin also registers `list_rules`, `list_destinations`,
`list_capabilities`, `set_rule_enabled`, `set_destination` and `open_ui`, so you can ask the agent
to show or change the configuration without leaving the thread.

**Agents working in the same folder.** `node coordination.mjs claim <paths> --agent NAME` puts a
per-path lock on disk (`release`, `status`, `run`, `clean`; flags `--wait`, `--force`, `--note`,
`--no-pid`, `--all`). See [COORDINATION.md](COORDINATION.md).

> **Old names still work.** Earlier versions used Spanish public names: MCP server `delegaciones`
> and tools `proponer_plan`, `ver_plan`, `marcar_tarea`, `cancelar_plan`, `ver_destinos`; plugin
> tools `abrir_ui`, `ver_reglas`, `ver_capacidades`, `activar_regla`, `fijar_destino`; routes such
> as `/api/estado` or `/api/sesion/:id/plan/confirmar`; flags such as `--agente`, `--forzar`,
> `--salida`, `--sin-zip` or `--vigilar-padre`; `dist/delegaciones.exe`. They are all still
> accepted as aliases, and data files written by older versions are still read.

**Pause or resume** the delegation instantly, without restarting:

```bash
node install.mjs --disable
node install.mjs --enable
```

**Updating.** `git pull` and run `node install.mjs` again: it detects the previous installation and
replaces it while keeping rules, plans and settings.

---

<a id="uninstall"></a>
## Uninstalling

1. **Close T3 Code** if you use the panel: the uninstaller then puts T3 back on its original
   interface by itself. With T3 open, use *View → Restore Bundled Frontend* first.
2. Run the uninstaller from the repository folder:

   ```bash
   node install.mjs --uninstall          # OpenCode (and T3 Code)
   node install.mjs --uninstall --all    # OpenCode + Pi
   ```

   It removes the plugin and the extension, the subagents, the CLI, the interface, T3's MCP
   server, the Claude hook, the refresh scheduled task and `~/.refuseless-models`, leaving a
   `.bak-*` copy of what it deletes.

**What is kept on purpose** (in case you reinstall) and how to remove it for a full cleanup:

| What remains | Where | How to remove it |
|---|---|---|
| Refuseless models | `provider.refuseless` in `opencode.json`; `providers.refuseless` in Pi's `models.json` | Delete that entry by hand |
| Your plans and UI state | `plans/`, `session-context.json`, `destinations.json`, `capabilities.json`, `delegations-ui.json`, `tools-catalog.json` in `~/.config/opencode` | Delete them |
| Built native panel | `~/.config/opencode/t3-frontend-native` and the `%LOCALAPPDATA%\delegations-t3` cache | Delete the folders |
| Backups | `*.bak-*` next to each modified file | Delete them when you no longer need them |
| Stored key | `auth.json` (`refuseless` entry) and Pi's `models.json` | Delete the entry |
| Environment variable | `REFUSELESS_API_KEY` | See below |

```powershell
# Windows
[Environment]::SetEnvironmentVariable("REFUSELESS_API_KEY", $null, "User")
```

```bash
# macOS / Linux: delete the line “export REFUSELESS_API_KEY=…” from ~/.bashrc, ~/.zshrc or ~/.profile
```

---

<a id="security"></a>
## Privacy and security

- **No telemetry.** The only requests to the internet go to the Refuseless API (model list) and,
  only if you build the native panel (`t3/native/build.mjs`) or the `.exe` (`build-exe.mjs`), to
  GitHub and the npm registry.
- **The interface listens only on `127.0.0.1`**, requires a token and rejects requests with a
  different `Host`/`Origin`. It uses no CDN.
- **The key is not in `opencode.json`**, nor in the portable package, nor in this repository.
- The T3 Code and OpenCode databases are opened **read-only**.

Details and how to report a vulnerability: [SECURITY.md](SECURITY.md).

---

<a id="troubleshooting"></a>
## Troubleshooting

| Symptom | What to do |
|---|---|
| The Refuseless models don't show up | `node install.mjs --refresh` and restart (or *Refresh* in T3 → Settings → Providers). |
| No credential found | `node install.mjs --set-key YOUR_KEY` or set `REFUSELESS_API_KEY`. |
| The delegation doesn't kick in | `node install.mjs --status`: check that it is enabled and that the model has a rule or a pair. |
| The interface answers `401` | Open the full URL with `?t=…` (it is in `delegations-ui.json`) or regenerate it with `node delegations-ui.mjs --reset-token`. |
| T3 doesn't show "Delegations" | Close T3 Code and open it again (the panel is switched on when T3 closes). Otherwise run `node ~/.config/opencode/t3/frontend-t3.mjs --activate`, or check that *View → Use Custom Frontend…* points to `t3-frontend`. If T3 fails, *Restore Bundled Frontend*. |
| `parent_not_active` when delegating to Claude | A transient T3 error: retrying once works. |

To debug: `OPENCODE_ABLITERATED_OPTIMIZER_DEBUG=/path/optimizer.log` (OpenCode) or
`PI_ABLITERATED_OPTIMIZER_DEBUG` (Pi). More cases in [REFERENCE.md](REFERENCE.md#troubleshooting).

---

<a id="development"></a>
## Development and tests

```bash
npm run test:all    # the 12 suites (≈1880 tests); they need Node 22.5+
npm test            # only the main suite (CLI + installer)
```

The tests work in temporary folders and do not touch your configuration. The repository layout,
the interface's API and the internal details are in [REFERENCE.md](REFERENCE.md#repo-structure);
how to contribute, in [CONTRIBUTING.md](CONTRIBUTING.md).

---

<a id="interface-language"></a>
## Interface language

The interface — web UI, T3 panel, CLI, installer and the notices shown in the chat — follows **T3
Code's language**: Spanish if T3 Code is set to Spanish (any variant) or to Catalan, Basque or Galician, English otherwise. If T3 is set to follow
the system, or T3 is not installed, it follows the **operating system's language**. To force one, set
`ABLITERATED_OPTIMIZER_LANG=es` or `ABLITERATED_OPTIMIZER_LANG=en`. The prompts sent to the models
are in English, and the models answer in the language you write in. Details in
[REFERENCE.md](REFERENCE.md#interface-language).

---

<a id="license"></a>
## License

[MIT](LICENSE) © 2026 Alejandro.

Independent project: not affiliated with OpenCode, Pi, T3 Code, Refuseless or Anthropic, and the
prices quoted are indicative (always check Refuseless's). The names of those products belong to
their owners.
