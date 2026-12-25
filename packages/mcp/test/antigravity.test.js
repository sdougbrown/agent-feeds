import { expect, it } from 'bun:test'
import { execFile, spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { readSpool } from '../../core/src/client.ts'
import { startControlServer } from '../../core/src/control.ts'
import { FeedRunner } from '../../core/src/runner.ts'
import {
  acquirePollerLock,
  parseAgentapiOutcome,
  processAlive,
  readPollerPid,
  recentConversations,
  releasePollerLock,
} from '../../../marketplace/plugins/agent-feeds/hooks/antigravity/common.mjs'

const execFileAsync = promisify(execFile)

const SESSION_START_HOOK = new URL(
  '../../../marketplace/plugins/agent-feeds/hooks/antigravity/session-start.mjs',
  import.meta.url,
).pathname
const STOP_HOOK = new URL(
  '../../../marketplace/plugins/agent-feeds/hooks/antigravity/stop.mjs',
  import.meta.url,
).pathname
const WATCH_SCRIPT = new URL(
  '../../../marketplace/plugins/agent-feeds/hooks/antigravity/watch.mjs',
  import.meta.url,
).pathname
const SIDECAR_SCRIPT = new URL(
  '../../../marketplace/plugins/agent-feeds/sidecars/feed-poller/sidecar.mjs',
  import.meta.url,
).pathname

function runHook(script, stdinPayload, env) {
  const raw = typeof stdinPayload === 'string' ? stdinPayload : JSON.stringify(stdinPayload)
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [script],
      { env: { ...process.env, ...env }, timeout: 10_000 },
      (error, stdout, stderr) => {
        if (error) {
          reject(Object.assign(error, { stdout, stderr }))
          return
        }
        resolve({ stdout, stderr, json: stdout.trim() ? JSON.parse(stdout) : {} })
      },
    )
    child.stdin.end(raw)
  })
}

async function getDeadPid() {
  const child = spawn(process.execPath, ['-e', ''])
  const pid = child.pid
  await new Promise((resolve) => child.once('exit', resolve))
  return pid
}

async function waitFor(predicate, timeoutMs = 10_000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return null
}

