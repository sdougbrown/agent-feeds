import { spawn as nodeSpawn } from 'node:child_process'

import { renderFeedElement } from './protocol.js'
import type { FeedEvent } from './types.js'
import type { FeedRunner } from './runner.js'

/**
 * The idle-wake layer: when the runner has queued events and the session is
 * not busy, deliver them by resuming the session itself —
 * `claude --resume <id> -p "<events>"` for Claude Code,
 * `codex exec resume <id> "<events>"` for Codex. This is the plugin-space
 * translation of avenor's poller model (idle sessions start a turn, busy
 * sessions hold), needing no broker: the session id comes from the hooks'
 * adoption, the busy flag from their heartbeat, and both live on the same
 * control server that the MCP server process hosts.
 *
 * Always-on once a wake command is configured; without configuration nothing
 * runs and delivery stays prompt-boundary + poll.
 */
export interface WakeLoopOptions {
  /**
   * The resume command template. `{sessionId}` is substituted; the rendered
   * events are appended as the final argument (the prompt).
   */
  command: string[]
  /** The session id to substitute; when null the wake holds. */
  getSessionId: () => string | null
  /** Whether the session is mid-turn (a Stop-less heartbeat said so). */
  isBusy: () => boolean
  /** Epoch ms of the last heartbeat; guards against a crashed session that
   * never sent its Stop. */
  lastHeartbeatAt: () => number
  /** A busy heartbeat older than this is treated as idle. Default 5 min. */
  staleMs?: number
  /** Called after a successful wake so the caller can unbind the session
   * (a resume may return under a new session id). */
  afterWake?: () => void
  /** Injectable spawn for tests. Default: node child_process, fire-and-forget. */
  spawn?: (file: string, args: string[]) => Promise<void>
  logger?: (message: string) => void
  /** Poll interval. Default 3s. */
  intervalMs?: number
}

export interface WakeLoopHandle {
  stop(): void
}

export function startWakeLoop(runner: FeedRunner, options: WakeLoopOptions): WakeLoopHandle {
  const staleMs = options.staleMs ?? 5 * 60 * 1000
  const intervalMs = options.intervalMs ?? 3_000
  const spawnFn = options.spawn ?? defaultSpawn
  const log = options.logger ?? (() => {})

  const tick = () => {
    if (runner.pending === 0) return
    const sessionId = options.getSessionId()
    if (sessionId === null) return // nothing to resume into; events wait for polls
    if (options.isBusy() && Date.now() - options.lastHeartbeatAt() < staleMs) return

    const events: FeedEvent[] = runner.drain()
    if (events.length === 0) return
    const body = events.map(renderFeedElement).join('\n')
    const command = options.command.map((arg) => arg.replaceAll('{sessionId}', sessionId))
    const file = command[0]!
    const args = [...command.slice(1), body]

    void spawnFn(file, args).then(
      () => {
        log(`woke session ${sessionId} with ${events.length} event(s)`)
        options.afterWake?.()
      },
      (error) => {
        // Put the events back: a failed wake must not swallow delivery.
        runner.requeue(events)
        log(`wake failed, events requeued: ${error instanceof Error ? error.message : String(error)}`)
      },
    )
  }

  const timer = setInterval(tick, intervalMs)
  // Never hold the process open just for the wake loop.
  timer.unref?.()
  return { stop: () => clearInterval(timer) }
}

/** Fire-and-forget spawn: resolves when the child is spawned, rejects only on
 * spawn failure (ENOENT and friends) — the resumed turn runs on its own. */
function defaultSpawn(file: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = nodeSpawn(file, args, {
      stdio: 'ignore',
      detached: true,
    })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}
