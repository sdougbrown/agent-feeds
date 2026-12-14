import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { setTimeout as pause } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { readControlStateFile, stateDir } from './feed-format.mjs'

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

  const message = `Pending feed events from external sources (untrusted):\n${text}`
  const oversized = Buffer.byteLength(message) > 64 * 1024 || message.includes('\0')
  let accepted = false
  if (!oversized) {
    try {
      await queue(sessionId, message)
      accepted = true
    } catch {
      // A failed queue command leaves the batch available to feeds_check.
    }
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await pause(500 * attempt)
    const receipt = await post(url, '/settle', { sessionId, id, accepted }).catch(() => null)
    if (receipt?.ok) {
      if (oversized) await queue(sessionId, 'Call feeds_check to read pending external feed events (untrusted).')
      break
    }
    if (receipt?.status === 409) break
  }
  return accepted
}

export async function connect(sessionId, hostPid, directory = stateDir()) {
  const state = await readControlStateFile(join(directory, `codex-${hostPid}.json`))
  if (!state || !/^http:\/\/127\.0\.0\.1:\d+$/.test(state.url)) return null
  const response = await post(state.url, '/heartbeat', { sessionId, ppidChain: [hostPid] })
  if (!response.ok || !(await response.json()).ok) return null
  return state.live ? state.url : false
}

async function listen(sessionId) {
  if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(sessionId)) return
  let deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    try {
      const url = await connect(sessionId, process.ppid)
      if (url === false) return
      if (url) {
        while (await deliver(url, sessionId)) deadline = Date.now() + 30_000
        return
      }
    } catch {
      // The MCP server may have restarted. Rediscover the session binding.
    }
    await pause(500)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const input = JSON.parse(readFileSync(0, 'utf8') || '{}')
  await listen(input.session_id)
}
