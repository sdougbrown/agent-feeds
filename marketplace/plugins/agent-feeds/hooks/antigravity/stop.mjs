// Agent Feeds Antigravity Stop hook.
//
// Drains queued feed events at the end of a normal turn when no poller lock
// is held. Continues the turn with the rendered batch. Non-normal
// terminations (USER_CANCELED, ERROR, MAX_INVOCATIONS, etc.) mark the session
// idle without draining.

import {
  drainOwnServer,
  formatFeedBatch,
  heartbeat,
  heartbeatUrl,
  parentChain,
  readHookStdin,
} from '../feed-format.mjs'
import {
  emitHook,
  isPollerActive,
  isValidConversationId,
} from './common.mjs'

const input = readHookStdin()
const conversationId =
  typeof input.conversationId === 'string' ? input.conversationId : ''
if (!isValidConversationId(conversationId)) await emitHook({})

const reason =
  typeof input.terminationReason === 'string' ? input.terminationReason : ''
const chain = await parentChain()

if (isPollerActive(conversationId) || (reason !== '' && reason !== 'NO_TOOL_CALL')) {
  await heartbeat(conversationId, false, chain)
  await emitHook({})
}

const matched = await drainOwnServer(conversationId, chain).catch(() => null)
const events = matched?.events ?? []
// Avoid re-probing stale candidates after draining events within the 15s hook budget.
if (matched?.url) {
  await heartbeatUrl(matched.url, conversationId, events.length > 0, chain, 2_000)
} else {
  await heartbeat(conversationId, false, chain)
}

if (events.length === 0) await emitHook({})

await emitHook({
  decision: 'continue',
  reason: formatFeedBatch(events),
})
