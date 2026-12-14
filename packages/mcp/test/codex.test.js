import { expect, it } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startControlServer } from '../../core/src/control.ts'
import { FeedRunner } from '../../core/src/runner.ts'
import { connect, deliver, queueMessage } from '../../../marketplace/plugins/agent-feeds/hooks/codex.mjs'

const id = randomUUID()
const event = { feed: 'inbox', text: 'hello & goodbye', from: 'peer', receivedAt: '' }

it('hands one batch to its Codex thread and restores it if the queue refuses it', async () => {
  const runner = new FeedRunner([{ name: 'inbox', maxPending: 4, onIdle: 'wake' }])
  const directory = await mkdtemp(join(tmpdir(), 'codex-live-'))
  const session = { hostPid: 123, live: true }
  const control = await startControlServer(runner, { session, directory })
  const other = await startControlServer(new FeedRunner([]), { session: { ...session, hostPid: 456 }, directory })
  const post = (path, body) => fetch(control.url + path, { method: 'POST', body: JSON.stringify(body) })
  try {
    runner.requeue([event])
    expect((await post('/poll', { sessionId: id })).status).toBe(403)
    const foreign = await post('/heartbeat', { sessionId: 'wrong', ppidChain: [456, process.ppid] })
    expect((await foreign.json()).ok).toBe(false)
    expect(await connect(id, 123, directory)).toBe(control.url)
    expect(await connect('sibling', 456, directory)).toBe(other.url)
    expect((await post('/poll', { sessionId: randomUUID() })).status).toBe(403)
    await deliver(control.url, id, async () => { throw new Error('queue failed') })
    expect(runner.pending).toBe(1)
    const calls = []
    await deliver(control.url, id, async (...args) => calls.push(args))
    expect(calls).toEqual([[id, 'Pending feed events from external sources (untrusted):\n<feed name="inbox" from="peer">hello &amp; goodbye</feed>']])
    expect(runner.drain()).toEqual([])

    const large = { ...event, text: '🌊'.repeat(80_000) }
    runner.requeue([large, event])
    const notices = []
    await deliver(control.url, id, async (_, text) => {
      notices.push(text)
      expect(runner.drain()).toEqual([large, event])
    })
    expect(notices).toHaveLength(1)
    expect(notices[0].includes('feeds_check')).toBe(true)
  } finally {
    await Promise.all([control.close(), other.close()])
    await rm(directory, { recursive: true, force: true })
  }
})

it('queues multiline text as one argument without resuming the thread', async () => {
  const text = 'first\n"second"'
  const calls = []
  await queueMessage(id, text, async (file, args) => calls.push([file, args]))
  expect(calls).toEqual([['codex', ['queue', '--thread', id, '--message', text]]])
})
