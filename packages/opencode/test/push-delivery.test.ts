import { afterAll, afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createPushDelivery } from '../src/index.js'

const tmp = mkdtempSync(path.join(os.tmpdir(), 'agent-feeds-opencode-'))
const emitter = path.join(tmp, 'emit.mjs')
await fsp.writeFile(emitter, 'process.stdout.write(JSON.stringify({ text: process.argv[2], from: "tester" }) + "\\n")\n')
const manifestPath = path.join(tmp, 'feeds.json')
await fsp.writeFile(
  manifestPath,
  JSON.stringify({
    version: 1,
    feeds: {
      hello: { description: 'queue-mode feed', command: ['node', emitter, 'later'] },
      urgent: { description: 'steer-mode feed', command: ['node', emitter, 'now'], delivery: 'steer' },
    },
  }),
)
// Keep discovery off the developer's own config dir; the tmp manifest is the
// only source these tests read.
process.env.AGENT_FEEDS_PATH = manifestPath
process.env.AGENT_FEEDS_DEFAULTS = 'false'

const deliveries: Array<{ stop(): Promise<void> }> = []
afterAll(async () => {
  for (const delivery of deliveries) await delivery.stop()
  await fsp.rm(tmp, { recursive: true, force: true })
})

// Failure-safe console capture: every makeCtx registers its restore here and
// afterEach drains them, so a throwing test cannot leak its console.error
// stub into later tests in the same process (swallowing the very diagnostics
// a failure needs).
const consoleRestores: Array<() => void> = []
afterEach(() => {
  for (const restore of consoleRestores.splice(0)) restore()
})

