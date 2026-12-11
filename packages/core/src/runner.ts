import { spawn, type ChildProcess } from 'node:child_process'

import { benignEnv, resolveEnv } from './env.js'
import { runCommandFilter } from './filter.js'
import { BoundedQueue } from './queue.js'
import { parseMessageLine, ProtocolError } from './protocol.js'
import type {
  FeedEntry,
  FeedEvent,
  FeedRecord,
  FeedStatusRow,
  FeedState,
  QuestionDecider,
  RunnerLogger,
} from './types.js'

const RESTART_BACKOFF_START_MS = 1_000
const RESTART_BACKOFF_CAP_MS = 60_000
const RESTART_BACKOFF_RESET_MS = 60_000
const STDERR_CAP_BYTES = 64 * 1024

const defaultLogger: RunnerLogger = () => {}

export interface FeedRunnerOptions {
  /** Session's native ID, bound into `session:id` env references. */
  sessionId?: string
  /** Working directory for feed and filter commands. */
  cwd?: string
  /** Scrubbed host environment `env:` references resolve against. */
  hostEnv?: Record<string, string | undefined>
  /**
   * Decision-model callback backing question filters. Returning `true`
   * delivers, `false` drops, `null` passes through unfiltered (fails open).
   * A question filter with no decider also fails open, warning once.
   */
  decider?: QuestionDecider
  /** Push hook for adapters that deliver immediately (pi, opencode). */
  onEvent?: (event: FeedEvent) => void
  logger?: RunnerLogger
}

interface FeedInstance {
  entry: FeedEntry
  state: FeedState
  child: ChildProcess | null
  lastError?: string
  restarts: number
  backoffMs: number
  startedAt: number
  restartTimer: NodeJS.Timeout | null
  stopped: boolean
  queue: BoundedQueue<FeedEvent>
  warnedNoDecider: boolean
  /** True while a command filter is evaluating a record. */
  filtering: boolean
  /** Exit reason observed while `filtering`, deferred to handleRecord. */
  deferredExit: string | null
  /** True once failAttempt has taken ownership of this attempt's shutdown. */
  failing: boolean
}

/**
 * Runs every feed in a manifest set: spawns each command, parses its stdout
 * protocol, applies filters, and queues the events adapters deliver.
 *
 * Restart policy: with `restart: true`, a dead or failed attempt restarts
 * after exponential backoff (1s doubling to 60s); an attempt that stays up
 * 60s resets the backoff. A command-filter failure suspends the feed
 * regardless of `restart`.
 */
export class FeedRunner {
  private readonly instances = new Map<string, FeedInstance>()
  private readonly options: FeedRunnerOptions
  private readonly log: RunnerLogger
  private readonly hostEnv: Record<string, string | undefined>

  constructor(entries: FeedEntry[], options: FeedRunnerOptions = {}) {
    this.options = options
    this.log = options.logger ?? defaultLogger
    this.hostEnv = options.hostEnv ?? process.env
    for (const entry of entries) {
      this.instances.set(entry.name, {
        entry,
        state: 'stopped',
        child: null,
        restarts: 0,
        backoffMs: RESTART_BACKOFF_START_MS,
        startedAt: 0,
        restartTimer: null,
        stopped: true,
        queue: new BoundedQueue(entry.maxPending),
        warnedNoDecider: false,
        filtering: false,
        deferredExit: null,
        failing: false,
      })
    }
  }

  /** Start every feed command. Already-running feeds are left alone. */
  start(): void {
    for (const instance of this.instances.values()) this.startOne(instance)
  }

  /** Stop every feed, cancel pending restarts, and clear queues. */
  stop(): void {
    for (const instance of this.instances.values()) {
      instance.stopped = true
      if (instance.restartTimer) {
        clearTimeout(instance.restartTimer)
        instance.restartTimer = null
      }
      instance.queue.clear()
      if (instance.child && instance.child.exitCode === null) {
        instance.child.kill('SIGTERM')
      }
      instance.child = null
      instance.state = 'stopped'
    }
  }

