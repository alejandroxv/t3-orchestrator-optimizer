# Security

## Reporting a vulnerability

Don't open a public issue. Use GitHub's private advisory:
**Security → Report a vulnerability** in this repository
(<https://github.com/alejandroxv/t3-orchestrator-optimizer/security/advisories/new>).

Include which version you use, how to reproduce it and what its impact is. I'll try to reply
within a few days; this is a personal project with no dedicated security team.

## What data it touches and where it stores it

| Data | Where | Notes |
|---|---|---|
| Refuseless key | OpenCode's `auth.json`, Pi's `models.json` and the `REFUSELESS_API_KEY` user variable | **Only** if you pass it with `--api-key`/`--set-key`. Never in `opencode.json` (which uses `{env:REFUSELESS_API_KEY}`), nor in the portable package, nor in the repository. |
| Credential stored by T3 Code | `~/.local/share/opencode/opencode.db` (`credential` table) | It is **read** (read-only) so it doesn't ask you for the key again. It is not copied anywhere. |
| Web interface token | `delegations-ui.json` in the configuration folder | Protects the local interface. `node delegations-ui.mjs --reset-token` regenerates it. |
| T3 Code threads and OpenCode sessions | `~/.t3/userdata/statev2.sqlite`, `opencode.db` | Opened **read-only** for the Conversaciones (Conversations) tab and to follow the plans. |
| Task plans | `plans/` and `session-context.json` in the configuration folder | Local files; they contain the prompts of your tasks. |

## Network

- **No telemetry.** The runtime only calls the Refuseless API (`/v1/models`) for the model list and
  T3 Code's local MCP server.
- `t3/native/build.mjs` (optional) downloads T3 Code's source code from GitHub and its
  dependencies from npm. `build-exe.mjs` (optional) may download `postject` with `npx`.

## Local web interface

- It listens **only on `127.0.0.1`**; it is not reachable from the network.
- It requires the token in the URL (`?t=…`) or in the `X-Token` header, compared in constant time.
- It rejects foreign `Host`/`Origin` (`403`) and bodies that aren't `application/json` (`415`).
- It sends no CORS headers except on `/t3/sesion`, which only answers T3's app origin.
- It can only be embedded by T3's desktop app (`frame-ancestors t3code: t3code-dev:`).
- `--no-token` disables the token: use it only in trusted environments.

## What it modifies outside its folder

`~/.t3/userdata/settings.json` (MCP server), `~/.claude/settings.json` (`PreToolUse` hook) and the
scheduled task / `cron` job for the model refresh. Always with a prior `.bak-*` copy and without
touching other entries; `node install.mjs --uninstall` reverts it. See
[README → Desinstalación](README.md#desinstalacion) (the README is in Spanish; "Desinstalación" =
uninstall).
