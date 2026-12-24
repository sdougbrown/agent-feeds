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
- `packages/opencode/src/index.ts`: `createPushDelivery` — `ctx.session.prompt` wakes the idle delivery-target session (no opt-in; the runner is in-process).

## OpenCode live push

Driven live on opencode 2.6.6 (see the skill's OpenCode drive recipe — `opencode serve` + HTTP API, basic auth `opencode:<server password>`):

1. Build the packages; serve from the scratch dir with the plugin package configured under `plugins` and `AGENT_FEEDS_PATH` exported.
2. Create a session through the API and prompt it once so it becomes the delivery target (any user prompt binds it).
3. Let the turn finish. With a ticking feed, the transcript then shows **unprompted assistant turns**, each quoting one `<feed>` element — idle wake with no client action.
4. Mid-turn: prompt a `sleep 8` bash call. With a `delivery: "steer"` feed, events inject at the next step boundary and the model quotes them in the same turn.
5. A post-push `feeds_check` returns "No queued feed events" — pushes claim delivery; the poll floor only holds what push refuses.

Unlike Claude/Codex, no wake config is needed: the runner lives in the plugin and already holds a server client.

## Codex live push

1. Use a scratch `CODEX_HOME` with authentication, `XDG_CACHE_HOME` and `XDG_CONFIG_HOME`. Use the controlled source above and export `AGENT_FEEDS_PATH`.
2. Set `{"wake":{"codex":true}}` in `$XDG_CONFIG_HOME/agent-feeds/config.json`. Copy `marketplace/` and replace only `npx -y @dougbots/agent-feeds-mcp` in `codex.mcp.json` with `node <absolute-built-entry>`. Keep the shell and environment bindings.
3. Run `codex plugin marketplace add <copy>` and `codex plugin add agent-feeds@agent-feeds`. Launch interactive Codex from a neutral directory with the plugin hooks trusted.
4. Ask Codex to quote incoming feed XML. After it settles, append a record to the feed file. Verify that the open thread quotes the record without another prompt.
5. Ask Codex to run a long command. Append a second record while the command runs. Verify one follow-up in the same thread after the current turn finishes.
6. Disable push, restart, and verify that `feeds_check` can still retrieve the queued XML. Save transcript excerpts and remove the scratch credentials.
