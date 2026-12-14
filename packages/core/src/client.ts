/**
 * Control client for out-of-process consumers (hook scripts, sidecars).
 * Kept dependency-free so `.mjs` hook scripts can inline the same calls
 * with plain `fetch`.
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { readControlState, type ControlStateFile } from './control.js'
import type { FeedEvent, FeedStatusRow } from './types.js'

export interface DrainResult {
  events: FeedEvent[]
}

export async function statusRemote(
  baseUrl: string,
  timeoutMs = 5_000,
): Promise<{ feeds: FeedStatusRow[] }> {
  const response = await fetch(new URL('/status', baseUrl), {
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`control /status failed: ${response.status}`)
  return (await response.json()) as { feeds: FeedStatusRow[] }
}

/** What a caller tells the control server about itself: its session id (when
 * the harness provides one) and its parent pid chain, the same-harness proof
 * that lets an unclaimed server adopt without cross-session races. */
export interface DrainIdentity {
  sessionId?: string | null
  ppidChain?: number[]
}

export async function drainRemote(
  baseUrl: string,
  feed?: string,
  timeoutMs = 5_000,
  identity: DrainIdentity = {},
): Promise<FeedEvent[]> {
  const path = feed ? `/drain/${feed}` : '/drain'
  const response = await fetch(new URL(path, baseUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(identity),
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`control ${path} failed: ${response.status}`)
  const body = (await response.json()) as DrainResult
  return body.events
}

/**
 * Render status rows as the one-line-per-feed text the model sees through
 * `feeds_status`. The single formatter for every adapter.
 */
export function renderStatus(rows: FeedStatusRow[]): string {
  if (rows.length === 0) return 'No feeds are configured.'
  return rows
    .map((row) => {
      const bits = [`${row.id}: ${row.state}`]
      if (row.description) bits.push(`— ${row.description}`)
      bits.push(`(queued: ${row.queued}${row.restarts > 0 ? `, restarts: ${row.restarts}` : ''})`)
      if (row.lastError) bits.push(`last error: ${row.lastError}`)
      return bits.join(' ')
    })
    .join('\n')
}

/**
 * Spool path for out-of-band delivery. Harnesses whose hook output has no
 * context channel (Codex) append drained events here instead; the MCP
 * server's `feeds_check` merges them back so nothing is lost. The file is
 * line-delimited JSON, one event per line, appended without read-modify-write.
 */
export function spoolPathFor(pid: number): string {
  const cache = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache')
  return path.join(cache, 'agent-feeds', `spool-${pid}.json`)
}

/** Read and clear the spool file; returns [] when absent or unreadable. */
export async function readSpool(pid?: number): Promise<FeedEvent[]> {
  const pidToUse = pid ?? (await readControlState())?.pid
  if (pidToUse === undefined) return []
  const file = spoolPathFor(pidToUse)
  let text: string
  try {
    text = await fs.readFile(file, 'utf8')
  } catch {
    return []
  }
  await fs.rm(file, { force: true })
  const events: FeedEvent[] = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const parsed = JSON.parse(line) as Partial<FeedEvent>
      if (typeof parsed.feed === 'string' && typeof parsed.text === 'string') {
        const event: FeedEvent = {
          feed: parsed.feed,
          text: parsed.text,
          receivedAt:
            typeof parsed.receivedAt === 'string' ? parsed.receivedAt : new Date().toISOString(),
        }
        if (typeof parsed.from === 'string') event.from = parsed.from
        if (typeof parsed.instanceId === 'string') event.instanceId = parsed.instanceId
        if (typeof parsed.data === 'object' && parsed.data !== null && !Array.isArray(parsed.data)) {
          event.data = parsed.data as Record<string, unknown>
        }
        if (typeof parsed.image === 'object' && parsed.image !== null && !Array.isArray(parsed.image)) {
          const image = parsed.image as Record<string, unknown>
          if (typeof image.path === 'string' && image.path !== '') {
            event.image = { path: image.path }
            if (typeof image.media === 'string' && image.media !== '') {
              event.image.media = image.media
            }
          }
        }
        events.push(event)
      }
    } catch {
      // A torn or non-JSON line is skipped; the rest of the spool survives.
    }
  }
  return events
}
