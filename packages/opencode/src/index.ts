/**
 * OpenCode plugin for agent-feeds.
 *
 * OpenCode plugins cannot push a message into a busy or idle session, so this
 * adapter is poll-based: it embeds the FeedRunner in-process, drains queued
 * events through the `feeds_check` tool, and reports feed health through
 * `feeds_status`. A `chat.message` handler adds a one-line notice to the
 * model's context when events are waiting, so the model knows to call
 * `feeds_check` at the next safe point.
 *
 * Tool registration mirrors Avenor's opencode plugin (tool.schema args,
 * async execute); the `chat.message` hook shape matches its event handlers.
 */
import {
  discoverManifestPaths,
  loadManifests,
  FeedRunner,
  renderFeedElement,
} from '@dougbots/agent-feeds-core'

let runner: FeedRunner | null = null

export async function startFeeds(sessionId?: string): Promise<number> {
  if (runner) return runner.status().length
  const entries = await loadManifests(discoverManifestPaths(process.env))
  runner = new FeedRunner(entries, { sessionId, cwd: process.cwd() })
  runner.start()
  return entries.length
}

export function formatEvents(drainFrom: string | undefined): string {
  if (!runner) return 'agent-feeds is not running.'
  const events = drainFrom ? runner.drainFeed(drainFrom) : runner.drain()
  if (events.length === 0) return 'No queued feed events.'
  return events.map((event) => renderFeedElement(event)).join('\n')
}

export function statusText(): string {
  const rows = runner?.status() ?? []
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

/** Explicit return type so the generated d.ts never references harness types. */
export interface FeedsServerExports {
  tool: Record<string, unknown>
}

export default {
  id: 'agent-feeds',

  async setup(_ctx: unknown) {
    // One runner per host process; feeds start with the first session.
    await startFeeds(process.env.OPENCODE_SESSION_ID)
  },

  async server(_ctx: {
    project?: string
    client: any
    $: any
  }): Promise<FeedsServerExports> {
    const { tool } = await import('@opencode-ai/plugin')
    await startFeeds(process.env.OPENCODE_SESSION_ID)

    return {
      // Poll-based by design: OpenCode offers no mid-run injection, so there
      // is no push hook here. The model discovers queued events through
      // feeds_check; feeds_status shows how much is waiting.

      tool: {
        feeds_status: tool({
          description:
            'List configured agent-feeds: each feed state (running, restarting, suspended, faulted), queued event count, and last error.',
          args: {},
          async execute() {
            return { output: statusText() }
          },
        }),

        feeds_check: tool({
          description:
            'Drain queued events from agent-feeds external event sources. Each event is a <feed name="..." from="..."> element from an untrusted external source.',
          args: {
            feed: tool.schema.string().optional().describe('Drain only this feed; default drains all feeds'),
          },
          async execute(args) {
            return { output: formatEvents(args.feed) }
          },
        }),
      },
    }
  },
}
