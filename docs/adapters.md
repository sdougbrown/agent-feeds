# Harness Adapters

How agent-feeds reaches the model in each harness, and what each adapter still owes.

| Harness | Package | Runner home | Delivery | Status |
|---|---|---|---|---|
| Claude Code | `marketplace/plugins/agent-feeds` (`.claude-plugin/` + `hooks/hooks.json`) | `@dougbots/agent-feeds-mcp` process | MCP tools, prompt context and opt-in live push | **Driven live** on Claude Code 2.1.341: idle and mid-turn events reached the same session |
| Codex | `marketplace/plugins/agent-feeds` | `@dougbots/agent-feeds-mcp` process | MCP tools and opt-in live push | **Driven live** on Codex 0.177.4, idle and busy |
| Antigravity | `marketplace/plugins/agent-feeds` (`.antigravity-plugin/` + hooks + sidecar) | `@dougbots/agent-feeds-mcp` process | MCP tools, hook drain (`PreInvocation` / `Stop`), App sidecar push, and CLI `watch.mjs` | **Driven live** (agy 1.5.28, gemini-4-hydrogen): plugin validates/installs, registration hook fires, and the sidecar's full chain (registry → liveness → drain → `send-message`) proven with the real env; CLI hook drain and `watch.mjs` added |
| pi | `packages/pi` | In-process (extension) | Push via `sendUserMessage` + poll tool | **Driven live** (pi -p -e, glm-flash): 16 events drained verbatim; push delivery still unverified |
| OpenCode | `packages/opencode` | In-process (plugin) | Push (steer/queue via session inbox) + poll | **Driven live** (opencode 2.6.6, glm-5.3): steer injects mid-turn, followUp queues follow-up turns, idle sessions wake, pushed events claim delivery |
| dsh | — | — | — | Not built. A `SubagentProvider`-style bundle is the likely shape once the other adapters settle |

## The common contract

Every adapter shares, from core:

- Manifest discovery and strict validation.
- The feed process lifecycle (spawn, stdout protocol, restart/backoff, filters).
- The bounded per-feed queue (`max_pending`, drop-oldest).
- Model-facing tools: `feeds_status` (health), `feeds_check` (drain → `<feed>` elements), `feeds_subscribe` / `feeds_unsubscribe` (optional-feed instances, 32-instance default cap, `once` end condition).

The MCP `feeds_check` response is capped at 256 KiB of UTF-8, including its continuation notice. It returns complete events and keeps remaining events for later checks. An event too large to fit is replaced by a feed-identifying omission notice so delivery can progress.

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

Set `{"wake":{"codex":true}}` in `~/.config/agent-feeds/config.json` and start an interactive session with the plugin enabled. A legacy `wake.codex` command array enables push but no longer runs the command.

The plugin runs an asynchronous hook at session start and on prompt submission so resumed threads can reconnect. It uses the hook's session ID with `codex queue --thread <id> --message <text>`. Codex starts a turn when idle and queues a follow-up while busy. Only a wake feed can trigger delivery.

Use `feeds_check` without push or when the queue command fails. A failed command returns the batch and stops that listener. The next prompt re-arms it, including after Codex's seven-day hook timeout.

Messages larger than 64 KiB or containing a NUL cannot travel reliably as one command argument. The hook returns the batch to the runner and queues a short notice to call `feeds_check` instead.

## Antigravity

Same MCP server. Delivery has three layers coordinated by a per-conversation PID lock (`$XDG_CACHE_HOME/agent-feeds/pollers/<conversationId>.lock`):

- **Turn-boundary hook drain (`hooks.json` → `hooks/antigravity/session-start.mjs` & `stop.mjs`):** `SessionStart` and `PreInvocation` register Antigravity's `conversationId`, heartbeat the MCP control server with ancestry proof so it binds to the conversation, and — when no App sidecar or CLI watcher holds the conversation's poller lock — drain queued events into `injectSteps`. `Stop` drains late arrivals on normal turn completion (`NO_TOOL_CALL`) and returns `{"decision": "continue", "reason": ...}` so CLI sessions receive events on turns without a sidecar.
- **App sidecar push (`sidecars/feed-poller/`):** an Antigravity-managed sidecar scans the registry, confirms each conversation is live (`agy agentapi get-conversation-metadata`), acquires its poller lock, drains the control server, and pushes rendered events via `agy agentapi send-message`. Failed pushes spool events back for `feeds_check`. Enable it under `"sidecars"` in `~/.gemini/config/config.json`.
- **CLI idle watcher (`hooks/antigravity/watch.mjs`):** `agy` CLI does not launch plugin sidecars, so `SessionStart` includes the command to run `node <plugin>/hooks/antigravity/watch.mjs --detach` once via `run_command` (outside the sandbox, where `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` are set). It runs `sidecar.mjs --exit-when-gone --seed <conversationId>` under the same poller lock, waking the CLI session while idle and exiting automatically once the conversation ends.

