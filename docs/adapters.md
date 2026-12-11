# Harness Adapters

How agent-feeds reaches the model in each harness, and what each adapter still owes.

| Harness | Package | Runner home | Delivery | Status |
|---|---|---|---|---|
| Claude Code | `marketplace/plugins/agent-feeds` (`.claude-plugin/` + `hooks/hooks.json`) | `@dougbots/agent-feeds-mcp` process | MCP tools + hook `additionalContext` | **Driven live twice**: scratch-config drive, then the real marketplace install from GitHub with the published npm package — tools and hook injection both verified in installed-plugin sessions |
| Codex | `marketplace/plugins/agent-feeds` (`.codex-plugin/` + `hooks/codex.json`) | `@dougbots/agent-feeds-mcp` process | MCP tools + spool | **Driven live end to end** (codex 0.177.1, gpt-6-luna): hooks fire, MCP tools connect, and the hook→spool→feeds_check round-trip proven with the real pieces |
| Antigravity | `marketplace/plugins/agent-feeds` (`.antigravity-plugin/` + sidecar) | `@dougbots/agent-feeds-mcp` process | MCP tools + sidecar push | **Driven live** (agy 1.5.28, gemini-4-hydrogen): plugin validates/installs, registration hook fires, and the sidecar's full chain (registry → liveness → drain → `send-message`) proven with the real env; context injection awaits a harness-launched sidecar (see known limits) |
| pi | `packages/pi` | In-process (extension) | Push via `sendUserMessage` + poll tool | **Driven live** (pi -p -e, glm-flash): 16 events drained verbatim; push delivery still unverified |
| OpenCode | `packages/opencode` | In-process (plugin) | Poll only (`chat.message` cannot inject) | **Driven live** (opencode run --standalone, glm-flash): 16 events drained verbatim through the V2 tool registration |
| dsh | — | — | — | Not built. A `SubagentProvider`-style bundle is the likely shape once the other adapters settle |

## The common contract

Every adapter shares, from core:

- Manifest discovery and strict validation.
- The feed process lifecycle (spawn, stdout protocol, restart/backoff, filters).
- The bounded per-feed queue (`max_pending`, drop-oldest).
- Model-facing tools: `feeds_status` (health), `feeds_check` (drain → `<feed>` elements), `feeds_subscribe` / `feeds_unsubscribe` (optional-feed instances, 8-instance cap, `once` end condition).

Harness-specific work is only delivery: hooks that inject context where the harness allows it, push where injection exists, poll as the floor everywhere. Idle wake is **not** shipped for Claude or Codex — and it is not merely unbuilt, it is unbuildable from inside a plugin: hooks are event-bound and neither harness exposes an API to inject a message into an idle interactive session. avenor wakes idle sessions only because it holds a channel we don't — it *owns* its sessions (spawned with `--input-format stream-json` stdin) or uses a harness push API (pi `sendUserMessage`, Antigravity `agentapi send-message`). Push-with-wake exists where that channel exists: pi's in-process adapter queues via `sendUserMessage`, and the Antigravity sidecar's `send-message` wakes idle conversations in the desktop app. Wake for Claude/Codex means owning sessions (the avenor-automation model) or riding an avenor-owned session — composition, not a plugin feature.

## Claude Code

The plugin's `.mcp.json` starts the MCP server, which hosts the runner and the control server. `hooks/hooks.json` runs `hooks/drain.mjs` on SessionStart and UserPromptSubmit; the script POSTs `/drain` and returns events as `hookSpecificOutput.additionalContext`. Claude Code's hook output schema does inject context for both events.

## Codex

Codex 0.177+ ships plugins and hook manifests: `SessionStart`/`UserPromptSubmit` hooks fire, and the plugin's MCP server connects. The hook output schema still has no additionalContext channel, so `hooks/drain.mjs --spool` appends drained events to a spool file; the MCP server's `feeds_check` merges spool contents back before draining the queue, so the spool is a channel, not a dead end. When Codex ships a context-injecting hook output, drop `--spool` and reuse the Claude path.

Verified live (codex 0.177.1): hooks fire (`hook: SessionStart`, `hook: UserPromptSubmit Completed`), the plugin's MCP server boots, `feeds_status`/`feeds_check` deliver events, and the hook→spool→`feeds_check` merge round-trip proven by driving the real pieces (server + hook script + `readSpool`).

## Antigravity

Same MCP server. Push delivery has two layers:

- **Registration (`hooks.json` → `hooks/antigravity/session-start.mjs`):** SessionStart/PreInvocation hooks capture Antigravity's `conversationId` (stdin) and maintain a per-conversation registry under the state dir — agentapi has no list-conversations command, so this registry is how the sidecar knows where to push.
- **Push (`sidecars/feed-poller/`):** an Antigravity-managed sidecar scans the registry, confirms the conversation is live (`agy agentapi get-conversation-metadata`), drains the control server, and pushes rendered events via `agy agentapi send-message`. With no live conversation, events stay queued for `feeds_check`. Enable it under `"sidecars"` in `~/.gemini/config/config.json`.

Verified live (agy 1.5.28, `gemini-4-hydrogen`): `agy plugin validate` passes (`hooks 1 · mcpServers 1 · sidecars 1`), the registration hook fires per invocation, the MCP server boots, and the sidecar's full chain is proven against a real session — registry scan, liveness RPC, drain (8 events), and an accepted `send-message`. An offline test (`test/sidecar.test.mjs`) drives the loop end to end with a fake `agy` and control server.

Known limits (avenor's peer layer hits the same boundary):

- **The CLI never launches sidecars** — `agy -p` sessions do not start `sidecars/feed-poller/` even when enabled; only the desktop app / full Language Server session does. The CSRF token and sidecar identity are minted per-session by the harness and passed only to processes it launches.
- **Wake-style delivery is gated** — `send-message --as-user` is refused outside a genuine sidecar process ("can only be used by a sidecar"); the plain `send-message` lands in the desktop app's reactive inbox, which is what wakes or queues into an active turn.
- **Stale state file:** the control server shuts down with the session, leaving `agent-feeds.json` pointing at a dead port; the sidecar treats drain failures as "nothing queued" and keeps polling.

## pi

The extension embeds `FeedRunner` in-process — no MCP server or control server needed. Events push via `pi.sendUserMessage(renderFeedElement(event), { deliverAs })` as they arrive — `deliverAs` maps the entry's `delivery` field (`steer` injects into the current turn, `followUp` queues for the next). A successful send claims delivery: the event is consumed and won't resurface in `feeds_check`; if injection is refused, the event stays queued for `feeds_check`. `session_start` starts the runner with the session ID so `session:id` env references bind.

## OpenCode

The plugin embeds the runner and exposes the two tools; OpenCode has no mid-run injection, so delivery is poll-only. The dual entrypoint (`id`/`setup` for OpenCode 2, `server()` for 1.18.29+) follows avenor's opencode package so one package loads on both generations.
