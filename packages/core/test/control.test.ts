import { afterAll, describe, expect, it } from 'bun:test'

import { readControlState, startControlServer, STATE_FILE } from '../src/control.js'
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

  afterAll(async () => {
    await handle?.close()
    runner.stop()
    runner2.stop()
  })
})
