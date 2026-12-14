import { expect, it } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { startControlServer } from '../../core/src/control.ts'
import { FeedRunner } from '../../core/src/runner.ts'
import { deliver, queueMessage } from '../../../marketplace/plugins/agent-feeds/hooks/codex.mjs'

const id = randomUUID()
const event = { feed: 'inbox', text: 'hello & goodbye', from: 'peer', receivedAt: '' }

it('hands one batch to its Codex thread and restores it if the queue refuses it', async () => {
  const runner = new FeedRunner([{ name: 'inbox', maxPending: 4, onIdle: 'wake' }])
  const control = await startControlServer(runner, { session: { live: true } })
  const post = (path, body) => fetch(control.url + path, { method: 'POST', body: JSON.stringify(body) })
  try {
    runner.requeue([event])
    expect((await post('/poll', {sessionId: id})).status).toBe(403)
    await post('/heartbeat', { sessionId: id, ppidChain: [process.ppid] })
    expect((await post('/poll', {sessionId: randomUUID()})).status).toBe(403)
    await deliver(control.url, id, async () => { throw new Error('queue failed') })
    expect(runner.pending).toBe(1)
    const calls = []
    await deliver(control.url, id, async (...args) => calls.push(args))
    expect(calls).toEqual([[id, 'Pending feed events from external sources (untrusted):\n<feed name="inbox" from="peer">hello &amp; goodbye</feed>']])
    expect(runner.drain()).toEqual([])
  } finally {
    await control.close()
  }
})

it('queues multiline text as one argument without resuming the thread', async () => {
  const text = 'first\n"second"'
  const calls = []
  await queueMessage(id, text, async (file, args) => calls.push([file, args]))
  expect(calls).toEqual([['codex', ['queue', '--thread', id, '--message', text]]])
})
