# Idle wake (open-but-idle sessions)

## Claude Code live push

1. Build the packages and copy the plugin into a scratch directory. Point the copy's `.mcp.json` at the built MCP entry, keeping `AGENT_FEEDS_HARNESS=claude`.
2. Set scratch `XDG_CONFIG_HOME` and `XDG_CACHE_HOME`. Write `{"wake":{"claude":true}}` to `$XDG_CONFIG_HOME/agent-feeds/config.json`.
3. Use a controlled source such as `["tail", "-n", "+1", "-f", "<absolute-path-to-empty-file>"]` for the verify feed. Set `on_idle` to `wake`.
4. Launch `claude -p --plugin-dir <copy> --model haiku --input-format stream-json --output-format stream-json --verbose`. Keep stdin open. Ask for READY and verbatim XML for future feed events.
5. After the first result, append a JSON line with text `idle-42` and sender `clock` to the file. Send no user prompt. Expect a second result quoting the event in the original session.
6. Ask Claude to run `sleep 6` and report any new feed XML. When the tool starts, append a line with text `mid-turn-75`. The same turn must quote the second event.

Keep the stream transcript, including session IDs. The module must load: a hooks settings file alone tests prompt injection, not push. Verify the fallback separately with wake disabled.

## Code paths

- `marketplace/plugins/agent-feeds/hooks/register.js`: session and main-turn hooks.
- `packages/mcp/src/index.ts`: wake configuration and session binding.
- `packages/core/src/control.ts` and `runner.ts`: long poll, reservation and receipt.

Codex still uses the command wake loop. A Claude drive does not prove Codex wake.
