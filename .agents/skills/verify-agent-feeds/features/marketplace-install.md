# Marketplace install (Claude Code)

## Sub-features

- Marketplace registration from GitHub (`claude plugin marketplace add sdougbrown/agent-feeds`)
- Plugin install (`claude plugin install agent-feeds@agent-feeds`) — user scope
- The installed plugin's MCP server runs the **published npm package** via
  `npx -y @dougbots/agent-feeds-mcp` — the distribution path this repo ships
- Plugin hooks (hook-injected context) load with the install

## How to get to it (user POV)

```sh
claude plugin marketplace add sdougbrown/agent-feeds
claude plugin install agent-feeds@agent-feeds
# start a new session — plugins load at session start
```

Stage a user-scope manifest (`~/.config/agent-feeds/feeds/feeds.json`), then in a
fresh session ask the model to call `feeds_status` / `feeds_check`.

## Observable end state

A fresh session (no scratch configs, no local checkout needed) shows a `running`
feed row and drains live `<feed name="..." from="clock">` events through the
plugin-namespaced tools (`mcp__plugin_agent-feeds_agent-feeds__*`), and hook
injection quotes events into context on the same session's prompts.

## Code paths

- `.claude-plugin/marketplace.json` — the **root** manifest Claude Code's
  owner/repo installer requires
- `marketplace/.agents/plugins/marketplace.json` — the marketplace-subdir manifest
  for the `.agents`-style registration
- `marketplace/plugins/agent-feeds/.mcp.json` — npx launch of the published package

## Gotchas

- **The root `.claude-plugin/marketplace.json` is mandatory for GitHub-source
  installs** — the installer clones the repo and looks there; the
  `marketplace/.agents/` manifest alone fails with "Marketplace file not found".
  This cost the first marketplace drive.
- Install writes to user-level Claude config; remove with
  `claude plugin uninstall agent-feeds@agent-feeds` and
  `claude plugin marketplace remove agent-feeds` when unwinding.
- In headless `-p` mode, plugin MCP tools need `--allowedTools` per tool
  (`mcp__plugin_agent-feeds_agent-feeds__feeds_status`, ...); interactive sessions
  prompt normally.
- The npm runtime version (npmjs) and the plugin manifest version are bumped
  together by the bump workflow; `npx` resolves whatever `latest` is.
