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

export async function drainRemote(
  baseUrl: string,
  feed?: string,
  timeoutMs = 5_000,
): Promise<FeedEvent[]> {
  const path = feed ? `/drain/${feed}` : '/drain'
  const response = await fetch(new URL(path, baseUrl), {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`control ${path} failed: ${response.status}`)
  const body = (await response.json()) as DrainResult
  return body.events
}

/** Find the running control server via the well-known state file and drain it. */
export async function drainFromStateFile(
  stateFile?: string,
): Promise<{ state: ControlStateFile; events: FeedEvent[] } | null> {
  const state = await readControlState(stateFile)
  if (!state) return null
  const events = await drainRemote(state.url)
  return { state, events }
}

/**
 * Spool path for out-of-band delivery. Harnesses whose hook output has no
 * context channel (Codex) append drained events here instead; the MCP
 * server's `feeds_check` merges them back so nothing is lost.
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
  try {
    const parsed = JSON.parse(text)
    return Array.isArray(parsed) ? (parsed as FeedEvent[]) : []
  } catch {
    return []
  }
}
