import { describe, expect, it } from 'bun:test'

import { startWakeLoop } from '../src/wake.js'
import { FeedRunner } from '../src/runner.js'
import type { FeedEntry } from '../src/types.js'

const entry: FeedEntry = {
  name: 'inbox',
  description: 'test',
  command: ['node', '-e', 'process.stdout.write("")'],
  env: {},
  restart: false,
  onIdle: 'wake',
  maxPending: 16,
  optional: false,
  source: 'test',
}

interface Spawn {
  file: string
  args: string[]
}

interface Loop {
  handle: { stop(): void }
  setBusy(value: boolean): void
  setSession(id: string | null): void
  setStaleHeartbeat(ms: number): void
}

function makeRunner(): FeedRunner {
  return new FeedRunner([entry])
}

function queueEvent(runner: FeedRunner, text: string): void {
  runner.requeue([{ feed: 'inbox', text, receivedAt: new Date().toISOString() }])
}

function startLoop(
  runner: FeedRunner,
  spawned: Spawn[],
  overrides: {
    command?: string[]
    staleMs?: number
    spawnError?: Error
  } = {},
): Loop {
  const state = {
    busy: false,
    sessionId: 'ses-123' as string | null,
    heartbeatAt: Date.now(),
  }
  const options = {
    command: overrides.command ?? ['claude', '--resume', '{sessionId}', '-p'],
    getSessionId: () => state.sessionId,
    isBusy: () => state.busy,
    lastHeartbeatAt: () => state.heartbeatAt,
    staleMs: overrides.staleMs,
    spawn: async (file: string, args: string[]) => {
      if (overrides.spawnError) throw overrides.spawnError
      spawned.push({ file, args })
    },
    logger: () => {},
    intervalMs: 25,
  }
  const handle = startWakeLoop(runner, options)
  return {
    handle,
    setBusy: (value) => (state.busy = value),
    setSession: (id) => (state.sessionId = id),
    setStaleHeartbeat: (ms) => (state.heartbeatAt = Date.now() - ms),
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

describe('wake loop', () => {
  it('wakes an idle session with rendered events and consumes the queue', async () => {
    const runner = makeRunner()
    const spawned: Spawn[] = []
    const loop = startLoop(runner, spawned)
    queueEvent(runner, 'tick one')
    await sleep(120)
    loop.handle.stop()

    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.file).toBe('claude')
    expect(spawned[0]!.args).toContain('ses-123')
    expect(spawned[0]!.args.at(-1)).toContain('<feed name="inbox">tick one</feed>')
    expect(runner.pending).toBe(0)
  })

  it('holds while busy, wakes when the heartbeat clears', async () => {
    const runner = makeRunner()
    const spawned: Spawn[] = []
    const loop = startLoop(runner, spawned)
    loop.setBusy(true)
    queueEvent(runner, 'held')
    await sleep(100)
    expect(spawned).toHaveLength(0)
    expect(runner.pending).toBe(1)

    loop.setBusy(false)
    await sleep(100)
    expect(spawned).toHaveLength(1)
    expect(runner.pending).toBe(0)
    loop.handle.stop()
  })

  it('holds without a session id and wakes once one is adopted', async () => {
    const runner = makeRunner()
    const spawned: Spawn[] = []
    const loop = startLoop(runner, spawned)
    loop.setSession(null)
    queueEvent(runner, 'waiting')
    await sleep(100)
    expect(spawned).toHaveLength(0)

    loop.setSession('ses-late')
    await sleep(100)
    expect(spawned[0]!.args).toContain('ses-late')
    loop.handle.stop()
  })

  it('treats a stale busy heartbeat as idle (crashed-session backstop)', async () => {
    const runner = makeRunner()
    const spawned: Spawn[] = []
    const loop = startLoop(runner, spawned, { staleMs: 60 })
    loop.setBusy(true)
    loop.setStaleHeartbeat(120_000)
    queueEvent(runner, 'after crash')
    await sleep(120)
    expect(spawned).toHaveLength(1)
    loop.handle.stop()
  })

  it('requeues events when the resume command fails to spawn', async () => {
    const runner = makeRunner()
    const handle = startLoop(runner, [], { spawnError: new Error('ENOENT: no such binary') })
    queueEvent(runner, 'survive me')
    await sleep(120)
    handle.handle.stop()

    expect(runner.pending).toBe(1)
    expect(runner.drain()[0]!.text).toBe('survive me')
  })

  it('restores failed command wakes to their original scoped instances', async () => {
    const runner = new FeedRunner([{
      ...entry,
      optional: true,
      scope: { target: { type: 'string' } },
      env: { TARGET: 'scope:target' },
      command: ['node', '-e', 'console.log(JSON.stringify({text: process.env.TARGET})); setInterval(() => {}, 100000)'],
    }])
    const a = runner.subscribe('inbox', { target: 'a' })
    const b = runner.subscribe('inbox', { target: 'b' })
    let handle: { stop(): void } | undefined
    try {
      const deadline = Date.now() + 5000
      while (runner.pending < 2 && Date.now() < deadline) await sleep(25)
      expect(runner.pending).toBe(2)
      let failed!: () => void
      const failure = new Promise<void>((resolve) => { failed = resolve })
      handle = startWakeLoop(runner, {
        command: ['missing'], getSessionId: () => 'session', isBusy: () => false,
        lastHeartbeatAt: () => Date.now(), intervalMs: 25,
        spawn: async () => { handle?.stop(); failed(); throw new Error('spawn failed') },
      })
      await failure
      await sleep(0)
      expect(runner.drainFeed(a).map(event => event.text)).toEqual(['a'])
      expect(runner.drainFeed(b).map(event => event.text)).toEqual(['b'])
    } finally {
      handle?.stop()
      runner.stop()
    }
  })

  it('substitutes the sessionId placeholder in every template argument', async () => {
    const runner = makeRunner()
    const spawned: Spawn[] = []
    const loop = startLoop(runner, spawned, { command: ['codex', 'exec', 'resume', '{sessionId}'] })
    queueEvent(runner, 'codex wake')
    await sleep(120)
    loop.handle.stop()

    expect(spawned[0]!.file).toBe('codex')
    expect(spawned[0]!.args).toEqual(['exec', 'resume', 'ses-123', expect.stringContaining('codex wake')])
  })
})
