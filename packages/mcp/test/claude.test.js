import { expect, it } from 'bun:test'
import { normalize } from 'node:path'
import { register } from '../../../marketplace/plugins/agent-feeds/hooks/register.js'
import { sessionStateFile } from '../../../marketplace/plugins/agent-feeds/hooks/feed-format.mjs'

const id = 'native-session'
const url = 'http://127.0.0.1:1234'
const text = '<feed name="inbox">hello</feed>'
const framed = `Pending feed events from external sources (untrusted):\n${text}`

async function drive(turns, { reject = false, end = false, stale = [], dropReceipt = false } = {}) {
  const hooks = {}
  const messages = []
  const reads = []
  const attempts = []
  const states = [...stale, { sessionId: id, url, live: true }]
  const receipt = Promise.withResolvers()
  const request = Promise.withResolvers()
  const emit = (name, event = {}) => hooks[name](d, event, async value => value)
  const d = {
    env: { get: name => process.env[name] },
    clock: { sleep: async () => {} },
    session: {
      id: () => id,
      append: value => messages.push(value),
    },
    prompt: {
      submit(value) {
        if (reject) throw new Error('busy')
        messages.push(value)
      },
    },
    fs: { read: file => {
      if (!states.length) {
        receipt.reject(new Error('No live poll before exhausting the state records'))
        return emit('session.end')
      }
      reads.push(file)
      return JSON.stringify(states.shift())
    } },
    http: { fetch: async (path, options) => {
      attempts.push(path)
      if (path === url + '/poll') {
        expect(JSON.parse(options.body)).toEqual({ sessionId: id })
        await request.promise
        return { ok: true, text: JSON.stringify({ id: 'batch', text }) }
      }
      expect(path).toBe(url + '/settle')
      if (dropReceipt) {
        dropReceipt = false
        throw new Error('connection reset')
      }
      await emit('session.end')
      receipt.resolve(JSON.parse(options.body))
      return { ok: true }
    } },
  }
  await register((name, hook) => { hooks[name] = hook })
  await emit('session.start')
  for (const [name, event] of turns) await emit(name, event)
  if (end) await emit('session.end')
  request.resolve()
  expect(await receipt.promise).toEqual({ sessionId: id, id: 'batch', accepted: !reject && !end })
  expect(reads.map(normalize)).toEqual(Array(stale.length + 1).fill(sessionStateFile(id)))
  expect(attempts[0]).toBe(url + '/poll')
  return messages
}

it('retries a dropped receipt without resubmitting the prompt', async () => {
  expect(await drive([], { dropReceipt: true })).toEqual([{ text: framed }])
})

it('waits for live loopback state for this session at the shared discovery path', async () => {
  const stale = [
    { sessionId: id, url, live: false },
    { sessionId: 'another-session', url, live: true },
    { sessionId: id, url: 'http://example.com:1234', live: true },
  ]
  expect(await drive([], { stale })).toEqual([{ text: framed }])
})

it('starts a prompt after the main turn, even while a subagent runs', async () => {
  const messages = await drive([['turn.start'], ['turn.start', { agentId: 'child' }], ['turn.complete']])
  expect(messages).toEqual([{ text: framed }])
})

it('steers a busy main turn instead of opening another prompt', async () => {
  const messages = await drive([['turn.start'], ['turn.complete', { agentId: 'child' }]])
  expect(messages).toEqual([{ message: { type: 'user', content: [{ type: 'text', text: framed }] } }])
})

it('returns the batch on a host refusal or when the session ends during a poll', async () => {
  expect(await drive([], { reject: true })).toEqual([])
  expect(await drive([], { end: true })).toEqual([])
})
