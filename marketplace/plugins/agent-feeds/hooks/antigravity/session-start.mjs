// Agent Feeds Antigravity registration hook (SessionStart / PreInvocation).
//
// Antigravity delivers `conversationId` on stdin; there is no agentapi command
// to list conversations, so the sidecar needs this registry to know where to
// push. Writes/updates one JSON record per conversation under the state dir's
// conversations/ folder and exits 0 on every path — a failing hook must
// never block a session.

import { promises as fs, readFileSync } from 'node:fs'
import path from 'node:path'
import { stateDir } from '../feed-format.mjs'

function readStdin() {
  try {
    return readFileSync(0, 'utf8')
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

const conversationId =
  typeof input.conversationId === 'string' ? input.conversationId : ''
if (conversationId === '') process.exit(0)

const now = new Date().toISOString()
const file = path.join(stateDir(), 'conversations', `${conversationId}.json`)

try {
  let record = { conversationId, registeredAt: now, lastSeenAt: now }
  try {
    const existing = JSON.parse(await fs.readFile(file, 'utf8'))
    if (typeof existing.registeredAt === 'string') {
      record.registeredAt = existing.registeredAt
    }
  } catch {
    // First registration for this conversation.
  }
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify(record), { mode: 0o600 })
} catch {
  // Never block the session on registry trouble.
}
process.exit(0)
