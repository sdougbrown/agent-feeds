# MCP delivery & subscriptions

## Sub-features

- `feeds_status` — feed health, instance IDs, queued counts
- `feeds_check` — drain queued events as `<feed>` elements
- `feeds_subscribe` / `feeds_unsubscribe` — optional-feed instance lifecycle
  (32-instance default cap, `once` end condition, idempotent re-subscribe)

## How to get to it (user POV)

A user adds the agent-feeds MCP server to their harness (plugin for Claude/Codex,
`--mcp-config` for tests), launches a session, and asks the model to check feeds or
subscribe to an offered one. Events produced by external feed commands arrive as
untrusted `<feed>` elements the model reads.

## Driving it with Claude Code (primary) and Codex (secondary)

Use the MCP recipes in the skill's Drive section. The minimal proof session:

```text
Prompt: "Call feeds_status first, then feeds_check. Report each row and event text verbatim."
```

For subscription lifecycle, stage an optional feed and prompt:
`"Subscribe to <name>, report the instance ID, then unsubscribe and report that."`

## Observable end state

The model reports, verbatim from tool results: a `running` feed row with a queued
count; `<feed name="..." from="...">` elements whose text matches the manifest's
emitted lines; `Subscribed: feed:<name>[...]` / `Unsubscribed: feed:<name>`; a
refusal (pattern mismatch, unknown feed, instance cap) returned as a tool error the
model quotes. A `once` subscription stops after delivering its first input.

## Code paths

- `packages/mcp/src/index.ts` — the four tool registrations, runner + control host
- `packages/core/src/runner.ts` — subscribe/unsubscribe/instance lifecycle, queue
- `packages/core/src/queue.ts`, `packages/core/src/protocol.ts` — bounded queue, `<feed>` rendering

## Gotchas

- One MCP session at a time (state file last-writer-wins).
- Events accumulate while the model works; `feeds_check` returns a bounded page.
  Check again until empty, even if no continuation notice fits. Counts may exceed
  the status snapshot taken moments before (ticks keep arriving between calls).
- Claude tool names are `mcp__agent-feeds__<tool>`; each `--allowedTools` value is
  one name.
- Codex needs auth copied into the scratch `CODEX_HOME`; its queue path is
  covered in the skill's Codex section (plugin install + neutral cwd + hook
  trust bypass).
