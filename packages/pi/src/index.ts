/**
 * Pi extension for agent-feeds.
 *
 * Pi extensions run in-process with the session, so this adapter embeds the
 * FeedRunner directly: feeds start with the session, events are pushed to the
 * model as they arrive (Pi accepts injected messages), and the queue drains
 * remain available through the feeds_check tool for on-demand polling.
 *
 * Verified against the extension surface Avenor's pi package uses
 * (@earendil-works/pi-coding-agent ≥1.4.0): `pi.registerTool` via TypeBox
 * schemas, `pi.sendUserMessage` for injected prompts, `pi.notify` for UI
 * toasts, and the `session_start` event.
 */
import { Type } from 'typebox'

import {
  discoverManifestPaths,
  loadManifests,
  FeedRunner,
  renderFeedElement,
  type FeedEvent,
} from '@dougbots/agent-feeds-core'

interface FeedsState {
  runner: FeedRunner | null
  warnedEmpty: boolean
}export default function agentFeedsExtension(pi: any) {
  const state: FeedsState = { runner: null, warnedEmpty: false }

  const formatEvents = (events: FeedEvent[]): string =>
    events.map((event) => renderFeedElement(event)).join('\n')

  const statusText = (): string => {
    const rows = state.runner?.status() ?? []
    if (rows.length === 0) return 'No feeds are configured.'
    return rows
      .map((row) => {
        const bits = [`${row.name}: ${row.state}`]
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
        Type.String({ description: 'Drain only this feed; default drains all feeds' }),
      ),
    }),
    execute: async (_id: unknown, params: { feed?: string }) => {
      if (!state.runner) return 'agent-feeds is not running.'
      const events = params.feed ? state.runner.drainFeed(params.feed) : state.runner.drain()
      if (events.length === 0) return 'No queued feed events.'
      return formatEvents(events)
    },
  })

  pi.registerTool({
    name: 'feeds_status',
    description:
      'List configured agent-feeds: each feed state, queued event count, and last error.',
    parameters: Type.Object({}),
    execute: async () => statusText(),
  })

  pi.on('session_start', async (event: { sessionId?: string }) => {
    try {
      const entries = await loadManifests(discoverManifestPaths(process.env))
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
          // Push delivery: Pi accepts injected user messages mid-session, so
          // events reach the model without a poll. If injection is refused
          // the event stays queued for feeds_check instead.
          try {
            pi.sendUserMessage(renderFeedElement(feedEvent))
          } catch {
            pi.notify(`agent-feeds: event queued from ${feedEvent.feed}`, 'info')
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
