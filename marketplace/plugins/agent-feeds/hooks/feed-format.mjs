// Shared delivery helpers for the agent-feeds hook scripts and sidecar.
//
// These exist as a vendored sibling file (not an npm import) because hook
// scripts must run dependency-free. They mirror the canonical logic in
// @dougbots/agent-feeds-core (core/src/protocol.ts, core/src/control.ts);
// when you change one side, change the other.

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** The well-known directory holding the control server's state file. */
export function stateDir() {
  const cache = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache')
  return path.join(cache, 'agent-feeds')
}

/** The well-known state file naming the running control server. */
export function stateFile() {
  return path.join(stateDir(), 'agent-feeds.json')
}

/** The spool file for out-of-band delivery, keyed by the runner's pid. */
export function spoolFile(pid) {
  return path.join(stateDir(), `spool-${pid}.json`)
}

/** Read the control server's state; null when none is recorded. */
export async function readControlState() {
  try {
    const state = JSON.parse(await fs.readFile(stateFile(), 'utf8'))
    return typeof state.url === 'string' ? state : null
  } catch {
    return null
  }
}

/** Drain queued events from the control server; [] on any failure. */
export async function drainControl(url, timeoutMs = 5_000) {
  const response = await fetch(new URL('/drain', url), {
    method: 'POST',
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
 * Structured `data` rides inside as an escaped nested <data> element, matching
 * core's renderFeedElement. */
export function renderFeedElement(event) {
  const from = event.from ? ` from="${escapeXml(event.from)}"` : ''
  const data = event.data
    ? `<data>${escapeXml(JSON.stringify(event.data))}</data>`
    : ''
  return `<feed name="${escapeXml(event.feed)}"${from}>${data}${escapeXml(event.text)}</feed>`
}

/**
 * Append events to the runner's spool file as line-delimited JSON. Appending
 * (never read-modify-write) keeps concurrent writers — hook and sidecar —
 * from dropping each other's events; core's readSpool parses this format.
 */
export async function spoolEvents(pid, events) {
  await fs.mkdir(stateDir(), { recursive: true })
  const lines = events.map((event) => JSON.stringify(event)).join('\n')
  await fs.appendFile(spoolFile(pid), lines + '\n')
}
