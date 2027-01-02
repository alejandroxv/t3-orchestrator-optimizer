# Changelog

Format based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[SemVer](https://semver.org/).

## [3.3.0] — 2027-01-02

### Added

- **Initial setup.** While there is no key, the T3 panel, the web interface and the installer (in a
  terminal) ask for the OpenCode provider (only Refuseless for now) and its API key.
- **Restart after changing the key.** Once saved, they ask whether to restart T3 Code to apply the changes.

### Fixed

- A Refuseless key stored by T3 Code or OpenCode in `opencode.db` was reported as missing in Settings.

## [3.2.0] — 2027-01-02

### Added

- **Rules for conversations with any provider.** The conversation model of a rule can be any model of the
  providers T3 Code has installed and enabled (Claude, Codex, Antigravity…), not only those in
  `opencode.json`, and the rule applies there too:
  - Claude threads in T3: the Claude Code hook blocks the work tools and only lets `delegate_task` go to
    the rule's destination or its Plan B.
  - Other providers have no hooks: the `delegations` MCP gives them the rule as an instruction.
- **Refuseless key from the interface.** Settings → “Refuseless key”, in the T3 panel and in the web
  interface, checks the key, saves it and refreshes the models. `install.mjs --set-key -` reads it from stdin.

### Changed

- **New providers show up by themselves**, as conversation model and as destination. The native panel uses
  T3's live list; `destinations.json` is brought up to date when a T3 thread or the web interface opens.
  Models come from what each provider reports, not only from T3's manifest.
- Providers that are not installed are no longer offered, even if `settings.json` mentions them.

### Fixed

- An executor whose model Refuseless no longer offers (`executor-qwen4` and `qwen4-35b`) is moved to one that
  exists, on each refresh and installation.
- macOS/Linux: saving a new key replaces the one this package had written in the shell profile.

## [3.1.0] — 2027-01-02

### Changed

- **English public names everywhere.** The old Spanish names are still accepted as aliases, so
  existing setups, scripts and threads keep working:
  - MCP server `delegaciones` → `delegations` (the installer replaces the old entry of this
    install in T3's `settings.json`; uninstall removes both). Its tools: `proponer_plan` →
    `propose_plan`, `ver_plan` → `get_plan`, `marcar_tarea` → `mark_task`, `cancelar_plan` →
    `cancel_plan`, `ver_destinos` → `list_destinations`; tool arguments in English (`tasks`,
    `title`, `destination`, `fallback`, `status`…), old Spanish arguments accepted.
  - OpenCode plugin tools: `abrir_ui` → `open_ui`, `ver_reglas` → `list_rules`,
    `ver_capacidades` → `list_capabilities`, `activar_regla` → `set_rule_enabled`,
    `fijar_destino` → `set_destination`, plus the same plan tools as the MCP server.
  - Web interface routes: `/api/state`, `/api/validate`, `/api/catalog`, `/api/destinations`,
    `/api/capabilities`, `/api/export`, `/api/conversations`, `/api/session/:id/plan/confirm`
    (`/cancel`, `/reopen`, `/status`), `/api/session/:id/task/:taskId`, `/api/rule`,
    `/api/import`, `/api/settings`, `/api/open-folder`, `/api/shutdown`, `/t3/session`… (were
    `/api/estado`, `/api/sesion/…`, `/api/regla`, `/api/ajustes`…).
  - CLI: `coordination.mjs` commands `claim`, `release`, `status`, `run`, `clean` and flags
    `--agent`, `--wait`, `--force`, `--note`, `--no-pid`, `--all`; `package.mjs` `--force`,
    `--out`, `--no-zip`; `delegations-ui.mjs` `--watch-parent`; `t3/native/build.mjs`
    `--notify`, `--check`, `--destination`, `--save-patch`, `--sourcemaps`, `--job`;
    `t3/frontend-t3.mjs` `--destination`, `--status`, `--force`.
  - Executable: `dist/delegaciones.exe` → `dist/delegations.exe` (and `delegations.vbs`).
  - Destination ids and plan B prefixes are written as `agent:`, `model:`, `external:`
    (`agente:`, `modelo:`, `externo:` still read); capability sources are `manifest` and
    `catalog` (were `manifiesto`, `catalogo`).
- **Interface language follows T3 Code.** The web interface, the native T3 panel, the CLI, the
  installer and the notices shown in the chat are in Spanish when T3 Code is set to Spanish and in
  English otherwise (any Spanish variant, and Catalan, Basque and Galician, give Spanish). When T3 follows the system (`auto`) or is not installed, the operating
  system's language is read directly (Windows registry, macOS `AppleLanguages`, then
  `LC_ALL`/`LANG`, then `Intl`). Override with `ABLITERATED_OPTIMIZER_LANG=es|en`.
- **Prompts are English only.** Everything a model reads (agent prompts, injected instructions,
  tool descriptions and results, plan prompts, `executor*.md` agents, the `manage-delegations`
  skill) is in English; the models are told to reply in the user's language.
- **`REFERENCE.md`** (English) replaces `REFERENCIA.md`.
- **The "Delegations" panel turns itself on in T3 Code.** There is no need for View → Use Custom
  Frontend… any more. The installer, the plugin and `t3/native/build.mjs` save the panel as T3's
  frontend while T3 is closed. If T3 is open, a dialog offers to restart T3 now (it closes, applies
  and reopens by itself); otherwise it waits for T3 to close. This happens once: a
  later Restore Bundled Frontend is respected, and another custom frontend is never replaced.
  New flags `--no-t3-panel` (installer) and `--activate`, `--auto-activate`, `--prefer-native`,
  `--wait`, `--deactivate` (`t3/frontend-t3.mjs`). The uninstaller puts T3 back on its own
  interface when T3 is closed. An old `t3-frontend-nativo` folder is renamed to
  `t3-frontend-native`.
- Data files written by older versions (plans, session context, capabilities, destinations,
  UI state, coordination claims…) are still read: legacy Spanish keys are migrated on read.

### Added

- **Automatic cleanup of what is completed** (setting `cleanupAfter`, "Delete what is completed" in
  both interfaces): after the days (`"30d"`) or hours (`"12h"`) you choose, or never (default).
  It deletes OpenCode subtasks that ended well and finished or cancelled plans; never main
  conversations, nor anything that failed, was interrupted or is still running.
- **Progress window for the native panel rebuild (Windows)**: steps, live log, errors and Retry.
  `t3/native/build.mjs --launch` opens it from the command line.
- **The native panel builds without git or corepack.** Without git, `t3/native/build.mjs` downloads
  the tag's archive from GitHub and applies the patch itself; without corepack (Node 25+ no longer
  ships it), pnpm runs through `npx`. `--no-git` forces the first. The installer offers the build
  in an interactive terminal, or starts it with `--native-panel`.
