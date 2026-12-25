// Shared delivery helpers for the agent-feeds hook scripts and sidecar.
//
// These exist as a vendored sibling file (not an npm import) because hook
// scripts must run dependency-free. They mirror the canonical logic in
// @dougbots/agent-feeds-core (core/src/protocol.ts, core/src/control.ts);
// when you change one side, change the other.

import fs from 'node:fs'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// readFileSync, not fs.promises.readFile(0): the promise form throws for fd
// 0 on Node 24 and stat-size-hints pipes as empty.
export function readHookStdin() {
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

/** The well-known directory holding the control server's state file. */
export function stateDir() {
  const cache = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache')
  return path.join(cache, 'agent-feeds')
}

/** The well-known state file naming the running control server. */
export function stateFile() {
  return path.join(stateDir(), 'agent-feeds.json')
}

/** The per-session state file written when a server adopts a session. */
export function sessionStateFile(sessionId) {
  return path.join(stateDir(), `agent-feeds-${sessionId}.json`)
}

/**
 * This process's parent chain, up to `hops` entries: the harness spawned
 * both hooks and MCP servers, so a same-session hook's chain intersects the
 * control server's — the proof that lets a server adopt without races.
 */
export async function parentChain(hops = 3) {
  const chain = []
  let pid = process.ppid
  for (let i = 0; i < hops && pid > 1; i++) {
    chain.push(pid)
    const next = await parentPid(pid)
    if (next === null || next <= 1) break
    pid = next
  }
  return chain
}

/** The parent pid of a process: /proc on Linux, ps elsewhere; null if unknown. */
async function parentPid(pid) {
  if (process.platform === 'linux') {
    try {
      const stat = await fsp.readFile(`/proc/${pid}/stat`, 'utf8')
      const after = stat.slice(stat.lastIndexOf(')') + 2)
      const ppid = Number(after.split(' ')[1])
      return Number.isInteger(ppid) ? ppid : null
    } catch {
      return null
    }
  }
  const { execFile } = await import('node:child_process')
  return new Promise((resolve) => {
    execFile('ps', ['-o', 'ppid=', '-p', String(pid)], (error, stdout) => {
      if (error) return resolve(null)
      const ppid = Number(stdout.trim())
      resolve(Number.isInteger(ppid) ? ppid : null)
    })
  })
}

/** Read a control state file; null when absent or unreadable. */
export async function readControlStateFile(file) {
  try {
    const state = JSON.parse(await fsp.readFile(file, 'utf8'))
    return typeof state.url === 'string' ? state : null
  } catch {
    return null
  }
}

/**
 * Drain queued events from this session's control server. Candidates: the
 * session's own state file first, then the well-known one (a freshly booted
 * server before adoption). Servers guard drains by session id and ancestry,
 * so a wrong candidate returns empty instead of stealing another session's
 * events. Returns `{ events, url, pid }` or null when nothing was drained.
 */
export async function drainOwnServer(sessionId, ppidChain) {
  const candidates = sessionId ? [sessionStateFile(sessionId), stateFile()] : [stateFile()]
  const seen = new Set()
  let last = null
  for (const file of candidates) {
    if (seen.has(file)) continue
    seen.add(file)
    const state = await readControlStateFile(file)
    if (state === null) continue
    last = state
    const events = await drainControl(state.url, 5_000, {
      sessionId: sessionId ?? null,
      ppidChain,
    }).catch(() => null)
    if (events !== null && events.length > 0) {
      return { events, url: state.url, pid: state.pid, startedAt: state.startedAt }
    }
  }
  return last === null
    ? null
    : { events: [], url: last.url, pid: last.pid, startedAt: last.startedAt }
}

/** Send a heartbeat to a known control server URL. */
export async function heartbeatUrl(url, sessionId, busy, ppidChain, timeoutMs = 5_000) {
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

/** Record this session's busy flag on the control server. Fire-and-forget. */
export async function heartbeat(sessionId, busy, ppidChain, timeoutMs = 5_000) {
  const candidates = sessionId ? [sessionStateFile(sessionId), stateFile()] : [stateFile()]
  const seen = new Set()
  for (const file of candidates) {
    if (seen.has(file)) continue
    seen.add(file)
    const state = await readControlStateFile(file)
    if (state === null) continue
    if (await heartbeatUrl(state.url, sessionId, busy, ppidChain, timeoutMs)) return true
  }
  return false
}

/** The spool file for out-of-band delivery, keyed by the runner's pid. */
export function spoolFile(pid) {
  return path.join(stateDir(), `spool-${pid}.json`)
}

/** Read the control server's state; null when none is recorded. */
export async function readControlState() {
  try {
    const state = JSON.parse(await fsp.readFile(stateFile(), 'utf8'))
    return typeof state.url === 'string' ? state : null
  } catch {
    return null
  }
}

/** Drain queued events from the control server; [] on any failure. */
export async function drainControl(url, timeoutMs = 5_000, payload = null) {
  const response = await fetch(new URL('/drain', url), {
    method: 'POST',
    headers: payload ? { 'content-type': 'application/json' } : undefined,
    body: payload ? JSON.stringify(payload) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) return []
  const body = await response.json()
  return Array.isArray(body.events) ? body.events : []
}

// Mirror of core's escapeXml: keep payload content from closing a <feed> element.
function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

/** Render an event as the untrusted `<feed name="..." from="...">` element.
 * Structured `data` rides inside as an escaped nested <data> element and a
 * degraded image reference becomes an escaped [image: <path>] marker,
 * matching core's renderFeedElement. */
export function renderFeedElement(event) {
  const from = event.from ? ` from="${escapeXml(event.from)}"` : ''
  const data = event.data
    ? `<data>${escapeXml(JSON.stringify(event.data))}</data>`
    : ''
  const image = event.image && event.image.path
    ? ` [image: ${escapeXml(event.image.path)}]`
    : ''
  return `<feed name="${escapeXml(event.feed)}"${from}>${data}${escapeXml(event.text)}${image}</feed>`
}

/** Render a batch of events with the shared untrusted-input framing. */
export function formatFeedBatch(events) {
  const body = events.map(renderFeedElement).join('\n')
  return `Pending feed events from external sources (untrusted):\n${body}`
}

/**
 * Append events to the runner's spool file as line-delimited JSON. Appending
 * (never read-modify-write) keeps concurrent writers — hook and sidecar —
 * from dropping each other's events; core's readSpool parses this format.
 */
export async function spoolEvents(pid, events) {
  await fsp.mkdir(stateDir(), { recursive: true })
  const lines = events.map((event) => JSON.stringify(event)).join('\n')
  await fsp.appendFile(spoolFile(pid), lines + '\n')
}
