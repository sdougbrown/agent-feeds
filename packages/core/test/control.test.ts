import { afterAll, describe, expect, it } from 'bun:test'

import {
  readControlState,
  startControlServer,
  stateFileFor,
  STATE_FILE,
} from '../src/control.js'
import { drainRemote, statusRemote } from '../src/client.js'
import { FeedRunner } from '../src/runner.js'
import type { FeedEntry } from '../src/types.js'

const stateFile = STATE_FILE()
const entry: FeedEntry = {
  name: 'inbox',
  description: 'test',
  command: ['node', '-e', 'console.log(JSON.stringify({text:"hello"}))'],
  env: {},
  restart: false,
  onIdle: 'wake',
  maxPending: 16,
  optional: false,
  source: 'test',
}

describe('control server', () => {
  const runner = new FeedRunner([entry])
  const runner2 = new FeedRunner([entry])
  let handle: Awaited<ReturnType<typeof startControlServer>> | undefined

  it('serves status and drain, and records the state file', async () => {
    handle = await startControlServer(runner, { stateFile })
    runner.start()

    const status = await statusRemote(handle.url)
    expect(status.feeds).toHaveLength(1)
    expect(status.feeds[0]!.name).toBe('inbox')

    await new Promise((resolve) => setTimeout(resolve, 300))
    const events = await drainRemote(handle.url)
    expect(events).toHaveLength(1)
    expect(events[0]!.text).toBe('hello')

    const state = await readControlState(stateFile)
    expect(state?.url).toBe(handle.url)
    expect(state?.pid).toBe(process.pid)
  })

  it('drains a single feed by name', async () => {
    const handle2 = await startControlServer(runner2, { stateFile: `${stateFile}.2` })
    runner2.start()
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect((await drainRemote(handle2.url, 'inbox')).map((e) => e.text)).toEqual(['hello'])
    expect(await drainRemote(handle2.url, 'inbox')).toEqual([])
    expect(await drainRemote(handle2.url, 'unknown')).toEqual([])
    await handle2.close()
  })

  it('returns 404 for unknown paths', async () => {
    const handle3 = await startControlServer(runner2, { stateFile: `${stateFile}.3` })
    const response = await fetch(new URL('/nope', handle3.url))
    expect(response.status).toBe(404)
    await handle3.close()
  })

  it('binds a session on adopt and refuses foreign drains (issue #3)', async () => {
    const runnerA = new FeedRunner([entry])
    const handleA = await startControlServer(runnerA, { stateFile: `${stateFile}.A` })
    const mine = { sessionId: 'session-a', ppidChain: [process.ppid] }

    // Adopt as session A; events flow to the claiming session.
    runnerA.start()
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect((await drainRemote(handleA.url, undefined, 5_000, mine)).length).toBe(1)

    // The per-session state file exists and names the session.
    const sessionState = await readControlState(stateFileFor('session-a'))
    expect(sessionState?.sessionId).toBe('session-a')
    expect(sessionState?.url).toBe(handleA.url)
    expect(handleA.getSession()?.sessionId).toBe('session-a')

    // A foreign session gets nothing — and the queue is not stolen.
    runnerA.start()
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(
      await drainRemote(handleA.url, undefined, 5_000, {
        sessionId: 'session-b',
        ppidChain: [process.ppid],
      }),
    ).toEqual([])
    // Same session still drains; a caller without a session id does not.
    expect((await drainRemote(handleA.url, undefined, 5_000, mine)).length).toBe(1)
    expect(await drainRemote(handleA.url)).toEqual([])

    await handleA.close()
    runnerA.stop()
    // Close removes the per-session file.
    expect(await readControlState(stateFileFor('session-a'))).toBeNull()
  })

  it('refuses adoption from a caller outside the harness ancestry', async () => {
    const runnerX = new FeedRunner([entry])
    const handleX = await startControlServer(runnerX, { stateFile: `${stateFile}.X` })
    runnerX.start()
    await new Promise((resolve) => setTimeout(resolve, 300))

    // A claimant whose parent chain shares nothing with this server: refused,
    // and the queue is untouched.
    const foreign = { sessionId: 'intruder', ppidChain: [999_999_999] }
    expect(await drainRemote(handleX.url, undefined, 5_000, foreign)).toEqual([])
    const mine = { sessionId: 'session-x', ppidChain: [process.ppid] }
    expect((await drainRemote(handleX.url, undefined, 5_000, mine)).length).toBe(1)
    expect(handleX.getSession()?.sessionId).toBe('session-x')

    await handleX.close()
    runnerX.stop()
  })

  it('heartbeat binds, records busy, and upgrades an anonymous binding', async () => {
    const handleH = await startControlServer(runner2, { stateFile: `${stateFile}.H` })

    const beat = async (sessionId: string | null, busy: boolean) => {
      const response = await fetch(new URL('/heartbeat', handleH.url), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId, busy, ppidChain: [process.ppid] }),
      })
      return (await response.json()) as { ok: boolean }
    }

    // Legacy caller without a session id: served, bound anonymously.
    expect((await beat(null, true)).ok).toBe(true)
    expect(handleH.getSession()).toBeNull() // no real session id yet
    // Upgrade to a real session id; busy recorded.
    expect((await beat('session-h', true)).ok).toBe(true)
    expect(handleH.getSession()?.sessionId).toBe('session-h')
    expect(handleH.getSession()?.busy).toBe(true)
    // Turn ended: busy clears.
    expect((await beat('session-h', false)).ok).toBe(true)
    expect(handleH.getSession()?.busy).toBe(false)
    // Foreign heartbeats are refused.
    expect((await beat('session-other', true)).ok).toBe(false)
    expect(handleH.getSession()?.busy).toBe(false)

    await handleH.close()
  })

  afterAll(async () => {
    await handle?.close()
    runner.stop()
    runner2.stop()
  })
})
