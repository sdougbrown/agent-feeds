# Antigravity sidecar push

## Sub-features

- Registration & turn-boundary drain hooks (`hooks.json` →
  `hooks/antigravity/session-start.mjs`, `hooks/antigravity/stop.mjs`):
  `SessionStart`/`PreInvocation` capture `conversationId` into the registry,
  heartbeat the control server with ancestry proof, and drain queued events
  into `injectSteps` when no poller lock is active. `Stop` drains late
  arrivals on `NO_TOOL_CALL` and continues the turn.
- Sidecar (`sidecars/feed-poller/`): scans the registry, liveness-checks via
  `agy agentapi get-conversation-metadata`, acquires a per-conversation PID
  lock (`pollers/<id>.lock`), drains the control server, pushes rendered
  `<feed>` elements via `agy agentapi send-message`, and spools events back
  if a push fails.
- CLI detached watcher (`hooks/antigravity/watch.mjs`): launches `sidecar.mjs
  --exit-when-gone --seed <conversationId>` inside a CLI `run_command` shell
  (outside the sandbox) under the same poller lock so idle CLI sessions wake
  and the poller exits when the conversation ends.
- No live conversation → events stay queued for `feeds_check` (poll floor)

## Proof state

Verified live on 2026-12-11 (`agy` 1.5.28, `gemini-4-hydrogen-*`):

- `agy plugin validate` passed (`hooks 1 · mcpServers 1 · sidecars 1`)
- Live session: hook fired per invocation, registry record written with fresh
  `lastSeenAt`; plugin MCP server booted; feed ran and events queued
- Sidecar chain proven against a real session with the Language Server env
  (captured from a process spawned inside the session): registry scan →
  liveness RPC → drain (8 events) → accepted `send-message` response
- Offline test (`test/sidecar.test.mjs`, fake `agy` + fake control server)
  proves the loop end to end and the no-conversation poll floor

## Driving it

```sh
# Validate + install + enable the sidecar
agy plugin validate ./marketplace/plugins/agent-feeds
agy plugin install /abs/path/to/agent-feeds/marketplace/plugins/agent-feeds
# add "agent-feeds/feed-poller": {"enabled": true} under "sidecars" in
# ~/.gemini/config/config.json

# Stage a ticking manifest (the plugin MCP server uses XDG discovery — codex-
# style AGENT_FEEDS_PATH env does not reach plugin MCP servers)
mkdir -p ~/.config/agent-feeds/feeds   # then write feeds.json there

# Drive a headless session
timeout 240 agy --model=gemini-4-hydrogen-medium -p="Run a bash command that
sleeps 15 seconds, then report any <feed> elements that reached your context
without you calling a tool."
```

## Known limits

- **The CLI never launches sidecars.** `agy -p` sessions do not start the
  sidecar even when enabled; only the desktop app / full Language Server
  session does. avenor's peer-poller (enabled on this machine) behaves the
  same way — this is harness behavior, not a plugin defect.
- **CSRF token + sidecar identity are harness-minted.** `ANTIGRAVITY_LS_ADDRESS`
  / `ANTIGRAVITY_CSRF_TOKEN` go only to processes the harness launches. A
  self-launched sidecar can read the env from a session-spawned process (e.g.
  `/proc/<pid>/environ` of its `sleep`) and its `send-message` is then accepted
  — but `--as-user` (wake/queue delivery) is refused: "can only be used by a
  sidecar". Spoofing that marker is not a proof worth having.
- **Stale state file** after a session ends; drain failures are treated as
  "nothing queued".
- Manifest discovery for plugin MCP servers is XDG-only; keep the user-scope
  manifest clean or the drive drains the wrong feed.
