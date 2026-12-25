// Offline drive of the Antigravity feed-poller sidecar: a fake `agy` on PATH
// (recording agentapi invocations), a fake control server serving /drain, and
// a fake state/registry tree under a temp XDG_CACHE_HOME. Proves the loop
// end to end — registry scan, liveness check, drain, push — without a live
// Language Server, which the CLI cannot provide (sidecars get their CSRF
// token and sidecar identity only from the harness).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import http from 'node:http'

const SIDECAR = new URL('../sidecars/feed-poller/sidecar.mjs', import.meta.url)

function startFakeServer(events) {
  let drained = false
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/drain') {
      if (!drained) {
        drained = true
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ events }))
      } else {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ events: [] }))
      }
      return
    }
    res.writeHead(404)
    res.end()
  })
  server.keepAliveTimeout = 1
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }))
  })
}

/** Close the fake server, dropping any keep-alive sockets so the test exits. */
function stopFakeServer(server) {
  server.closeAllConnections()
  return new Promise((resolve) => server.close(resolve))
}

function stopChild(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve()
      return
    }
    child.once('exit', () => resolve())
    child.kill('SIGKILL')
  })
}

async function makeFakeAgy(dir) {
  const log = path.join(dir, 'agy-calls.log')
  const bin = path.join(dir, 'agy')
  await fs.writeFile(
    bin,
    `#!/bin/sh
echo "$@" >> ${JSON.stringify(log)}
exit 0
`,
    { mode: 0o755 },
  )
  return { bin, log }
}

async function readCalls(log) {
  try {
    return (await fs.readFile(log, 'utf8')).split('\n').filter((l) => l.trim() !== '')
  } catch {
    return []
  }
}

test('sidecar drains queued events and pushes them into the live conversation', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'feeds-sidecar-'))
  const cache = path.join(dir, 'cache')
  const convId = 'conv-test-1'

  const stateDir = path.join(cache, 'agent-feeds')
  await fs.mkdir(path.join(stateDir, 'conversations'), { recursive: true })
  const { server, url } = await startFakeServer([
    { feed: 'agy-tick', text: 'tick one', from: 'ticker', receivedAt: new Date().toISOString() },
    { feed: 'agy-tick', text: 'tick two', from: 'ticker', receivedAt: new Date().toISOString() },
  ])
  let sidecar
  try {
    await fs.writeFile(
      path.join(stateDir, `agent-feeds-${convId}.json`),
      JSON.stringify({ url, pid: process.pid, startedAt: new Date().toISOString(), sessionId: convId }),
    )
    await fs.writeFile(
      path.join(stateDir, 'conversations', `${convId}.json`),
      JSON.stringify({ conversationId: convId, registeredAt: new Date().toISOString(), lastSeenAt: new Date().toISOString() }),
    )

    const { log } = await makeFakeAgy(dir)
    sidecar = spawn('node', [SIDECAR.pathname], {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        ANTIGRAVITY_AGENTAPI_EXE: '',
        AGENT_FEEDS_AGY_BIN: '',
        XDG_CACHE_HOME: cache,
        AGENT_FEEDS_SIDECAR_POLL_MS: '200',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    sidecar.stderr.on('data', (c) => (stderr += c))

    // Wait until the fake agy records the push, then assert against the raw
    // log: the pushed body is multi-line, so line-splitting would truncate it.
    const deadline = Date.now() + 15_000
    let raw = ''
    while (Date.now() < deadline) {
      raw = await fs.readFile(log, 'utf8').catch(() => '')
      if (raw.includes('send-message')) break
      await new Promise((r) => setTimeout(r, 250))
    }

    const idx = raw.indexOf('send-message')
    assert.notEqual(idx, -1, `sidecar never pushed; stderr: ${stderr}`)
    const pushed = raw.slice(idx)
    assert.ok(pushed.includes(`--title Agent feeds`), `push lacks --title: ${pushed}`)
    assert.ok(pushed.includes(convId), `push targets the wrong conversation: ${pushed}`)
    assert.ok(pushed.includes('<feed name="agy-tick" from="ticker">tick one</feed>'), `push missing rendered event 1: ${pushed}`)
    assert.ok(pushed.includes('tick two'), `push missing event 2: ${pushed}`)
  } finally {
    if (sidecar) await stopChild(sidecar)
    await stopFakeServer(server)
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('sidecar leaves events queued when no live conversation is registered', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'feeds-sidecar-'))
  const cache = path.join(dir, 'cache')
  const stateDir = path.join(cache, 'agent-feeds')
  await fs.mkdir(stateDir, { recursive: true })
  const { server, url } = await startFakeServer([
    { feed: 'x', text: 'y', receivedAt: new Date().toISOString() },
  ])
  let sidecar
  try {
    await fs.writeFile(
      path.join(stateDir, 'agent-feeds.json'),
      JSON.stringify({ url, pid: process.pid, startedAt: new Date().toISOString() }),
    )
    // No conversations/ entries at all.

    const { log } = await makeFakeAgy(dir)
    sidecar = spawn('node', [SIDECAR.pathname], {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        ANTIGRAVITY_AGENTAPI_EXE: '',
        AGENT_FEEDS_AGY_BIN: '',
        XDG_CACHE_HOME: cache,
        AGENT_FEEDS_SIDECAR_POLL_MS: '200',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    sidecar.stderr.on('data', (c) => (stderr += c))

    // Give it a few poll cycles, then assert nothing was pushed.
    await new Promise((r) => setTimeout(r, 2_500))

    const calls = await readCalls(log)
    assert.equal(calls.find((c) => c.includes('send-message')), undefined, `unexpected push: ${calls.join(' | ')}`)
    assert.equal(stderr, '', `sidecar logged errors: ${stderr}`)
  } finally {
    if (sidecar) await stopChild(sidecar)
    await stopFakeServer(server)
    await fs.rm(dir, { recursive: true, force: true })
  }
})
