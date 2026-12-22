# Research: running the plan with T3 threads (visible subagents, any provider)

> **Implemented** (plugin, `planT3Threads` setting; formerly `planHilosT3`). Validated against a real OpenCode 2.5.1 with a
> simulated T3 MCP: credential read via `transform`, server identified from `session.get`'s
> `permissions`, `parent_not_active` → parent turn → launch from the hook in ~30 ms.

Date: 2026-12-15. T3 Code desktop installed (`server.asar`), OpenCode 2.5.1.

## What happens today

- The watcher launches each task with `api.session.create({ parentID })`: an **OpenCode child
  session**. T3 doesn't see it, because it isn't born from a tool call inside a run, so it doesn't
  show up under *Subagents*.
- The task launcher (then `spawnDeTarea`, now `spawnOfTask`) only looks at the **task's** destination. With the task set to `auto` it ignores
  the conversation's fixed destination and falls back to the rules. Evidence: child
  `ses_d85fb7725ff…` (a task to investigate the plugin↔T3 bridge) ran with the **`ejecutor`** agent
  (the old name of `executor`), not with
  `claudeAgent/claude-opus-5-5` (`session_v2.agent = "ejecutor"`, `model = NULL`). Also, an
  `external:` destination stops the parallel batch. Result: today a plan **cannot** run tasks with
  Claude, Codex or Antigravity in parallel.
- The child does not inherit T3's MCP catalog. It noted this itself: "The T3 MCP namespace is no
  longer available".

## How T3 connects its MCP to OpenCode

Source: `server.asar` (`OpenCode2Adapter` adapter).

1. For each thread, T3 calls `mcp.add({ server: "t3-code-" + sha256(threadId).hex[:16],
   location: { directory }, config: { type: "remote", url: <origin>/mcp,
   headers: { Authorization: <thread credential> } } })`.
   - Verified: thread `1b7367ba-…` → `t3-code-980642d5d620c9d7`.
2. In the thread's OpenCode session it sets the permission rules `deny t3-code-*` and
   `allow t3-code-<hash>_*`.
   - They live in `session_v2.permission`. It is the exact way to tell which MCP server belongs
     to each session, even with several threads in the same folder.
3. `delegate_task` is `actsAsCaller`: the subagent's parent is the credential's thread. The
   session created by the `t3` CLI (`issueMcpClientSession`, no thread) is **not** suitable for
   creating a thread's subagents.
4. `assertLiveCaller`: if the calling thread has no active run **and** no pending background
   subagents, it fails with **`parent_not_active`**.
   - Runs started by the provider also count: T3 creates them as *wake runs*
     (`createdBy: "agent:provider"`, fixture `opencode2_background`).
   - This very thread has runs without a user message (watcher and child results).

## Proof of concept (isolated, in the scratchpad)

A separate `opencode serve` was launched (temporary XDG_*, without touching T3's OpenCode), with
a test plugin and a fake MCP server. The MCP was registered the way T3 does it (`PUT
/api/experimental/mcp/:server?location[directory]=…`). Results:

| Route from the plugin | Result |
|---|---|
| `api.mcp.transform(ed => ed.list())` | ✅ Returns `["t3-code-…", { type: "remote", url, headers: { Authorization: "Bearer …" }, oauth: false }]`. The callback fires on every change, so the credential stays up to date. |
| `api.mcp.list()` | Only `{ name, status }`, no credential. |
| `api.tool.list()` | Includes `t3-code-…_delegate_task` **with `execute`**, but it requires the internal context of a call (`messageID`, `callID`…): "Unable to execute". Fragile, so discarded. |
| OpenCode HTTP `/api/mcp` | No credential. |

The fake MCP received `Authorization: Bearer <credential>` on `initialize` and `tools/list`. With
the url and the credential, the plugin can speak MCP (JSON-RPC over HTTP) directly to T3 **as the
thread**.

## Proposed design

1. **T3 bridge in the plugin.**
   - `api.mcp.transform` stores `{ server → { url, authorization } }`.
   - Each session's server comes from its `allow t3-code-<hash>_*` rule (`session_v2.permission`,
     or whatever the session API exposes).
   - Minimal MCP client: `initialize` → `tools/call`, honoring `mcp-session-id` and
     `mcp-protocol-version`.
2. **Launch tasks as T3 subagents.**
   - When the plan is confirmed, the watcher opens a parent turn (`session.prompt`; T3 records it
     as a run). During that turn the plugin calls `delegate_task`
     (`{ task, target: { providerInstanceId, model }, mode: "async", clientRequestId }`) for each
     task in the batch.
   - While children are pending, the parent stays "alive" and more can be launched.
   - Any provider works: `external:` goes straight through; `agent:X` / `model:` are translated
     to OpenCode's `providerInstanceId` and the agent's model (frontmatter).
   - The task's `auto` destination inherits the conversation's fixed destination. This fixes the
     problem above.
3. **Registry and status.**
   - The task stores the T3 taskId instead of the child session (`childSession`); the
     anti-duplicate lock uses it the same way.
   - The watcher queries `task_status` with the same credential and marks `done`/`error`
     without depending on the model.
   - T3 wakes the parent with the result (wake run), which is how the next series gets launched.
4. **Fallback.** Without T3's MCP (plain OpenCode, Pi) or on capability errors, the current route
   with `session.create` is used, noted in the log.

Risks and points to verify during implementation:

- The turn the watcher opens may end before `delegate_task` is called. Launch from that turn's
  own hook and retry if `parent_not_active` comes back.
- The credential rotates when T3 reopens the session: always read it from the latest `transform`
  callback.
- Switching to T3 brings in `delegate_task`'s limitations (for example `capability_denied` in
  restricted modes).

## Phase 2 — outside OpenCode: any T3 thread (implemented)

Phase 1 only worked with an OpenCode thread as orchestrator: the plugin needs the thread's MCP
credential. For Claude, Antigravity, Pi… everything was moved out of OpenCode:

- **`delegations` user MCP** (`mcp/delegations-mcp.mjs`; called `delegaciones` in older
  versions), registered with
  `t3_mcp_server_update`. T3 hands it to all agents. Claude, Pi, Muse and the ACPs receive
  `T3CODE_THREAD_ID` and their stdio MCPs inherit it; with OpenCode, T3 launches the MCP with only
  its `env` (no thread), so there it offers no tools and the plugin takes over.
- **Watcher in the UI server** (`lib/plan-t3.mjs`). An external process can't call
  `delegate_task` as the thread: the `t3` CLI opens its own MCP session, not the thread's. So the
  watcher sends the order to the thread with `t3 thread send` (without going through cmd.exe: the
  child threads' ids contain `%`). It follows it in the `orchestration_v2_projection_subagents`
  table of `statev2.sqlite` (read-only). That table holds the parent's `thread_id`,
  `child_thread_id`, `status` and, in the payload, `title`, `prompt` and `result`, also for the
  provider's native subagents. The `[plan-id …]` mark in the text or the `[plan tN]` title
  identifies the task.
- **Claude Code PreToolUse hook** for `alwaysPlan` (formerly `planificarSiempre`; T3's Claude threads load
  `~/.claude/settings.json`).
- If the MCP starts the UI, it does so through an intermediate process: if it hangs directly from
  the MCP, it dies when the agent's session closes (the process tree is killed).

E2E with real T3 (2026-12-15): a Haiku subagent proposed a plan through the MCP and it was
confirmed via the API. The watcher sent the order and the model launched `[plan t1] Eco OK` on
`claudeAgent/claude-haiku-5-5`. The watcher matched it by the mark and the plan ended
`finished`.
