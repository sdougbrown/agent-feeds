// Agent Feeds Antigravity SessionStart / PreInvocation hook.
//
// Registers the conversation for sidecar discovery and heartbeats the MCP
// control server so it binds to this conversation with ancestry proof.
// When no App sidecar or CLI watcher holds the conversation's poller lock,
// drains queued events into injectSteps for turn-boundary delivery.

import { fileURLToPath } from 'node:url'

import {
  drainOwnServer,
  formatFeedBatch,
  heartbeat,
  parentChain,
  readHookStdin,
} from '../feed-format.mjs'
import {
  emitHook,
  isPollerActive,
  isValidConversationId,
  upsertConversation,
} from './common.mjs'

const WATCH_SCRIPT = fileURLToPath(new URL('./watch.mjs', import.meta.url))

const input = readHookStdin()
const conversationId =
  typeof input.conversationId === 'string' ? input.conversationId : ''
if (!isValidConversationId(conversationId)) await emitHook({})

const eventName =
  typeof input.hookEventName === 'string' && input.hookEventName !== ''
    ? input.hookEventName
    : 'SessionStart'
const isSessionStart = eventName === 'SessionStart'
const isPreInvocation = eventName === 'PreInvocation'

try {
  await upsertConversation(conversationId)
} catch {
  // Never block the session on registry trouble.
}

const chain = await parentChain()
await heartbeat(conversationId, isPreInvocation, chain)

const pollerActive = isPollerActive(conversationId)
const messages = []

if (isSessionStart && !pollerActive) {
  messages.push(
    `Agent feeds active: queued feed events drain automatically on turns. ` +
      `If no Antigravity App sidecar is running, run \`node ${WATCH_SCRIPT} --detach --conversation ${conversationId}\` ` +
      `once via run_command (outside the sandbox) for live async wakeups while idle.`,
  )
}

if (!pollerActive) {
  const matched = await drainOwnServer(conversationId, chain).catch(() => null)
  if (matched !== null && matched.events.length > 0) {
    messages.push(formatFeedBatch(matched.events))
  }
}

if (messages.length === 0) await emitHook({})

await emitHook({
  injectSteps: messages.map((text) => ({
    systemMessage: { systemMessage: text },
  })),
})