- **The installer installs OpenCode 2.x if it is missing** (`npm install -g @opencode/cli`) and enables
  its provider in T3 Code, which ships it disabled. An installed OpenCode is never replaced and a
  provider you disabled stays disabled. `--no-opencode-cli` skips both.
- **The native panel rebuilds by itself when T3 is updated**, without a question, while T3 is using it.
  With `"autoRebuildPanel": false` in `abliterated-optimizer.json` it asks, as before.
- **New versions are offered.** When a T3 thread opens, at most every 12 hours, the latest GitHub release
  is checked; if it is newer, a dialog asks (Windows and macOS) and, with Yes, installs it with the
  options of your last installation. `node delegations.mjs update` does it by hand, on any system.
  `"checkUpdates": false` turns it off.
- Native panel: "New rule" without write access was just greyed out. It now offers to enable writing
  right there and, once accepted, opens the editor.
- The installer leaves the destination catalog (`destinations.json`) ready.
- **Settings backup on every native panel rebuild**, in `<config>/backups/t3-rebuild-<date>/` (last
  10). When it finishes, missing or broken files are restored, and rules saved by a pre-3.1 panel in
  `delegaciones.json` after the migration are recovered.

### Fixed

- The destination catalog had no Claude models on a fresh T3 Code: providers T3 turns on by default
  are not in `settings.json`. They are now read from T3's provider state (enabled and installed).
