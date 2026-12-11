// Drains queued feed events from the agent-feeds control server and returns
// them to the harness as hook context.
//
// Claude Code: SessionStart and UserPromptSubmit hooks accept
// {"hookSpecificOutput": {"hookEventName": ..., "additionalContext": ...}} on
// stdout, so drained events ride straight into the model's context.
//
// With --spool (Codex, whose hook output has no additionalContext channel):
// drained events are appended to a spool file under
// $XDG_CACHE_HOME/agent-feeds/spool-<pid-of-control-server>.json and the hook
// exits silently; the feeds_check tool drains the spool first.
//
// Exit 0 in every non-error case: a hook must never block the session just
// because no feeds are running.

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const spool = process.argv.includes('--spool')

function statePaths() {
  const cache = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache')
  return path.join(cache, 'agent-feeds')
}

async function readControlState() {
  try {
    const text = await fs.readFile(path.join(statePaths(), 'agent-feeds.json'), 'utf8')
    const state = JSON.parse(text)
    return typeof state.url === 'string' ? state : null
  } catch {
    return null
  }
}

async function drain(baseUrl) {
  const response = await fetch(new URL('/drain', baseUrl), {
    method: 'POST',
    signal: AbortSignal.timeout(5_000),
  })
  if (!response.ok) return []
  const body = await response.json()
  return Array.isArray(body.events) ? body.events : []
}

function renderFeedElement(event) {
  const escape = (value) =>
    String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
  const from = event.from ? ` from="${escape(event.from)}"` : ''
  return `<feed name="${escape(event.feed)}"${from}>${escape(event.text)}</feed>`
}

const input = await (async () => {
  try {
    const text = await fs.readFile(0, 'utf8')
    return text.trim() === '' ? {} : JSON.parse(text)
  } catch {
    return {}
  }
})()

const state = await readControlState()
if (state === null) process.exit(0)

let events
try {
  events = await drain(state.url)
} catch {
  process.exit(0)
}
if (events.length === 0) process.exit(0)

const body = events.map(renderFeedElement).join('\n')

if (spool) {
  const spoolPath = path.join(statePaths(), `spool-${state.pid}.json`)
  let existing = []
  try {
    existing = JSON.parse(await fs.readFile(spoolPath, 'utf8'))
    if (!Array.isArray(existing)) existing = []
  } catch {
    existing = []
  }
  await fs.mkdir(statePaths(), { recursive: true })
  await fs.writeFile(spoolPath, JSON.stringify([...existing, ...events]))
  process.exit(0)
}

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
