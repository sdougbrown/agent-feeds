import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter, once } from 'node:events'

import { benignEnv, resolveEnv } from './env.js'
import { runCommandFilter, buildDeciderState } from './filter.js'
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

/** Default maximum concurrently active subscribed instances. */
export const MAX_SUBSCRIBED_INSTANCES = 32

const defaultLogger: RunnerLogger = () => {}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as { then?: unknown } | undefined | null)?.then === 'function'
}

export interface FeedRunnerOptions {
  /**
   * Session's native ID, bound into `session:id` env references. A getter is
   * re-read on every spawn (the pattern `wake.ts` uses for resume), so an
   * adapter whose delivery target can re-bind later — without restarting the
   * runner — stays current for feed children spawned after the re-bind.
   */
  sessionId?: string | (() => string | undefined)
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
  /**
   * Push hook for adapters that deliver immediately (pi, opencode). Returning
   * `true` — or a promise resolving to `true` — claims delivery: the event is
   * consumed and removed from the poll queue (poo's once-delivered semantics).
   * Returning `void`/`false`, a promise resolving otherwise, or a rejected
   * promise leaves the event queued for poll delivery. Async claims resolve by
   * identity, so later events queued while the claim is in flight are safe.
   */
  onEvent?: (event: FeedEvent) => boolean | void | Promise<boolean | void>
  /** Maximum concurrently active subscribed instances. Defaults to {@link MAX_SUBSCRIBED_INSTANCES}. */
  maxSubscribed?: number
  logger?: RunnerLogger
}

export interface SubscribeOptions {
  /** Stop the instance after its first delivered input. */
  once?: boolean
}

interface FeedInstance {
  id: string
  entry: FeedEntry
  /** Bound scope values for subscribed instances. */
  scope?: Record<string, string>
  once: boolean
  /** True when the instance came from a non-optional manifest entry. */
  fromManifest: boolean
  state: FeedState
  child: ChildProcess | null
  lastError?: string
  restarts: number
  backoffMs: number
  startedAt: number
  restartTimer: NodeJS.Timeout | null
  stopped: boolean
  queue: BoundedQueue<FeedEvent>
  /** Push claims awaiting an async adapter decision, keyed by event. Drains
   * hold these back until the claim resolves. */
  inFlight: Set<FeedEvent>
  warnedNoDecider: boolean
  /** Warn-once flags and drop counter for the queue-overflow episode. */
  warnedOverflow: boolean
  droppedCount: number
  deliveredCount: number
  /** Warn-once flag for decider-call failures. */
  warnedDeciderFailure: boolean
  /** True while a command filter is evaluating a record. */
  filtering: boolean
  /** Exit observed while `filtering`, deferred to handleRecord. */
  deferredExit: { reason: string; clean: boolean } | null
  /** True once failAttempt has taken ownership of this attempt's shutdown. */
  failing: boolean
}

/**
 * Runs every feed in a manifest set plus subscribed optional instances:
 * spawns each command, parses its stdout protocol, applies filters, and
 * queues the events adapters deliver.
 *
 * Always-on manifest feeds start with `start()`. Optional feeds start only
 * via `subscribe(name, scope)` and are identified as
 * `feed:<name>[field=value;once]`. A subscribed instance with `once` stops
 * itself after its first delivered input; `unsubscribe` stops it while
 * leaving already-queued events in place.
 *
 * Restart policy: with `restart: true`, a dead or failed attempt restarts
 * after exponential backoff (1s doubling to 60s); an attempt that stays up
 * 60s resets the backoff. A command-filter failure suspends the feed
 * regardless of `restart`.
 */
export class FeedRunner {
  private readonly wakes = new EventEmitter()
  private stopGeneration = 0
  private readonly declared = new Map<string, FeedEntry>()
  private readonly instances = new Map<string, FeedInstance>()
  private readonly options: FeedRunnerOptions
  private readonly log: RunnerLogger
  private readonly hostEnv: Record<string, string | undefined>
  private readonly maxSubscribed: number

