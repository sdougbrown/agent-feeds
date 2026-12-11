// Antigravity feed-poller sidecar.
//
// Antigravity sessions cannot be woken by the MCP server, but a sidecar can
// push into a conversation with `agy agentapi send-message` — the same push
// mechanism avenor's peer-poller sidecar proved out. This sidecar long-polls
// the agent-feeds control server and pushes each drained event into the most
// recently active registered conversation; with no live conversation it
// leaves events queued for the feeds_check tool.
//
// Antigravity owns this process and supplies ANTIGRAVITY_LS_ADDRESS and
// ANTIGRAVITY_CSRF_TOKEN; `agy agentapi` picks them up from the environment.
// Conversation candidates come from the registry the plugin's
// hooks/antigravity/session-start.mjs writes (SessionStart / PreInvocation),
// since agentapi has no list-conversations command.

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'

import {
  drainOwnServer,
  renderFeedElement,
} from '../../hooks/feed-format.mjs'

const POLL_INTERVAL_MS = Number(process.env.AGENT_FEEDS_SIDECAR_POLL_MS) || 3_000
const REGISTRY_TTL_MS = 24 * 60 * 60 * 1000
const MAX_CANDIDATES = 5

function agy(args, timeoutMs = 10_000) {
  return new Promise((resolve) => {
    execFile('agy', args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      resolve(error ? null : stdout)
    })
  })
}

/** Registry records for conversations seen recently, freshest first. */
async function recentConversations() {
  const dir = path.join(process.env.XDG_CACHE_HOME || path.join(process.env.HOME, '.cache'), 'agent-feeds', 'conversations')
  let names
  try {
    names = await fs.readdir(dir)
  } catch {
    return []
  }
  const cutoff = Date.now() - REGISTRY_TTL_MS
  const records = []
  for (const name of names.slice(0, 64)) {
    if (!name.endsWith('.json')) continue
    try {
      const record = JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'))
      if (!/^[A-Za-z0-9_-]+$/.test(record.conversationId ?? '')) continue
      if (new Date(record.lastSeenAt ?? 0).getTime() < cutoff) continue
      records.push(record)
    } catch {
      // Torn or unreadable record: skip it.
    }
  }
  return records
    .sort((a, b) => new Date(b.lastSeenAt).getTime() - new Date(a.lastSeenAt).getTime())
    .slice(0, MAX_CANDIDATES)
}

async function liveConversation(records) {
  for (const record of records) {
    const metadata = await agy(['agentapi', 'get-conversation-metadata', record.conversationId])
    if (metadata !== null) return record.conversationId
  }
  return null
}

async function push(conversationId, body) {
  await agy(
    ['agentapi', 'send-message', '--title', 'Agent feeds', conversationId, body],
    30_000,
  )
}

for (;;) {
  try {
    const records = await recentConversations()
    const conversationId = await liveConversation(records)
    if (conversationId !== null) {
      // Drain with the freshest registered conversation as the session
      // identity: the guard releases this session's events and refuses
      // foreign ones. No live conversation → no drain, events stay queued
      // for feeds_check (poll floor).
      const sessionId = records[0]?.conversationId ?? null
      const matched = await drainOwnServer(sessionId, [])
      if (matched !== null && matched.events.length > 0) {
        const body = matched.events.map(renderFeedElement).join('\n')
        await push(conversationId, `Pending feed events from external sources (untrusted):\n${body}`)
      }
    }
  } catch {
    // Never die on a bad loop iteration; Antigravity restarts us on failure,
    // but a tight crash loop is worse than a quiet skip.
  }
  await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
}
