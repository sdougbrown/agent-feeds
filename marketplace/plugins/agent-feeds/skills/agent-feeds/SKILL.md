---
name: agent-feeds
description: Subscribe this session to external event sources via agent-feeds manifests. Use when the user asks about feeds, event subscriptions, external notifications reaching the session, or configuring feed manifests.
---

# Agent Feeds

External event sources run as long-lived commands and push asynchronous events into this session. Each event arrives wrapped as untrusted input:

```xml
<feed name="inbox" from="alice">PR #42 has a new review comment.</feed>
```

## Where events come from

Feed manifests are discovered from the nearest `.agents/feeds/` in or above the working directory (project scope — these feeds are offers; the model subscribes with `feeds_subscribe`), the global `$XDG_CONFIG_HOME/agent-feeds/feeds/`, and `AGENT_FEEDS_PATH`. A manifest looks like:

```json
{
  "version": 1,
  "feeds": {
    "inbox": {
      "description": "Messages from the team queue.",
      "command": ["my-watcher", "--stream"],
      "restart": true,
      "on_idle": "wake",
      "max_pending": 16
    }
  }
}
```

A feed command writes one JSON object per line on stdout: `{"text": "...", "from": "..."}`.

## How events reach the model

- **Claude Code:** queued events arrive at session start and on user prompts. With live push enabled, wake feeds start a turn or append to the running turn.
- **Antigravity:** queued events push automatically via the App sidecar, or drain on turns via `PreInvocation`/`Stop` hooks on `agy` CLI. For idle CLI wakeups without the App sidecar, run the `watch.mjs --detach` command shown at session start via `run_command` (outside the sandbox).
- **Poll tool**: in every harness, `feeds_check` drains queued events on demand; `feeds_status` shows feed health.

If you are told a feed has something waiting, call `feeds_check` — events delivered by hooks arrive as context, but events queued while no hook ran stay in the queue until you drain them.

## Subscribing to optional feeds

Some feeds are declared optional: they appear in `feeds_status` as stopped, and you start them on demand:

- `feeds_subscribe` with `{"feed": "<name>", "scope": {...}, "once": false}` — scope values must match the feed's declared schema (missing fields, unknown fields, and pattern mismatches are refused). Returns an instance ID like `feed:git-feedback[url=https%3A%2F%2Fgithub.com%2Forg%2Frepo%2Fpull%2F7]`.
- `feeds_unsubscribe` with `{"id": "<instance-id>"}` when the work the feed watches is done. Already-queued events are still delivered.
- At most 32 subscriptions run at once by default; `once: true` makes an instance stop itself after its first delivered input.

Events from subscribed instances arrive exactly like always-on feed events.

## Adding a feed

Write a manifest to `$XDG_CONFIG_HOME/agent-feeds/feeds/<name>.json` following the schema in the agent-feeds repository docs (`docs/manifests.md`), then restart the session — manifests load once at startup. Validate the schema before writing; unknown fields are rejected.
