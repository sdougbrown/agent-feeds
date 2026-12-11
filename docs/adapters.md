# Harness Adapters

How agent-feeds reaches the model in each harness, and what each adapter still owes.

| Harness | Package | Runner home | Delivery | Status |
|---|---|---|---|---|
| Claude Code | `marketplace/plugins/agent-feeds` (`.claude-plugin/` + `hooks/hooks.json`) | `@dougbots/agent-feeds-mcp` process | MCP tools + hook `additionalContext` | **Driven live twice**: scratch-config drive, then the real marketplace install from GitHub with the published npm package — tools and hook injection both verified in installed-plugin sessions |
| Codex | `marketplace/plugins/agent-feeds` (`.codex-plugin/` + `hooks/codex.json`) | `@dougbots/agent-feeds-mcp` process | MCP tools + spool | **Driven live end to end** (codex 0.177.1, gpt-6-luna): hooks fire, MCP tools connect, and the hook→spool→feeds_check round-trip proven with the real pieces |
| Antigravity | `marketplace/plugins/agent-feeds` (`.antigravity-plugin/` + sidecar) | `@dougbots/agent-feeds-mcp` process | MCP tools + sidecar push | Sidecar conversation discovery needs a live drive |
| pi | `packages/pi` | In-process (extension) | Push via `sendUserMessage` + poll tool | **Driven live** (pi -p -e, glm-flash): 16 events drained verbatim; push delivery still unverified |
| OpenCode | `packages/opencode` | In-process (plugin) | Poll only (`chat.message` cannot inject) | **Driven live** (opencode run --standalone, glm-flash): 16 events drained verbatim through the V2 tool registration |
| dsh | — | — | — | Not built. A `SubagentProvider`-style bundle is the likely shape once the other adapters settle |

## The common contract

Every adapter shares, from core:

- Manifest discovery and strict validation.
- The feed process lifecycle (spawn, stdout protocol, restart/backoff, filters).
- The bounded per-feed queue (`max_pending`, drop-oldest).
- Model-facing tools: `feeds_status` (health), `feeds_check` (drain → `<feed>` elements), `feeds_subscribe` / `feeds_unsubscribe` (optional-feed instances, 8-instance cap, `once` end condition).

Harness-specific work is only delivery: hooks that inject context where the harness allows it, push where injection exists, poll as the floor everywhere. Wake is a background-layer concern: where the harness has one (hook poller, sidecar, in-process injection), queuing a message is the wake — idle sessions start a turn, busy sessions hold, matching avenor's poller model.

## Claude Code

The plugin's `.mcp.json` starts the MCP server, which hosts the runner and the control server. `hooks/hooks.json` runs `hooks/drain.mjs` on SessionStart and UserPromptSubmit; the script POSTs `/drain` and returns events as `hookSpecificOutput.additionalContext`. Claude Code's hook output schema does inject context for both events.

## Codex

Codex 0.177+ ships plugins and hook manifests: `SessionStart`/`UserPromptSubmit` hooks fire, and the plugin's MCP server connects. The hook output schema still has no additionalContext channel, so `hooks/drain.mjs --spool` appends drained events to a spool file; the MCP server's `feeds_check` merges spool contents back before draining the queue, so the spool is a channel, not a dead end. When Codex ships a context-injecting hook output, drop `--spool` and reuse the Claude path.

Verified live (codex 0.177.1): hooks fire (`hook: SessionStart`, `hook: UserPromptSubmit Completed`), the plugin's MCP server boots, `feeds_status`/`feeds_check` deliver events, and the hook→spool→`feeds_check` merge round-trip proven by driving the real pieces (server + hook script + `readSpool`).

## Antigravity

Same MCP server; `sidecars/feed-poller/sidecar.mjs` runs as an Antigravity-managed sidecar, polls `/drain`, and pushes events into the active conversation via `agy agentapi send-message` — the mechanism avenor's agy peer-poller proved out. When no conversation is active, drained events fall to the spool for `feeds_check`. The conversation-discovery call is marked TODO(verify) in the script.

## pi

The extension embeds `FeedRunner` in-process — no MCP server or control server needed. Events push via `pi.sendUserMessage(renderFeedElement(event), { deliverAs })` as they arrive — `deliverAs` maps the entry's `delivery` field (`steer` injects into the current turn, `followUp` queues for the next). A successful send claims delivery: the event is consumed and won't resurface in `feeds_check`; if injection is refused, the event stays queued for `feeds_check`. `session_start` starts the runner with the session ID so `session:id` env references bind.

## OpenCode

The plugin embeds the runner and exposes the two tools; OpenCode has no mid-run injection, so delivery is poll-only. The dual entrypoint (`id`/`setup` for OpenCode 2, `server()` for 1.18.29+) follows avenor's opencode package so one package loads on both generations.
