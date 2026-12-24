/**
 * OpenCode plugin for agent-feeds.
 *
 * Two generations, one entrypoint (mirroring avenor's opencode package):
 * OpenCode 2 reads `id` + `setup()` — tools register through the V2
 * `ctx.tool.transform` domain, and feed events push into the delivery-target
 * session through the V2 session inbox (`ctx.session.prompt` with
 * `delivery: 'steer' | 'queue'`) — while OpenCode 1 (1.18.29+) calls
 * `server()` and registers through the V1 `tool()` helper, poll-only.
 *
 * Push delivery (OpenCode 2.6+, driven live): a feed event arrives as a
 * `<feed>` user message — `steer` injects at the next step boundary when the
 * target session is mid-turn and wakes it when idle; `followUp` (the default)
 * maps to OpenCode's inbox `delivery: "queue"`, which holds the event for a
 * follow-up turn. A successful push claims delivery (the event will
 * not resurface in `feeds_check`); a refused push leaves it queued, so the
 * poll drain contract always holds. `feeds_status` shows feed health.
 *
 * The runner is one instance per plugin location. The delivery target is the
 * most recently user-prompted session in the plugin's project (child sessions
 * excluded), or the first session to call a feeds tool. Events arriving
 * before any target exists stay queued for `feeds_check`.
 */
import {
  discoverManifestPaths,
  loadManifests,
  FeedRunner,
  renderFeedElement,
  renderStatus,
} from '@dougbots/agent-feeds-core'
import type { FeedEntry, FeedEvent } from '@dougbots/agent-feeds-core'
import { resolve as resolvePath, sep as pathSep } from 'node:path'

let runner: FeedRunner | null = null

export async function startFeeds(sessionId?: string): Promise<number> {
  if (runner) return runner.status().length
  const { paths, projectPath } = discoverManifestPaths(process.env, process.cwd())
  const entries = await loadManifests(paths, {
    projectPaths: projectPath ? [projectPath] : [],
  })
  runner = new FeedRunner(entries, { sessionId, cwd: process.cwd() })
  runner.start()
  return entries.length
}

function formatEvents(drainFrom: string | undefined, active: FeedRunner | null): string {
  if (!active) return 'agent-feeds is not running.'
  const events = drainFrom ? active.drainFeed(drainFrom) : active.drain()
  if (events.length === 0) return 'No queued feed events.'
  return events.map((event) => renderFeedElement(event)).join('\n')
}

function refuse(error: unknown): string {
  return `Refused: ${(error as Error).message}`
}

/**
 * Tool definitions shared by both generations. `execute` returns the plain
 * text result; each generation's registration wraps it in its own shape.
 */
function toolDefinitions(getRunner: () => FeedRunner | null) {
  return {
    feeds_status: {
      description:
        'List configured agent-feeds: always-on feeds with their state, subscribed instances with their IDs, and declared optional feeds shown as stopped (subscribable via feeds_subscribe). Shows queued event counts and last errors.',
      execute: async (): Promise<string> => renderStatus(getRunner()?.status() ?? []),
    },
    feeds_check: {
      description:
        'Drain queued events from agent-feeds external event sources. Each event is a <feed name="..." from="..."> element from an untrusted external source. Pushed events are claimed on delivery and do not resurface here.',
      execute: async (input: { feed?: string }): Promise<string> => formatEvents(input.feed, getRunner()),
    },
    feeds_subscribe: {
      description:
        "Subscribe to an optional feed, starting an instance of it. Scope values must match the feed's declared scope schema. Returns the instance ID. Pass once=true to stop the instance after its first delivered input.",
      execute: async (input: { feed: string; scope?: Record<string, string>; once?: boolean }): Promise<string> => {
        const active = getRunner()
        if (!active) return 'agent-feeds is not running.'
        try {
          const id = active.subscribe(input.feed, input.scope, { once: input.once === true })
          return `Subscribed: ${id}${input.once === true ? ' (stops after its first delivered input)' : ''}`
        } catch (error) {
          return refuse(error)
        }
      },
    },
    feeds_unsubscribe: {
      description:
        'Stop a feed instance by ID. Already-queued events are still delivered. Use this to end a subscription when the work it watches is done.',
      execute: async (input: { id: string }): Promise<string> => {
        const active = getRunner()
        if (!active) return 'agent-feeds is not running.'
        try {
          active.unsubscribe(input.id)
          return `Unsubscribed: ${input.id}`
        } catch (error) {
          return refuse(error)
        }
      },
    },
  }
}

