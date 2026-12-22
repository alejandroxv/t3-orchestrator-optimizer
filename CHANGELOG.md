# Changelog

Format based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[SemVer](https://semver.org/).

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