Verified live (agy 1.5.28, `gemini-4-hydrogen`): `agy plugin validate` passes (`hooks 1 · mcpServers 1 · sidecars 1`), the registration hook fires per invocation, the MCP server boots, and the sidecar's full chain is proven against a real session — registry scan, liveness RPC, drain (8 events), and an accepted `send-message`. Offline tests (`packages/mcp/test/antigravity.test.js`, `marketplace/plugins/agent-feeds/test/sidecar.test.mjs`) drive hook draining, poller lock coordination, `watch.mjs --detach`, and `--exit-when-gone` end to end with a fake `agy` and real/fake control servers.

Known limits (avenor's peer layer hits the same boundary):

- **The CLI never launches sidecars** — `agy` CLI sessions do not start `sidecars/feed-poller/` even when enabled; only the desktop app does. Without launching `watch.mjs --detach`, CLI sessions still receive queued events on turns via `PreInvocation`/`Stop` hooks and `feeds_check`.
- **Wake-style delivery is gated** — `send-message --as-user` is refused outside a genuine sidecar process ("can only be used by a sidecar"); plain `send-message` lands in the conversation's reactive inbox, which wakes an idle session or queues into an active turn.
- **Stale state file:** the control server shuts down with the session, leaving `agent-feeds.json` pointing at a dead port; the sidecar and hooks treat drain failures as "nothing queued".
- **Do not pair with `wake.antigravity`:** leave `wake.antigravity` unset in `~/.config/agent-feeds/config.json` when using the Antigravity sidecar or `watch.mjs`, so the MCP wake loop does not race on idle events or unbind `agent-feeds-<conversationId>.json`.

## pi

The extension embeds `FeedRunner` in-process — no MCP server or control server needed. Events push via `pi.sendUserMessage(renderFeedElement(event), { deliverAs })` as they arrive — `deliverAs` maps the entry's `delivery` field (`steer` injects into the current turn, `followUp` queues for the next). A successful send claims delivery: the event is consumed and won't resurface in `feeds_check`; if injection is refused, the event stays queued for `feeds_check`. `session_start` starts the runner with the session ID so `session:id` env references bind.

## OpenCode

The plugin embeds the runner and exposes the tools. On OpenCode 2 (2.6+) feed events also **push** through the session inbox: `ctx.session.prompt` with `delivery: "steer"` injects the rendered `<feed>` element at the next step boundary when the target session is mid-turn and wakes it when idle; `followUp` (the manifest default) maps to `delivery: "queue"`, which holds the event for a follow-up turn once the current one settles. A successful push claims delivery (the event will not resurface in `feeds_check`); a refused push leaves it queued, so the poll drain contract always holds. `ctx.session.synthetic` lands a message in history without starting a turn — reserved for future `on_idle: "hold"`-style delivery.

Driven live (opencode 2.6.6, glm-5.3, both `opencode serve` + API and `opencode run --standalone`): three steer-tagged events injected mid-turn while a `sleep 8` tool call ran and were reported verbatim without `feeds_check`; six followUp-tagged events enqueued during a busy turn each started their own follow-up turn (idle wake) with zero client action; every push claimed its event and the queue stayed empty on subsequent drains.

The runner is one instance per plugin location. The delivery target is the most recently user-prompted session in the plugin's project (child sessions excluded, tracked via `session.inbox.enqueued`/`session.archived`/`session.deleted` events), or the first session to call a feeds tool; only a validated target ever starts the runner, so `session:id` always binds. Events arriving before any target exists stay queued for `feeds_check`. The runner's `session:id` env binding is re-read on every spawn, so a feed child spawned after a re-target binds to the current target (already-running children keep their old binding until they next restart); the runner itself is constructed once and never restarts children per target. Pushes serialize per runner so inbox admission order matches queue order. Queue-mode pushes (followUp) are admitted, not consumed: each stays on a pending list until the target's next user turn, and a target that disappears hands still-pending events to the next bound one. In-flight push claims are reserved per instance — a `feeds_check` drain in the window returns everything except the event the push owns, so no event delivers twice. The plugin logs to the server log (`[agent-feeds] …` in `opencode.log`): target binds, push refusals, and manifest load failures surface there.

The dual entrypoint (`id`/`setup` for OpenCode 2, `server()` for 1.18.29+) follows avenor's opencode package so one package loads on both generations; the V1 surface stays poll-only.
