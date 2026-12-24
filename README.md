# agent-feeds

Manifest-driven external event sources for agent harness sessions — feeds, packaged as extensions and plugins for the harnesses avenor supports.

A **feed** is a long-lived external command that pushes asynchronous events into an agent session. Each event is delivered to the model as untrusted input:

```xml
<feed name="inbox" from="alice">PR #42 has a new review comment.</feed>
```

The concept and manifest schema come from [poo](https://github.com/sdougbrown/poo)'s feeds (`docs/reference/manifests.md`, `capabilities/feeds-and-daemon.md`); this repository extracts the core subset into a harness-agnostic runtime and distributes it per harness.

## Why it matters

Most agent harnesses only move when a user types. With feeds, a session can sit idle, wake when something happens — a review comment, a failed check, a peer agent's message — and act. That is the missing piece for event-driven orchestration across harnesses that have no daemon core of their own.

## Layout

```
packages/core        @dougbots/agent-feeds-core — runtime: manifest loading,
                     feed lifecycle, stdout protocol, filters, queues,
                     control server
packages/mcp         @dougbots/agent-feeds-mcp — stdio MCP server exposing
                     feeds_status / feeds_check; hosts runner + control server
packages/pi          Pi extension — in-process runner, push delivery
packages/opencode    OpenCode plugin — in-process runner, poll delivery
marketplace/         Plugin directory carrying .claude-plugin/, .codex-plugin/,
                     .antigravity-plugin/ manifests, hooks, sidecar, skill
docs/                architecture, manifests reference, adapters
```

## Quick start

1. Write a manifest. For a per-project opt-in, commit `.agents/feeds/feeds.json` at the repo root (entries must be `optional: true` — the model subscribes to them with `feeds_subscribe`). For always-on personal feeds, use `$XDG_CONFIG_HOME/agent-feeds/feeds/feeds.json`:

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

2. Install the plugin for your harness (see `marketplace/plugins/agent-feeds/README.md`), or add the MCP server directly:

```json
{ "mcpServers": { "agent-feeds": { "command": "npx", "args": ["-y", "@dougbots/agent-feeds-mcp"] } } }
```

3. In a session, ask for `feeds_status` or call `feeds_check` to drain events. Claude Code also injects events at prompt boundaries.
4. For [live Claude Code push](docs/adapters.md#claude-code), set `{"wake":{"claude":true}}` in `~/.config/agent-feeds/config.json` and restart Claude Code.

## Harness support

| Harness | Delivery | Mechanism |
|---|---|---|
| Claude Code | live push (opt-in), hook injection, poll | Submit a prompt when idle or append to the current turn |
| Codex | live push (opt-in), poll | [Queue events in the open thread](docs/adapters.md#codex) |
| Antigravity | push + poll | feed-poller sidecar + MCP tools |
| pi | push + poll | in-process extension (`sendUserMessage`) |
| OpenCode | push + poll | in-process plugin (session inbox) |
| dsh | not built | revisit once the others settle |

Details in `docs/adapters.md`; manifest schema in `docs/manifests.md`.

## Development

Requires bun. Manifest schema, protocol, env binding, filters, runner lifecycle, and the control server are tested in `packages/core/test`.

```sh
bun install
bun test packages     # core tests
bun run build         # tsdown builds all packages
bun run typecheck
```

## Status: v0 scaffold

Core is implemented and tested. The adapters follow proven avenor patterns but each needs a live drive against its harness before shipping — known gaps are listed in `docs/adapters.md` and `marketplace/plugins/agent-feeds/README.md`.

## Attribution

Feeds concept and schema derived from poo (Doug Brown). Distribution and adapter patterns follow avenor.
