import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { FeedRunner } from '../src/runner.js'
import type { FeedEntry, FeedEvent } from '../src/types.js'

const tmp = mkdtempSync(path.join(os.tmpdir(), 'agent-feeds-runner-'))
const emitter = path.join(tmp, 'emit.mjs')
await fsp.writeFile(
  emitter,
  `const [text, from, intervalMs] = process.argv.slice(2)
const send = () => process.stdout.write(JSON.stringify({ text, from }) + "\\n")
send()
if (intervalMs) setInterval(send, Number(intervalMs))
`,
)

function entry(overrides: Partial<FeedEntry> & { name: string }): FeedEntry {
  return {
    description: '',
    command: ['node', emitter, 'hello'],
    env: {},
    restart: false,
    onIdle: 'wake',
    maxPending: 16,
    optional: false,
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

describe('FeedRunner', () => {
  it('collects stdout protocol messages into the queue', async () => {
    const runner = new FeedRunner([entry({ name: 'inbox' })])
    runners.push(runner)
    runner.start()
    await until(() => runner.pending > 0)
    const events = runner.drain()
    expect(events).toHaveLength(1)
    expect(events[0]!.feed).toBe('inbox')
    expect(events[0]!.text).toBe('hello')
    expect(events[0]!.from).toBeUndefined()
    expect(runner.drain()).toEqual([])
  })

  it('preserves a UTF-8 character split across stdout chunks', async () => {
    const gate = path.join(tmp, 'resume')
    await fsp.writeFile(gate, '')
    const script = `
      const bytes = Buffer.from('{"text":"ready"}\\n{"text":"🍀"}\\n')
      const cut = bytes.indexOf('🍀') + 2
      const watcher = require('node:fs').watch(process.argv[1], () => {
        watcher.close()
        process.stdout.end(bytes.subarray(cut))
      })
      process.stdout.write(bytes.subarray(0, cut))
    `
    const runner = new FeedRunner([entry({ name: 'split', command: ['node', '-e', script, gate] })])
    runners.push(runner)
    runner.start()
    await until(() => runner.pending === 1)
    await fsp.appendFile(gate, 'resume')
    await until(() => runner.pending === 2)
    expect(runner.drain().map(event => event.text)).toEqual(['ready', '🍀'])
  })

  it('reports running status', async () => {
    const runner = new FeedRunner([
      entry({ name: 'inbox', description: 'test feed', command: ['node', emitter, 'x'] }),
    ])
    runners.push(runner)
    runner.start()
    await until(() => runner.status()[0]!.state === 'running')
    const row = runner.status()[0]!
    expect(row.name).toBe('inbox')
    expect(row.description).toBe('test feed')
    expect(row.pid).toBeGreaterThan(0)
  })

  it('faults a feed that violates the protocol and restarts per policy', async () => {
    const badEmitter = path.join(tmp, 'bad.mjs')
    await fsp.writeFile(badEmitter, 'console.log("not json")')
    const runner = new FeedRunner([
      entry({ name: 'no-restart', command: ['node', badEmitter] }),
      entry({ name: 'with-restart', command: ['node', badEmitter], restart: true }),
    ])
    runners.push(runner)
    runner.start()
    await until(() =>
      runner.status().every((row) => row.state === 'faulted' || row.state === 'restarting'),
    )
    const rows = Object.fromEntries(runner.status().map((row) => [row.name, row]))
    expect(rows['no-restart']!.state).toBe('faulted')
    expect(rows['no-restart']!.lastError).toMatch(/malformed JSON|not json/i)
    expect(rows['with-restart']!.state).toBe('restarting')
    expect(rows['with-restart']!.restarts).toBeGreaterThan(0)
  })

  it('marks a clean exit stopped without an error, poo-style', async () => {
    // The emitter prints once and exits 0: a one-shot feed that completed.
    const runner = new FeedRunner([entry({ name: 'one-shot' })])
    runners.push(runner)
    runner.start()
    await until(() => runner.pending > 0, 15_000)
    await until(() => runner.status()[0]!.state === 'stopped', 15_000)
    const row = runner.status()[0]!
    expect(row.state).toBe('stopped')
    expect(row.lastError).toBeUndefined()
  }, 30_000)

  it('drops the oldest event past max_pending, warning once per episode', async () => {
    const burst = path.join(tmp, 'burst.mjs')
    await fsp.writeFile(burst, 'for (let i = 0; i < 10; i++) console.log(JSON.stringify({ text: String(i) }))')
    const warns: string[] = []
    const runner = new FeedRunner([entry({ name: 'burst', maxPending: 3, command: ['node', burst] })], {
      logger: (level, message) => {
        if (level === 'warn' && message.includes('queue overflow')) warns.push(message)
      },
    })
    runners.push(runner)
    runner.start()
    await until(() => runner.status()[0]!.state === 'stopped', 15_000)
    expect(runner.drain().map((e) => e.text)).toEqual(['7', '8', '9'])
    // One warn for the episode, not one per dropped record.
    expect(warns).toHaveLength(1)
    // The episode closed on drain; a second burst warns once more.
    runner.start()
    await until(() => runner.status()[0]!.state === 'stopped', 15_000)
    expect(warns).toHaveLength(2)
  }, 45_000)

  it('binds session:id and env references into the command environment', async () => {
    const echo = path.join(tmp, 'echo.mjs')
    await fsp.writeFile(
      echo,
      'console.log(JSON.stringify({ text: process.env.SESSION_ID + ":" + process.env.TOKEN }))',
    )
    const runner = new FeedRunner(
      [
        entry({
          name: 'bound',
          command: ['node', echo],
          env: { SESSION_ID: 'session:id', TOKEN: 'env:MY_TOKEN' },
        }),
      ],
      { sessionId: 'ses-9', hostEnv: { ...process.env, MY_TOKEN: 'tok' } },
    )
    runners.push(runner)
    runner.start()
    await until(() => runner.pending > 0)
    expect(runner.drain()[0]!.text).toBe('ses-9:tok')
  })

  it('pushes events through onEvent while keeping them queued, carrying delivery urgency', async () => {
    const pushed: FeedEvent[] = []
    const runner = new FeedRunner(
      [entry({ name: 'inbox', delivery: 'steer' })],
      { onEvent: (event) => { pushed.push(event) } },
    )
    runners.push(runner)
    runner.start()
    await until(() => pushed.length > 0, 15_000)
    expect(pushed[0]!.text).toBe('hello')
    expect(pushed[0]!.delivery).toBe('steer')
    expect(runner.pending).toBe(1)
  }, 30_000)

  it('an onEvent handler that claims delivery consumes the event (no poll duplication)', async () => {
    const pushed: FeedEvent[] = []
    const runner = new FeedRunner([entry({ name: 'consumed' })], {
      onEvent: (event) => {
        pushed.push(event)
        return true
      },
    })
    runners.push(runner)
    runner.start()
    await until(() => pushed.length > 0, 15_000)
    expect(runner.pending).toBe(0)
    expect(runner.drain()).toEqual([])
    expect(pushed).toHaveLength(1)
  }, 30_000)

  it('an async onEvent claim consumes the event once resolved (identity-based, later pushes are safe)', async () => {
    const twoShot = path.join(tmp, 'twoshot.mjs')
    await fsp.writeFile(
      twoShot,
      `process.stdout.write(JSON.stringify({ text: 'first' }) + "\\n")
setTimeout(() => process.stdout.write(JSON.stringify({ text: 'second' }) + "\\n"), 400)`,
    )
    let release: (claimed: boolean) => void = () => {}
    const gate = new Promise<boolean>((resolve) => {
      release = resolve
    })
    const runner = new FeedRunner([entry({ name: 'async-identity', command: ['node', twoShot] })], {
      // The first event's claim stays in flight while the second queues; the
      // second declines and must remain drainable.
      onEvent: (event) => (event.text === 'first' ? gate : Promise.resolve(false)),
    })
    runners.push(runner)
    runner.start()
    // The first event's claim is in flight (not counted as pending); the
    // second declined and is drainable.
    await until(() => runner.pending === 1, 15_000)
    release(true)
    await until(() => runner.pending === 1, 15_000)
    const remaining = runner.drain()
    expect(remaining).toHaveLength(1)
    expect(remaining[0]!.text).toBe('second')
  }, 30_000)

  it('an async onEvent claim resolving after runner stop is a safe no-op', async () => {
    let release: (claimed: boolean) => void = () => {}
    let seen = false
    const gate = new Promise<boolean>((resolve) => {
      release = resolve
    })
    const runner = new FeedRunner([entry({ name: 'async-stop' })], {
      onEvent: (event) => {
        seen = true
        return gate
      },
    })
    runners.push(runner)
    runner.start()
    // Wait for the real precondition: the claim has the event (seen set,
    // pending back to 0), not a guessed child-startup delay.
    await until(() => seen && runner.pending === 0, 15_000)
    // Teardown clears the queue while the claim is in flight.
    runner.stop()
    release(true)
    await gate
    expect(runner.pending).toBe(0)
    expect(runner.drain()).toEqual([])
  }, 30_000)

  it('overflow eviction skips the event an async claim holds in flight', async () => {
    let firstEvent: FeedEvent | undefined
    let declined = 0
    let release: (claimed: boolean) => void = () => {}
    const gate = new Promise<boolean>((resolve) => {
      release = resolve
    })
    const runner = new FeedRunner(
      [entry({ name: 'inflight-overflow', command: ['node', emitter, 'first', 'tick', '60'], maxPending: 2 })],
      {
        onEvent: (event) => {
          if (firstEvent === undefined) {
            firstEvent = event
            return gate
          }
          declined += 1
          return false // later events stay queued, forcing overflow
        },
      },
    )
    runners.push(runner)
    runner.start()
    // Overflow has raced the claim: later events evicted down to the cap
    // while the first event was held in flight.
    await until(() => firstEvent !== undefined && declined >= 2, 15_000)
    release(false)
    await gate
    await until(() => runner.pending >= 1, 15_000)
    // The claimed event must have survived eviction: it comes back
    // drainable by identity, not replaced by a later stand-in.
    const drained = runner.drain()
    expect(firstEvent).toBeDefined()
    expect(drained).toContain(firstEvent!)
    expect(runner.status()[0]!.queued).toBe(0)
  }, 30_000)

  it('restoring a rejected batch does not evict restored events behind in-flight claims', async () => {
    let held = 0
    let declined = 0
    const releases: Array<(claimed: boolean) => void> = []
    const gates = [0, 1].map(
      () => new Promise<boolean>((resolve) => releases.push(resolve)),
    )
    const runner = new FeedRunner(
      [entry({ name: 'restore-overflow', command: ['node', emitter, 'tick', 'clock', '60'], maxPending: 2 })],
      {
        onEvent: () => {
          if (held < 2) {
            held += 1
            return gates[held - 1]
          }
          declined += 1
          return false
        },
      },
    )
    runners.push(runner)
    runner.start()
    // Two claims hold the cap full; a third event queued behind them is the
    // only drainable one.
    await until(() => held === 2 && declined >= 1, 15_000)

    // The model rejects the batch (control /settle accepted:false, settle
    // timer, or shutdown): restore re-queues it behind the held claims.
    const batch = runner.takeBatch()
    expect(batch.events).toHaveLength(1)
    batch.restore()
    await new Promise((resolve) => setImmediate(resolve))

    // The restored event must still be drainable — a bare drainAll() in
    // prepend would pull the held claims out, re-enqueue them, and evict
    // the restored event at the cap.
    await until(() => runner.pending === 1, 15_000)
    const drained = runner.drain()
    expect(drained).toHaveLength(1)
    for (const release of releases) release(false)
  }, 30_000)

  it('a full queue still pushes every newly enqueued event to onEvent (overflow drops the oldest, not the new one)', async () => {
    const pushed: FeedEvent[] = []
    const runner = new FeedRunner(
      [entry({ name: 'overflow-push', command: ['node', emitter, 'tick', 'clock', '150'], maxPending: 2 })],
      { onEvent: (event) => { pushed.push(event) } },
    )
    runners.push(runner)
    runner.start()
    // At least three events: the cap drops the oldest, but every enqueued
    // event must still reach the push consumer — a push-only flow cannot
    // stall on a full queue.
    await until(() => pushed.length >= 3, 15_000)
    expect(pushed.length).toBeGreaterThanOrEqual(3)
    runner.stop()
  }, 30_000)

  it('a drain landing while an async claim is in flight does not double-deliver the event', async () => {
    let release: (claimed: boolean) => void = () => {}
    let seen = false
    const gate = new Promise<boolean>((resolve) => {
      release = resolve
    })
    const runner = new FeedRunner([entry({ name: 'inflight-drain' })], {
      onEvent: (event) => {
        seen = true
        return gate
      },
    })
    runners.push(runner)
    runner.start()
    // The claim then owns the event (seen set, pending back to 0).
    await until(() => seen && runner.pending === 0, 15_000)
    expect(runner.pending).toBe(0)
    // The claim owns the event; a poll drain in the window returns nothing.
    expect(runner.drain()).toEqual([])
    release(false)
    await gate
    // Declined: the event returns to the drainable queue.
    await until(() => runner.pending === 1, 15_000)
    const drained = runner.drain()
    expect(drained).toHaveLength(1)
    expect(drained[0]!.text).toBe('hello')
  }, 30_000)

  it('a claimed-in-flight event never resurfaces in a drain after the claim resolves true', async () => {
    let release: (claimed: boolean) => void = () => {}
    let seen = false
    const gate = new Promise<boolean>((resolve) => {
      release = resolve
    })
    const runner = new FeedRunner([entry({ name: 'inflight-claim' })], {
      onEvent: (event) => {
        seen = true
        return gate
      },
    })
    runners.push(runner)
    runner.start()
    await until(() => seen && runner.pending === 0, 15_000)
    expect(runner.pending).toBe(0)
    expect(runner.drain()).toEqual([])
    release(true)
    await gate
    await until(() => runner.pending === 0, 15_000)
    expect(runner.drain()).toEqual([])
  }, 30_000)

  it('takeWake stays dormant while an async claim owns the only event, and a waiting long poll wakes on the decline', async () => {
    let release: (claimed: boolean) => void = () => {}
    let seen = false
    const gate = new Promise<boolean>((resolve) => {
      release = resolve
    })
    const runner = new FeedRunner([entry({ name: 'inflight-wake' })], {
      onEvent: (event) => {
        seen = true
        return gate
      },
    })
    runners.push(runner)
    runner.start()
    await until(() => seen && runner.pending === 0, 15_000)

    // Start the long poll while the claim owns the only event: takeWake's
    // first ready() check is synchronous and false, so by the time the
    // promise exists the poll is already waiting on 'wake'. If the decline's
    // re-emit is missing or mis-gated, this poll never resolves and the race
    // below fails instead of the suite passing vacuously.
    const acquirer = new AbortController()
    let declineTimer: ReturnType<typeof setTimeout> | undefined
    try {
      const batchPromise = runner.takeWake(acquirer.signal)
      // Decline while the poll waits: the listener is attached synchronously
      // (ready() is false and checked before the await), so the re-emit has a
      // consumer. Without the re-emit the race times out and names the cause.
      release(false)
      await gate
      const batch = await Promise.race([
        batchPromise,
        new Promise<null>((_, reject) => {
          declineTimer = setTimeout(() => reject(new Error('declined claim did not wake the waiting long poll')), 5_000)
        }),
      ])
      expect(batch).not.toBeNull()
      expect(batch!.events).toHaveLength(1)
      expect(batch!.events[0]!.text).toBe('hello')
    } finally {
      clearTimeout(declineTimer)
      acquirer.abort()
    }
  }, 30_000)

  it('a rejected async claim also wakes a waiting long-poll consumer on a wake feed', async () => {
    let seen = false
    let rejectClaim: ((error: Error) => void) | undefined
    const gate = new Promise<boolean>((_, reject) => {
      rejectClaim = reject
    })
    void gate.catch(() => {}) // the runner's own handler is the consumer
    const runner = new FeedRunner([entry({ name: 'reject-wake' })], {
      onEvent: () => {
        seen = true
        return gate
      },
    })
    runners.push(runner)
    runner.start()
    await until(() => seen && runner.pending === 0, 15_000)

    // Same pin as the declined-claim test, one branch over: the rejection
    // must wake the waiting poll, or the event sits silent until an
    // unrelated event arrives.
    const acquirer = new AbortController()
    let rejectTimer: ReturnType<typeof setTimeout> | undefined
    try {
      const batchPromise = runner.takeWake(acquirer.signal)
      rejectClaim!(new Error('push refused'))
      const batch = await Promise.race([
        batchPromise,
        new Promise<null>((_, reject) => {
          rejectTimer = setTimeout(() => reject(new Error('rejected claim did not wake the waiting long poll')), 5_000)
        }),
      ])
      expect(batch).not.toBeNull()
      expect(batch!.events).toHaveLength(1)
      expect(batch!.events[0]!.text).toBe('hello')
    } finally {
      clearTimeout(rejectTimer)
      acquirer.abort()
    }
  }, 30_000)

  it('an async onEvent that declines leaves the event queued for poll delivery', async () => {
    let release: (claimed: boolean) => void = () => {}
    let seen = false
    const gate = new Promise<boolean>((resolve) => {
      release = resolve
    })
    const runner = new FeedRunner([entry({ name: 'async-decline' })], {
      onEvent: (event) => {
        seen = true
        return gate
      },
    })
    runners.push(runner)
    runner.start()
    // Wait for the real precondition: the claim owns the event.
    await until(() => seen && runner.pending === 0, 15_000)
    release(false)
    // The runner attached its claim handler before this await, so the
    // bookkeeping has run by the time the gate resolves here; the until()
    // then absorbs any remaining macrotask before the queue reflects it.
    await gate
    await until(() => runner.pending === 1, 15_000)
    expect(runner.drain()[0]!.text).toBe('hello')
  }, 30_000)

  it('a rejected async onEvent claim leaves the event queued', async () => {
    let claim: Promise<boolean> | undefined
    const runner = new FeedRunner([entry({ name: 'async-reject' })], {
      onEvent: () => (claim = Promise.reject(new Error('push refused'))),
    })
    runners.push(runner)
    runner.start()
    await until(() => runner.pending > 0, 15_000)
    // The runner's rejection handler was attached first; awaiting the same
    // claim here means that handler has already settled the no-op.
    await claim!.catch(() => {})
    expect(runner.pending).toBe(1)
    expect(runner.drain()[0]!.text).toBe('hello')
  }, 30_000)

  it('applies a command filter, fanning out and dropping', async () => {
    const fanout = path.join(tmp, 'fanout.mjs')
    await fsp.writeFile(
      fanout,
      `let input = '';
process.stdin.on('data', (c) => (input += c));
process.stdin.on('end', () => {
  const record = JSON.parse(input);
  if (record.text === 'drop') return; // empty stdout drops
  process.stdout.write(JSON.stringify({ text: record.text.toUpperCase(), from: 'filter' }) + '\\n');
  process.stdout.write(JSON.stringify({ text: 'extra' }) + '\\n');
})`,
    )
    const runner = new FeedRunner([
      entry({ name: 'filtered', command: ['node', emitter, 'shout'], filter: { command: ['node', fanout] } }),
    ])
    runners.push(runner)
    runner.start()
    await until(() => runner.pending === 2)
    const events = runner.drain()
    expect(events.map((e) => e.text)).toEqual(['SHOUT', 'extra'])
    expect(events[0]!.from).toBe('filter')
  })

  it('suspends a feed whose command filter fails, ignoring restart', async () => {
    const runner = new FeedRunner([
      entry({
        name: 'broken-filter',
        restart: true,
        command: ['node', emitter, 'x'],
        filter: { command: ['node', path.join(tmp, 'missing-filter.mjs')] },
      }),
    ])
    runners.push(runner)
    runner.start()
    await until(() => runner.status()[0]!.state === 'suspended')
    const row = runner.status()[0]!
    expect(row.state).toBe('suspended')
    expect(row.lastError).toMatch(/filter/i)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(row.restarts ?? runner.status()[0]!.restarts).toBe(0)
  })

  it('question filter drops when the decider says no and fails open without one', async () => {
    const runner = new FeedRunner(
      [entry({ name: 'q', command: ['node', emitter, 'hello'], filter: { question: 'deliver?' } })],
      { decider: async () => false },
    )
    runners.push(runner)
    runner.start()
    await until(() => runner.status()[0]!.state === 'running', 15_000)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(runner.pending).toBe(0)

    const failOpen = new FeedRunner([entry({ name: 'q2', command: ['node', emitter, 'hi'], filter: { question: 'deliver?' } })])
    runners.push(failOpen)
    failOpen.start()
    await until(() => failOpen.pending > 0, 15_000)
    expect(failOpen.drain()[0]!.text).toBe('hi')
  }, 30_000)

  it('question filter sees data through the allowlist, nested poo-style', async () => {
    const seen: Array<{ feed: string; question: string; state: unknown }> = []
    const dataFeed = path.join(tmp, 'data-feed.mjs')
    await fsp.writeFile(
      dataFeed,
      `console.log(JSON.stringify({text: 'review posted', from: 'bot', data: {author: 'alice', body: 'private note', secret: 'x'}}))`,
    )
    const runner = new FeedRunner(
      [entry({
        name: 'q-data',
        command: ['node', dataFeed],
        filter: { question: 'deliver?', data: ['author', 'body'] },
      })],
      {
        decider: async (feed, question, state) => {
          seen.push({ feed, question, state })
          return true
        },
      },
    )
    runners.push(runner)
    runner.start()
    await until(() => runner.pending > 0, 15_000)
    runner.drain()
    expect(seen).toHaveLength(1)
    const { feed, question, state } = seen[0]!
    expect(feed).toBe('q-data')
    expect(question).toBe('deliver?')
    // Allowlisted keys only: `secret` never reaches the decider.
    expect(state).toEqual({
      feed: 'q-data',
      from: 'bot',
      text: 'review posted',
      data: { author: 'alice', body: 'private note' },
    })
  }, 30_000)

  it('truncates oversized decider state, keeping valid JSON and marking truncated', async () => {
    const seen: Array<{ state: { text: string; data?: Record<string, unknown>; truncated?: boolean } }> = []
    const bigBody = 'x'.repeat(40 * 1024)
    const runner = new FeedRunner(
      [entry({
        name: 'q-big',
        command: ['node', '-e', `console.log(JSON.stringify({text: ${JSON.stringify(bigBody)}, data: {body: ${JSON.stringify(bigBody)}}}))`],
        filter: { question: 'deliver?', data: ['body'] },
      })],
      {
        decider: async (_feed, _question, state) => {
          seen.push({ state: state as { text: string; data?: Record<string, unknown>; truncated?: boolean } })
          return true
        },
      },
    )
    runners.push(runner)
    runner.start()
    await until(() => runner.pending > 0, 15_000)
    runner.drain()
    expect(seen).toHaveLength(1)
    const { state } = seen[0]!
    expect(state.truncated).toBe(true)
    // The serialized state stays within the cap and parses as valid JSON.
    const serialized = JSON.stringify(state)
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(16 * 1024)
    expect(() => JSON.parse(serialized)).not.toThrow()
  }, 30_000)

  it('command filter output can carry data through to events', async () => {
    const enrich = path.join(tmp, 'enrich.mjs')
    await fsp.writeFile(
      enrich,
      `let input = '';
process.stdin.on('data', (c) => (input += c));
process.stdin.on('end', () => {
  const record = JSON.parse(input);
  process.stdout.write(JSON.stringify({ text: record.text, data: { derived: true, length: record.text.length } }) + '\\n');
})`,
    )
    const runner = new FeedRunner([
      entry({ name: 'enriched', command: ['node', emitter, 'with-data'], filter: { command: ['node', enrich] } }),
    ])
    runners.push(runner)
    runner.start()
    await until(() => runner.pending > 0, 15_000)
    const events = runner.drain()
    expect(events[0]!.data).toEqual({ derived: true, length: 9 })
    // And the rendered element includes the data block.
  }, 30_000)

  it('stop() cancels pending restarts and marks feeds stopped', async () => {
    const badEmitter = path.join(tmp, 'bad2.mjs')
    await fsp.writeFile(badEmitter, 'console.log("nope")')
    const runner = new FeedRunner([entry({ name: 'r', command: ['node', badEmitter], restart: true })])
    runner.start()
    await until(() => runner.status()[0]!.state === 'restarting')
    runner.stop()
    expect(runner.status()[0]!.state).toBe('stopped')
  })
})