  constructor(entries: FeedEntry[], options: FeedRunnerOptions = {}) {
    this.options = options
    this.log = options.logger ?? defaultLogger
    this.hostEnv = options.hostEnv ?? process.env
    if (options.maxSubscribed !== undefined) {
      if (!Number.isInteger(options.maxSubscribed) || options.maxSubscribed < 1) {
        throw new RangeError(
          `maxSubscribed must be a positive integer, got ${String(options.maxSubscribed)}`,
        )
      }
      this.maxSubscribed = options.maxSubscribed
    } else {
      this.maxSubscribed = MAX_SUBSCRIBED_INSTANCES
    }
    for (const entry of entries) {
      this.declared.set(entry.name, entry)
      if (!entry.optional) {
        this.instances.set(entry.name, this.newInstance(entry, entry.name, { fromManifest: true }))
      }
    }
  }

  private newInstance(
    entry: FeedEntry,
    id: string,
    extra: { scope?: Record<string, string>; once?: boolean; fromManifest: boolean },
  ): FeedInstance {
    return {
      id,
      entry,
      scope: extra.scope,
      once: extra.once === true,
      fromManifest: extra.fromManifest,
      state: 'stopped',
      child: null,
      restarts: 0,
      backoffMs: RESTART_BACKOFF_START_MS,
      startedAt: 0,
      restartTimer: null,
      stopped: true,
      queue: new BoundedQueue(entry.maxPending),
      inFlight: new Set(),
      warnedNoDecider: false,
      warnedOverflow: false,
      droppedCount: 0,
      deliveredCount: 0,
      warnedDeciderFailure: false,
      filtering: false,
      deferredExit: null,
      failing: false,
    }
  }

  /** Start every always-on manifest feed. Subscribed instances are untouched. */
  start(): void {
    for (const instance of this.instances.values()) {
      if (instance.fromManifest) this.startOne(instance)
    }
  }

  /** Stop every instance, cancel pending restarts, and clear queues. */
  stop(): void {
    this.stopGeneration += 1
    for (const instance of this.instances.values()) {
      instance.stopped = true
      if (instance.restartTimer) {
        clearTimeout(instance.restartTimer)
        instance.restartTimer = null
      }
      instance.queue.clear()
      const child = instance.child
      instance.child = null
      instance.state = 'stopped'
      if (child && child.exitCode === null) {
        child.kill('SIGTERM')
        // Escalate: a child that ignores SIGTERM must not outlive the
        // session holding its pipes.
        const escalate = setTimeout(() => {
          if (child.exitCode === null) child.kill('SIGKILL')
        }, 500)
        escalate.unref?.()
      }
    }
  }

  /**
   * Subscribe to an optional feed, starting an instance for it.
   *
   * Scope values are validated against the manifest schema: missing fields,
   * unknown fields, and pattern mismatches throw. Subscribing to the same
   * feed, scope, and end condition reaches the existing instance (starting
   * it again if it was stopped or suspended). At most `maxSubscribed`
   * instances run at once (defaults to MAX_SUBSCRIBED_INSTANCES).
   *
   * Returns the instance ID (`feed:<name>` or `feed:<name>[...]`).
   */
  subscribe(name: string, scope?: Record<string, string>, options: SubscribeOptions = {}): string {
    const entry = this.declared.get(name)
    if (!entry) throw new Error(`unknown feed "${name}"`)
    if (!entry.optional) {
      throw new Error(`feed "${name}" is always-on; it cannot be subscribed to`)
    }

    const boundScope = this.validateScope(entry, scope)
    const once = options.once === true
    const id = instanceId(name, boundScope, once)

    const existing = this.instances.get(id)
    if (existing) {
      // Idempotent: reach the existing instance, restarting it if it ended.
      if (existing.state === 'stopped' || existing.state === 'suspended' || existing.state === 'faulted') {
        this.startOne(existing)
      }
      return id
    }

    const active = [...this.instances.values()].filter(
      (i) => !i.fromManifest && (i.state === 'starting' || i.state === 'running' || i.state === 'restarting' || i.state === 'suspended'),
    )
    if (active.length >= this.maxSubscribed) {
      throw new Error(
        `instance cap reached (${this.maxSubscribed}); unsubscribe one before subscribing another`,
      )
    }

    const instance = this.newInstance(entry, id, { scope: boundScope, once, fromManifest: false })
    this.instances.set(id, instance)
    this.startOne(instance)
    return id
  }