async function until(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

interface PromptCall {
  sessionID: string
  text: string
  delivery?: string
}

/** A stub OpenCode ctx: sessions under projectDir are candidates (opt-out per
 * session), prompts are recorded and resolve/reject per config, and tests
 * push raw server events into the subscription. Logs are captured so tests
 * can wait on the adapter's own bind/requeue bookkeeping instead of sleeping. */
function makeCtx(options: {
  projectDir: string
  candidates?: Record<string, boolean>
  /** Per-session location override for session.get — lets tests place a
   * top-level session outside the project to exercise the inReach branch. */
  locations?: Record<string, string>
  rejectPromptsFor?: (sessionID: string) => boolean
}) {
  const prompts: PromptCall[] = []
  const logs: string[] = []
  const originalError = console.error
  consoleRestores.push(() => {
    console.error = originalError
  })
  console.error = (line: unknown) => {
    logs.push(String(line))
  }
  const pending: any[] = []
  let wake: (() => void) | undefined
  const pushServerEvent = (event: any): void => {
    pending.push(event)
    wake?.()
    wake = undefined
  }
  const ctx = {
    location: { directory: options.projectDir, project: { directory: options.projectDir } },
    session: {
      async get({ sessionID }: { sessionID: string }) {
        const candidate = options.candidates?.[sessionID] ?? true
        const directory = options.locations?.[sessionID] ?? options.projectDir
        return candidate
          ? { parentID: null, location: { directory } }
          : { parentID: 'parent-1', location: { directory } }
      },
      async prompt(args: PromptCall) {
        prompts.push(args)
        if (options.rejectPromptsFor?.(args.sessionID)) throw new Error('session gone')
      },
    },
    event: {
      subscribe({ signal }: { signal: AbortSignal }) {
        return (async function* () {
          while (!signal.aborted) {
            if (pending.length > 0) {
              yield pending.shift()
              continue
            }
            await new Promise<void>((resolve) => {
              wake = resolve
            })
          }
        })()
      },
    },
  }
  const sawLog = (needle: string) => logs.some((line) => line.includes(needle))
  return { ctx, prompts, pushServerEvent, sawLog, logs }
}

describe('createPushDelivery', () => {
  it('maps steer-mode events to steer delivery and default events to queue', async () => {
    const handle = makeCtx({ projectDir: tmp })
    const delivery = createPushDelivery(handle.ctx)
    deliveries.push(delivery)
    delivery.watch()
    await delivery.bindFromTool('s1')
    const runner = delivery.runner()
    expect(runner).not.toBeNull()

    // Both manifest feeds start with the runner and emit one record each:
    // the steer feed must reach the inbox as steer, the default feed as
    // queue, both addressed to the bound target.
    await until(() => handle.prompts.some((p) => p.delivery === 'steer'))
    await until(() => handle.prompts.some((p) => p.delivery === 'queue'))
    expect(handle.prompts.every((p) => p.sessionID === 's1')).toBe(true)
    expect(handle.prompts.every((p) => p.text.startsWith('<feed '))).toBe(true)
  }, 30_000)

  it('a refused prompt leaves the event drainable; a resolved prompt claims it', async () => {
    const refused = makeCtx({ projectDir: tmp, rejectPromptsFor: () => true })
    const delivery = createPushDelivery(refused.ctx)
    deliveries.push(delivery)
    delivery.watch()
    await delivery.bindFromTool('s1')
    const runner = delivery.runner()!

    // Refused: each claim resolves false, so both feed events stay
    // drainable — feeds_check would surface them.
    await until(() => runner.pending === 2)
    const drained = runner.drain()
    expect(drained.map((event) => event.text).sort()).toEqual(['later', 'now'])

    const claimed = makeCtx({ projectDir: tmp })
    const delivery2 = createPushDelivery(claimed.ctx)
    deliveries.push(delivery2)
    delivery2.watch()
    await delivery2.bindFromTool('s2')
    const runner2 = delivery2.runner()!

    // Claimed: resolved prompts consume their events (nothing to drain).
    // Both feeds must have pushed before the claim is judged, so wait for
    // the second prompt and flush the claim bookkeeping's microtasks.
    await until(() => claimed.prompts.length >= 2)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(runner2.pending).toBe(0)
    expect(runner2.drain()).toEqual([])
  }, 30_000)

  it('a vanished target hands its pending queue events to the next bound target, via stream or tool bind', async () => {
    for (const via of ['stream', 'tool'] as const) {
      const handle = makeCtx({ projectDir: tmp })
      const delivery = createPushDelivery(handle.ctx)
      deliveries.push(delivery)
      delivery.watch()
      await delivery.bindFromTool('a')
      const runner = delivery.runner()!

      // The queue-mode event is claimed but unconsumed while it sits in the
      // target's inbox waiting for its next turn.
      await until(() => handle.prompts.length > 0)
      handle.prompts.length = 0

      // The target vanishes: pending entries are held for the next target.
      // The handler is synchronous once the event is yielded, so one
      // macrotask turn deterministically retires the target before the bind
      // below reads it.
      handle.pushServerEvent({ type: 'session.archived', data: { sessionID: 'a' } })
      await new Promise<void>((resolve) => setImmediate(resolve))

      // Bind the next target through the path under test.
      if (via === 'stream') {
        handle.pushServerEvent({
          type: 'session.inbox.enqueued',
          data: { sessionID: 'b', item: { type: 'user', payload: { text: 'hi' } } },
        })
      } else {
        await delivery.bindFromTool('b')
      }
      // Wait on the adapter's own bookkeeping log, not a sleep.
      try {
        await until(() => handle.sawLog('re-delivered orphaned events'))
      } catch (err) {
        process.stdout.write(`DBG logs [${via}]: ${handle.logs.join(' || ')}\nDBG prompts: ${JSON.stringify(handle.prompts)}\n`)
        throw err
      }
      await until(() => handle.prompts.some((p) => p.sessionID === 'b'))
      expect(handle.prompts.at(-1)!.text).toContain('later')
    }
  }, 30_000)

  it('a refused orphan re-push returns to the orphan ledger for the next target', async () => {
    const handle = makeCtx({ projectDir: tmp, rejectPromptsFor: (sessionID) => sessionID === 'b' })
    const delivery = createPushDelivery(handle.ctx)
    deliveries.push(delivery)
    delivery.watch()
    await delivery.bindFromTool('a')
    await until(() => handle.prompts.length > 0)
    handle.prompts.length = 0

    // The target vanishes with a pending queue event; the re-push to the
    // next target is refused ('b' rejects prompts), so the event must go
    // back on the orphan ledger instead of vanishing.
    handle.pushServerEvent({ type: 'session.archived', data: { sessionID: 'a' } })
    await new Promise<void>((resolve) => setImmediate(resolve))
    await delivery.bindFromTool('b')
    await until(() => handle.sawLog('orphan re-delivery refused'))

    // 'b' vanishes too; the next target finally receives the orphan.
    handle.pushServerEvent({ type: 'session.archived', data: { sessionID: 'b' } })
    await new Promise<void>((resolve) => setImmediate(resolve))
    await delivery.bindFromTool('c')
    await until(() => handle.prompts.some((p) => p.sessionID === 'c'))
    expect(handle.prompts.at(-1)!.text).toContain('later')
  }, 30_000)

  it('bounds the candidate cache and retires superseded target ledger entries', async () => {
    const candidates: Record<string, boolean> = {}
    const handle = makeCtx({ projectDir: tmp, candidates })
    const delivery = createPushDelivery(handle.ctx)
    deliveries.push(delivery)
    delivery.watch()
    await delivery.bindFromTool('a')
    await until(() => handle.prompts.length > 0)

    // A queue event pending for 'a', then a plain re-target to 'b' (user
    // turn on 'b', no vanish): the superseded target's ledger entries are
    // retired on the new bind instead of living forever.
    handle.prompts.length = 0
    handle.pushServerEvent({
      type: 'session.inbox.enqueued',
      data: { sessionID: 'b', item: { type: 'user', payload: { text: 'hi' } } },
    })
    await until(() => handle.sawLog('superseded target pending entries retired'))
    expect(handle.sawLog('"count":1')).toBe(true)

    // The candidate cache resets wholesale past its bound instead of growing
    // with every session the stream ever sees.
    for (let i = 0; i < 600; i++) {
      handle.pushServerEvent({
        type: 'session.inbox.enqueued',
        data: { sessionID: `sess-${i}`, item: { type: 'user', payload: { text: 'hi' } } },
      })
    }
    await until(() => handle.sawLog('candidate cache reset'), 30_000)

    // A vanished session's cached verdict must be dropped: after sess-599
    // archives, it stops being a candidate, so a later user event for it
    // must not re-bind it. With the cache drop removed, the stale true
    // verdict would bind the vanished session and this would fail.
    handle.pushServerEvent({ type: 'session.archived', data: { sessionID: 'sess-599' } })
    await new Promise<void>((resolve) => setImmediate(resolve))
    candidates['sess-599'] = false
    handle.logs.length = 0
    handle.pushServerEvent({
      type: 'session.inbox.enqueued',
      data: { sessionID: 'sess-599', item: { type: 'user', payload: { text: 'still there?' } } },
    })
    handle.pushServerEvent({
      type: 'session.inbox.enqueued',
      data: { sessionID: 'final', item: { type: 'user', payload: { text: 'sentinel' } } },
    })
    await until(() => handle.sawLog('"sessionID":"final"'), 15_000)
    expect(handle.sawLog('delivery target bound')).toBe(true)
    expect(handle.logs.filter((line) => line.includes('delivery target bound') && line.includes('sess-599'))).toHaveLength(0)
  }, 60_000)

  it('never binds a child or out-of-reach session as the delivery target', async () => {
    const handle = makeCtx({
      projectDir: tmp,
      candidates: { child: false },
      // A top-level session whose directory is outside the project — this
      // exercises the inReach(location) branch, not just the parentID check.
      locations: { outsider: `${tmp}-other` },
    })
    const delivery = createPushDelivery(handle.ctx)
    deliveries.push(delivery)
    delivery.watch()

    // Tool path: neither a child session nor an out-of-reach session binds.
    await delivery.bindFromTool('child')
    await delivery.bindFromTool('outsider')
    expect(delivery.runner()).toBeNull()
    expect(handle.prompts).toEqual([])

    // Stream path: a child session's user turn must not bind either. Events
    // are processed in order, so a following valid bind proves the child
    // event was already processed — and the child left no target behind.
    handle.pushServerEvent({
      type: 'session.inbox.enqueued',
      data: { sessionID: 'child', item: { type: 'user', payload: { text: 'hi' } } },
    })
    handle.pushServerEvent({
      type: 'session.inbox.enqueued',
      data: { sessionID: 'real', item: { type: 'user', payload: { text: 'hi' } } },
    })
    await until(() => handle.sawLog('delivery target bound'))
    expect(delivery.runner()).not.toBeNull()
    expect(handle.prompts.every((p) => p.sessionID === 'real')).toBe(true)
  }, 30_000)
})
