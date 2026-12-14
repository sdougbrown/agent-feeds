import { promises as fs } from 'node:fs'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import type { FeedEvent, FeedStatusRow } from './types.js'
import type { FeedRunner } from './runner.js'
import { renderFeedElement } from './protocol.js'

export const STATE_FILE_DIR = () => {
  const home = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache')
  return path.join(home, 'agent-feeds')
}

/** The well-known state file naming the running control server. */
export const STATE_FILE = () => path.join(STATE_FILE_DIR(), 'agent-feeds.json')

/** The per-session state file written once the server adopts a session. */
export const stateFileFor = (sessionId: string) =>
  path.join(STATE_FILE_DIR(), `agent-feeds-${sessionId}.json`)

export interface ControlServerHandle {
  url: string
  port: number
  pid: number
  /** The adopted session binding, or null while unclaimed (wake loop uses this). */
  getSession(): SessionBinding | null
  /** Clear the binding so the next hook re-adopts (used after a wake-resume). */
  unbind(): void
  close(): Promise<void>
}

export interface ControlStateFile {
  url: string
  live?: boolean
  pid: number
  startedAt: string
  /** Set once the server adopts a session; null until a hook claims it. */
  sessionId?: string | null
}

/** The server's view of its session: binding plus the busy heartbeat. */
export interface SessionBinding {
  sessionId: string
  busy: boolean
  updatedAt: string
}

/**
 * Minimal loopback HTTP control surface for the running FeedRunner. Hook
 * scripts (Claude Code, Codex) and sidecars drain queued events through it;
 * MCP tools talk to the runner directly in-process.
 *
 * Endpoints:
 * - `GET  /status`      → `{ "feeds": FeedStatusRow[] }`
 * - `POST /drain`       → `{ "events": FeedEvent[] }` — body `{sessionId,
 *   ppidChain}` optional. Session-guarded: a server bound to one session
 *   never releases events to another, and adoption of an unbound server
 *   verifies the caller shares ancestry with the server (both were spawned
 *   by the same harness process), closing the cross-session adoption race.
 * - `POST /drain/<name>`→ same guard, one feed
 * - `POST /heartbeat`   → `{sessionId, busy, ppidChain}` — binds like drain
 *   and records the session's busy flag for the wake loop
 *
 * The server binds 127.0.0.1 on an ephemeral port and records its URL in the
 * well-known state file; once a session adopts it, a per-session file
 * `agent-feeds-<sessionId>.json` is written so that session's hooks find it
 * directly even after another session's server overwrites the well-known
 * file.
 */

/**
 * Walk up the parent chain from this process, collecting ancestor pids until
 * init or an unreadable entry. Hooks and MCP servers were both spawned by the
 * same harness process, so a same-session hook's chain intersects ours.
 */
async function collectAncestors(): Promise<Set<number>> {
  const ancestors = new Set<number>()
  let pid = process.ppid
  for (let depth = 0; pid > 1 && depth < 25; depth++) {
    ancestors.add(pid)
    const next = await parentPid(pid)
    if (next === null || next <= 1 || ancestors.has(next)) break
    pid = next
  }
  return ancestors
}

/** The parent pid of a process: /proc on Linux, ps elsewhere; null if unknown. */
async function parentPid(pid: number): Promise<number | null> {
  if (process.platform === 'linux') {
    try {
      const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8')
      // Field 4 is ppid; comm (field 2) may contain spaces, so parse after the
      // last ')' — everything after it splits on spaces with field 1 = state.
      const after = stat.slice(stat.lastIndexOf(')') + 2)
      const ppid = Number(after.split(' ')[1])
      return Number.isInteger(ppid) ? ppid : null
    } catch {
      return null
    }
  }
  return new Promise((resolve) => {
    execFile('ps', ['-o', 'ppid=', '-p', String(pid)], (error, stdout) => {
      if (error) return resolve(null)
      const ppid = Number(stdout.trim())
      resolve(Number.isInteger(ppid) ? ppid : null)
    })
  })
}