  /**
   * Stop an instance by ID. Already-queued events are not withdrawn.
   * Throws for an unknown ID.
   */
  unsubscribe(id: string): void {
    const instance = this.instances.get(id)
    if (!instance) throw new Error(`unknown feed instance "${id}"`)
    this.unsubscribeInternal(instance)
  }

  /** Which optional feeds can be subscribed to is surfaced through status(); no separate catalog. */

  status(): FeedStatusRow[] {
    const rows: FeedStatusRow[] = [...this.instances.values()].map((instance) => ({
      name: instance.entry.name,
      id: instance.id,
      description: instance.entry.description,
      state: instance.state,
      lastError: instance.lastError,
      pid: instance.child?.pid,
      // Drainable size, not raw queue size: events an async push claim holds
      // in flight are neither drainable nor counted by `pending`, and a
      // feeds_check on them reports "no queued events". Status, pending, and
      // drain eligibility must describe the same set of events.
      queued: this.drainableSize(instance),
      restarts: instance.restarts,
    }))
    // Declared-but-unsubscribed optional feeds show as stopped so the model
    // can discover what it may subscribe to. The id shown is the ID an
    // unscoped subscription would take.
    for (const entry of this.declared.values()) {
      if (!entry.optional) continue
      const declaredId = `feed:${entry.name}`
      if (![...this.instances.values()].some((i) => i.entry.name === entry.name)) {
        rows.push({
          name: entry.name,
          id: declaredId,
          description: entry.description,
          state: 'stopped',
          queued: 0,
          restarts: 0,
        })
      }
    }
    return rows
  }

  /** Drain every queued event (all instances). */
  drain(): FeedEvent[] {
    const out: FeedEvent[] = []
    for (const instance of this.instances.values()) {
      out.push(...this.drainInstance(instance))
    }
    return out
  }

  /**
   * Drain every queued event for one feed — the manifest feed's own instance
   * and all subscribed instances of it. Accepts a feed name or an instance ID.
   */
  drainFeed(feedOrInstance: string): FeedEvent[] {
    const out: FeedEvent[] = []
    for (const instance of this.instances.values()) {
      if (instance.entry.name === feedOrInstance || instance.id === feedOrInstance) {
        out.push(...this.drainInstance(instance))
      }
    }
    return out
  }

  private enqueue(instance: FeedInstance, event: FeedEvent): boolean {
    // Eviction, like draining, must respect in-flight claim ownership: an
    // overflow drop takes the oldest event no claim holds.
    const outcome = instance.queue.push(event, (existing) => instance.inFlight.has(existing))
    if (outcome.droppedOldest) {
      // The dropped item is the oldest queued one; the new event still
      // entered the queue and must still reach push consumers.
      instance.droppedCount += 1
      if (!instance.warnedOverflow) {
        instance.warnedOverflow = true
        this.log('warn', 'queue overflow; dropping oldest inputs until drained', {
          feed: instance.id,
        })
      }
    }
    return outcome.enqueued
  }

  private prepend(instance: FeedInstance, events: FeedEvent[]): void {
    if (!events.length) return
    // Held events stay in place: pulling them out with a bare drainAll() and
    // re-enqueueing them after the restored batch would (a) evict restored
    // events the model already saw once the cap fills with claims, and
    // (b) reorder the claims behind later arrivals.
    const newer = instance.queue.drainAllExcept((event) => instance.inFlight.has(event))
    for (const event of events) this.enqueue(instance, event)
    for (const event of newer) this.enqueue(instance, event)
  }