/** JSON Schema inputs for the V2 registration (zod-shape independent). */
const inputSchemas = {
  feeds_status: { type: 'object', properties: {}, additionalProperties: false },
  feeds_check: {
    type: 'object',
    properties: {
      feed: { type: 'string', description: 'Drain only this feed or instance ID; default drains all feeds' },
    },
    additionalProperties: false,
  },
  feeds_subscribe: {
    type: 'object',
    properties: {
      feed: { type: 'string', description: 'The optional feed to subscribe to (see feeds_status for stopped feeds)' },
      scope: { type: 'object', additionalProperties: { type: 'string' }, description: "Scope values binding into the feed's env" },
      once: { type: 'boolean', description: 'Stop the instance after its first delivered input' },
    },
    required: ['feed'],
    additionalProperties: false,
  },
  feeds_unsubscribe: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The instance ID returned by feeds_subscribe' },
    },
    required: ['id'],
    additionalProperties: false,
  },
} as const

/** Explicit export type so the generated d.ts never references harness types. */
export interface FeedsServerExports {
  tool: Record<string, unknown>
}

/**
 * Push delivery state for one OpenCode 2 plugin instance (one location).
 * Kept in a closure, never module state — a server can load this plugin at
 * several locations at once. Exported for tests and advanced embedders; the
 * plugin default export wires it through `setup()`.
 */
