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

import {
  discoverManifestPaths,
  loadManifests,
  FeedRunner,
  renderFeedElement,
  escapeXml,
  startControlServer,
  readSpool,
  type FeedEvent,
} from '@dougbots/agent-feeds-core'

const sessionId = process.env.AGENT_FEEDS_SESSION_ID
const cwd = process.env.AGENT_FEEDS_CWD || process.cwd()
const log = (message: string) => process.stderr.write(`agent-feeds-mcp: ${message}\n`)

async function main(): Promise<void> {
  const paths = discoverManifestPaths(process.env)
  const entries = await loadManifests(paths)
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

  const control = await startControlServer(runner)
  log(`control server at ${control.url}`)

  const server = new McpServer({
    name: 'agent-feeds',
    version: '0.1.0',
  })

  server.registerTool(
    'feeds_status',
    {
      title: 'Feeds Status',
      description:
        'List the feeds configured for this session: each feed state (running, restarting, suspended, faulted), how many events are queued, and the last error if any.',
      inputSchema: {},
    },
    async () => {
      const rows = runner.status()
      if (rows.length === 0) {
        return { content: [{ type: 'text', text: 'No feeds are configured.' }] }
      }
      const lines = rows.map((row) => {
        const bits = [`${row.name}: ${row.state}`]
        if (row.description) bits.push(`— ${row.description}`)
        bits.push(`(queued: ${row.queued}${row.restarts ? `, restarts: ${row.restarts}` : ''})`)
        if (row.lastError) bits.push(`last error: ${row.lastError}`)
        return bits.join(' ')
      })
      return { content: [{ type: 'text', text: lines.join('\n') }] }
    },
  )

  server.registerTool(
    'feeds_check',
    {
      title: 'Feeds Check',
      description:
        'Drain and return queued feed events. Each event is a <feed name="..." from="..."> element from an external source. Optionally drain one feed only.',
      inputSchema: {
        feed: z.string().optional().describe('Drain only this feed; default drains all feeds'),
      },
    },
    async ({ feed }) => {
      // Merge spooled hook deliveries (Codex path) with the in-process queue.
      const spooled = await readSpool(control.pid)
      const events: FeedEvent[] = [...spooled, ...(feed ? runner.drainFeed(feed) : runner.drain())]
      if (events.length === 0) {
        return { content: [{ type: 'text', text: 'No queued feed events.' }] }
      }
      const text = events
        .map((event) => renderFeedElement(event))
        .join('\n')
        .slice(0, 256 * 1024)
      return { content: [{ type: 'text', text }] }
    },
  )

  // Expose a plain status text resource so hosts that surface resources can
  // show feed health without a tool call.
  server.resource(
    'feeds-status',
    'feeds://status',
    async () => {
      const rows = runner.status()
      const summary = rows.length
        ? rows
            .map((row) => `${row.name}: ${row.state}, queued ${row.queued}${row.lastError ? `, last error: ${escapeXml(row.lastError)}` : ''}`)
            .join('\n')
        : 'No feeds are configured.'
      return { contents: [{ uri: 'feeds://status', text: summary, mimeType: 'text/plain' }] }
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
