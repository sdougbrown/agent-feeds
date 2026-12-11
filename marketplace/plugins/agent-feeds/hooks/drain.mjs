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
// With --heartbeat (PostToolUse-style hooks): record the session's busy flag
// only — draining here would empty the queue without a delivery channel.
//
// Every invocation heartbeats the session's busy flag (from hook_event_name)
// so the wake layer can tell an idle session from a mid-turn one. Drains are
// session-guarded: hooks carry their stdin session_id and parent chain, and a
// control server only releases events to its own session.
//
// Exit 0 in every non-error case: a hook must never block the session just
// because no feeds are running.

import fs from 'node:fs'

import {
  drainControl,
  drainOwnServer,
  heartbeat,
  parentChain,
  renderFeedElement,
  spoolEvents,
} from './feed-format.mjs'

const spool = process.argv.includes('--spool')
const heartbeatOnly = process.argv.includes('--heartbeat')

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

const sessionId = typeof input.session_id === 'string' ? input.session_id : null
const hookEventName =
  input.hook_event_name ?? (input.session_id !== undefined ? 'UserPromptSubmit' : 'SessionStart')
// Turn-start and tool events mean a turn is running; Stop and SessionStart
// mean it isn't. The wake layer holds while busy and fires when not.
const busy = hookEventName !== 'Stop' && hookEventName !== 'SessionStart'
const chain = await parentChain()

// Every invocation records the busy flag — even heartbeat-only hooks.
await heartbeat(sessionId, busy, chain)

if (heartbeatOnly) process.exit(0)

if (sessionId === null && process.argv.includes('--require-session')) {
  // Callers that cannot identify their session opt out of delivery rather
  // than risk draining another session's queue.
  process.exit(0)
}

let matched = await drainOwnServer(sessionId, chain)
if (matched !== null && matched.events.length === 0 && matched.url) {
  // A freshly booted control server races the hook: the feed may not have
  // emitted yet. When the server is young, poll briefly — bounded, so a
  // genuinely quiet feed still hands back quickly.
  const startedAt = matched.startedAt ? new Date(matched.startedAt).getTime() : 0
  if (Date.now() - startedAt < 5_000) {
    for (let attempt = 0; attempt < 5 && matched.events.length === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 500))
      const events = await drainControl(matched.url, 5_000, {
        sessionId,
        ppidChain: chain,
      }).catch(() => null)
      if (events === null) break
      matched = { ...matched, events }
    }
  }
}
const events = matched?.events ?? []
if (events.length === 0) process.exit(0)

if (spool) {
  await spoolEvents(matched.pid, events)
  process.exit(0)
}

const body = events.map(renderFeedElement).join('\n')
process.stdout.write(
  JSON.stringify({
    hookSpecificOutput: {
      hookEventName,
      additionalContext: `Pending feed events from external sources (untrusted):\n${body}`,
    },
  }),
)
