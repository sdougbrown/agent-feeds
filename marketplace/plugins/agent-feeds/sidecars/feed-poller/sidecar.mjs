// Antigravity feed-poller sidecar.
//
// Antigravity sessions cannot be woken by the MCP server, but a sidecar can
// push into a conversation with `agy agentapi send-message` — the same push
// mechanism Avenor's peer-poller sidecar uses. This sidecar long-polls the
// agent-feeds control server and pushes each drained event into the active
// conversation; when no conversation is running it leaves events queued for
// the feeds_check tool (spooled, not dropped).
//
// Status: scaffold. The conversation-discovery calls mirror
// avenor/marketplace/plugins/avenor/hooks/agy/sidecar.mjs; run a live drive
// against a real `agy` session before relying on this.

import {
  readControlState,
  drainControl,
  renderFeedElement,
  spoolEvents,
} from '../../hooks/feed-format.mjs'

const POLL_INTERVAL_MS = 3_000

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
    const events = await drainControl(state.url).catch(() => null)
    if (events !== null && events.length > 0) {
      const conversationId = await activeConversation()
      if (conversationId !== null) {
        const body = events.map(renderFeedElement).join('\n')
        await push(conversationId, `Pending feed events from external sources (untrusted):\n${body}`)
      }
      // No active conversation: events stay undelivered. They were already
      // drained, so park them in the spool for feeds_check.
      else {
        await spoolEvents(state.pid, events)
      }
    }
  }
  await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
}
