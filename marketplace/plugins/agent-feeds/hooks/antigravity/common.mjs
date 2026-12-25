// Shared registry, poller-lock, hook-I/O, and agentapi helpers for the
// Antigravity hooks, CLI watcher, and feed-poller sidecar.

import fs from 'node:fs'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'

import {
  drainControl,
  readControlStateFile,
  renderFeedElement,
  sessionStateFile,
  stateDir,
  stateFile,
} from '../feed-format.mjs'

export const DELIVER_TIMEOUT_MS = 30_000
export const LIVENESS_TIMEOUT_MS = 10_000
export const REGISTRY_TTL_MS = 24 * 60 * 60 * 1000
export const MAX_CANDIDATES = 5
const RECLAIM_STALE_MS = 5_000

const CONVERSATION_ID = /^[A-Za-z0-9_-]+$/

export function isValidConversationId(id) {
  return typeof id === 'string' && CONVERSATION_ID.test(id)
}

export function conversationsDir() {
  return path.join(stateDir(), 'conversations')
}

export function pollersDir() {
  return path.join(stateDir(), 'pollers')
}

export function conversationRecordPath(conversationId) {
  if (!isValidConversationId(conversationId)) return ''
  return path.join(conversationsDir(), `${conversationId}.json`)
}

export function pollerLockPath(conversationId) {
  if (!isValidConversationId(conversationId)) return ''
  return path.join(pollersDir(), `${conversationId}.lock`)
}