it('SessionStart and PreInvocation register, bind, drain events, and defer when a poller lock is held', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'agy-hooks-'))
  const cache = path.join(dir, 'cache')
  const convId = 'agy-conv-1'
  const prevXdg = process.env.XDG_CACHE_HOME
  process.env.XDG_CACHE_HOME = cache

  const runner = new FeedRunner([{ name: 'inbox', maxPending: 8, onIdle: 'wake' }])
  const control = await startControlServer(runner)
  try {
    runner.requeue([{ feed: 'inbox', text: 'hello on start', from: 'alice', receivedAt: '' }])

    // SessionStart injects watch guidance (with --conversation) and queued events.
    const startRes = await runHook(
      SESSION_START_HOOK,
      { conversationId: convId, hookEventName: 'SessionStart' },
      { XDG_CACHE_HOME: cache },
    )
    expect(startRes.json.injectSteps).toHaveLength(2)
    expect(startRes.json.injectSteps[0].systemMessage.systemMessage).toContain(
      `watch.mjs --detach --conversation ${convId}`,
    )
    expect(startRes.json.injectSteps[1].systemMessage.systemMessage).toContain(
      '<feed name="inbox" from="alice">hello on start</feed>',
    )
    expect(runner.drain()).toEqual([])
    expect(control.getSession()?.sessionId).toBe(convId)
    expect(control.getSession()?.busy).toBe(false)

    // Registry file was written for sidecar discovery.
    const reg = JSON.parse(
      await readFile(path.join(cache, 'agent-feeds', 'conversations', `${convId}.json`), 'utf8'),
    )
    expect(reg.conversationId).toBe(convId)

    // PreInvocation drains new events without repeating SessionStart guidance.
    runner.requeue([{ feed: 'inbox', text: 'mid-turn ping', from: 'bob', receivedAt: '' }])
    const preRes = await runHook(
      SESSION_START_HOOK,
      { conversationId: convId, hookEventName: 'PreInvocation', invocationNum: 1 },
      { XDG_CACHE_HOME: cache },
    )
    expect(preRes.json.injectSteps).toHaveLength(1)
    expect(preRes.json.injectSteps[0].systemMessage.systemMessage).toContain(
      '<feed name="inbox" from="bob">mid-turn ping</feed>',
    )
    expect(control.getSession()?.busy).toBe(true)

    // Quiet PreInvocation returns {}.
    const quietRes = await runHook(
      SESSION_START_HOOK,
      { conversationId: convId, hookEventName: 'PreInvocation', invocationNum: 2 },
      { XDG_CACHE_HOME: cache },
    )
    expect(quietRes.json).toEqual({})

    // While a live poller holds the lock, PreInvocation leaves events queued.
    const lockFile = await acquirePollerLock(convId)
    expect(lockFile).not.toBeNull()
    try {
      runner.requeue([{ feed: 'inbox', text: 'for poller only', from: 'carol', receivedAt: '' }])
      const lockedRes = await runHook(
        SESSION_START_HOOK,
        { conversationId: convId, hookEventName: 'PreInvocation', invocationNum: 3 },
        { XDG_CACHE_HOME: cache },
      )
      expect(lockedRes.json).toEqual({})
      expect(runner.drain().map((e) => e.text)).toEqual(['for poller only'])
    } finally {
      releasePollerLock(lockFile)
    }

    // A stale PID lock (real dead PID) does not suppress hook draining.
    const deadPid = await getDeadPid()
    const pollersDir = path.join(cache, 'agent-feeds', 'pollers')
    await mkdir(pollersDir, { recursive: true })
    await writeFile(path.join(pollersDir, `${convId}.lock`), String(deadPid))
    runner.requeue([{ feed: 'inbox', text: 'after stale lock', from: 'dave', receivedAt: '' }])
    const staleRes = await runHook(
      SESSION_START_HOOK,
      { conversationId: convId, hookEventName: 'PreInvocation', invocationNum: 4 },
      { XDG_CACHE_HOME: cache },
    )
    expect(staleRes.json.injectSteps).toHaveLength(1)
    expect(staleRes.json.injectSteps[0].systemMessage.systemMessage).toContain('after stale lock')
  } finally {
    await control.close()
    if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = prevXdg
    await rm(dir, { recursive: true, force: true })
  }
})