- Windows without Git Bash: the Claude Code hook failed to start and blocked every tool call. It is
  registered with `command` + `args`, without a shell; run the installer again to update it.
- Web interface: after `POST /api/shutdown`, a kept-alive connection could still be answered by the
  closed server.
- After a T3 update, the rebuild was not offered if the panel had been built before 3.1 (its
  fingerprint has the old Spanish name) or if T3 had gone back to its own interface.
- Importing rules exported by a version before 3.1 (Spanish keys) rejected all of them.
- A rebuild whose process died blocked new ones for 30 minutes.
- Native panel: the Rules, Settings, Catalog and Destinations tabs rendered nothing.
- Native panel: the import notice and the missing-agent warning crashed (undefined variables).
- Plugin: wrong label shown for external destinations.
- Installer: bug when writing the API key to the Unix shell profile (macOS/Linux).
- Web interface: reopening a plan did not work.
- Native panel: edits to a task's title, destination or fallback were lost.
- `t3/native/build.mjs` did not print where the panel was left (the message was unreachable).

## [3.0.0] — first public release

### Includes

- OpenCode plugin and Pi extension: blocks work tools in sessions with an *abliterated* model and
  delegates to the regular model, another subagent or another T3 Code provider.
- Per-model rules (`delegations.json`) with three kinds: `agente`, `modelo` and `externo`, plan B
  and automatic fallback on refusals.
- Local web interface (rules, settings, models, destinations, conversations and plans), with
  automatic start and stop alongside T3 Code.
- Task plans in `.md` files with prior confirmation ("Planificar antes de ejecutar", i.e. plan
  before executing), run as T3 Code subagents.
- T3 Code integration: `delegaciones` MCP server, "Delegaciones" panel (custom frontend and native
  variant) and Claude Code hook.
- Automatic refresh of the Refuseless model list every 6 hours.
- Installer with migration from v1/v2, uninstaller and portable package (ZIP).

### Changes from the private version

- The project is renamed **t3-orchestrator-optimizer** (formerly `delegar-abliterated`), and its
  internal artifacts move to English (`abliterated-optimizer.js/.json`, `delegations.json`,
  `delegations.mjs`, `session-context.json`, `capabilities.json`, `destinations.json`, `plans/`).
  Old installations are migrated automatically (files and keys), without losing rules or plans.
- Consistent English internal names: `install.cmd/.sh`, `package.mjs`, `coordination.*`,
  `COORDINATION.md`, `t3/native/`, `docs/screenshots/`, `executor*.md` agents,
  `ABLITERATED_OPTIMIZER_*` and `*_T3_DB` environment variables, `GET /api/t3-native` and
  `POST /api/t3-native/rebuild` routes, `{port, token}` state in `delegations-ui.json`,
  `.coordination/` and `claims/`. The old names (files, `puerto` keys, `DELEGAR_*` variables and
  `--limpiar-paquetes`) are still accepted and the installer removes the obsolete ones.
- MIT license.
- Screenshots redone with demo data.
- Documentation reorganized: entry-point README, `REFERENCIA.md`, `SECURITY.md`. The README is
  in English (`README.md`) and Spanish (`README.es.md`); `REFERENCIA.md` is in Spanish.
- The legacy-alias test for `destinations --check` no longer depends on the T3 Code installed on
  the machine running the suite.
- Abliterated → regular twin pairs are recomputed automatically on every model refresh, and the
  model refresh also runs when T3 Code starts (not just every 6 h).
- Detects downed models (`503 model_unavailable`): temporary quarantine and retry on a healthy
  destination, instead of failing the plan.
- `deepseek-v4.1-flash-1017-abliterated` (an id that doesn't exist in the API) is replaced by the
  real id `deepseek-v4.1-flash-abliterated`; `deepseek-v4.1-flash-1214` and `kimi-3.1-pro-fast` are
  added to the offline fallback list.
