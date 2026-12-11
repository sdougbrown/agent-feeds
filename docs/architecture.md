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
3. **Push (pi, Antigravity sidecar):** events are injected into the session the moment they arrive.

The runner is the single source of truth for the queue; adapters choose whether they also consume the push callback.

## How manifests are registered with a session

There is no per-session registration — manifests are discovered at runner boot. `AGENT_FEEDS_PATH` overrides everything; otherwise the nearest `.agents/feeds/` above the working directory loads as **project scope** (entries must be `optional: true` — a repo offers feeds, nothing runs until `feeds_subscribe`), and the user's `$XDG_CONFIG_HOME/agent-feeds/feeds/` loads as user scope. User-scope manifests may also name **commands** whose stdout is a manifest (poo's `feeds.commands`, evaluated at boot; user scope only — project manifests never run code). Schema errors and duplicate names across scopes fail the load and name the offending file.

## The control server

Out-of-process consumers (hook scripts, sidecars) cannot reach into the MCP server's memory, so the MCP server runs a loopback-only HTTP control server and records its URL in a well-known state file (`$XDG_CACHE_HOME/agent-feeds/agent-feeds.json`). Endpoints: `GET /status`, `POST /drain`, `POST /drain/<name>`.

State files are session-scoped: each control server binds to its session through the hooks (which carry the session id and a same-harness ancestry proof) and writes `agent-feeds-<sessionId>.json`; drains are guarded, so concurrent sessions on one machine never steal each other's events. Callers without a session id in their hook input (legacy) keep single-session semantics against an unbound server.

Harnesses whose hooks cannot inject context (Codex) write drained events to a spool file instead; `feeds_check` merges the spool back so nothing is lost.

## What v1 does not have (yet)

- Durable restore of subscriptions across restarts (subscriptions are process-lifetime).
- Timer feeds, state/view feeds, MCP resource feeds, image payloads.
- YAML/TOML manifests (JSON only).
- A decision-model-backed question filter in the MCP server (the decider hook exists in core; the MCP server passes it through unfiltered).

## Design decisions

- **`on_idle: wake` is a real delivery path, driven live for Claude Code.** The plugin wakes an open-but-idle session itself — no broker needed. The recipe: hooks carry the session id (stdin) and a parent-chain proof of same-harness ancestry; the control server binds, guards its drains by session, and records the busy heartbeat (`UserPromptSubmit`/tool hooks set busy, the `Stop` hook clears it); the MCP server's wake loop fires when events are queued and the session is not busy — `claude --resume <sessionId> -p "<rendered events>"` (Claude Code) or `codex exec resume <sessionId> "<events>"` (Codex) continues the session with the events as the waking turn. Always-on once configured: a `wake` command template per harness in `~/.config/agent-feeds/config.json`. Codex is best-effort: its hook surface has no verified `Stop` event, so busy clears only via the staleness backstop (5 min). Wake is exactly the mechanism avenor's broker uses for its own sessions — held stdin for spawned processes, resume for persisted ones — minus the broker.
- **No `until_job` end condition, ever.** It binds to poo's job system, which other harnesses lack. `once` (stop after first delivered input) covers the self-terminating case; for "stop when the work is done," the model unsubscribes itself — it has the context a job reference was only approximating.
