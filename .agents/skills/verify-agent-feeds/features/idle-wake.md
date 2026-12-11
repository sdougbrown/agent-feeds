# Idle wake (open-but-idle sessions)

## Sub-features

- Session binding: hooks carry the stdin `session_id` plus a parent-chain
  ancestry proof; the control server binds to the session and writes
  `agent-feeds-<sessionId>.json` (drains and heartbeats are refused for
  foreign sessions and for claimants outside the harness ancestry)
- Busy heartbeat: `UserPromptSubmit`/tool hooks set busy, the `Stop` hook
  clears it; a busy heartbeat older than 5 min is treated as a crashed
  session (wake proceeds)
- Wake loop: the MCP server's `startWakeLoop` — when events are queued and
  the session is not busy, drain and resume the session with the rendered
  events as the waking turn; a spawn failure requeues the events
- Config gate: `~/.config/agent-feeds/config.json` →
  `{"wake": {"claude": [...], "codex": [...]}}`; always-on once configured,
  nothing runs without it

## Proof state

Verified live on 2026-12-11 (claude 2.1.339, haiku, stream-json drive):
an open-but-idle session (first turn done, stdin held open) received a
queued feed event out-of-band — events during the first turn were held
(busy), the `Stop` heartbeat cleared busy, and the wake resumed the session
with the drained events as the prompt; the resumed turn executed the
instruction left by the event text. Offline tests (`wake.test.ts`) cover
hold/wake transitions, missing session id, staleness backstop, spawn
failure requeue, and template substitution.

## Driving it

```sh
# 1. Configure the wake command
mkdir -p ~/.config/agent-feeds
cat > ~/.config/agent-feeds/config.json <<'EOF'
{"wake": {"claude": ["claude", "--resume", "{sessionId}", "-p",
                     "--dangerously-skip-permissions"]}}
EOF

# 2. Stage a manifest whose event text instructs a side effect
#    (e.g. `touch /tmp/.../WOKE`), then run a stream-json session that stays
#    open: `claude -p --input-format stream-json --output-format stream-json
#    --verbose ...` with the plugin's mcp config and hooks settings, send one
#    prompt, and keep stdin open.
# 3. Wait: first turn ends → Stop heartbeat → feed event queues → wake fires.
#    Success = the marker file exists (the resumed turn ran).
```

## Known limits

- Codex busy detection is coarse (no verified `Stop` hook); wake fires on
  the 5-minute staleness backstop
- A resumed turn runs headless with the template's flags — permission
  prompts cannot be answered, so the template carries what the turn needs
- Whether the user's interactive window shows the resumed turn live is
  harness behavior; headless/automation sessions see it directly
- The session registry keys per session id; `claude --resume` may mint a
  new session id for the resumed turn — the server unbinds after a wake so
  the next hook re-adopts whatever id returns