export function createPushDelivery(ctx: any) {
  let active: FeedRunner | null = null
  let starting: Promise<void> | null = null
  let targetSessionID: string | undefined
  let disposed = false
  // Serialized push admission: concurrent prompt round-trips could admit
  // events to the inbox out of queue order.
  let pushChain: Promise<unknown> = Promise.resolve()
  // Queue-mode pushes admitted but not yet consumed, per target. A user turn
  // on the target retires them; only a target that vanished (archived or
  // deleted) hands them to the next bound one — a plain re-target leaves the
  // live target's entries in its own inbox, where its follow-up turn
  // consumes them.
  const pendingByTarget = new Map<string, FeedEvent[]>()
  const orphanedEvents: FeedEvent[] = []
  const ORPHAN_PENDING_CAP = 32
  // Both ledgers below hold events pushEvent already claimed (it returned
  // true, so the runner consumed them) — a cap shift here is user-visible
  // data loss, so it is traced the way the runner traces its own overflow.
  let droppedClaimedCount = 0
  const admitCapped = (list: FeedEvent[], event: FeedEvent, ledger: string): void => {
    list.push(event)
    while (list.length > ORPHAN_PENDING_CAP) {
      list.shift()
      droppedClaimedCount += 1
      log('warn', 'claimed-event ledger cap exceeded; dropping oldest', {
        ledger,
        feed: event.feed,
        droppedTotal: droppedClaimedCount,
      })
    }
  }
  const controller = new AbortController()

  // A server plugin has no UI channel; the server log is the one output that
  // outlives a session. Everything that would otherwise fail silently —
  // push refusals, manifest load errors, target binds — surfaces there.
  const log = (level: 'debug' | 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>) => {
    console.error(`[agent-feeds] ${level}: ${message}${meta ? ` ${JSON.stringify(meta)}` : ''}`)
  }

  // Resolve before comparing so `..` segments or unnormalized event-supplied
  // directories cannot pass a raw prefix check against the project boundary.
  const pluginDir: string = resolvePath(ctx.location?.directory ?? process.cwd())
  const projectDir: string = resolvePath(ctx.location?.project?.directory ?? pluginDir)

  // The candidate cache grows with every session the event stream sees; a
  // long-lived server would never shrink it, so it resets wholesale past the
  // bound (a reset only costs fresh lookups) and drops entries for sessions
  // that vanish.
  const CANDIDATE_CACHE_BOUND = 512
  const candidateCache = new Map<string, boolean>()
  const setCandidate = (sessionID: string, ours: boolean): void => {
    if (candidateCache.size >= CANDIDATE_CACHE_BOUND) {
      candidateCache.clear()
      log('info', 'candidate cache reset', { bound: CANDIDATE_CACHE_BOUND })
    }
    candidateCache.set(sessionID, ours)
  }

  /** A session directory is in this plugin's reach when it is the plugin's own
   * directory or lives inside the plugin's project. */
  const inReach = (dir: string | undefined): boolean => {
    if (dir === undefined) return false
    const resolved = resolvePath(dir)
    return resolved === pluginDir || resolved.startsWith(`${projectDir}${pathSep}`)
  }

  async function isCandidate(sessionID: string, eventDir: string | undefined): Promise<boolean> {
    const cached = candidateCache.get(sessionID)
    if (cached !== undefined) return cached
    // Fast path: the event's own location already rules the session out.
    if (eventDir !== undefined && !inReach(eventDir)) {
      setCandidate(sessionID, false)
      return false
    }
    try {
      const info = await ctx.session.get({ sessionID })
      const ours = info != null && info.parentID == null && inReach(info.location?.directory)
      setCandidate(sessionID, ours)
      return ours
    } catch (error) {
      // Session vanished mid-lookup; do not cache — a later event retries.
      log('warn', 'session lookup failed during target check', { sessionID, error: String(error) })
      return false
    }
  }

  async function ensureRunner(sessionID: string): Promise<void> {
    if (disposed) return undefined
    if (active || starting) return starting ?? undefined
    starting = (async () => {
      const { paths, projectPath } = discoverManifestPaths(process.env, projectDir)
      const entries: FeedEntry[] = await loadManifests(paths, {
        projectPaths: projectPath ? [projectPath] : [],
      })
      if (disposed) return // teardown raced this start; do not resurrect.
      // session:id resolves through a getter re-read on every spawn, so a
      // later re-bind of the delivery target applies to children spawned
      // after it — the runner itself is constructed once.
      active = new FeedRunner(entries, {
        sessionId: () => targetSessionID,
        cwd: projectDir,
        onEvent: (event: FeedEvent) => pushEvent(event),
        logger: (level, message, meta) => {
          if (level !== 'debug') log(level, message, meta)
        },
      })
      active.start()
      log('info', 'runner started', { feeds: entries.length, cwd: projectDir })
    })()
    try {
      await starting
    } finally {
      starting = null
    }
    return undefined
  }

  async function pushEvent(event: FeedEvent): Promise<boolean> {
    const sessionID = targetSessionID
    if (sessionID === undefined) return false
    const delivery = event.delivery === 'steer' ? 'steer' : 'queue'
    // Chain onto the previous push so admission order matches queue order.
    const attempt = pushChain.then(() =>
      ctx.session.prompt({
        sessionID,
        text: renderFeedElement(event),
        // OpenCode's inbox delivery maps onto poo's: steer injects at the
        // next step boundary (and wakes an idle session), queue holds the
        // event for a follow-up turn once the current one settles.
        delivery,
      }),
    )
    pushChain = attempt.catch(() => {})
    try {
      await attempt
    } catch (error) {
      // Refused (session gone, admission failed): the event stays queued and
      // remains drainable through feeds_check.
      log('warn', 'push refused; event stays queued', { sessionID, feed: event.feed, error: String(error) })
      return false
    }
    if (delivery === 'queue') {
      // Admission is not consumption: the follow-up turn may never run if
      // the target is archived or deleted. Keep the event until the target
      // starts its next turn; a disappearing target hands it forward.
      const pending = pendingByTarget.get(sessionID) ?? []
      admitCapped(pending, event, 'pendingByTarget')
      pendingByTarget.set(sessionID, pending)
    }
    return true
  }

  /** The next bound target takes over the pending queue-mode events of a
   * target that vanished before consuming them. Live targets' entries stay
   * in their own inboxes — re-pushing those would double-deliver. A refused
   * re-push (target vanished mid-requeue, transient inbox failure) goes
   * back on the orphan ledger through the traced cap path, so the next
   * bound target takes it over instead of the claimed event vanishing. */
  async function requeueOrphans(newTarget: string): Promise<void> {
    if (orphanedEvents.length === 0) return
    const orphans = orphanedEvents.splice(0, orphanedEvents.length)
    const refused: FeedEvent[] = []
    for (const event of orphans) {
      if (await pushEvent(event)) continue
      refused.push(event)
    }
    for (const event of refused) admitCapped(orphanedEvents, event, 'orphanedEvents')
    if (refused.length > 0) {
      log('warn', 'orphan re-delivery refused for some events; held for the next target', {
        count: refused.length,
        target: newTarget,
      })
    } else {
      log('info', 're-delivered orphaned events to new target', { count: orphans.length, target: newTarget })
    }
  }

  /** Bind a validated delivery target and hand any orphaned queue-mode
   * events to it. Shared by the event-stream path and the tool-bind fallback
   * so the orphan handoff cannot be skipped on either bind path. */
  async function bindTarget(sessionID: string, via: 'stream' | 'tool'): Promise<void> {
    if (targetSessionID === sessionID) return
    const superseded = targetSessionID
    targetSessionID = sessionID
    log('info', 'delivery target bound', { sessionID, via })
    // The superseded target can never be the vanish-branch subject again
    // (it is no longer the target), so its pending ledger entries are dead
    // weight — retire them on the new bind instead of growing forever.
    if (superseded !== undefined) {
      const retired = pendingByTarget.get(superseded)
      if (retired !== undefined) {
        pendingByTarget.delete(superseded)
        log('info', 'superseded target pending entries retired', { sessionID: superseded, count: retired.length })
      }
    }
    await requeueOrphans(sessionID)
  }

  return {
    /** The runner feeding this location's sessions, once started. */
    runner: () => active,

    /** Watch the server event stream for delivery-target changes. */
    watch() {
      void (async () => {
        try {
          for await (const raw of ctx.event.subscribe({
            types: ['session.inbox.enqueued', 'session.archived', 'session.deleted'],
            signal: controller.signal,
          })) {
            try {
              const event = raw as {
                type: string
                data?: any
                properties?: any
                location?: { directory?: string }
              }
              const data = event.data ?? event.properties ?? {}
              const sessionID: unknown = data.sessionID
              if (typeof sessionID !== 'string') continue
              if (event.type === 'session.inbox.enqueued') {
                if (data.item?.type !== 'user') continue
                // This plugin's own pushes re-enqueue as user items. They must
                // not re-target: the target may have moved to a newer user
                // prompt while a push was in flight, and letting the old
                // session's echo win would pin delivery to a session the user
                // left. Every push renderer emits a leading `<feed ` element.
                const text: unknown = data.item?.payload?.text
                if (typeof text === 'string' && text.startsWith('<feed ')) continue
                // A user turn is starting: queue-mode inbox items ahead of it
                // have been consumed, so the target's pending entries retire.
                pendingByTarget.delete(sessionID)
                if (await isCandidate(sessionID, event.location?.directory)) {
                  await bindTarget(sessionID, 'stream')
                  await ensureRunner(sessionID)
                }
              } else if (event.type === 'session.archived' || event.type === 'session.deleted') {
                // Vanished sessions can never be candidates again; drop the
                // cached verdict instead of growing the map forever.
                candidateCache.delete(sessionID)
                if (sessionID === targetSessionID) {
                  // Target archived or deleted: stop pushing, keep the queue,
                  // and hold its unconsumed queue-mode events for the next
                  // bound target.
                  const pending = pendingByTarget.get(sessionID) ?? []
                  for (const event of pending) admitCapped(orphanedEvents, event, 'orphanedEvents')
                  pendingByTarget.delete(sessionID)
                  targetSessionID = undefined
                }
              }
            } catch (error) {
              // A failed lookup or runner start must not end target tracking;
              // the next event retries. Only abort ends the loop, below.
              log('warn', 'event handling failed; target tracking continues', { error: String(error) })
            }
          }
        } catch {
          // Aborted during plugin teardown.
        }
      })()
    },

    /** Bind to a session that called a feeds tool. Only a validated target
     * ever starts the runner: a child session or an out-of-project session
     * must not construct it unbound, or `session:id` would resolve empty
     * until a real target binds. Once a target exists, every session's tool
     * call reaches the shared runner. */
    async bindFromTool(sessionID: string | undefined): Promise<void> {
      if (typeof sessionID !== 'string') return
      if (targetSessionID === undefined) {
        if (!(await isCandidate(sessionID, undefined))) return
        // The shared bind path: a tool-bound first target also receives any
        // orphans a vanished target left behind.
        await bindTarget(sessionID, 'tool')
      }
      await ensureRunner(sessionID)
    },

    async stop() {
      disposed = true
      controller.abort()
      pendingByTarget.clear()
      orphanedEvents.length = 0
      candidateCache.clear()
      active?.stop()
      active = null
    },
  }
}

