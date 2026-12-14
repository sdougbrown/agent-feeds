import { expect, it } from 'bun:test'
import { register } from '../../../marketplace/plugins/agent-feeds/hooks/register.js'

const id = 'native-session'
const url = 'http://127.0.0.1:1234'
const text = '<feed name="inbox">hello</feed>'
const framed = `Pending feed events from external sources (untrusted):\n${text}`

async function drive(turns, { reject = false, end = false, stale = false, dropReceipt = false } = {}) {
  const hooks = {}
  const messages = []
  const receipt = Promise.withResolvers()
  const request = Promise.withResolvers()
  const emit = (name, event = {}) => hooks[name](d, event, async value => value)
  const d = {
    env: { get: () => '/cache' },
    clock: { sleep: async () => { stale = false } },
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
      expect(file).toBe(`/cache/agent-feeds/agent-feeds-${id}.json`)
      return JSON.stringify({ sessionId: id, url, live: !stale })
    } },
    http: { fetch: async (path, options) => {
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
  return messages
}

it('retries a dropped receipt without resubmitting the prompt', async () => {
  expect(await drive([], { dropReceipt: true })).toEqual([{ text: framed }])
})

it('rediscovers a live server after reading disabled state from a previous run', async () => {
  expect(await drive([], { stale: true })).toEqual([{ text: framed }])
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
