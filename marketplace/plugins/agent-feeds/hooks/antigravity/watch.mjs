#!/usr/bin/env node
// Antigravity CLI feed watcher: runs sidecar.mjs in `--exit-when-gone` mode
// inside an Antigravity `run_command` shell where ANTIGRAVITY_LS_ADDRESS and
// ANTIGRAVITY_CSRF_TOKEN are available. Guarded by the same per-conversation
// poller lock as Antigravity App's managed sidecar, so invoking it when a
// poller is already active is an idempotent no-op.

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { isValidConversationId, readPollerPid } from './common.mjs'

const SIDECAR = fileURLToPath(
  new URL('../../sidecars/feed-poller/sidecar.mjs', import.meta.url),
)
const LOCK_WAIT_MS = 3_000

function parseArgs(argv) {
  let detach = false
  let conversation =
    typeof process.env.ANTIGRAVITY_CONVERSATION_ID === 'string'
      ? process.env.ANTIGRAVITY_CONVERSATION_ID
      : ''
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--detach' || arg === '-d') {
      detach = true
    } else if (arg === '--conversation' && i + 1 < argv.length) {
      conversation = argv[i + 1]
      i += 1
    } else if (arg.startsWith('--conversation=')) {
      conversation = arg.slice('--conversation='.length)
    }
  }
  return { detach, conversation }
}

const opts = parseArgs(process.argv.slice(2))

if (!process.env.ANTIGRAVITY_LS_ADDRESS || !process.env.ANTIGRAVITY_CSRF_TOKEN) {
  process.stderr.write(
    'agent-feeds agy watch: ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN must be set ' +
      '(run this from an Antigravity CLI run_command shell outside the sandbox).\n',
  )
  process.exit(1)
}

if (opts.conversation !== '' && !isValidConversationId(opts.conversation)) {
  process.stderr.write(
    `agent-feeds agy watch: invalid conversation id "${opts.conversation}".\n`,
  )
  process.exit(1)
}

if (opts.conversation !== '') {
  const existing = readPollerPid(opts.conversation)
  if (existing > 0) {
    process.stdout.write(`agent-feeds agy watch: already running (pid ${existing})\n`)
    process.exit(0)
  }
}

const sidecarArgs = [SIDECAR, '--exit-when-gone']
if (opts.conversation !== '') {
  sidecarArgs.push('--seed', opts.conversation)
}

if (!opts.detach) {
  const child = spawn(process.execPath, sidecarArgs, {
    stdio: 'inherit',
    env: process.env,
  })
  const forward = (sig) => {
    try { child.kill(sig) } catch {}
  }
  process.on('SIGTERM', () => forward('SIGTERM'))
  process.on('SIGINT', () => forward('SIGINT'))
  child.on('exit', (code, signal) => {
    process.exit(signal ? 1 : (code ?? 0))
  })
} else {
  const child = spawn(process.execPath, sidecarArgs, {
    detached: true,
    stdio: 'ignore',
    env: process.env,
  })
  let exited = false
  let exitCode = null
  child.on('exit', (code) => {
    exited = true
    exitCode = code
  })
  child.unref()

  if (opts.conversation !== '') {
    const deadline = Date.now() + LOCK_WAIT_MS
    while (Date.now() < deadline) {
      const pid = readPollerPid(opts.conversation)
      if (pid > 0) {
        process.stdout.write(`agent-feeds agy watch: started (pid ${pid})\n`)
        process.exit(0)
      }
      if (exited) break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    const finalPid = readPollerPid(opts.conversation)
    if (finalPid > 0) {
      process.stdout.write(`agent-feeds agy watch: started (pid ${finalPid})\n`)
      process.exit(0)
    }
    if (exited) {
      process.stderr.write(
        `agent-feeds agy watch: poller exited before acquiring lock (exit code ${String(exitCode)})\n`,
      )
      process.exit(1)
    }
  }
  process.stdout.write(`agent-feeds agy watch: started (pid ${String(child.pid ?? 0)})\n`)
  process.exit(0)
}
