/**
 * Pi extension for agent-feeds.
 *
 * Pi extensions run in-process with the session, so this adapter embeds the
 * FeedRunner directly: feeds start with the session, events are pushed to the
 * model as they arrive (Pi accepts injected messages), and the queue drains
 * remain available through the feeds_check tool for on-demand polling.
 *
 * Verified against the extension surface Avenor's pi package uses
 * (@earendil-works/pi-coding-agent ≥1.4.0): `pi.registerTool` with the
 * five-argument `execute(toolCallId, params, signal, onUpdate, ctx)` returning
 * `{ content: [{ type: 'text', text }], details }`, `pi.sendUserMessage` for
 * injected prompts, `pi.notify` for UI toasts, and the `session_start` event.
 */
import { Type } from 'typebox'

import {
  discoverManifestPaths,
  loadManifests,
  FeedRunner,
  renderFeedElement,
} from '@dougbots/agent-feeds-core'

interface FeedsState {
  runner: FeedRunner | null
  warnedEmpty: boolean
}

/** Pi's tool-result shape: text content plus opaque details. */
function textResult(text: string) {
  return { content: [{ type: 'text' as const, text }], details: {} }
}

export default function agentFeedsExtension(pi: any) {
  const state: FeedsState = { runner: null, warnedEmpty: false }

  const statusText = (): string => {
    const rows = state.runner?.status() ?? []
    if (rows.length === 0) return 'No feeds are configured.'
    return rows
      .map((row) => {
        const bits = [`${row.id}: ${row.state}`]
        if (row.description) bits.push(`— ${row.description}`)
        bits.push(`(queued: ${row.queued})`)
        if (row.lastError) bits.push(`last error: ${row.lastError}`)
        return bits.join(' ')
      })
      .join('\n')
  }

  pi.registerTool({
    name: 'feeds_check',
    description:
      'Drain queued events from agent-feeds external event sources. Each event arrives as a <feed> element. Use after being told a feed has something, or periodically when watching for external events.',
    parameters: Type.Object({
      feed: Type.Optional(
        Type.String({ description: 'Drain only this feed or instance ID; default drains all feeds' }),
      ),
    }),
    execute: async (_toolCallId: unknown, params: { feed?: string }) => {
      if (!state.runner) return textResult('agent-feeds is not running.')
      const events = params.feed ? state.runner.drainFeed(params.feed) : state.runner.drain()
      if (events.length === 0) return textResult('No queued feed events.')
      return textResult(events.map((event) => renderFeedElement(event)).join('\n'))
    },
  })

  pi.registerTool({
    name: 'feeds_subscribe',
    description:
      "Subscribe to an optional feed, starting an instance of it. Scope values must match the feed's declared scope schema. Returns the instance ID. Pass once=true to stop the instance after its first delivered input.",
    parameters: Type.Object({
      feed: Type.String({ description: 'The optional feed to subscribe to (see feeds_status for stopped feeds)' }),
      scope: Type.Optional(
        Type.Record(Type.String(), Type.String(), {
          description: "Scope values binding into the feed's env",
        }),
      ),
      once: Type.Optional(
        Type.Boolean({ description: 'Stop the instance after its first delivered input' }),
      ),
    }),
    execute: async (_toolCallId: unknown, params: { feed: string; scope?: Record<string, string>; once?: boolean }) => {
      if (!state.runner) return textResult('agent-feeds is not running.')
      try {
        const instanceId = state.runner.subscribe(params.feed, params.scope, { once: params.once === true })
        return textResult(`Subscribed: ${instanceId}${params.once === true ? ' (stops after its first delivered input)' : ''}`)
      } catch (error) {
        return textResult(`Refused: ${(error as Error).message}`)
      }
    },
  })

  pi.registerTool({
    name: 'feeds_unsubscribe',
    description:
      'Stop a feed instance by ID. Already-queued events are still delivered. Use this to end a subscription when the work it watches is done.',
    parameters: Type.Object({
      id: Type.String({ description: 'The instance ID returned by feeds_subscribe' }),
    }),
    execute: async (_toolCallId: unknown, params: { id: string }) => {
      if (!state.runner) return textResult('agent-feeds is not running.')
      try {
        state.runner.unsubscribe(params.id)
        return textResult(`Unsubscribed: ${params.id}`)
      } catch (error) {
        return textResult(`Refused: ${(error as Error).message}`)
      }
    },
  })

  pi.registerTool({
    name: 'feeds_status',
    description:
      'List configured agent-feeds: always-on feeds with their state, subscribed instances with their IDs, and declared optional feeds shown as stopped (subscribable via feeds_subscribe). Shows queued event counts and last errors.',
    parameters: Type.Object({}),
    execute: async () => textResult(statusText()),
  })

  pi.on('session_start', async (event: { sessionId?: string }) => {
    try {
      const { paths, projectPath } = discoverManifestPaths(process.env, process.cwd())
      const entries = await loadManifests(paths, {
        projectPaths: projectPath ? [projectPath] : [],
      })
      if (entries.length === 0) {
        if (!state.warnedEmpty) {
          state.warnedEmpty = true
          pi.notify('agent-feeds: no feed manifests found', 'warning')
        }
        return
      }
      const runner = new FeedRunner(entries, {
        sessionId: event.sessionId,
        cwd: process.cwd(),
        onEvent: (feedEvent) => {
          // Push delivery, avenor's shape: Pi's sendUserMessage needs
          // { deliverAs } when the agent is busy — steer injects into the
          // current turn, followUp queues for the next. A successful send
          // claims delivery (the event won't resurface in feeds_check); a
          // refused send leaves it queued for feeds_check instead.
          try {
            pi.sendUserMessage(renderFeedElement(feedEvent), {
              deliverAs: feedEvent.delivery ?? 'followUp',
            })
            return true
          } catch {
            pi.notify(`agent-feeds: event queued from ${feedEvent.feed}`, 'info')
            return false
          }
        },
      })
      runner.start()
      state.runner = runner
    } catch (error) {
      pi.notify(`agent-feeds failed to start: ${(error as Error).message}`, 'error')
    }
  })
}
