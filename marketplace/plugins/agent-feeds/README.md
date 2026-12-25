# Agent Feeds plugin

One plugin directory, four harness manifest sets, one MCP server underneath:

| Harness | Manifest | Delivery |
|---|---|---|
| Claude Code | `.claude-plugin/plugin.json` + `hooks/hooks.json` | MCP tools, hook context and opt-in live push |
| Codex | `.codex-plugin/plugin.json` + `hooks/codex.json` | MCP tools and opt-in live push |
| Antigravity | `.antigravity-plugin/plugin.json` + `mcp_config.json` + `hooks.json` + `sidecars/feed-poller/` | MCP tools, hook drain (`PreInvocation` / `Stop`), App sidecar push, and CLI `watch.mjs` |
| pi / OpenCode | separate npm packages (`packages/pi`, `packages/opencode`) | in-process runner + push/poll tools |

All four consume the same published MCP server (`@dougbots/agent-feeds-mcp`), which loads feed manifests, runs every feed command, and queues events. Hooks and sidecars drain the queue out of process through the control server; the MCP tools drain it in-process.

## Install (Claude Code)

```sh
claude plugin marketplace add sdougbrown/agent-feeds
claude plugin install agent-feeds@agent-feeds
```

## Install (Codex)

```sh
codex plugin marketplace add sdougbrown/agent-feeds
codex plugin add agent-feeds@agent-feeds
```

## Install (Antigravity)

```sh
agy plugin install /absolute/path/to/agent-feeds/marketplace/plugins/agent-feeds
```

Then enable the sidecar in `~/.gemini/config/config.json` (Antigravity Desktop App):

```json
{ "sidecars": { "agent-feeds/feed-poller": { "enabled": true } } }
```

In `agy` CLI (which does not launch plugin sidecars), queued feed events drain automatically on turns via `PreInvocation` and `Stop` hooks. For live async wakeups while idle in a CLI session, run `node <plugin>/hooks/antigravity/watch.mjs --detach` once via `run_command` (outside the sandbox); `SessionStart` prints the exact path.

## Verification

- `feeds_status` lists each feed with its state and queued count.
- `feeds_check` returns any queued events as `<feed>` elements.
- Claude Code injects queued events at prompt boundaries. Set `{"wake":{"claude":true}}` in `~/.config/agent-feeds/config.json` and restart Claude to push into the open session. Legacy `wake.claude` command arrays enable push without executing the command.

## Known gaps (v0 scaffold)

- Codex: set `{"wake":{"codex":true}}` in `~/.config/agent-feeds/config.json`. The plugin queues wake events in the open thread. Without push, use `feeds_check`.
- The Antigravity sidecar's conversation discovery and push calls need a live drive to verify.
