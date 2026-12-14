# Harness Adapters

How agent-feeds reaches the model in each harness, and what each adapter still owes.

| Harness | Package | Runner home | Delivery | Status |
|---|---|---|---|---|
| Claude Code | `marketplace/plugins/agent-feeds` (`.claude-plugin/` + `hooks/hooks.json`) | `@dougbots/agent-feeds-mcp` process | MCP tools, prompt context and opt-in live push | **Driven live** on Claude Code 2.1.341: idle and mid-turn events reached the same session |
| Codex | `marketplace/plugins/agent-feeds` (`.codex-plugin/` + `hooks/codex.json`) | `@dougbots/agent-feeds-mcp` process | MCP tools + spool + idle wake (best-effort) | **Driven live end to end** (codex 0.177.1, gpt-6-luna): hooks fire, MCP tools connect, and the hook→spool→feeds_check round-trip proven with the real pieces; wake uses the same resume mechanism, gated on a coarser heartbeat |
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

## Claude Code

Install the plugin and set this in `~/.config/agent-feeds/config.json` (or under `$XDG_CONFIG_HOME`):

```json
{"wake":{"claude":true}}
```

Restart Claude Code. A nonempty legacy command array containing only strings also enables live push. The plugin no longer runs that command or uses its flags.

- A feed with `on_idle: "wake"` (the default) can start a turn. A `hold` feed waits for a wake, a prompt, or `feeds_check`.
- Like [Avenor](https://github.com/sdougbrown/avenor/blob/main/marketplace/plugins/avenor/hooks/register.js), the plugin submits a prompt when idle and appends input during a main turn. A subagent does not change that choice.
- Without opt-in, the module, or Claude's session ID, use prompt injection or `feeds_check`. The MCP server alone cannot start a Claude turn. Push stops when the session closes.

## Codex

Codex 0.177+ ships plugins and hook manifests: `SessionStart`/`UserPromptSubmit` hooks fire, and the plugin's MCP server connects (with `AGENT_FEEDS_HARNESS=codex` from the shared root `mcp_config.json`). The hook output schema still has no additionalContext channel, so `hooks/drain.mjs --spool` appends drained events to a spool file; the MCP server's `feeds_check` merges spool contents back before draining the queue, so the spool is a channel, not a dead end. When Codex ships a context-injecting hook output, drop `--spool` and reuse the Claude path. Set `wake.codex` to `["codex", "exec", "resume", "{sessionId}"]` in the same config file for best-effort wake. Without a verified Stop hook, the busy heartbeat can delay a wake by five minutes.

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