export async function startControlServer(
  runner: FeedRunner,
  options: { stateFile?: string; directory?: string; session?: { id?: string; hostPid?: number; live: boolean } } = {},
): Promise<ControlServerHandle> {
  const session = options.session
  const ancestors = session?.id || session?.hostPid ? new Set<number>() : await collectAncestors()

  let binding: SessionBinding | null = session?.id
    ? { sessionId: session.id, busy: false, updatedAt: new Date().toISOString() }
    : null
  let sessionFile: string | null = null

  let published: Promise<void> = Promise.resolve()
  const bindSession = (sessionId: string | null) => {
    binding = {
      sessionId: sessionId ?? '',
      busy: false,
      updatedAt: new Date().toISOString(),
    }
    if (sessionId !== null) {
      upgradeSession(sessionId)
    }
    return binding
  }

  const upgradeSession = (sessionId: string) => {
    binding!.sessionId = sessionId
    if (session?.hostPid) return
    sessionFile = stateFileFor(sessionId)
    const sessionState: ControlStateFile = { ...state, sessionId }
    published = fs.writeFile(sessionFile, JSON.stringify(sessionState, null, 2) + '\n', {
      mode: 0o600,
    }).catch(() => {})
  }

  const body = async (req: http.IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    if (chunks.length === 0) return {}
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      return typeof parsed === 'object' && parsed !== null ? parsed : {}
    } catch {
      return {}
    }
  }

  // Same-session proof: at least one of the caller's reported pids must be an
  // ancestor of this server. When the chain is missing (callers that cannot
  // walk /proc), fall back to trusting an unbound server's first claimant.
  const sharesAncestry = (ppidChain: unknown): boolean => {
    if (session?.hostPid) return Array.isArray(ppidChain) && ppidChain[0] === session.hostPid
    if (!Array.isArray(ppidChain)) return true
    const claimed = ppidChain.filter((p): p is number => typeof p === 'number' && p > 1)
    if (claimed.length === 0) return true
    return claimed.some((p) => ancestors.has(p))
  }

  let polling = false
  let lastAccepted: string | undefined
  let pending: { id: string; restore(): void; timer: NodeJS.Timeout } | undefined
  const shutdown = new AbortController()
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const respond = (status: number, requestBody: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(requestBody))
    }
    if (session?.live && req.method === 'POST' && (url.pathname === '/poll' || url.pathname === '/settle')) {
      void body(req).then(async payload => {
        if (!binding?.sessionId || payload.sessionId !== binding.sessionId) return respond(403, {})
        if (url.pathname === '/settle') {
          if (lastAccepted && payload.id === lastAccepted && payload.accepted === true) return respond(200, {})
          if (!pending || pending.id !== payload.id) return respond(409, {})
          clearTimeout(pending.timer)
          if (payload.accepted === true) lastAccepted = pending.id
          else pending.restore()
          pending = undefined
          return respond(200, {})
        }
        if (polling || pending) return respond(409, {})
        polling = true
        const closed = new AbortController()
        res.once('close', () => closed.abort())
        try {
          const signal = AbortSignal.any([shutdown.signal, closed.signal, AbortSignal.timeout(2000)])
          const batch = await runner.takeWake(signal)
          if (!batch) return respond(200, {})
          if (shutdown.signal.aborted) {
            batch.restore()
            return respond(200, {})
          }
          const id = randomUUID()
          const timer = setTimeout(() => {
            if (pending?.id !== id) return
            pending = undefined
            batch.restore()
          }, 30_000)
          pending = { id, timer, restore: batch.restore }
          respond(200, { id, text: batch.events.map(renderFeedElement).join('\n') })
        } finally {
          polling = false
        }
      }).catch(() => respond(500, {}))
      return
    }
    if (req.method === 'GET' && url.pathname === '/status') {
      const rows: FeedStatusRow[] = runner.status()
      respond(200, { feeds: rows })
      return
    }
    const drainMatch = url.pathname.match(/^\/drain(?:\/([a-z0-9][a-z0-9_-]*))?$/)
    if (req.method === 'POST' && drainMatch) {
      void body(req).then((payload) => {
        const callerSession = typeof payload.sessionId === 'string' ? payload.sessionId : null
        if (binding === null) {
          // Unclaimed: the first claimant wins, but only with ancestry proof.
          if (!sharesAncestry(payload.ppidChain)) {
            respond(200, { events: [] })
            return
          }
          bindSession(callerSession)
        } else if (binding.sessionId === '') {
          // Anonymous-bound (a legacy caller without a session id): anonymous
          // callers continue; a session-id caller upgrades the binding — with
          // ancestry proof, or it's a foreign session.
          if (callerSession !== null) {
            if (!sharesAncestry(payload.ppidChain)) {
              respond(200, { events: [] })
              return
            }
            upgradeSession(callerSession)
          }
        } else if (binding.sessionId !== callerSession) {
          // Bound to a different session: never release events across.
          respond(200, { events: [] })
          return
        }
        if (binding === null) {
          // Unreachable: every path above binds or returns.
          respond(200, { events: [] })
          return
        }
        binding.updatedAt = new Date().toISOString()
        const events: FeedEvent[] = drainMatch[1] ? runner.drainFeed(drainMatch[1]) : runner.drain()
        void published.then(() => respond(200, { events }))
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/heartbeat') {
      void body(req).then((payload) => {
        const callerSession = typeof payload.sessionId === 'string' ? payload.sessionId : null
        if (binding === null) {
          if (!sharesAncestry(payload.ppidChain)) {
            respond(200, { ok: false })
            return
          }
          bindSession(callerSession)
        } else if (binding.sessionId === '') {
          if (callerSession !== null) {
            if (!sharesAncestry(payload.ppidChain)) {
              respond(200, { ok: false })
              return
            }
            upgradeSession(callerSession)
          }
        } else if (binding.sessionId !== callerSession) {
          respond(200, { ok: false })
          return
        }
        if (binding === null) {
          // Unreachable: every path above binds or returns.
          respond(200, { ok: false })
          return
        }
        binding.busy = payload.busy === true
        binding.updatedAt = new Date().toISOString()
        void published.then(() => respond(200, { ok: true }))
      })
      return
    }
    respond(404, { error: 'not found' })
  })

  const stateFile = options.stateFile ?? (session?.hostPid
    ? path.join(options.directory ?? STATE_FILE_DIR(), `codex-${session.hostPid}.json`)
    : session?.id ? stateFileFor(session.id) : STATE_FILE())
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

  // Built synchronously before any await: request handlers reference it.
  const state: ControlStateFile = {
    url,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    sessionId: session?.id ?? null,
    live: session?.live,
  }
  await fs.mkdir(path.dirname(stateFile), { recursive: true })
  await fs.writeFile(stateFile, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 })

  return {
    url,
    port: address.port,
    pid: process.pid,
    /** The session binding, or null while unadopted; for the wake loop. */
    getSession: () => (binding !== null && binding.sessionId !== '' ? binding : null),
    /** After a wake-resume the session may come back under a new id: unbind
     * so the next hook re-adopts and the per-session file is rewritten. */
    unbind: () => {
      binding = null
      if (sessionFile !== null) {
        void fs.rm(sessionFile, { force: true })
        sessionFile = null
      }
    },
    close: async () => {
      shutdown.abort()
      if (pending) {
        const batch = pending
        pending = undefined
        clearTimeout(batch.timer)
        batch.restore()
      }
      await published
      if ((await readControlState(stateFile))?.url === url) await fs.rm(stateFile, { force: true })
      if (sessionFile && (await readControlState(sessionFile))?.url === url) await fs.rm(sessionFile, { force: true })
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
