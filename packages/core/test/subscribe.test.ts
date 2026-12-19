import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { FeedRunner, instanceId, MAX_SUBSCRIBED_INSTANCES } from '../src/runner.js'
import type { FeedEntry, FeedEvent } from '../src/types.js'

const tmp = mkdtempSync(path.join(os.tmpdir(), 'agent-feeds-subscribe-'))

const emitter = path.join(tmp, 'emit.mjs')
await fsp.writeFile(
  emitter,
  `const [text, intervalMs] = process.argv.slice(2)
const send = () => process.stdout.write(JSON.stringify({ text }) + "\\n")
send()
if (intervalMs) setInterval(send, Number(intervalMs))
`,
)

// Reads the scope-bound env and prints it, so tests can see the binding.
const echoScope = path.join(tmp, 'echo-scope.mjs')
await fsp.writeFile(
  echoScope,
  `console.log(JSON.stringify({ text: process.env.TARGET ?? 'none' }))\nsetInterval(() => {}, 1 << 20)\n`,
)

function optionalEntry(overrides: Partial<FeedEntry> & { name: string }): FeedEntry {
  return {
    description: '',
    command: ['node', emitter, 'hello'],
    env: {},
    restart: false,
    onIdle: 'wake',
    maxPending: 16,
    filter: undefined,
    optional: true,
    source: 'test',
    ...overrides,
  }
}

const runners: FeedRunner[] = []
afterAll(async () => {
  for (const runner of runners) runner.stop()
  await fsp.rm(tmp, { recursive: true, force: true })
})

