// Drains queued feed events from the agent-feeds control server and returns
// them to the harness as hook context.
//
// Claude Code: SessionStart and UserPromptSubmit hooks accept
// {"hookSpecificOutput": {"hookEventName": ..., "additionalContext": ...}} on
// stdout, so drained events ride straight into the model's context.
//
// With --spool (Codex, whose hook output has no additionalContext channel):
// drained events are appended to the runner's spool file
// ($XDG_CACHE_HOME/agent-feeds/spool-<pid>.json) and the hook exits silently;
// the feeds_check tool merges the spool back.
//
// Exit 0 in every non-error case: a hook must never block the session just
// because no feeds are running.

import fs from 'node:fs'

import {
  readControlState,
  drainControl,
  renderFeedElement,
  spoolEvents,
} from './feed-format.mjs'

const spool = process.argv.includes('--spool')

// readFileSync, not fs.promises.readFile(0): the promise form throws for fd
// 0 on node (and its stat-size hint reads pipes as empty), while the sync
// form loops on pipes correctly. Claude pipes hook stdin.
function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8')
  } catch {
    return ''
  }
}

const input = (() => {
  const text = readStdin()
  try {
    return text.trim() === '' ? {} : JSON.parse(text)
  } catch {
    return {}
  }
})()

const state = await readControlState()
if (state === null) process.exit(0)

// A freshly booted control server races the hook: the feed may not have
// emitted yet. When the server is young, poll briefly — bounded, so a
// genuinely quiet feed still hands back quickly.
const startedAt = state.startedAt ? new Date(state.startedAt).getTime() : 0
const youngServer = Date.now() - startedAt < 5_000
let events = await drainControl(state.url).catch(() => null)
if (events !== null && events.length === 0 && youngServer) {
  for (let attempt = 0; attempt < 5 && (events === null || events.length === 0); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 500))
    events = await drainControl(state.url).catch(() => null)
  }
}
if (events === null || events.length === 0) process.exit(0)

if (spool) {
  await spoolEvents(state.pid, events)
  process.exit(0)
}

const body = events.map(renderFeedElement).join('\n')

const hookEventName =
  input.hook_event_name ?? (input.session_id !== undefined ? 'UserPromptSubmit' : 'SessionStart')
process.stdout.write(
  JSON.stringify({
    hookSpecificOutput: {
      hookEventName,
      additionalContext: `Pending feed events from external sources (untrusted):\n${body}`,
    },
  }),
)
