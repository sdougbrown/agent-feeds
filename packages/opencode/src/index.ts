/**
 * OpenCode plugin for agent-feeds.
 *
 * Two generations, one entrypoint (mirroring avenor's opencode package):
 * OpenCode 2 reads `id` + `setup()` — tools register through the V2
 * `ctx.tool.transform` domain and return `{ content }` — while OpenCode 1
 * (1.18.29+) calls `server()` and registers through the V1 `tool()` helper.
 *
 * OpenCode cannot push a message into a busy or idle session, so delivery
 * is poll-based: the runner lives in-process, and the model discovers queued
 * events through `feeds_check`; `feeds_status` shows feed health.
 */
import {
  discoverManifestPaths,
  loadManifests,
  FeedRunner,
  renderFeedElement,
  renderStatus,
} from '@dougbots/agent-feeds-core'

let runner: FeedRunner | null = null

export async function startFeeds(sessionId?: string): Promise<number> {
  if (runner) return runner.status().length
  const { paths, projectPath } = discoverManifestPaths(process.env, process.cwd())
  const entries = await loadManifests(paths, {
    projectPaths: projectPath ? [projectPath] : [],
  })
  runner = new FeedRunner(entries, { sessionId, cwd: process.cwd() })
  runner.start()
  return entries.length
}

function formatEvents(drainFrom: string | undefined): string {
  if (!runner) return 'agent-feeds is not running.'
  const events = drainFrom ? runner.drainFeed(drainFrom) : runner.drain()
  if (events.length === 0) return 'No queued feed events.'
  return events.map((event) => renderFeedElement(event)).join('\n')
}

function refuse(error: unknown): string {
  return `Refused: ${(error as Error).message}`
}

/**
 * Tool definitions shared by both generations. `execute` returns the plain
 * text result; each generation's registration wraps it in its own shape.
 */
function toolDefinitions() {
  return {
    feeds_status: {
      description:
        'List configured agent-feeds: always-on feeds with their state, subscribed instances with their IDs, and declared optional feeds shown as stopped (subscribable via feeds_subscribe). Shows queued event counts and last errors.',
      execute: async (): Promise<string> => renderStatus(runner?.status() ?? []),
    },
    feeds_check: {
      description:
        'Drain queued events from agent-feeds external event sources. Each event is a <feed name="..." from="..."> element from an untrusted external source.',
      execute: async (input: { feed?: string }): Promise<string> => formatEvents(input.feed),
    },
    feeds_subscribe: {
      description:
        "Subscribe to an optional feed, starting an instance of it. Scope values must match the feed's declared scope schema. Returns the instance ID. Pass once=true to stop the instance after its first delivered input.",
      execute: async (input: { feed: string; scope?: Record<string, string>; once?: boolean }): Promise<string> => {
        if (!runner) return 'agent-feeds is not running.'
        try {
          const id = runner.subscribe(input.feed, input.scope, { once: input.once === true })
          return `Subscribed: ${id}${input.once === true ? ' (stops after its first delivered input)' : ''}`
        } catch (error) {
          return refuse(error)
        }
      },
    },
    feeds_unsubscribe: {
      description:
        'Stop a feed instance by ID. Already-queued events are still delivered. Use this to end a subscription when the work it watches is done.',
      execute: async (input: { id: string }): Promise<string> => {
        if (!runner) return 'agent-feeds is not running.'
        try {
          runner.unsubscribe(input.id)
          return `Unsubscribed: ${input.id}`
        } catch (error) {
          return refuse(error)
        }
      },
    },
  }
}

/** JSON Schema inputs for the V2 registration (zod-shape independent). */
const inputSchemas = {
  feeds_status: { type: 'object', properties: {}, additionalProperties: false },
  feeds_check: {
    type: 'object',
    properties: {
      feed: { type: 'string', description: 'Drain only this feed or instance ID; default drains all feeds' },
    },
    additionalProperties: false,
  },
  feeds_subscribe: {
    type: 'object',
    properties: {
      feed: { type: 'string', description: 'The optional feed to subscribe to (see feeds_status for stopped feeds)' },
      scope: { type: 'object', additionalProperties: { type: 'string' }, description: "Scope values binding into the feed's env" },
      once: { type: 'boolean', description: 'Stop the instance after its first delivered input' },
    },
    required: ['feed'],
    additionalProperties: false,
  },
  feeds_unsubscribe: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The instance ID returned by feeds_subscribe' },
    },
    required: ['id'],
    additionalProperties: false,
  },
} as const

/** Explicit export type so the generated d.ts never references harness types. */
export interface FeedsServerExports {
  tool: Record<string, unknown>
}

export default {
  id: 'agent-feeds',

  /**
   * OpenCode 2: tools register through the tool.transform domain. The V1
   * `server()` entry below is not called on this generation.
   */
  async setup(ctx: any) {
    await startFeeds(process.env.OPENCODE_SESSION_ID)
    const definitions = toolDefinitions()
    const schemas = inputSchemas
    await ctx.tool.transform((editor: any) => {
      for (const [name, definition] of Object.entries(definitions)) {
        editor.add({
          name,
          description: definition.description,
          input: schemas[name as keyof typeof schemas],
          execute: async (input: Record<string, unknown>) => ({
            content: await definition.execute(input as never),
          }),
        })
      }
    })
    return async () => {}
  },

  /** OpenCode 1 (1.18.29+): V1 tool registration through the plugin helper. */
  async server(_ctx: unknown): Promise<FeedsServerExports> {
    const { tool } = await import('@opencode-ai/plugin')
    await startFeeds(process.env.OPENCODE_SESSION_ID)
    const definitions = toolDefinitions()
    return {
      tool: {
        feeds_status: tool({
          description: definitions.feeds_status.description,
          args: {},
          async execute() {
            return { output: await definitions.feeds_status.execute() }
          },
        }),
        feeds_check: tool({
          description: definitions.feeds_check.description,
          args: {
            feed: tool.schema.string().optional().describe('Drain only this feed; default drains all feeds'),
          },
          async execute(args) {
            return { output: await definitions.feeds_check.execute(args) }
          },
        }),
        feeds_subscribe: tool({
          description: definitions.feeds_subscribe.description,
          args: {
            feed: tool.schema.string().describe('The optional feed to subscribe to'),
            scope: tool.schema.record(tool.schema.string(), tool.schema.string()).optional().describe("Scope values binding into the feed's env"),
            once: tool.schema.boolean().optional().describe('Stop the instance after its first delivered input'),
          },
          async execute(args) {
            return { output: await definitions.feeds_subscribe.execute(args) }
          },
        }),
        feeds_unsubscribe: tool({
          description: definitions.feeds_unsubscribe.description,
          args: {
            id: tool.schema.string().describe('The instance ID returned by feeds_subscribe'),
          },
          async execute(args) {
            return { output: await definitions.feeds_unsubscribe.execute(args) }
          },
        }),
      },
    }
  },
}