  status(): FeedStatusRow[] {
    return [...this.instances.values()].map((instance) => ({
      name: instance.entry.name,
      description: instance.entry.description,
      state: instance.state,
      lastError: instance.lastError,
      pid: instance.child?.pid,
      queued: instance.queue.size,
      restarts: instance.restarts,
    }))
  }

  /** Drain every queued event (all feeds). */
  drain(): FeedEvent[] {
    const out: FeedEvent[] = []
    for (const instance of this.instances.values()) out.push(...instance.queue.drainAll())
    return out
  }

  /** Drain one feed's queued events; returns [] for an unknown feed. */
  drainFeed(name: string): FeedEvent[] {
    return this.instances.get(name)?.queue.drainAll() ?? []
  }

  get pending(): number {
    let total = 0
    for (const instance of this.instances.values()) total += instance.queue.size
    return total
  }

  private startOne(instance: FeedInstance): void {
    if (!instance.stopped && instance.child) return
    instance.stopped = false
    instance.state = 'starting'

    let env: Record<string, string>
    try {
      env = {
        ...benignEnv(this.hostEnv),
        ...resolveEnv(instance.entry.name, instance.entry.env, {
          sessionId: this.options.sessionId,
          hostEnv: this.hostEnv,
        }),
      }
    } catch (error) {
      instance.state = 'faulted'
      instance.lastError = (error as Error).message
      this.log('error', instance.lastError, { feed: instance.entry.name })
      return
    }

    const command = instance.entry.command
    let child: ChildProcess
    try {
      child = spawn(command[0]!, command.slice(1), {
        cwd: this.options.cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      instance.state = 'faulted'
      instance.lastError = `spawn failed: ${(error as Error).message}`
      this.log('error', instance.lastError, { feed: instance.entry.name })
      return
    }

    instance.child = child
    instance.state = 'running'
    instance.startedAt = Date.now()
    instance.lastError = undefined
    instance.failing = false
    this.log('info', `feed started`, {
      feed: instance.entry.name,
      pid: child.pid,
    })

    const stderrChunks: Buffer[] = []
    child.stderr!.on('data', (chunk: Buffer) => {
      if (stderrChunks.reduce((sum, c) => sum + c.length, 0) < STDERR_CAP_BYTES) {
        stderrChunks.push(chunk)
      }
    })
    child.on('error', (error) => {
      instance.lastError = `process error: ${error.message}`
    })

    // Line accumulation with the 1 MiB cap enforced on raw bytes.
    let buffer = ''
    child.stdout!.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      for (;;) {
        const newlineIndex = buffer.indexOf('\n')
        if (newlineIndex === -1) break
        const line = buffer.slice(0, newlineIndex)
        buffer = buffer.slice(newlineIndex + 1)
        if (line.trim() === '') continue
        try {
          const record = parseMessageLine(line, instance.entry.name)
          this.handleRecord(instance, record).catch((error) => {
            this.failAttempt(instance, (error as Error).message)
          })
        } catch (error) {
          if (error instanceof ProtocolError) {
            this.failAttempt(instance, error.message)
            return
          }
          throw error
        }
      }
      if (Buffer.byteLength(buffer, 'utf8') > 1024 * 1024) {
        this.failAttempt(instance, 'line exceeds 1 MiB before a newline')
      }
    })

    child.on('close', (code) => {
      instance.child = null
      if (instance.stopped) return
      const stderr = Buffer.concat(stderrChunks).toString('utf8')
      const reason =
        code === 0
          ? `command exited 0${stderr ? `: ${stderr.trim().slice(0, 2000)}` : ''}`
          : `command exited ${code ?? 'abnormal'}${stderr ? `: ${stderr.trim().slice(0, 2000)}` : ''}`
      if (instance.filtering) {
        // A command filter is mid-flight; it owns the restart decision for
        // this attempt, so defer the exit to it.
        instance.deferredExit = reason
        return
      }
      if (instance.failing) {
        // failAttempt already scheduled the restart for its protocol error;
        // the SIGTERM close is just that shutdown arriving.
        instance.failing = false
        return
      }
      this.scheduleRestart(instance, reason)
    })
  }

