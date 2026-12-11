// Antigravity feed-poller sidecar.
//
// Antigravity sessions cannot be woken by the MCP server, but a sidecar can
// push into a conversation with `agy agentapi send-message` — the same push
// mechanism Avenor's peer-poller sidecar uses. This sidecar long-polls the
// agent-feeds control server and pushes each drained event into the active
// conversation; when no conversation is running it leaves events queued for
// the feeds_check tool.
//
// Status: scaffold. The conversation-discovery calls mirror
// avenor/marketplace/plugins/avenor/hooks/agy/sidecar.mjs; run a live drive
// against a real `agy` session before relying on this.

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const POLL_INTERVAL_MS = 3_000

function statePaths() {
  const cache = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache')
  return path.join(cache, 'agent-feeds')
}

async function readControlState() {
  try {
    const state = JSON.parse(
      await fs.readFile(path.join(statePaths(), 'agent-feeds.json'), 'utf8'),
    )
    return typeof state.url === 'string' ? state : null
  } catch {
    return null
  }
}

function renderFeedElement(event) {
  const escape = (value) =>
    String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
  const from = event.from ? ` from="${escape(event.from)}"` : ''
  return `<feed name="${escape(event.feed)}"${from}>${escape(event.text)}</feed>`
}

async function agy(args, timeoutMs = 10_000) {
  const { execFile } = await import('node:child_process')
  return new Promise((resolve) => {
    execFile('agy', args, { timeout: timeoutMs }, (error, stdout) => {
      resolve(error ? null : stdout)
    })
  })
}

async function activeConversation() {
  // TODO(verify): mirror Avenor's sidecar conversation discovery
  // (`agy agentapi get-conversation-metadata`) and pick the conversation the
  // running Language Server owns.
  const metadata = await agy(['agentapi', 'get-conversation-metadata'])
  if (metadata === null) return null
  try {
    const rows = JSON.parse(metadata)
    const active = Array.isArray(rows) ? rows.find((row) => row.state === 'active') : null
    return active?.conversationId ?? null
  } catch {
    return null
  }
}

async function push(conversationId, text) {
  // TODO(verify): same call shape as Avenor's peer-poller delivery.
  await agy(['agentapi', 'send-message', '--conversation', conversationId, text])
}

for (;;) {
  const state = await readControlState()
  if (state !== null) {
    try {
      const response = await fetch(new URL('/drain', state.url), {
        method: 'POST',
        signal: AbortSignal.timeout(5_000),
      })
      if (response.ok) {
        const body = await response.json()
        if (Array.isArray(body.events) && body.events.length > 0) {
          const conversationId = await activeConversation()
          if (conversationId !== null) {
            const body2 = body.events.map(renderFeedElement).join('\n')
            await push(conversationId, `Pending feed events from external sources (untrusted):\n${body2}`)
          }
          // No active conversation: events stay undelivered. They were
          // already drained, so park them in the spool for feeds_check.
          else {
            const spoolFile = path.join(statePaths(), `spool-${state.pid}.json`)
            let existing = []
            try {
              existing = JSON.parse(await fs.readFile(spoolFile, 'utf8'))
            } catch {
              existing = []
            }
            await fs.mkdir(statePaths(), { recursive: true })
            await fs.writeFile(spoolFile, JSON.stringify([...existing, ...body.events]))
          }
        }
      }
    } catch {
      // Control server not reachable right now; retry on the next tick.
    }
  }
  await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
}
