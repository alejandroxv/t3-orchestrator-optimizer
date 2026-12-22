---
name: manage-delegations
description: Manages the abliterated-optimizer plugin's delegation from the T3 Code or OpenCode chat. Lists the rules and the destinations, shows a conversation's plan, shows the models' capabilities (vision, reasoning, tools, price and source), sets a conversation's destination, enables or disables a rule and opens the visual interface in T3's Browser panel. Use it when the user wants to see or change the delegation configuration without leaving the chat.
---

# Managing delegations from the chat

The `abliterated-optimizer` plugin registers these tools in the chat (nothing extra has to be
installed). They are for administering the delegation configuration **without leaving the thread**
and without depending on an external web window.

Reply to the user in the language they use.

## Source of truth

The configuration lives in files in the OpenCode folder (`delegations.json`,
`destinations.json`, `session-context.json`, `plans/`). These tools **read and write those same
files**, so the chat and the web interface never get out of sync. The **visual interface remains
the source of truth for the global view** (full rules table, Conversations tab, model catalog):
use it with `open_ui` when everything has to be seen together.

## Available tools

| Tool | What it does | Modifies? |
|---|---|---|
| `list_rules` | Lists the delegation rules (id, model, destination, type, enabled). | No |
| `list_destinations` | Lists the destination catalog with its internal ids (`auto`, `agent:<name>`, `external:<prov/model>`). | No |
| `get_plan` | Shows this conversation's task plan (status, tasks, destination). | No |
| `list_capabilities` | Lists the models' capabilities (capabilities.json): vision, reasoning, tools and price, with their source (api/catalog/manifest/fallback) and the ones inferred from the catalog marked. | No |
| `set_rule_enabled` | Enables or disables a rule by id. Omit `enabled` to toggle. | Yes (`.bak-*` copy) |
| `set_destination` | Sets this conversation's destination (`auto`, `agent:`, `model:`, `external:`). It overrides the rules. | Yes |
| `open_ui` | Opens the visual interface and returns its URL with token. | No (starts the UI if it is not running) |
| `propose_plan` | Proposes a task plan (draft until the user confirms it). | Yes |
| `mark_task` | Marks a plan task as `running`, `done` or `cancelled`. | Yes |
| `cancel_plan` | Cancels this conversation's plan (or the one of `sessionId`): it becomes `cancelled` and is not executed. | Yes |

The old names (`ver_reglas`, `ver_destinos`, `ver_plan`, `ver_capacidades`, `activar_regla`,
`fijar_destino`, `abrir_ui`, `proponer_plan`, `marcar_tarea`, `cancelar_plan`) and the old
prefixes (`agente:`, `modelo:`, `externo:`) are still accepted, but use the new ones.

## Recommended flow

1. **Read before writing.** For "how is delegation configured?", call `list_rules`
   and `list_destinations`. For "where does the plan stand?", call `get_plan`.
2. **Simple mutations.** For "disable rule X", call `set_rule_enabled` with the id that
   `list_rules` returned. For "delegate everything to Claude in this chat", call `set_destination` with
   an id from `list_destinations` (e.g. `external:claudeAgent/claude-opus-5-5`); `auto` hands
   control back to the rules.
3. **Seeing the interface inside T3.** The integrated way is the **"Delegations"** entry of the
   surface launcher in T3's right panel (or **Ctrl+Alt+D**). It appears if T3 uses the
   custom frontend `~/.config/opencode/t3-frontend`, which is enabled once with View → Use Custom
   Frontend… If the user does not see it, explain that step to them.
4. **Seeing the interface (alternative).** For "show me the UI", call `open_ui` and **then** call
   `preview_open` with the returned URL: that shows it inside T3 Code's Browser panel (it accepts
   `http` from `127.0.0.1`). If `preview_open` is not in your catalog, give the URL to the user so
   they can open it in their browser.

## Notes

- Changes are **live**: the plugin re-reads the files by `mtime`, so enabling a
  rule or setting a destination takes effect from the next delegation, without restarting OpenCode.
- `set_rule_enabled` and `set_destination` make a **backup copy** (`.bak-*`) before writing.
- These tools are internal to the plugin (`INTERNAL_ALLOWED`): the orchestrator can call them without
  being blocked, even if there is a draft plan.
- If `list_destinations` warns that there is no catalog, generate it with `delegations.mjs destinations
  --refresh` (or from the interface, Destinations tab).