  /**
   * Drain one instance and close its overflow episode: the warn-once flag
   * resets and the drop count reports what the episode discarded.
   */
  private drainInstance(instance: FeedInstance): FeedEvent[] {
    // Push claims still in flight are held back: they are not delivered by
    // this drain, and the pending claim still owns them.
    const events = instance.queue.drainAllExcept((event) => instance.inFlight.has(event))
    if (instance.warnedOverflow) {
      this.log('info', `queue overflow episode ended; ${instance.droppedCount} input(s) dropped unread`, {
        feed: instance.id,
      })
      instance.warnedOverflow = false
      instance.droppedCount = 0
    }
    return events
  }

  get pending(): number {
    let total = 0
    for (const instance of this.instances.values()) total += this.drainableSize(instance)
    return total
  }

  /** Queue size excluding events an async push claim still owns: only these
   * are drainable, wake-eligible, or visible through `pending`. */
  private drainableSize(instance: FeedInstance): number {
    return instance.queue.sizeExcept((event) => instance.inFlight.has(event))
  }

  /** Only a wake feed can start a turn. Held inputs join that turn. */
  async takeWake(signal: AbortSignal) {
    const ready = () => Array.from(this.instances.values()).some(
      instance => instance.entry.onIdle === 'wake' && this.drainableSize(instance) > 0,
    )
    if (!ready()) {
      await once(this.wakes, 'wake', { signal }).catch(error => {
        if (!signal.aborted) throw error
      })
    }
    if (signal.aborted || !ready()) return null

    return this.takeBatch()
  }

  takeBatch() {
    const stopGeneration = this.stopGeneration
    const batches = Array.from(this.instances.values(), instance => ({
      instance, events: this.drainInstance(instance),
    }))
    return {
      events: batches.flatMap(batch => batch.events),
      restore: () => {
        if (this.stopGeneration !== stopGeneration) return
        for (const { instance, events } of batches) {
          if (this.instances.get(instance.id) === instance) this.prepend(instance, events)
        }
        this.wakes.emit('wake')
      },
    }
  }

  /** Name-only events need exactly one matching queue. Reject ambiguity before changing any queue. */
  requeue(events: FeedEvent[]): void {
    const batches = new Map<FeedInstance, FeedEvent[]>()
    for (const event of events) {
      let instance = this.instances.get(event.instanceId ?? event.feed)
      if (!instance && event.instanceId === undefined) {
        for (const candidate of this.instances.values()) {
          if (candidate.entry.name !== event.feed) continue
          if (instance) throw new Error(`ambiguous feed "${event.feed}": requeue requires instanceId`)
          instance = candidate
        }
      }
      if (!instance || instance.entry.name !== event.feed) continue
      const batch = batches.get(instance)
      if (batch) batch.push(event)
      else batches.set(instance, [event])
    }
    for (const [instance, batch] of batches) this.prepend(instance, batch)
  }

  private validateScope(
    entry: FeedEntry,
    scope: Record<string, string> | undefined,
  ): Record<string, string> | undefined {
    const declared = entry.scope ?? {}
    const supplied = scope ?? {}
    const bound: Record<string, string> = {}
    for (const field of Object.keys(declared)) {
      const value = supplied[field]
      if (value === undefined) {
        throw new Error(`feed "${entry.name}": missing scope field "${field}"`)
      }
      const pattern = declared[field]!.pattern
      if (pattern !== undefined && !new RegExp(pattern).test(value)) {
        throw new Error(
          `feed "${entry.name}": scope field "${field}" does not match the declared pattern`,
        )
      }
      bound[field] = value
    }
    for (const field of Object.keys(supplied)) {
      if (!(field in declared)) {
        throw new Error(`feed "${entry.name}": unknown scope field "${field}"`)
      }
    }
    return Object.keys(bound).length > 0 ? bound : undefined
  }

