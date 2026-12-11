# Harness Adapters

How agent-feeds reaches the model in each harness, and what each adapter still owes.

| Harness | Package | Runner home | Delivery | Status |
|---|---|---|---|---|
| Claude Code | `marketplace/plugins/agent-feeds` (`.claude-plugin/` + `hooks/hooks.json`) | `@dougbots/agent-feeds-mcp` process | MCP tools + hook `additionalContext` + idle wake | **Driven live** (tools, hook injection, and the open-but-idle wake via resume — see the wake section) |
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

Harness-specific work is only delivery: hooks that inject context where the harness allows it, push where injection exists, poll as the floor everywhere, and an idle-wake layer that resumes a session when events arrive while it's open but idle. The wake recipe is harness-agnostic and needs no broker: hooks carry the session id and a parent-chain ancestry proof; the control server binds, guards its drains by session, and tracks the busy heartbeat; the MCP server's wake loop resumes the session with the drained events as the waking turn. avenor's broker uses the same mechanism for its own sessions — held stdin for spawned processes, resume for persisted ones.

## Idle wake (Claude Code driven live; Codex best-effort)

Enable it by configuring a resume command per harness in `~/.config/agent-feeds/config.json`:

```json
{
  "wake": {
    "claude": ["claude", "--resume", "{sessionId}", "-p", "--dangerously-skip-permissions"],
    "codex": ["codex", "exec", "resume", "{sessionId}"]
  }
}
```

Once the harness's key is configured, the wake is always-on: the session id comes from the hooks' adoption, the busy flag from their heartbeat (`UserPromptSubmit` and tool hooks set busy, the `Stop` hook clears it), and the wake loop in the MCP server fires when events are queued and the session is not busy. Without configuration, nothing runs and delivery stays prompt-boundary + poll.

Verified live (claude, haiku, 2.1.339): an open-but-idle stream-json session (first turn done, stdin held) received a queued feed event out-of-band — the wake resumed the session with the drained events as the prompt, and the resumed turn ran the instruction. The busy guard held events during the first turn; the `Stop` heartbeat cleared it; the wake consumed the queue.

Known limits:

- **Codex busy detection is coarse** — codex's hook surface has no verified `Stop` event, so busy stays set until the staleness backstop (5 minutes) treats the heartbeat as dead. Codex wakes, but late.
- **Interactive UI visibility** — a resumed turn continues the persisted session; whether the user's interactive window shows it live is a harness behavior. Headless and automation sessions (the `-p`/stream-json kind) see the turn directly.
- **The resumed turn inherits your template's flags** — the events land as a headless prompt, so the template needs whatever permission flags the turn requires.

## Claude Code

The plugin's `.mcp.json` starts the MCP server (with `AGENT_FEEDS_HARNESS=claude`), which hosts the runner and the control server. `hooks/hooks.json` runs `hooks/drain.mjs` on SessionStart and UserPromptSubmit (drain → `hookSpecificOutput.additionalContext`), on PostToolUse (heartbeat: the turn is running), and on Stop (heartbeat: the turn ended). Drains are session-guarded and every invocation heartbeats, so the wake layer can tell an idle session from a mid-turn one. With a `wake.claude` command configured, the wake loop resumes the session when events arrive while it's open but idle.

## Codex

Codex 0.177+ ships plugins and hook manifests: `SessionStart`/`UserPromptSubmit` hooks fire, and the plugin's MCP server connects (with `AGENT_FEEDS_HARNESS=codex` from the shared root `mcp_config.json`). The hook output schema still has no additionalContext channel, so `hooks/drain.mjs --spool` appends drained events to a spool file; the MCP server's `feeds_check` merges spool contents back before draining the queue, so the spool is a channel, not a dead end. When Codex ships a context-injecting hook output, drop `--spool` and reuse the Claude path. Wake works through the same `wake.claude`-style config (`wake.codex`), gated on a coarser heartbeat — see the idle wake section.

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
