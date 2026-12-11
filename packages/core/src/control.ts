import { promises as fs } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import type { FeedEvent, FeedStatusRow } from './types.js'
import type { FeedRunner } from './runner.js'

export const STATE_FILE_DIR = () => {
  const home = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache')
  return path.join(home, 'agent-feeds')
}

/** The well-known state file naming the running control server. */
export const STATE_FILE = () => path.join(STATE_FILE_DIR(), 'agent-feeds.json')

export interface ControlServerHandle {
  url: string
  port: number
  pid: number
  close(): Promise<void>
}

export interface ControlStateFile {
  url: string
  pid: number
  startedAt: string
}

/**
 * Minimal loopback HTTP control surface for the running FeedRunner. Hook
 * scripts (Claude Code, Codex) and sidecars drain queued events through it;
 * MCP tools talk to the runner directly in-process.
 *
 * Endpoints:
 * - `GET  /status`      → `{ "feeds": FeedStatusRow[] }`
 * - `POST /drain`       → `{ "events": FeedEvent[] }` (drains all feeds)
 * - `POST /drain/<name>`→ `{ "events": FeedEvent[] }` (drains one feed)
 *
 * The server binds 127.0.0.1 on an ephemeral port and records its URL in the
 * well-known state file so out-of-process consumers can find it.
 */
export async function startControlServer(
  runner: FeedRunner,
  options: { stateFile?: string } = {},
): Promise<ControlServerHandle> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const respond = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.method === 'GET' && url.pathname === '/status') {
      const rows: FeedStatusRow[] = runner.status()
      respond(200, { feeds: rows })
      return
    }
    const drainMatch = url.pathname.match(/^\/drain(?:\/([a-z0-9][a-z0-9_-]*))?$/)
    if (req.method === 'POST' && drainMatch) {
      const events: FeedEvent[] = drainMatch[1] ? runner.drainFeed(drainMatch[1]) : runner.drain()
      respond(200, { events })
      return
    }
    respond(404, { error: 'not found' })
  })

  const stateFile = options.stateFile ?? STATE_FILE()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('control server failed to bind')
  }
  const url = `http://127.0.0.1:${address.port}`

  await fs.mkdir(path.dirname(stateFile), { recursive: true })
  const state: ControlStateFile = {
    url,
    pid: process.pid,
    startedAt: new Date().toISOString(),
  }
  await fs.writeFile(stateFile, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 })

  return {
    url,
    port: address.port,
    pid: process.pid,
    close: async () => {
      await fs.rm(stateFile, { force: true })
      server.close()
    },
  }
}

/** Read the well-known state file; null when no control server is recorded. */
export async function readControlState(
  stateFile: string = STATE_FILE(),
): Promise<ControlStateFile | null> {
  try {
    const text = await fs.readFile(stateFile, 'utf8')
    const parsed = JSON.parse(text) as Partial<ControlStateFile>
    if (typeof parsed.url !== 'string') return null
    return parsed as ControlStateFile
  } catch {
    return null
  }
}
