// Antigravity feed-poller sidecar.
//
// Antigravity sessions cannot be woken by the MCP server, so this poller
// drains the agent-feeds control server and pushes rendered events into live
// conversations via `agy agentapi send-message`. It runs either as an
// Antigravity App sidecar (scanning all recently registered conversations) or
// via `hooks/antigravity/watch.mjs` with `--exit-when-gone --seed <id>` on
// Antigravity CLI.
//
// Each adopted conversation holds a per-conversation PID lock so hook-based
// draining steps aside while push delivery runs. Duplicate pollers skip
// locked conversations. If a push fails after draining, events are spooled
// back for `feeds_check`.

import { spoolEvents } from '../../hooks/feed-format.mjs'
import {
  acquirePollerLock,
  checkConversationAlive,
  conversationGone,
  deliverMessage,
  drainBoundServer,
  formatFeedBatch,
  isPollerActive,
  isValidConversationId,
  readPollerPid,
  recentConversations,
  releasePollerLock,
} from '../../hooks/antigravity/common.mjs'

const POLL_INTERVAL_MS = positiveMs(process.env.AGENT_FEEDS_SIDECAR_POLL_MS, 3_000)
const GONE_RECHECK_MS = positiveMs(process.env.AGENT_FEEDS_SIDECAR_GONE_RECHECK_MS, 60_000)

function positiveMs(raw, fallback) {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function parseArgs(argv) {
  let exitWhenGone = false
  let seed = ''
  let seedProvided = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--exit-when-gone') {
      exitWhenGone = true
    } else if (arg === '--seed') {
      seedProvided = true
      seed = i + 1 < argv.length ? argv[i + 1] : ''
      i += 1
    } else if (arg.startsWith('--seed=')) {
      seedProvided = true
      seed = arg.slice('--seed='.length)
    }
  }
  if (seedProvided && !isValidConversationId(seed)) {
    process.stderr.write(`agent-feeds sidecar: invalid --seed conversation id "${seed}".\n`)
    process.exit(1)
  }
  if (
    !seedProvided &&
    exitWhenGone &&
    typeof process.env.ANTIGRAVITY_CONVERSATION_ID === 'string' &&
    process.env.ANTIGRAVITY_CONVERSATION_ID !== ''
  ) {
    if (!isValidConversationId(process.env.ANTIGRAVITY_CONVERSATION_ID)) {
      process.stderr.write(
        `agent-feeds sidecar: invalid ANTIGRAVITY_CONVERSATION_ID "${process.env.ANTIGRAVITY_CONVERSATION_ID}".\n`,
      )
      process.exit(1)
    }
    seed = process.env.ANTIGRAVITY_CONVERSATION_ID
  }
  return { exitWhenGone, seed }
}

const CLI_OPTS = parseArgs(process.argv.slice(2))

const heldLocks = new Map() // conversationId -> lockFile
const goneCache = new Map() // conversationId -> { lastSeenAt, until }
const shutdownController = new AbortController()
let stopping = false

function markGone(conversationId, lastSeenAt) {
  goneCache.set(conversationId, { lastSeenAt, until: Date.now() + GONE_RECHECK_MS })
}

function isGoneCached(conversationId, lastSeenAt) {
  const entry = goneCache.get(conversationId)
  if (!entry) return false
  if (entry.lastSeenAt !== lastSeenAt || Date.now() >= entry.until) {
    goneCache.delete(conversationId)
    return false
  }
  return true
}

function dropConversation(conversationId) {
  const lockFile = heldLocks.get(conversationId)
  if (lockFile !== undefined) {
    releasePollerLock(lockFile)
    heldLocks.delete(conversationId)
  }
}

function releaseAllLocks() {
  for (const lockFile of heldLocks.values()) {
    releasePollerLock(lockFile)
  }
  heldLocks.clear()
}

function shutdown(force = false) {
  if (stopping) return
  stopping = true
  shutdownController.abort()
  releaseAllLocks()
  if (force) {
    const forceExit = setTimeout(() => {
      releaseAllLocks()
      process.exit(0)
    }, 2_000)
    forceExit.unref()
  }
}

process.on('SIGTERM', () => shutdown(true))
process.on('SIGINT', () => shutdown(true))
process.on('exit', releaseAllLocks)

function pause(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function candidates() {
  if (CLI_OPTS.seed !== '') {
    return [{ conversationId: CLI_OPTS.seed, lastSeenAt: '' }]
  }
  return recentConversations()
}

async function deliverWithRetry(conversationId, body) {
  let last = { ok: false, reason: 'delivery failed' }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (stopping) return last
    last = await deliverMessage(conversationId, body, { signal: shutdownController.signal })
    if (last.ok || conversationGone(last.reason) || stopping) return last
    if (attempt < 2) await pause(500 * (attempt + 1), shutdownController.signal)
  }
  return last
}

async function pollOnce() {
  const records = await candidates()
  const seenIds = new Set(records.map((r) => r.conversationId))

  // Release locks for conversations that aged out of the candidate set.
  for (const conversationId of [...heldLocks.keys()]) {
    if (!seenIds.has(conversationId)) dropConversation(conversationId)
  }

  for (const record of records) {
    if (stopping) break
    const { conversationId, lastSeenAt } = record
    let alreadyHeld = heldLocks.has(conversationId)

    // Re-verify lock ownership before trusting an existing entry.
    if (alreadyHeld && readPollerPid(conversationId) !== process.pid) {
      heldLocks.delete(conversationId)
      alreadyHeld = false
    }

    if (!alreadyHeld && isGoneCached(conversationId, lastSeenAt)) continue

    const check = await checkConversationAlive(conversationId, {
      signal: shutdownController.signal,
    })
    if (stopping) break
    if (check.status === 'gone') {
      dropConversation(conversationId)
      markGone(conversationId, lastSeenAt)
      continue
    }
    if (check.status !== 'alive') continue

    goneCache.delete(conversationId)

    if (!alreadyHeld) {
      const lockFile = await acquirePollerLock(conversationId)
      if (stopping) {
        if (lockFile !== null) releasePollerLock(lockFile)
        break
      }
      if (lockFile === null) continue
      heldLocks.set(conversationId, lockFile)
    }

    const matched = await drainBoundServer(conversationId)
    if (matched === null || matched.events.length === 0) continue

    const pushed = await deliverWithRetry(conversationId, formatFeedBatch(matched.events))
    if (!pushed.ok) {
      if (matched.pid) {
        await spoolEvents(matched.pid, matched.events).catch(() => {})
      }
      if (conversationGone(pushed.reason)) {
        dropConversation(conversationId)
        markGone(conversationId, lastSeenAt)
      }
    }
  }
}

async function shouldExitWhenGone() {
  if (CLI_OPTS.seed !== '') {
    if (goneCache.has(CLI_OPTS.seed)) return true
    if (isPollerActive(CLI_OPTS.seed)) return true
    const check = await checkConversationAlive(CLI_OPTS.seed, {
      signal: shutdownController.signal,
    })
    return check.status === 'gone'
  }
  // Without --seed, pollOnce already tried every live candidate.
  return true
}

for (;;) {
  if (stopping) break
  try {
    await pollOnce()
    if (CLI_OPTS.exitWhenGone && heldLocks.size === 0 && (await shouldExitWhenGone())) {
      shutdown()
      break
    }
  } catch {
    // Never die on a bad loop iteration; Antigravity restarts us on failure,
    // but a tight crash loop is worse than a quiet skip.
  }
  await pause(POLL_INTERVAL_MS, shutdownController.signal)
}
