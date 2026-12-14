#!/usr/bin/env node
/**
 * agent-feeds MCP server.
 *
 * Loads feed manifests, runs every feed through the shared runtime, and
 * exposes two tools the model can call:
 *
 * - `feeds_status` — feed states, queue depths, last errors
 * - `feeds_check`  — drain queued events, delivered as `<feed>` elements
 *
 * A loopback control server runs alongside so hook scripts (Claude Code,
 * Codex) and sidecars (Antigravity) can drain the same queue out of process.
 *
 * Configuration:
 * - `AGENT_FEEDS_PATH`     — path-list of manifest files/directories
 * - `AGENT_FEEDS_DEFAULTS` — `false` skips the default XDG directory
 * - `AGENT_FEEDS_SESSION_ID` — session ID bound into `session:id` env refs
 * - `AGENT_FEEDS_CWD`      — working directory for feed commands
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  discoverManifestPaths,
  loadManifests,
  FeedRunner,
  renderFeedElement,
  startControlServer,
  startWakeLoop,
  readSpool,
  renderStatus,
  type FeedEvent,
} from '@dougbots/agent-feeds-core'

const sessionId = process.env.AGENT_FEEDS_SESSION_ID
const harness = process.env.AGENT_FEEDS_HARNESS ?? null
const nativePush = harness === 'claude' || harness === 'codex'
const cwd = process.env.AGENT_FEEDS_CWD || process.cwd()
const log = (message: string) => process.stderr.write(`agent-feeds-mcp: ${message}\n`)

function loadWake(): true | string[] | null {
  if (harness === null) return null
  const configDir = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
  try {
    const config = JSON.parse(
      fs.readFileSync(path.join(configDir, 'agent-feeds', 'config.json'), 'utf8'),
    ) as { wake?: Record<string, unknown> }
    const command = config.wake?.[harness]
    if (nativePush && command === true) return true
    if (!Array.isArray(command) || command.length === 0) return null
    if (command.some((arg) => typeof arg !== 'string')) return null
    return command as string[]
  } catch {
    return null
  }
}

async function main(): Promise<void> {
  const { paths, projectPath } = discoverManifestPaths(process.env, cwd)
  const entries = await loadManifests(paths, {
    projectPaths: projectPath ? [projectPath] : [],
  })
  if (entries.length === 0) {
    log('no feed manifests found; the server will idle')
  }

  const runner = new FeedRunner(entries, {
    sessionId,
    cwd,
    decider: undefined, // question filters fail open until a decider is wired
    logger: (level, message, meta) =>
      log(`${level}: ${message}${meta ? ` ${JSON.stringify(meta)}` : ''}`),
  })
  runner.start()

  const wake = loadWake()
  const claudeId = harness === 'claude' ? process.env.CLAUDE_CODE_SESSION_ID : undefined
  const hostPid = harness === 'codex' ? Number(process.env.AGENT_FEEDS_HOST_PID) : undefined
  const control = await startControlServer(runner, {
    session: claudeId || hostPid ? { id: claudeId, hostPid, live: Boolean(wake) } : undefined,
  })
  log(`control server at ${control.url}`)

  if (!nativePush && Array.isArray(wake)) {
    startWakeLoop(runner, {
      command: wake,
      getSessionId: () => control.getSession()?.sessionId ?? null,
      isBusy: () => control.getSession()?.busy ?? false,
      lastHeartbeatAt: () => {
        const session = control.getSession()
        return session ? Date.parse(session.updatedAt) : 0
      },
      afterWake: () => control.unbind(),
      logger: log,
    })
    log(`wake enabled for harness "${harness}"`)
  }

  const server = new McpServer({
    name: 'agent-feeds',
    version: '0.2.0',
  })

  server.registerTool(
    'feeds_subscribe',
    {
      title: 'Feeds Subscribe',
      description:
        'Subscribe to an optional feed declared in the manifests, starting an instance of it. Scope values must match the feed\'s declared schema. Returns the instance ID. Pass once=true to stop the instance after its first delivered input.',
      inputSchema: {
        feed: z.string().describe('The optional feed to subscribe to (see feeds_status for stopped feeds)'),
        scope: z.record(z.string(), z.string()).optional().describe('Scope values binding into the feed\'s env, matching its declared scope schema'),
        once: z.boolean().optional().describe('Stop the instance after its first delivered input'),
      },
    },
    async ({ feed, scope, once }) => {
      try {
        const id = runner.subscribe(feed, scope, { once: once === true })
        const suffix = once === true ? ' (stops after its first delivered input)' : ''
        return { content: [{ type: 'text', text: `Subscribed: ${id}${suffix}` }] }
      } catch (error) {
        return {
          isError: true,
          content: [{ type: 'text', text: (error as Error).message }],
        }
      }
    },
  )

  server.registerTool(
    'feeds_unsubscribe',
    {
      title: 'Feeds Unsubscribe',
      description:
        'Stop a feed instance by ID. Already-queued events are still delivered. Use this to end a subscription when the work it watches is done.',
      inputSchema: {
        id: z.string().describe('The instance ID returned by feeds_subscribe'),
      },
    },
    async ({ id }) => {
      try {
        runner.unsubscribe(id)
        return { content: [{ type: 'text', text: `Unsubscribed: ${id}` }] }
      } catch (error) {
        return {
          isError: true,
          content: [{ type: 'text', text: (error as Error).message }],
        }
      }
    },
  )

  let legacySpool: FeedEvent[] = []
  const statusText = () => {
    const status = renderStatus(runner.status())
    return legacySpool.length > 0
      ? `${status}\nLegacy spool: ${legacySpool.length} pending (feeds_check only)`
      : status
  }

  server.registerTool(
    'feeds_status',
    {
      title: 'Feeds Status',
      description:
        'List the feeds configured for this session: always-on feeds with their state, subscribed instances with their IDs, and declared optional feeds shown as stopped (these can be subscribed to with feeds_subscribe). Shows queued event counts and last errors.',
      inputSchema: {},
    },
    async () => {
      return { content: [{ type: 'text', text: statusText() }] }
    },
  )

  let checking: Promise<void> = Promise.resolve()
  server.registerTool(
    'feeds_check',
    {
      title: 'Feeds Check',
      description:
        'Return a bounded page of queued feed events. Each event is a <feed name="..." from="..."> element from an external source. Call again until empty; more events may remain even without a continuation notice. Optionally drain one feed only.',
      inputSchema: {
        feed: z.string().optional().describe('Drain only this feed; default drains all feeds'),
      },
    },
    async ({ feed }) => {
      const result = checking.then(async () => {
        const spool = [...legacySpool, ...await readSpool(control.pid)]
        legacySpool = spool
        const spooled = feed ? spool.filter(event => event.feed === feed || event.instanceId === feed) : spool
        const otherSpooled = feed ? spool.filter(event => event.feed !== feed && event.instanceId !== feed) : []
        const queued = feed ? runner.drainFeed(feed) : runner.drain()
        const events = [...spooled, ...queued]
        if (events.length === 0) {
          return { content: [{ type: 'text' as const, text: 'No queued feed events.' }] }
        }
        const limit = 256 * 1024
        const continuation = 'More feed events are queued; call feeds_check again.'
        const parts: string[] = []
        let bytes = 0
        let index = 0
        for (; index < events.length; index++) {
          const event = events[index]!
          let element = renderFeedElement(event)
          if (Buffer.byteLength(element) > limit) {
            const name = Array.from(event.feed).slice(0, 128).join('')
            element = renderFeedElement({ feed: name, text: 'Event omitted: exceeds the feeds_check size limit.' })
          }
          const size = Buffer.byteLength(element) + (parts.length ? 1 : 0)
          if (bytes + size > limit) break
          parts.push(element)
          bytes += size
        }
        if (index < events.length) {
          runner.requeue(queued.slice(Math.max(0, index - spooled.length)))
          if (bytes + Buffer.byteLength(continuation) + 1 <= limit) parts.push(continuation)
        }
        legacySpool = [...spooled.slice(index), ...otherSpooled]
        return { content: [{ type: 'text' as const, text: parts.join('\n') }] }
      })
      checking = result.then(() => {}, () => {})
      return result
    },
  )

  // Expose a plain status text resource so hosts that surface resources can
  // show feed health without a tool call.
  server.resource(
    'feeds-status',
    'feeds://status',
    async () => {
      return { contents: [{ uri: 'feeds://status', text: statusText(), mimeType: 'text/plain' }] }
    },
  )

  const shutdown = () => {
    runner.stop()
    void control.close()
  }
  process.on('SIGINT', () => {
    shutdown()
    process.exit(0)
  })
  process.on('SIGTERM', () => {
    shutdown()
    process.exit(0)
  })

  await server.connect(new StdioServerTransport())
  log(`serving ${entries.length} feed(s)`)
}

main().catch((error) => {
  log(`fatal: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
