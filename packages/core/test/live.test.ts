import { expect, it } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { startControlServer, readControlState, stateFileFor } from '../src/control.js'
import { FeedRunner } from '../src/runner.js'
import type { FeedEntry } from '../src/types.js'

const entry: FeedEntry = {
  name: 'clock',
  description: 'Clock',
  command: ['node', '-e', 'console.log(JSON.stringify({text:"<tick>",from:"timer"}))'],
  env: {},
  restart: false,
  onIdle: 'wake',
  maxPending: 8,
  optional: false,
  source: 'test',
}

it('delivers only to the live session and returns rejected inputs to feeds_check', async () => {
  const sessionId = randomUUID()
  const runner = new FeedRunner([entry, { ...entry, name: 'quiet', onIdle: 'hold' }])
  const server = await startControlServer(runner, { session: { id: sessionId, live: true } })
  const post = (path: string, body = {}) => fetch(server.url + path, {
    method: 'POST', body: JSON.stringify({ sessionId, ...body }),
  })
  try {
    expect((await readControlState(stateFileFor(sessionId)))?.url).toBe(server.url)
    runner.requeue([{ feed: 'quiet', text: 'held', receivedAt: '' }])
    expect((await post('/poll', { sessionId: 'foreign' })).status).toBe(403)
    expect(await (await post('/poll')).json()).toEqual({})
    expect(runner.drain().map(event => event.text)).toEqual(['held'])
    const next = post('/poll')
    runner.start()
    const { id, text } = await (await next).json() as { id: string; text: string }
    expect(text).toContain('<feed name="clock" from="timer">&lt;tick&gt;</feed>')
    expect((await post('/settle', { id, accepted: true, sessionId: 'foreign' })).status).toBe(403)
    expect((await post('/settle', { id, accepted: false })).ok).toBe(true)
    expect(runner.drainFeed('clock').map(event => event.text)).toEqual(['<tick>'])
    runner.requeue([{ feed: 'clock', text: 'next', receivedAt: '' }])
    const batch = await (await post('/poll')).json() as { id: string; text: string }
    expect(batch.text).toContain('next')
    expect((await post('/settle', { id, accepted: false })).status).toBe(409)
    const receipt = { id: batch.id, accepted: true }
    expect((await post('/settle', receipt)).ok).toBe(true)
    expect((await post('/settle', receipt)).ok).toBe(true)
    expect(runner.drainFeed('clock')).toEqual([])
  } finally {
    runner.stop()
    await server.close()
  }
})