  private resolveEnvFor(instance: FeedInstance): Record<string, string> {
    const sessionId = typeof this.options.sessionId === 'function' ? this.options.sessionId() : this.options.sessionId
    return {
      ...benignEnv(this.hostEnv),
      ...resolveEnv(instance.entry.name, instance.entry.env, {
        sessionId,
        hostEnv: this.hostEnv,
        scope: instance.scope,
      }),
    }
  }

  private startOne(instance: FeedInstance): void {
    if (!instance.stopped && instance.child) return
    instance.stopped = false
    instance.state = 'starting'

    let env: Record<string, string>
    try {
      env = this.resolveEnvFor(instance)
    } catch (error) {
      instance.state = 'faulted'
      instance.lastError = (error as Error).message
      this.log('error', instance.lastError, { feed: instance.id })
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
      this.log('error', instance.lastError, { feed: instance.id })
      return
    }

    instance.child = child
    instance.state = 'running'
    instance.startedAt = Date.now()
    instance.lastError = undefined
    instance.failing = false
    this.log('info', `feed started`, { feed: instance.id, pid: child.pid })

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
    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
      buffer += chunk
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
        instance.deferredExit = { reason, clean: code === 0 }
        return
      }
      if (instance.failing) {
        // failAttempt already scheduled the restart for its protocol error;
        // the SIGTERM close is just that shutdown arriving.
        instance.failing = false
        return
      }
      this.scheduleRestart(instance, reason, code === 0)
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
          env: this.resolveEnvFor(instance),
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
            feed: instance.id,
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
          this.scheduleRestart(instance, deferred.reason, deferred.clean)
        }
      }
    } else if (filter?.question) {
      if (!this.options.decider) {
        if (!instance.warnedNoDecider) {
          instance.warnedNoDecider = true
          this.log('warn', 'question filter has no decider configured; passing through', {
            feed: instance.id,
          })
        }
      } else {
        const state = buildDeciderState(record, filter.data)
        const answer = await this.options.decider(
          instance.entry.name,
          filter.question,
          state,
        ).catch((error) => {
          // Episode rule: one warn per instance until a call succeeds, so a
          // failing decider does not announce itself per record.
          if (!instance.warnedDeciderFailure) {
            instance.warnedDeciderFailure = true
            this.log('warn', `decider call failed; passing through unfiltered until it succeeds`, {
              feed: instance.id,
              error: (error as Error).message,
            })
          }
          return null
        })
        if (answer !== null && answer !== undefined) instance.warnedDeciderFailure = false
        if (answer === false) {
          this.log('debug', 'question filter dropped record', {
            feed: instance.id,
          })
          return
        }
      }
    }

    let queued = 0
    for (const filtered of records) {
      const delivered = this.enqueue(instance, {
        ...filtered,
        receivedAt: new Date().toISOString(),
        ...(!instance.fromManifest ? { instanceId: instance.id } : {}),
        ...(instance.entry.delivery ? { delivery: instance.entry.delivery } : {}),
      })
      if (!delivered) continue
      queued += 1
      // Push-capable adapters claim delivery synchronously or asynchronously:
      // returning true (or a promise of it) consumes the event (poo's
      // once-delivered semantics) and it won't resurface in feeds_check.
      // Async claims remove by identity once resolved — later pushes may have
      // queued behind the claimed event while the adapter was in flight.
      const event = instance.queue.peekLast()!
      const handled = this.options.onEvent?.(event)
      if (handled === true) {
        instance.queue.removeLast()
        instance.deliveredCount += 1
      } else if (isPromiseLike(handled)) {
        // Reserve the event while the adapter decides: drains hold it back,
        // so a feeds_check landing mid-claim cannot double-deliver it.
        instance.inFlight.add(event)
        void Promise.resolve(handled).then(
          (claimed) => {
            instance.inFlight.delete(event)
            if (claimed === true && instance.queue.remove(event)) {
              instance.deliveredCount += 1
            }
            // A declined claim returned a drainable event the enqueue-time
            // wake check already counted as claimed: wake long-poll consumers
            // now, or the event sits silent until the next poll interval.
            if (claimed !== true && instance.entry.onIdle === 'wake' && this.drainableSize(instance) > 0) {
              this.wakes.emit('wake')
            }
          },
          () => {
            instance.inFlight.delete(event)
            this.log('debug', 'async push claim rejected; event stays queued', { feed: instance.id })
            // Same silence hazard as a declined claim: the event is
            // drainable again, but a waiting wake poll gets no signal
            // until an unrelated event arrives.
            if (instance.entry.onIdle === 'wake' && this.drainableSize(instance) > 0) {
              this.wakes.emit('wake')
            }
          },
        )
      }
    }
    if (instance.entry.onIdle === 'wake' && this.drainableSize(instance) > 0) this.wakes.emit('wake')
    if (instance.once && queued > 0) {
      // The end condition has been met: the instance stops itself, but the
      // input that met it is still queued and will be delivered.
      this.log('info', `once end condition met; instance stops`, { feed: instance.id })
      this.unsubscribeInternal(instance)
    }
  }

  private unsubscribeInternal(instance: FeedInstance): void {
    instance.stopped = true
    if (instance.restartTimer) {
      clearTimeout(instance.restartTimer)
      instance.restartTimer = null
    }
    if (instance.child && instance.child.exitCode === null) {
      instance.child.kill('SIGTERM')
    }
    instance.child = null
    // Queued events are not withdrawn: they drain to the adapter as usual.
    instance.state = 'stopped'
  }

  private failAttempt(instance: FeedInstance, message: string): void {
    if (instance.stopped) return
    instance.failing = true
    if (instance.child && instance.child.exitCode === null) {
      instance.child.kill('SIGTERM')
      instance.child = null
    }
    this.scheduleRestart(instance, message, false)
  }

  /**
   * End one attempt and decide what follows, mirroring poo's outcome split:
   * a clean exit (code 0) is `exited`, anything else is `failed`. With
   * `restart: true` both restart with backoff. Without it, a clean exit
   * leaves the feed `stopped` with no error, and only a failure leaves it
   * `faulted` carrying its error — a feed that finished its work is not a
   * fault.
   */
  private scheduleRestart(instance: FeedInstance, reason: string, clean: boolean): void {
    if (instance.stopped) return
    if (clean) {
      instance.lastError = undefined
    } else {
      instance.lastError = reason
    }
    if (!instance.entry.restart) {
      if (clean) {
        instance.state = 'stopped'
        this.log('info', `feed exited cleanly`, { feed: instance.id })
      } else {
        instance.state = 'faulted'
        this.log('error', `feed failed; restart not enabled`, {
          feed: instance.id,
          error: reason,
        })
      }
      return
    }
    const uptime = Date.now() - instance.startedAt
    if (uptime >= RESTART_BACKOFF_RESET_MS) instance.backoffMs = RESTART_BACKOFF_START_MS
    instance.state = 'restarting'
    instance.restarts += 1
    this.log('warn', `feed attempt ended; restarting`, {
      feed: instance.id,
      error: clean ? undefined : reason,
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

/**
 * Instance ID for a subscription, poo-style: `feed:<name>` unscoped,
 * `feed:<name>[field=value;...]` with fields sorted by name and values
 * query-escaped, and the `once` end condition spelled inside the brackets.
 */
export function instanceId(
  name: string,
  scope: Record<string, string> | undefined,
  once: boolean,
): string {
  const parts: string[] = []
  if (scope) {
    for (const field of Object.keys(scope).sort()) {
      parts.push(`${field}=${encodeURIComponent(scope[field]!)}`)
    }
  }
  if (once) parts.push('once')
  return parts.length > 0 ? `feed:${name}[${parts.join(';')}]` : `feed:${name}`
}
