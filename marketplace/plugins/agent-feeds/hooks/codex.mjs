import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { setTimeout as pause } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { heartbeat, parentChain, readControlStateFile, sessionStateFile } from './feed-format.mjs'

export async function queueMessage(id, text, run = promisify(execFile)) {
  await run('codex', ['queue', '--thread', id, '--message', text], { timeout: 10_000 })
}

async function post(url, path, payload) {
  return fetch(url + path, {
    method: 'POST',
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(5000),
  })
}

export async function deliver(url, sessionId, queue = queueMessage) {
  const response = await post(url, '/poll', { sessionId })
  if (response.status === 409) return false
  if (!response.ok) throw new Error(`poll failed: ${response.status}`)
  const { id, text } = await response.json()
  if (!id) return true

  let accepted = false
  try {
    await queue(sessionId, `Pending feed events from external sources (untrusted):\n${text}`)
    accepted = true
  } catch {
    // A failed queue command leaves the batch available to feeds_check.
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await pause(500 * attempt)
    const receipt = await post(url, '/settle', { sessionId, id, accepted }).catch(() => null)
    if (receipt?.ok || receipt?.status === 409) break
  }
  return accepted
}

async function listen(sessionId) {
  if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(sessionId)) return
  const chain = await parentChain()
  const file = sessionStateFile(sessionId)
  let deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (await heartbeat(sessionId, false, chain)) {
      const state = await readControlStateFile(file)
      if (state?.sessionId === sessionId && /^http:\/\/127\.0\.0\.1:\d+$/.test(state.url)) {
        if (!state.live) return
        try {
          while (await deliver(state.url, sessionId)) {
            deadline = Date.now() + 30_000
          }
          return
        } catch {
          // The MCP server may have restarted. Rediscover the session binding.
        }
      }
    }
    await pause(500)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const input = JSON.parse(readFileSync(0, 'utf8') || '{}')
  await listen(input.session_id)
}