  private async handleRecord(instance: FeedInstance, record: FeedRecord): Promise<void> {
    const filter = instance.entry.filter
    let records: FeedRecord[] = [record]

    if (filter?.command) {
      instance.filtering = true
      try {
        records = await runCommandFilter(filter.command, record, {
          cwd: this.options.cwd,
          env: {
            ...benignEnv(this.hostEnv),
            ...resolveEnv(instance.entry.name, instance.entry.env, {
              sessionId: this.options.sessionId,
              hostEnv: this.hostEnv,
            }),
          },
        })
      } catch (error) {
        if (error instanceof Error && error.name === 'FilterError') {
          // Fails closed: suspend the feed, ignoring restart.
          instance.stopped = true
          instance.state = 'suspended'
          instance.deferredExit = null
          instance.lastError = error.message
          if (instance.child && instance.child.exitCode === null) {
            instance.child.kill('SIGTERM')
          }
          this.log('error', `command filter failed; feed suspended`, {
            feed: instance.entry.name,
            error: error.message,
          })
          return
        }
        throw error
      } finally {
        instance.filtering = false
        const deferred = instance.deferredExit
        instance.deferredExit = null
        if (deferred !== null && !instance.stopped) {
          this.scheduleRestart(instance, deferred)
        }
      }
    } else if (filter?.question) {
      if (!this.options.decider) {
        if (!instance.warnedNoDecider) {
          instance.warnedNoDecider = true
          this.log('warn', 'question filter has no decider configured; passing through', {
            feed: instance.entry.name,
          })
        }
      } else {
        const answer = await this.options.decider(
          instance.entry.name,
          filter.question,
          record,
        ).catch((error) => {
          this.log('warn', `decider call failed; passing through`, {
            feed: instance.entry.name,
            error: (error as Error).message,
          })
          return null
        })
        if (answer === false) {
          this.log('debug', 'question filter dropped record', {
            feed: instance.entry.name,
          })
          return
        }
      }
    }

    for (const filtered of records) {
      const delivered = instance.queue.push({
        ...filtered,
        receivedAt: new Date().toISOString(),
      })
      if (!delivered) {
        this.log('warn', 'queue overflow; oldest input dropped', {
          feed: instance.entry.name,
        })
        continue
      }
      // The event stays queued for poll-based adapters; push-capable adapters
      // (pi, opencode) also receive it through the hook for immediate delivery.
      this.options.onEvent?.(instance.queue.peekLast()!)
    }
  }

  private failAttempt(instance: FeedInstance, message: string): void {
    if (instance.stopped) return
    instance.failing = true
    if (instance.child && instance.child.exitCode === null) {
      instance.child.kill('SIGTERM')
      instance.child = null
    }
    this.scheduleRestart(instance, message)
  }

  private scheduleRestart(instance: FeedInstance, reason: string): void {
    if (instance.stopped) return
    instance.lastError = reason
    if (!instance.entry.restart) {
      instance.state = 'faulted'
      this.log('error', `feed failed; restart not enabled`, {
        feed: instance.entry.name,
        error: reason,
      })
      return
    }
    const uptime = Date.now() - instance.startedAt
    if (uptime >= RESTART_BACKOFF_RESET_MS) instance.backoffMs = RESTART_BACKOFF_START_MS
    instance.state = 'restarting'
    instance.restarts += 1
    this.log('warn', `feed attempt failed; restarting`, {
      feed: instance.entry.name,
      error: reason,
      backoffMs: instance.backoffMs,
    })
    const backoff = instance.backoffMs
    instance.backoffMs = Math.min(backoff * 2, RESTART_BACKOFF_CAP_MS)
    instance.restartTimer = setTimeout(() => {
      instance.restartTimer = null
      this.startOne(instance)
    }, backoff)
    instance.restartTimer.unref?.()
  }
}

/** Stable instance key for a scoped optional subscription (future use). */
export function scopedFeedKey(name: string, scope: Record<string, string>): string {
  const fields = Object.keys(scope)
    .sort()
    .map((field) => `${field}=${encodeURIComponent(scope[field]!)}`)
    .join('&')
  return fields ? `${name}[${fields}]` : name
}