export default {
  id: 'agent-feeds',

  /**
   * OpenCode 2: tools register through the tool.transform domain and feed
   * events push through the session inbox. The V1 `server()` entry below is
   * not called on this generation.
   */
  async setup(ctx: any) {
    const delivery = createPushDelivery(ctx)
    const definitions = toolDefinitions(delivery.runner)
    const schemas = inputSchemas
    await ctx.tool.transform((editor: any) => {
      for (const [name, definition] of Object.entries(definitions)) {
        editor.add({
          name,
          description: definition.description,
          input: schemas[name as keyof typeof schemas],
          execute: async (input: Record<string, unknown>, context: any) => {
            await delivery.bindFromTool(context?.sessionID)
            return { content: await definition.execute(input as never) }
          },
        })
      }
    })
    // Watch only after registration succeeds: a rejected transform throws
    // setup and OpenCode never receives the teardown closure below, so a
    // watcher started earlier would leak with no stop path.
    delivery.watch()
    return async () => {
      await delivery.stop()
    }
  },

  /** OpenCode 1 (1.18.29+): V1 tool registration through the plugin helper. Poll-only — the V1 surface has no inbox injection. */
  async server(_ctx: unknown): Promise<FeedsServerExports> {
    const { tool } = await import('@opencode-ai/plugin')
    await startFeeds(process.env.OPENCODE_SESSION_ID)
    const definitions = toolDefinitions(() => runner)
    return {
      tool: {
        feeds_status: tool({
          description: definitions.feeds_status.description,
          args: {},
          async execute() {
            return { output: await definitions.feeds_status.execute() }
          },
        }),
        feeds_check: tool({
          description: definitions.feeds_check.description,
          args: {
            feed: tool.schema.string().optional().describe('Drain only this feed; default drains all feeds'),
          },
          async execute(args) {
            return { output: await definitions.feeds_check.execute(args) }
          },
        }),
        feeds_subscribe: tool({
          description: definitions.feeds_subscribe.description,
          args: {
            feed: tool.schema.string().describe('The optional feed to subscribe to'),
            scope: tool.schema.record(tool.schema.string(), tool.schema.string()).optional().describe("Scope values binding into the feed's env"),
            once: tool.schema.boolean().optional().describe('Stop the instance after its first delivered input'),
          },
          async execute(args) {
            return { output: await definitions.feeds_subscribe.execute(args) }
          },
        }),
        feeds_unsubscribe: tool({
          description: definitions.feeds_unsubscribe.description,
          args: {
            id: tool.schema.string().describe('The instance ID returned by feeds_subscribe'),
          },
          async execute(args) {
            return { output: await definitions.feeds_unsubscribe.execute(args) }
          },
        }),
      },
    }
  },
}