it('Stop hook continues on normal turn completion with events, and stays quiet on cancel or active poller', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'agy-stop-'))
  const cache = path.join(dir, 'cache')
  const convId = 'agy-conv-stop'
  const prevXdg = process.env.XDG_CACHE_HOME
  process.env.XDG_CACHE_HOME = cache

  const runner = new FeedRunner([{ name: 'inbox', maxPending: 8, onIdle: 'wake' }])
  const control = await startControlServer(runner)
  try {
    // Bind session first via SessionStart.
    await runHook(
      SESSION_START_HOOK,
      { conversationId: convId, hookEventName: 'SessionStart' },
      { XDG_CACHE_HOME: cache },
    )

    // Normal completion with queued events returns decision: continue.
    runner.requeue([{ feed: 'inbox', text: 'late arrival', from: 'eve', receivedAt: '' }])
    const contRes = await runHook(
      STOP_HOOK,
      { conversationId: convId, terminationReason: 'NO_TOOL_CALL' },
      { XDG_CACHE_HOME: cache },
    )
    expect(contRes.json.decision).toBe('continue')
    expect(contRes.json.reason).toContain('<feed name="inbox" from="eve">late arrival</feed>')
    expect(control.getSession()?.busy).toBe(true)

    // Normal completion with empty queue returns {} and marks idle.
    const idleRes = await runHook(
      STOP_HOOK,
      { conversationId: convId, terminationReason: 'NO_TOOL_CALL' },
      { XDG_CACHE_HOME: cache },
    )
    expect(idleRes.json).toEqual({})
    expect(control.getSession()?.busy).toBe(false)

    // Non-normal termination does not drain events or continue.
    runner.requeue([{ feed: 'inbox', text: 'keep on cancel', from: 'frank', receivedAt: '' }])
    const cancelRes = await runHook(
      STOP_HOOK,
      { conversationId: convId, terminationReason: 'USER_CANCELED' },
      { XDG_CACHE_HOME: cache },
    )
    expect(cancelRes.json).toEqual({})
    expect(control.getSession()?.busy).toBe(false)
    expect(runner.drain().map((e) => e.text)).toEqual(['keep on cancel'])

    // Active poller lock suppresses Stop draining.
    const lockFile = await acquirePollerLock(convId)
    expect(lockFile).not.toBeNull()
    try {
      runner.requeue([{ feed: 'inbox', text: 'owned by poller', from: 'grace', receivedAt: '' }])
      const lockedStop = await runHook(
        STOP_HOOK,
        { conversationId: convId, terminationReason: 'NO_TOOL_CALL' },
        { XDG_CACHE_HOME: cache },
      )
      expect(lockedStop.json).toEqual({})
      expect(runner.drain().map((e) => e.text)).toEqual(['owned by poller'])
    } finally {
      releasePollerLock(lockFile)
    }
  } finally {
    await control.close()
    if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = prevXdg
    await rm(dir, { recursive: true, force: true })
  }
})

