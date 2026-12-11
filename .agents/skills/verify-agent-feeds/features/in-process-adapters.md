# In-process adapters (OpenCode, Pi)

## Sub-features

- OpenCode 2: tools registered via `setup()` → `ctx.tool.transform` (V1
  `server()` path retained for 1.18 hosts)
- Pi: four tools registered via `pi.registerTool` with the five-argument execute
  shape; push delivery via `pi.sendUserMessage` (unverified — see Gotchas)
- In-process runner: manifests load at session start, feeds die with the session

## How to get to it (user POV)

OpenCode users add the package to project `opencode.json`; Pi users install the
extension. The model gets the same four `feeds_*` tools as the MCP harnesses, but
the runner lives inside the session process — no separate server.

## Driving them

Recipes in the skill's Drive section (OpenCode: launch from the scratch dir with a
package-directory plugin entry and `--standalone`; Pi: `pi -p -e <ext>`). The
minimal proof prompt is the same: call `feeds_status`, then `feeds_check`, report
verbatim.

## Observable end state

The model reports a `running` feed row and drained `<feed name="...">` elements
verbatim — through tools registered by the in-process adapter, proving the
generation-specific registration shape works (V2 `editor.add` for OpenCode 2,
`{ content: [{type:'text'}] }` results for Pi). A healthy drive shows the model
noting events arriving between the two calls — the in-process queue delivering
while the session runs.

## Code paths

- `packages/opencode/src/index.ts` — dual-generation entry, tool definitions, JSON-schema inputs
- `packages/pi/src/index.ts` — extension registration, push delivery
- `packages/core/src/runner.ts` — the shared runner both embed

## Gotchas

- OpenCode plugin entries are **package directories**; a file path warns
  "must be a directory" and silently skips. Config discovery follows the **launch
  directory**, not `-w` — launch `opencode run` from the dir holding the config.
- `--standalone` boots a private server; without it the background service's
  stale config wins.
- Pi: `-p` cannot answer the project-trust prompt — drive with `-e <path>`.
- Pi's `execute(toolCallId, params, signal, onUpdate, ctx)` must return
  `{ content: [{ type: 'text', text }], details }` — a bare string renders empty.
- Push delivery (`pi.sendUserMessage` on arrival) is unverified: only poll delivery
  has been driven. If push fires, the model sees events mid-session without
  prompting; distinguish this in the evidence.
