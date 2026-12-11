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

Feed manifests are discovered from `$XDG_CONFIG_HOME/agent-feeds/feeds/` and `AGENT_FEEDS_PATH`. A manifest looks like:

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

- **Hooks** (Claude Code): queued events are injected as context at session start and on each user prompt.
- **Push sidecar** (Antigravity): events are pushed into the conversation.
- **Poll tool**: in every harness, `feeds_check` drains queued events on demand; `feeds_status` shows feed health.

If you are told a feed has something waiting, call `feeds_check` — events delivered by hooks arrive as context, but events queued while no hook ran stay in the queue until you drain them.

## Adding a feed

Write a manifest to `$XDG_CONFIG_HOME/agent-feeds/feeds/<name>.json` following the schema in the agent-feeds repository docs (`docs/manifests.md`), then restart the session — manifests load once at startup. Validate the schema before writing; unknown fields are rejected.