it('hooks fail open on malformed stdin, invalid conversationId, and unreachable control server', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'agy-failopen-'))
  const cache = path.join(dir, 'cache')
  try {
    const statePath = path.join(cache, 'agent-feeds')
    await mkdir(statePath, { recursive: true })
    await writeFile(
      path.join(statePath, 'agent-feeds-conv-dead.json'),
      JSON.stringify({ url: 'http://127.0.0.1:1', pid: 1, startedAt: new Date().toISOString() }),
    )

    for (const script of [SESSION_START_HOOK, STOP_HOOK]) {
      const badJson = await runHook(script, '{not-json', { XDG_CACHE_HOME: cache })
      expect(badJson.json).toEqual({})

      const badId = await runHook(script, { conversationId: '../escape' }, { XDG_CACHE_HOME: cache })
      expect(badId.json).toEqual({})
    }

    const deadPre = await runHook(
      SESSION_START_HOOK,
      { conversationId: 'conv-dead', hookEventName: 'PreInvocation' },
      { XDG_CACHE_HOME: cache },
    )
    expect(deadPre.json).toEqual({})

    const deadStop = await runHook(
      STOP_HOOK,
      { conversationId: 'conv-dead', terminationReason: 'NO_TOOL_CALL' },
      { XDG_CACHE_HOME: cache },
    )
    expect(deadStop.json).toEqual({})
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('watch.mjs --detach starts one poller, pushes events, spools on failure, and exits when the conversation is gone', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'agy-watch-'))
  const cache = path.join(dir, 'cache')
  const convId = 'agy-conv-watch'
  const prevXdg = process.env.XDG_CACHE_HOME
  process.env.XDG_CACHE_HOME = cache

  // Refuses launch without Antigravity LS env.
  let missingErr = null
  try {
    await execFileAsync(process.execPath, [WATCH_SCRIPT, '--detach'], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, XDG_CACHE_HOME: cache },
    })
  } catch (err) {
    missingErr = err
  }
  expect(missingErr).not.toBeNull()
  expect(missingErr.stderr).toContain('ANTIGRAVITY_LS_ADDRESS')

  const runner = new FeedRunner([{ name: 'inbox', maxPending: 8, onIdle: 'wake' }])
  const control = await startControlServer(runner)
  const modeFile = path.join(dir, 'agy-mode.txt')
  const logFile = path.join(dir, 'agy-calls.log')
  const fakeAgy = path.join(dir, 'fake-agy')
  await writeFile(modeFile, 'ok')
  await writeFile(
    fakeAgy,
    `#!/usr/bin/env node
const fs = require('node:fs');
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
if (args[1] === 'get-conversation-metadata') {
  if (mode === 'gone') {
    process.stdout.write(JSON.stringify({ response: {}, error: 'conversation not found' }));
  } else {
    process.stdout.write(JSON.stringify({ response: { id: args[2] } }));
  }
  process.exit(0);
}
if (args[1] === 'send-message') {
  if (mode === 'fail-send') {
    process.stdout.write(JSON.stringify({ response: {}, error: 'transient rpc failure' }));
  } else if (mode === 'gone-on-send') {
    process.stdout.write(JSON.stringify({ response: {}, error: { code: 5, message: 'conversation not found' } }));
  } else {
    process.stdout.write(JSON.stringify({ response: {} }));
  }
  process.exit(0);
}
process.exit(0);
`,
    { mode: 0o755 },
  )

  let pollerPid = 0
  try {
    // Bind the control server via SessionStart so agent-feeds-<convId>.json exists.
    await runHook(
      SESSION_START_HOOK,
      { conversationId: convId, hookEventName: 'SessionStart' },
      { XDG_CACHE_HOME: cache },
    )

    // Seed an event and start watch.mjs --detach.
    runner.requeue([{ feed: 'inbox', text: 'wake cli now', from: 'watcher', receivedAt: '' }])
    const watchEnv = {
      ...process.env,
      XDG_CACHE_HOME: cache,
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999',
      ANTIGRAVITY_CSRF_TOKEN: 'test-token',
      ANTIGRAVITY_CONVERSATION_ID: convId,
      AGENT_FEEDS_AGY_BIN: fakeAgy,
      AGENT_FEEDS_SIDECAR_POLL_MS: '100',
    }
    const first = await execFileAsync(process.execPath, [WATCH_SCRIPT, '--detach'], {
      env: watchEnv,
      timeout: 10_000,
    })
    expect(first.stdout).toContain('started (pid ')
    pollerPid = readPollerPid(convId)
    expect(pollerPid).toBeGreaterThan(0)

    // Second invocation is an idempotent no-op.
    const second = await execFileAsync(process.execPath, [WATCH_SCRIPT, '--detach'], {
      env: watchEnv,
      timeout: 10_000,
    })
    expect(second.stdout).toContain(`already running (pid ${pollerPid})`)

    // Wait for the pushed event.
    const sent = await waitFor(async () => {
      const raw = await readFile(logFile, 'utf8').catch(() => '')
      return raw.includes('wake cli now') ? raw : null
    })
    expect(sent).not.toBeNull()
    expect(sent).toContain('<feed name=\\"inbox\\" from=\\"watcher\\">wake cli now</feed>')
    expect(runner.drain()).toEqual([])

    // When send-message returns a JSON error envelope, events spool back for feeds_check.
    await writeFile(modeFile, 'fail-send')
    runner.requeue([{ feed: 'inbox', text: 'must survive failed push', from: 'spooler', receivedAt: '' }])
    const spooled = await waitFor(async () => {
      const events = await readSpool(control.pid)
      return events.length > 0 ? events : null
    }, 10_000)
    expect(spooled).not.toBeNull()
    expect(spooled.map((e) => e.text)).toEqual(['must survive failed push'])

    // When send-message reports gone (object error envelope), the watcher spools, unlocks, and exits.
    await writeFile(modeFile, 'gone-on-send')
    runner.requeue([{ feed: 'inbox', text: 'spooled on gone', from: 'spooler', receivedAt: '' }])
    const spooledOnGone = await waitFor(async () => {
      const events = await readSpool(control.pid)
      return events.length > 0 ? events : null
    }, 10_000)
    expect(spooledOnGone?.map((e) => e.text)).toEqual(['spooled on gone'])

    const exited = await waitFor(() => readPollerPid(convId) === 0 && !processAlive(pollerPid), 10_000)
    expect(exited).toBe(true)
    await expect(
      readFile(path.join(cache, 'agent-feeds', 'pollers', `${convId}.lock`)),
    ).rejects.toThrow()
    pollerPid = 0
  } finally {
    if (pollerPid > 0) {
      try { process.kill(pollerPid, 'SIGTERM') } catch {}
    }
    await control.close()
    if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = prevXdg
    await rm(dir, { recursive: true, force: true })
  }
})