async function until(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

describe('optional feeds', () => {
  it('does not start an optional feed on start()', () => {
    const runner = new FeedRunner([optionalEntry({ name: 'opt' })])
    runners.push(runner)
    runner.start()
    const row = runner.status().find((r) => r.name === 'opt')!
    expect(row.state).toBe('stopped')
    expect(row.id).toBe('feed:opt')
  })

  it('subscribes, delivers, and is idempotent', async () => {
    const runner = new FeedRunner([optionalEntry({ name: 'opt' })])
    runners.push(runner)
    runner.start()
    const id = runner.subscribe('opt')
    expect(id).toBe('feed:opt')
    expect(runner.subscribe('opt')).toBe(id) // reaches the same instance
    await until(() => runner.pending > 0)
    expect(runner.drain()[0]!.text).toBe('hello')
  })

  it('binds scope values into env via scope: refs', async () => {
    const runner = new FeedRunner([
      optionalEntry({
        name: 'scoped',
        command: ['node', echoScope],
        scope: { url: { type: 'string', pattern: '^https://' } },
        env: { TARGET: 'scope:url' },
      }),
    ])
    runners.push(runner)
    runner.start()
    runner.subscribe('scoped', { url: 'https://example.com/pull/7' })
    await until(() => runner.pending > 0)
    expect(runner.drain()[0]!.text).toBe('https://example.com/pull/7')
  })

  it.each([
    { arrivals: [3], kept: ['6:2', '6:3'], dropped: 1 },
    { arrivals: [3, 4, 5], kept: ['6:4', '6:5'], dropped: 3 },
  ])('drops the oldest inputs only from the overflowing scope on rollback: %o', async ({ arrivals, kept, dropped }) => {
    const source = path.join(tmp, 'updates.mjs')
    const emit = (numbers: readonly number[]) => fsp.writeFile(source, `
      for (const n of ${JSON.stringify(numbers)}) {
        console.log(JSON.stringify({ from: 'bot', text: process.env.PR + ':' + n }))
      }
    `)
    const overflow: [string, unknown, string][] = []
    const runner = new FeedRunner([optionalEntry({
      name: 'feedback', maxPending: 2, command: ['node', source],
      scope: { pr: { type: 'string' } }, env: { PR: 'scope:pr' },
    })], {
      logger: (level, message, meta) => {
        if (message.includes('queue overflow')) overflow.push([level, meta?.feed, message])
      },
    })
    runners.push(runner)
    await emit([1, 2])
    const active = runner.subscribe('feedback', { pr: '6' })
    const quiet = runner.subscribe('feedback', { pr: '7' })
    await until(() => runner.status().every(row => row.state === 'stopped'))
    const batch = await runner.takeWake(AbortSignal.timeout(5000))
    expect(batch?.events).toHaveLength(4)

    await emit(arrivals)
    runner.subscribe('feedback', { pr: '6' })
    await until(() => runner.status().every(row => row.state === 'stopped'))
    batch!.restore()
    expect(runner.drainFeed(quiet).map(event => event.text)).toEqual(['7:1', '7:2'])
    const latest = runner.drainFeed(active)
    expect(latest.map(event => event.text)).toEqual([...kept])
    runner.requeue(latest)
    expect(runner.drainFeed(quiet)).toEqual([])
    expect(runner.drainFeed(active)).toEqual(latest)
    expect(overflow).toEqual([
      ['warn', active, expect.stringContaining('queue overflow')],
      ['info', active, expect.stringContaining(`${dropped} input(s) dropped unread`)],
    ])
  })

  it('routes name-only requeues only when a single subscription matches', () => {
    const runner = new FeedRunner([optionalEntry({
      name: 'feedback', scope: { pr: { type: 'string' } },
    })])
    runners.push(runner)
    const first = runner.subscribe('feedback', { pr: '6' })
    runner.unsubscribe(first)
    const event = { feed: 'feedback', text: 'legacy', receivedAt: '' }
    runner.requeue([event])
    expect(runner.drainFeed(first)).toEqual([event])
    const second = runner.subscribe('feedback', { pr: '7' })
    runner.unsubscribe(second)
    expect(() => runner.requeue([event])).toThrow(/ambiguous/)
    expect(runner.drain()).toEqual([])
  })

  it('refuses bad subscriptions', () => {
    const runner = new FeedRunner([
      optionalEntry({
        name: 'scoped',
        scope: { url: { type: 'string', pattern: '^https://' } },
      }),
      optionalEntry({ name: 'plain' }),
      { ...optionalEntry({ name: 'always' }), optional: false },
    ])
    runners.push(runner)
    expect(() => runner.subscribe('nope')).toThrow(/unknown feed/)
    expect(() => runner.subscribe('always')).toThrow(/always-on/)
    expect(() => runner.subscribe('scoped', { url: 'http://insecure' })).toThrow(/pattern/)
    expect(() => runner.subscribe('scoped', {})).toThrow(/missing scope field/)
    expect(() => runner.subscribe('scoped', { url: 'https://x', extra: 'y' })).toThrow(
      /unknown scope field/,
    )
  })

  it('instance ids are poo-style: sorted fields, escaped values, once inside brackets', () => {
    expect(instanceId('inbox', undefined, false)).toBe('feed:inbox')
    expect(instanceId('inbox', undefined, true)).toBe('feed:inbox[once]')
    expect(instanceId('git-feedback', { url: 'https://x/pull/7' }, false)).toBe(
      'feed:git-feedback[url=https%3A%2F%2Fx%2Fpull%2F7]',
    )
    expect(instanceId('f', { b: '2', a: '1' }, true)).toBe('feed:f[a=1;b=2;once]')
    // Same feed, scope and end condition -> same identity.
    expect(instanceId('f', { a: '1' }, true)).toBe(instanceId('f', { a: '1' }, true))
    expect(instanceId('f', { a: '1' }, false)).not.toBe(instanceId('f', { a: '1' }, true))
  })

  it('scoped instances are separate instances with separate queues', async () => {
    const runner = new FeedRunner([
      optionalEntry({
        name: 'scoped',
        command: ['node', echoScope],
        scope: { url: { type: 'string' } },
        env: { TARGET: 'scope:url' },
        maxPending: 4,
      }),
    ])
    runners.push(runner)
    runner.start()
    const idA = runner.subscribe('scoped', { url: 'a' })
    const idB = runner.subscribe('scoped', { url: 'b' })
    expect(idA).not.toBe(idB)
    await until(() => runner.pending >= 2)
    const texts = runner.drain().map((e) => e.text).sort()
    expect(texts).toEqual(['a', 'b'])
    expect(runner.drainFeed('scoped')).toEqual([]) // feed-name drain reaches all instances
  })

  it('once stops the instance after its first delivered input', async () => {
    const runner = new FeedRunner([
      optionalEntry({
        name: 'onced',
        command: ['node', emitter, 'only-once', '100'],
        restart: true,
      }),
    ])
    runners.push(runner)
    runner.start()
    runner.subscribe('onced', undefined, { once: true })
    await until(() => runner.pending > 0)
    const row = runner.status().find((r) => r.name === 'onced')!
    expect(row.state).toBe('stopped')
    // The meeting input is still delivered.
    expect(runner.drain().map((e) => e.text)).toEqual(['only-once'])
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(runner.pending).toBe(0) // no further inputs after the stop
  })

  it('unsubscribe stops the instance but keeps queued events', async () => {
    const runner = new FeedRunner([optionalEntry({ name: 'sub' })])
    runners.push(runner)
    runner.start()
    const id = runner.subscribe('sub')
    await until(() => runner.pending > 0)
    runner.unsubscribe(id)
    expect(runner.status().find((r) => r.id === id)!.state).toBe('stopped')
    expect(runner.drain()).toHaveLength(1)
    expect(() => runner.unsubscribe('feed:nope')).toThrow(/unknown feed instance/)

    // Resubscribing a stopped instance starts it again.
    runner.subscribe('sub')
    await until(() => runner.status().find((r) => r.id === 'feed:sub')!.state === 'running')
  })

  it('enforces the default instance cap of 32', () => {
    expect(MAX_SUBSCRIBED_INSTANCES).toBe(32)
    const entries: FeedEntry[] = []
    for (let i = 0; i < MAX_SUBSCRIBED_INSTANCES + 1; i++) {
      entries.push(optionalEntry({ name: `f${i}`, command: ['node', emitter, 'x'] }))
    }
    const runner = new FeedRunner(entries)
    runners.push(runner)
    for (let i = 0; i < MAX_SUBSCRIBED_INSTANCES; i++) runner.subscribe(`f${i}`)
    expect(() => runner.subscribe(`f${MAX_SUBSCRIBED_INSTANCES}`)).toThrow(/instance cap reached \(32\)/)
  })

  it('respects custom maxSubscribed option and rejects invalid values', () => {
    const entries: FeedEntry[] = [
      optionalEntry({ name: 'a', command: ['node', emitter, 'x'] }),
      optionalEntry({ name: 'b', command: ['node', emitter, 'x'] }),
      optionalEntry({ name: 'c', command: ['node', emitter, 'x'] }),
    ]
    const runner = new FeedRunner(entries, { maxSubscribed: 2 })
    runners.push(runner)
    runner.subscribe('a')
    runner.subscribe('b')
    expect(() => runner.subscribe('c')).toThrow(/instance cap reached \(2\)/)

    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new FeedRunner(entries, { maxSubscribed: invalid })).toThrow(RangeError)
    }
  })

  it('status lists declared optional feeds and push hooks fire for instances', async () => {
    const pushed: FeedEvent[] = []
    const runner = new FeedRunner(
      [
        optionalEntry({ name: 'a', scope: { url: { type: 'string' } } }),
        optionalEntry({ name: 'b' }),
      ],
      { onEvent: (event) => { pushed.push(event) } },
    )
    runners.push(runner)
    runner.start()
    // Both declared optional feeds appear as stopped before any subscription.
    const states = Object.fromEntries(runner.status().map((r) => [r.name, r.state]))
    expect(states['a']).toBe('stopped')
    expect(states['b']).toBe('stopped')

    runner.subscribe('b')
    await until(() => pushed.length > 0)
    expect(pushed[0]!.feed).toBe('b')
  })
})
