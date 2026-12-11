# Hook-injected context (Claude Code)

## Sub-features

- `UserPromptSubmit` hook drains queued events into the model's context via
  `hookSpecificOutput.additionalContext`
- Boot-race grace: a control server under 5s old gets a bounded poll window
- Spool mode (`--spool`) for harnesses whose hooks cannot inject (Codex) — merges
  back through `feeds_check`. Proven on codex 0.177.1: hook drains the control
  server into `spool-<pid>.json`, `feeds_check` merges and clears.

## How to get to it (user POV)

The user installs the agent-feeds plugin; every session's prompts automatically
carry queued feed events — the model hears about external events without calling
any tool. The proof is the model quoting a `<feed>` element it never fetched.

## Driving it with Claude Code

Two files: the MCP config from the skill's Drive section, plus a hooks settings file:

```json
{"hooks": {"UserPromptSubmit": [{"hooks": [
  {"type": "command",
   "command": "node <repo>/marketplace/plugins/agent-feeds/hooks/drain.mjs",
   "timeout": 15}]}]}}
```

```sh
claude -p "Quote any <feed> elements injected into your context, verbatim. Do not call tools." \
  --model haiku --mcp-config <mcp-config> --settings <hooks-settings>
```

## Observable end state

The model's reply quotes `<feed name="verify" from="clock">tick from verify</feed>`
verbatim **without having called any tool** — the events came from injected hook
context. The tick feed in the fixture guarantees events exist by the time the hook
runs (the boot-race poll covers a freshly started server).

## Code paths

- `marketplace/plugins/agent-feeds/hooks/drain.mjs` — stdin parse, drain, grace poll, injection
- `marketplace/plugins/agent-feeds/hooks/feed-format.mjs` — state path, escaping, spool writer
- `packages/core/src/client.ts` — `readSpool`, `drainRemote`
- `packages/mcp/src/index.ts` — spool merge into `feeds_check`

## Gotchas

- Hook stdin is a **pipe**: it must be read with `fs.readFileSync(0)` — the promise
  API throws on node 24 and stat-hints pipes as empty. This silent failure was
  found by a live drive; if injection no-ops again, check stdin reading first.
- The hook must exit 0 on every non-error path; a missing control state file exits
  silently rather than blocking the session.
- Escaping lives in `feed-format.mjs` (vendored) and `core/src/protocol.ts`
  (canonical) — keep them identical or payload corruption diverges per delivery
  path.
