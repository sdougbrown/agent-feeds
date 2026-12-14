# Architecture

agent-feeds turns any agent harness session into an event-driven subscriber: long-lived external commands push asynchronous events into the session, delivered as `<feed>` elements the model treats as untrusted input.

The concept and manifest schema come from [poo](https://github.com/sdougbrown/poo)'s feeds; this repository packages the runtime for the harnesses [avenor](https://github.com/sdougbrown/avenor) supports.

## Layering

```
packages/core        The runtime: manifest loading, feed process lifecycle,
                     stdout protocol, filters, bounded queues, control server.
                     No harness knowledge.
        │
        ├── packages/mcp          MCP server (stdio): feeds_status, feeds_check.
        │                         Hosts the runner + loopback control server.
        │                         Consumed by Claude Code, Codex, Antigravity.
        │
        ├── packages/pi           Pi extension: runner in-process, push delivery.
        │
        └── packages/opencode     OpenCode plugin: runner in-process, poll-only.
                     │
marketplace/plugins/agent-feeds   Distribution shell: one directory carrying
                                  .claude-plugin/, .codex-plugin/,
                                  .antigravity-plugin/ manifests side by side,
                                  plus hooks/ and sidecars/ that drain the
                                  control server out of process.
```

## How delivery works

Every harness gets the same two tools (`feeds_status`, `feeds_check`) and degrades upward by capability:

1. **Poll (everywhere):** the model calls `feeds_check`, which drains the queue and returns `<feed name="..." from="...">` elements.
2. **Hook injection (Claude Code):** SessionStart / UserPromptSubmit hooks POST the control server's `/drain` and return the events as `additionalContext`.
3. **Push (Claude Code, pi, Antigravity sidecar):** the adapter sends events to the running session.

The runner is the single source of truth for the queue; adapters choose whether they also consume the push callback.

## How manifests are registered with a session

There is no per-session registration — manifests are discovered at runner boot. `AGENT_FEEDS_PATH` overrides everything; otherwise the nearest `.agents/feeds/` above the working directory loads as **project scope** (entries must be `optional: true` — a repo offers feeds, nothing runs until `feeds_subscribe`), and the user's `$XDG_CONFIG_HOME/agent-feeds/feeds/` loads as user scope. User-scope manifests may also name **commands** whose stdout is a manifest (poo's `feeds.commands`, evaluated at boot; user scope only — project manifests never run code). Schema errors and duplicate names across scopes fail the load and name the offending file.

## The control server

Out-of-process consumers (hook scripts, sidecars) cannot reach into the MCP server's memory, so the MCP server runs a loopback-only HTTP control server and records its URL in a well-known state file (`$XDG_CACHE_HOME/agent-feeds/agent-feeds.json`). Endpoints: `GET /status`, `POST /drain`, `POST /drain/<name>`.

State files are session-scoped: each control server binds to its session through the hooks (which carry the session id and a same-harness ancestry proof) and writes `agent-feeds-<sessionId>.json`; drains are guarded, so concurrent sessions on one machine never steal each other's events. Callers without a session id in their hook input (legacy) keep single-session semantics against an unbound server.

Codex binds through a background hook because its MCP process does not receive a thread ID. The hook claims the server with its session ID and parent chain.

## What v1 does not have (yet)

- Durable restore of subscriptions across restarts (subscriptions are process-lifetime).
- Timer feeds, state/view feeds, MCP resource feeds, image payloads.
- YAML/TOML manifests (JSON only).
- A decision-model-backed question filter in the MCP server (the decider hook exists in core; the MCP server passes it through unfiltered).

## Design decisions

- **Claude Code push** uses the [live session](adapters.md#claude-code). The MCP server uses `CLAUDE_CODE_SESSION_ID` to publish only the session file. The plugin long-polls `POST /poll` with that ID. Only a wake feed can release a batch. The runner reserves the batch so a concurrent prompt or tool cannot drain it again.
- **Delivery receipt:** the plugin reports acceptance through `POST /settle`. Refusal or a missing receipt after 30 seconds returns inputs to their original bounded queues. A lost receipt can cause a repeat delivery.
- **Codex push** uses the same session-bound poll and receipt. Codex schedules delivery through `codex queue`. If another hook already holds the poll or batch, the new hook exits.
- **No `until_job` end condition, ever.** It binds to poo's job system, which other harnesses lack. `once` (stop after first delivered input) covers the self-terminating case; for "stop when the work is done," the model unsubscribes itself — it has the context a job reference was only approximating.
