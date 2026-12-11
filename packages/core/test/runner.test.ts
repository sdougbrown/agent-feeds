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
    await until(() => runner.pending === 3, 15_000)
    expect(runner.drain().map((e) => e.text)).toEqual(['7', '8', '9'])
    // One warn for the episode, not one per dropped record.
    expect(warns).toHaveLength(1)
    // The episode closed on drain; a second burst warns once more.
    runner.start()
    await until(() => runner.pending === 3, 15_000)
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

  it('pushes events through onEvent while keeping them queued', async () => {
    const pushed: FeedEvent[] = []
    const runner = new FeedRunner([entry({ name: 'inbox' })], {
      onEvent: (event) => pushed.push(event),
    })
    runners.push(runner)
    runner.start()
    await until(() => pushed.length > 0)
    expect(pushed[0]!.text).toBe('hello')
    expect(runner.pending).toBe(1)
  })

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
    await until(() => runner.status()[0]!.state === 'running')
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(runner.pending).toBe(0)

    const failOpen = new FeedRunner([entry({ name: 'q2', command: ['node', emitter, 'hi'], filter: { question: 'deliver?' } })])
    runners.push(failOpen)
    failOpen.start()
    await until(() => failOpen.pending > 0)
    expect(failOpen.drain()[0]!.text).toBe('hi')
  })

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