// readFileSync, not fs.promises.readFile(0): the promise form throws for fd
// 0 on Node 24 and stat-size-hints pipes as empty.
export function readHookInput() {
  let text = ''
  try {
    text = fs.readFileSync(0, 'utf8')
  } catch {
    return {}
  }
  try {
    const parsed = text.trim() === '' ? {} : JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

// Flush stdout before exiting so large payloads on a pipe are not truncated.
export async function emitHook(payload) {
  await new Promise((resolve) => {
    process.stdout.write(JSON.stringify(payload), () => resolve())
  })
  process.exit(0)
}

export function formatFeedBatch(events) {
  const body = events.map(renderFeedElement).join('\n')
  return `Pending feed events from external sources (untrusted):\n${body}`
}

/**
 * Drain only a control server already bound to `conversationId`. Never posts
 * an empty ancestry chain to an unclaimed global `agent-feeds.json`, which
 * would hijack another session's newly booted MCP server.
 */
export async function drainBoundServer(conversationId, timeoutMs = 5_000) {
  if (!isValidConversationId(conversationId)) return null
  const perSession = await readControlStateFile(sessionStateFile(conversationId))
  let target = perSession
  if (target === null) {
    const shared = await readControlStateFile(stateFile())
    if (shared !== null && shared.sessionId === conversationId) {
      target = shared
    }
  }
  if (target === null) return null
  const events = await drainControl(target.url, timeoutMs, {
    sessionId: conversationId,
    ppidChain: [],
  }).catch(() => null)
  if (events === null) return null
  return { events, url: target.url, pid: target.pid, startedAt: target.startedAt }
}

/** Send a targeted heartbeat to a known control server URL within a short budget. */
export async function heartbeatUrl(url, sessionId, busy, ppidChain, timeoutMs = 2_000) {
  try {
    const response = await fetch(new URL('/heartbeat', url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: sessionId ?? null, busy, ppidChain }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) return false
    const body = await response.json()
    return body.ok === true
  } catch {
    return false
  }
}

export async function upsertConversation(conversationId) {
  const file = conversationRecordPath(conversationId)
  if (file === '') return
  const now = new Date().toISOString()
  const record = { conversationId, registeredAt: now, lastSeenAt: now }
  try {
    const existing = JSON.parse(await fsp.readFile(file, 'utf8'))
    if (typeof existing?.registeredAt === 'string') {
      record.registeredAt = existing.registeredAt
    }
  } catch {
    // First registration or unreadable record.
  }
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`
  await fsp.writeFile(tmp, JSON.stringify(record), { mode: 0o600 })
  await fsp.rename(tmp, file)
}

/** Registry records seen within `ttlMs`, freshest first. Prunes expired entries. */
export async function recentConversations({
  ttlMs = REGISTRY_TTL_MS,
  maxCandidates = MAX_CANDIDATES,
} = {}) {
  const dir = conversationsDir()
  let names
  try {
    names = await fsp.readdir(dir)
  } catch {
    return []
  }
  const cutoff = Date.now() - ttlMs
  const records = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const filePath = path.join(dir, name)
    try {
      const record = JSON.parse(await fsp.readFile(filePath, 'utf8'))
      if (!isValidConversationId(record?.conversationId)) continue
      const ts = Date.parse(record.lastSeenAt ?? '')
      if (!Number.isFinite(ts)) continue
      if (ts < cutoff) {
        await fsp.rm(filePath, { force: true }).catch(() => {})
        continue
      }
      records.push({ record, ts })
    } catch {
      // Torn or unreadable record: skip it.
    }
  }
  return records
    .sort((a, b) => b.ts - a.ts)
    .slice(0, maxCandidates)
    .map((entry) => entry.record)
}

export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

export function readPollerPid(conversationId) {
  const file = pollerLockPath(conversationId)
  if (file === '') return 0
  let pid = 0
  try {
    pid = Number(fs.readFileSync(file, 'utf8').trim())
  } catch {
    return 0
  }
  return Number.isInteger(pid) && pid > 0 && processAlive(pid) ? pid : 0
}

export function isPollerActive(conversationId) {
  return readPollerPid(conversationId) > 0
}

function tryReclaimStaleLock(file) {
  const reclaimFile = `${file}.reclaim`
  const tryCreate = () => {
    fs.writeFileSync(reclaimFile, String(process.pid), { mode: 0o600, flag: 'wx' })
    return true
  }
  let owned = false
  try {
    owned = tryCreate()
  } catch (err) {
    if (err?.code !== 'EEXIST') return false
    try {
      const stat = fs.statSync(reclaimFile)
      const holder = Number(fs.readFileSync(reclaimFile, 'utf8').trim())
      if (!processAlive(holder) && Date.now() - stat.mtimeMs > RECLAIM_STALE_MS) {
        fs.rmSync(reclaimFile, { force: true })
        owned = tryCreate()
      }
    } catch {
      return false
    }
  }
  if (!owned) return false
  try {
    let pid = 0
    try {
      pid = Number(fs.readFileSync(file, 'utf8').trim())
    } catch (err) {
      if (err?.code === 'ENOENT') return true
      return false
    }
    if (processAlive(pid)) return false
    fs.rmSync(file, { force: true })
    return true
  } catch {
    return false
  } finally {
    try { fs.rmSync(reclaimFile, { force: true }) } catch {}
  }
}

/**
 * Acquire an atomic per-conversation PID lock. One poller (App sidecar or CLI
 * watcher) owns delivery for a conversation at a time; a dead holder's lock is
 * reclaimed under a short-lived `.reclaim` guard so two racers cannot unlink a
 * newly acquired live lock.
 */
export async function acquirePollerLock(conversationId, { attempts = 3, waitMs = 0 } = {}) {
  const file = pollerLockPath(conversationId)
  if (file === '') return null
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    // Write PID to a private temp file and hard-link atomically so a racing
    // reader never sees an empty lock file and unlinks a live holder.
    const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`
    let linkErr = null
    try {
      fs.writeFileSync(tmp, String(process.pid), { mode: 0o600, flag: 'wx' })
      fs.linkSync(tmp, file)
    } catch (err) {
      linkErr = err
    } finally {
      try { fs.rmSync(tmp, { force: true }) } catch {}
    }
    if (linkErr === null) return file
    if (linkErr?.code !== 'EEXIST') return null

    let pid = 0
    try {
      pid = Number(fs.readFileSync(file, 'utf8').trim())
    } catch (err) {
      if (err?.code === 'ENOENT') continue
      return null
    }
    if (!processAlive(pid)) {
      if (tryReclaimStaleLock(file)) continue
    }
    if (waitMs <= 0) return null
    await new Promise((resolve) => setTimeout(resolve, waitMs))
  }
  return null
}

export function releasePollerLock(file) {
  if (typeof file !== 'string' || file === '') return
  try {
    const holder = Number(fs.readFileSync(file, 'utf8').trim())
    if (holder === process.pid) {
      fs.rmSync(file, { force: true })
    }
  } catch {
    // Already released.
  }
}

export function agentapiBin(env = process.env) {
  if (typeof env.AGENT_FEEDS_AGY_BIN === 'string' && env.AGENT_FEEDS_AGY_BIN !== '') {
    return env.AGENT_FEEDS_AGY_BIN
  }
  if (typeof env.ANTIGRAVITY_AGENTAPI_EXE === 'string' && env.ANTIGRAVITY_AGENTAPI_EXE !== '') {
    return env.ANTIGRAVITY_AGENTAPI_EXE
  }
  return 'agy'
}

/**
 * Parse an `agy agentapi` invocation's outcome. `agentapi` reports RPC
 * failures in a JSON envelope (`{"response":{},"error":"..."}`) even when it
 * exits 0, so both the exit status and the JSON `error` field are checked.
 */
export function parseAgentapiOutcome(error, stdout, stderr) {
  const out = typeof stdout === 'string' ? stdout.trim() : ''
  if (out !== '') {
    try {
      const parsed = JSON.parse(out)
      if (parsed !== null && typeof parsed === 'object' && parsed.error !== undefined && parsed.error !== null && parsed.error !== '' && parsed.error !== false) {
        const reason =
          typeof parsed.error === 'string'
            ? parsed.error
            : typeof parsed.error?.message === 'string' && parsed.error.message !== ''
              ? parsed.error.message
              : JSON.stringify(parsed.error)
        return { ok: false, reason }
      }
    } catch {
      // Non-JSON stdout falls through to exit status.
    }
  }
  if (error === null) return { ok: true, reason: '' }
  const detail = (typeof stderr === 'string' ? stderr.trim() : '') || out || error.message
  return { ok: false, reason: detail }
}

/** A failure that will never succeed on retry: the conversation was deleted
 * or the Language Server hosting it has exited. */
export function conversationGone(reason) {
  const text = String(reason).toLowerCase()
  return (
    text.includes('connection refused') ||
    text.includes('not found') ||
    text.includes('no such') ||
    text.includes('unknown conversation') ||
    text.includes('unknown session') ||
    text.includes('does not exist')
  )
}

export function checkConversationAlive(
  conversationId,
  { timeoutMs = LIVENESS_TIMEOUT_MS, env = process.env, signal = undefined } = {},
) {
  const bin = agentapiBin(env)
  return new Promise((resolve) => {
    execFile(
      bin,
      ['agentapi', 'get-conversation-metadata', conversationId],
      { env, timeout: timeoutMs, maxBuffer: 1024 * 1024, signal },
      (error, stdout, stderr) => {
        const outcome = parseAgentapiOutcome(error, stdout, stderr)
        if (outcome.ok) {
          resolve({ status: 'alive', reason: '' })
          return
        }
        if (conversationGone(outcome.reason)) {
          resolve({ status: 'gone', reason: outcome.reason })
          return
        }
        resolve({ status: 'error', reason: outcome.reason })
      },
    )
  })
}

export function deliverMessage(
  conversationId,
  text,
  { title = 'Agent feeds', timeoutMs = DELIVER_TIMEOUT_MS, env = process.env, signal = undefined } = {},
) {
  const bin = agentapiBin(env)
  return new Promise((resolve) => {
    execFile(
      bin,
      ['agentapi', 'send-message', '--title', title, conversationId, text],
      { env, timeout: timeoutMs, maxBuffer: 1024 * 1024, signal },
      (error, stdout, stderr) => {
        resolve(parseAgentapiOutcome(error, stdout, stderr))
      },
    )
  })
}
