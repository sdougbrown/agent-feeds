# In-process adapters (OpenCode, Pi)

## Sub-features

- OpenCode 2: tools registered via `setup()` → `ctx.tool.transform` (V1
  `server()` path retained for 1.18 hosts, poll-only)
- OpenCode 2 push delivery: feed events call `ctx.session.prompt` on the
  delivery-target session — `steer` injects at the next step boundary (and
  wakes an idle session), `followUp` maps to `delivery: "queue"` (follow-up
  turn once the current settles); a successful push claims the event so it
  does not resurface in `feeds_check`. Driven live (see below).
- Pi: four tools registered via `pi.registerTool` with the five-argument execute
  shape; push delivery via `pi.sendUserMessage` (unverified — see Gotchas)
- In-process runner: one runner per plugin location (OpenCode) / per session
  (Pi); on OpenCode the delivery target is the most recently user-prompted
  session in the plugin's project, tracked through server events

## How to get to it (user POV)

OpenCode users add the package to project `opencode.json` (`plugins` entry);
Pi users install the extension. The model gets the same four `feeds_*` tools as
the MCP harnesses, but the runner lives inside the session process — no
separate server. On OpenCode 2, events also push into the active session.

## Driving them

Recipes in the skill's Drive section (OpenCode: launch from the scratch dir
with a package-directory plugin entry and `--standalone` for the poll drive, or
`opencode serve` for the push drive; Pi: `pi -p -e <ext>`). The minimal proof
prompt is the same: call `feeds_status`, then `feeds_check`, report verbatim.

## Observable end state

The model reports a `running` feed row and drained `<feed name="...">` elements
verbatim — through tools registered by the in-process adapter, proving the
generation-specific registration shape works (V2 `editor.add` for OpenCode 2,
`{ content: [{type:'text'}] }` results for Pi). A healthy drive shows the model
noting events arriving between the two calls — the in-process queue delivering
while the session runs.

For OpenCode push: with a `steer`-tagged feed, the model quotes the injected
elements mid-turn without calling `feeds_check` (single turn); with a default
`followUp` feed, the transcript shows unprompted follow-up turns after the
session goes idle, each quoting one event, and a subsequent `feeds_check`
returns "No queued feed events" (push claims delivery).

## Code paths

- `packages/opencode/src/index.ts` — dual-generation entry, tool definitions,
  JSON-schema inputs, `createPushDelivery` (target tracking + inbox push)
- `packages/core/src/runner.ts` — async `onEvent` claims (identity-based
  removal) shared by push adapters
- `packages/pi/src/index.ts` — extension registration, push delivery

## Gotchas

- OpenCode plugin entries are **package directories**; a file path warns
  "must be a directory" and silently skips. Config discovery follows the **launch
  directory**, not `-w` — launch `opencode run` from the dir holding the config.
- `--standalone` boots a private server; without it the background service's
  stale config wins.
- OpenCode's served API needs **basic auth** — username `opencode`, the
  `server password` line from serve output; `Authorization: Bearer` is refused.
- OpenCode push targets the **most recently user-prompted session** in the
  plugin's project; events that arrive before any target exists stay queued
  for `feeds_check`. Only a validated target starts the runner, so
  `session:id` always binds. In-flight push claims are reserved in core: a
  `feeds_check` drain in the window cannot double-deliver the event the
  push owns.
- Pi: `-p` cannot answer the project-trust prompt — drive with `-e <path>`.
- Pi's `execute(toolCallId, params, signal, onUpdate, ctx)` must return
  `{ content: [{ type: 'text', text }], details }` — a bare string renders empty.
- Pi push delivery (`pi.sendUserMessage` on arrival) is unverified: only poll
  delivery has been driven. If push fires, the model sees events mid-session
  without prompting; distinguish this in the evidence.