it('sidecar isolates multiple conversations and never hijacks an unclaimed foreign control server', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'agy-multi-'))
  const cache = path.join(dir, 'cache')
  const prevXdg = process.env.XDG_CACHE_HOME
  process.env.XDG_CACHE_HOME = cache

  const runnerA = new FeedRunner([{ name: 'a', maxPending: 8, onIdle: 'wake' }])
  const runnerB = new FeedRunner([{ name: 'b', maxPending: 8, onIdle: 'wake' }])
  const runnerUnclaimed = new FeedRunner([{ name: 'foreign', maxPending: 8, onIdle: 'wake' }])
  const controlA = await startControlServer(runnerA, { session: { id: 'conv-a', live: false } })
  const controlB = await startControlServer(runnerB, { session: { id: 'conv-b', live: false } })
  // Unclaimed global agent-feeds.json belonging to another freshly booted session.
  const controlForeign = await startControlServer(runnerUnclaimed)

  const logFile = path.join(dir, 'agy-calls.log')
  const fakeAgy = path.join(dir, 'fake-agy')
  await writeFile(
    fakeAgy,
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
process.stdout.write(JSON.stringify({ response: {} }));
`,
    { mode: 0o755 },
  )

  let sidecar
  try {
    const convDir = path.join(cache, 'agent-feeds', 'conversations')
    await mkdir(convDir, { recursive: true })
    const now = new Date().toISOString()
    await writeFile(path.join(convDir, 'conv-a.json'), JSON.stringify({ conversationId: 'conv-a', registeredAt: now, lastSeenAt: now }))
    await writeFile(path.join(convDir, 'conv-b.json'), JSON.stringify({ conversationId: 'conv-b', registeredAt: now, lastSeenAt: now }))

    runnerA.requeue([{ feed: 'a', text: 'event for A', receivedAt: '' }])
    runnerB.requeue([{ feed: 'b', text: 'event for B', receivedAt: '' }])
    runnerUnclaimed.requeue([{ feed: 'foreign', text: 'must not be hijacked', receivedAt: '' }])

    sidecar = spawn(process.execPath, [SIDECAR_SCRIPT], {
      env: {
        ...process.env,
        XDG_CACHE_HOME: cache,
        AGENT_FEEDS_AGY_BIN: fakeAgy,
        AGENT_FEEDS_SIDECAR_POLL_MS: '100',
      },
      stdio: 'ignore',
    })

    const pushed = await waitFor(async () => {
      const raw = await readFile(logFile, 'utf8').catch(() => '')
      return raw.includes('event for A') && raw.includes('event for B') ? raw : null
    }, 10_000)
    expect(pushed).not.toBeNull()
    // Give several extra quiet ticks to confirm no hijack occurs on empty polls.
    await new Promise((r) => setTimeout(r, 400))

    const lines = (await readFile(logFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((args) => args[1] === 'send-message')

    const toA = lines.filter((args) => args[4] === 'conv-a').map((args) => args[5]).join('\n')
    const toB = lines.filter((args) => args[4] === 'conv-b').map((args) => args[5]).join('\n')
    expect(toA).toContain('event for A')
    expect(toA).not.toContain('event for B')
    expect(toB).toContain('event for B')
    expect(toB).not.toContain('event for A')

    // Foreign unclaimed server stayed unbound and kept its event intact.
    expect(controlForeign.getSession()).toBeNull()
    expect(runnerUnclaimed.drain().map((e) => e.text)).toEqual(['must not be hijacked'])
  } finally {
    if (sidecar && sidecar.exitCode === null) {
      sidecar.kill('SIGTERM')
      await new Promise((resolve) => sidecar.once('exit', resolve))
    }
    await Promise.all([controlA.close(), controlB.close(), controlForeign.close()])
    if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = prevXdg
    await rm(dir, { recursive: true, force: true })
  }
})

it('acquirePollerLock enforces mutual exclusion and reclaims stale locks', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'agy-lock-'))
  const cache = path.join(dir, 'cache')
  const prevXdg = process.env.XDG_CACHE_HOME
  process.env.XDG_CACHE_HOME = cache
  try {
    const convId = 'conv-lock'
    const first = await acquirePollerLock(convId)
    expect(first).not.toBeNull()
    expect(readPollerPid(convId)).toBe(process.pid)
    // Live holder blocks a second acquisition.
    expect(await acquirePollerLock(convId)).toBeNull()
    releasePollerLock(first)
    expect(readPollerPid(convId)).toBe(0)

    // Dead PID lock is reclaimed cleanly.
    const deadPid = await getDeadPid()
    await writeFile(first, String(deadPid))
    const reclaimed = await acquirePollerLock(convId)
    expect(reclaimed).toBe(first)
    expect(readPollerPid(convId)).toBe(process.pid)
    releasePollerLock(reclaimed)
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = prevXdg
    await rm(dir, { recursive: true, force: true })
  }
})

it('recentConversations ignores corrupt dates, prunes expired entries, and finds fresh records past 64 files', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'agy-recent-'))
  const cache = path.join(dir, 'cache')
  const prevXdg = process.env.XDG_CACHE_HOME
  process.env.XDG_CACHE_HOME = cache
  try {
    const convDir = path.join(cache, 'agent-feeds', 'conversations')
    await mkdir(convDir, { recursive: true })
    const staleIso = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
    for (let i = 0; i < 70; i += 1) {
      await writeFile(
        path.join(convDir, `old-${String(i).padStart(3, '0')}.json`),
        JSON.stringify({ conversationId: `old-${i}`, lastSeenAt: staleIso }),
      )
    }
    await writeFile(
      path.join(convDir, 'bad-date.json'),
      JSON.stringify({ conversationId: 'bad-date', lastSeenAt: 'not-a-date' }),
    )
    const freshIso = new Date().toISOString()
    await writeFile(
      path.join(convDir, 'zzz-fresh.json'),
      JSON.stringify({ conversationId: 'zzz-fresh', lastSeenAt: freshIso }),
    )

    const found = await recentConversations()
    expect(found.map((r) => r.conversationId)).toEqual(['zzz-fresh'])
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = prevXdg
    await rm(dir, { recursive: true, force: true })
  }
})

it('parseAgentapiOutcome handles string and object error envelopes and stdout-only failures', () => {
  expect(parseAgentapiOutcome(null, '{"response":{},"error":"unknown conversation"}', '')).toEqual({
    ok: false,
    reason: 'unknown conversation',
  })
  expect(
    parseAgentapiOutcome(null, '{"response":{},"error":{"code":5,"message":"not found"}}', ''),
  ).toEqual({
    ok: false,
    reason: 'not found',
  })
  expect(parseAgentapiOutcome(null, '{"response":{"ok":true}}', '')).toEqual({
    ok: true,
    reason: '',
  })
  expect(parseAgentapiOutcome(new Error('exit 1'), 'conversation not found', '')).toEqual({
    ok: false,
    reason: 'conversation not found',
  })
  expect(parseAgentapiOutcome(new Error('boom'), '', 'stderr msg')).toEqual({
    ok: false,
    reason: 'stderr msg',
  })
})
