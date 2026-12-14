import { describe, expect, it } from 'bun:test'
import { appendFile, mkdir, readFile, rm } from 'node:fs/promises'
import path from 'node:path'

import { renderStatus, readSpool, spoolPathFor } from '../src/client.js'
import type { FeedStatusRow } from '../src/types.js'

const rows: FeedStatusRow[] = [
  {
    name: 'inbox',
    id: 'inbox',
    description: 'team queue',
    state: 'running',
    queued: 2,
    restarts: 0,
  },
  {
    name: 'git-feedback',
    id: 'feed:git-feedback[url=https%3A%2F%2Fx%2Fpull%2F7]',
    description: '',
    state: 'restarting',
    lastError: 'command exited 1: boom',
    queued: 0,
    restarts: 3,
  },
]

describe('renderStatus', () => {
  it('renders one line per feed with instance id, state, queue, and errors', () => {
    const text = renderStatus(rows)
    const lines = text.split('\n')
    expect(lines[0]).toContain('inbox: running')
    expect(lines[0]).toContain('— team queue')
    expect(lines[0]).toContain('(queued: 2)')
    expect(lines[1]).toContain('feed:git-feedback[url=https%3A%2F%2Fx%2Fpull%2F7]: restarting')
    expect(lines[1]).toContain('restarts: 3')
    expect(lines[1]).toContain('last error: command exited 1: boom')
  })

  it('returns the empty notice for no feeds', () => {
    expect(renderStatus([])).toBe('No feeds are configured.')
  })
})

describe('readSpool', () => {
  const pid = 424242

  it('reads line-delimited events, clears the file, and skips torn lines', async () => {
    const previousCache = process.env.XDG_CACHE_HOME
    const cache = path.join('/tmp/opencode', `agent-feeds-spool-test-${Date.now()}`)
    process.env.XDG_CACHE_HOME = cache
    try {
      const file = spoolPathFor(pid)
      await mkdir(path.dirname(file), { recursive: true })
      await appendFile(
        file,
        [
          JSON.stringify({ feed: 'inbox', text: 'first', from: 'a', receivedAt: 't1', instanceId: 'feed:inbox[room=a]' }),
          '{torn json',
          JSON.stringify({ feed: 'inbox', text: 'second' }),
        ].join('\n') + '\n',
      )

      const events = await readSpool(pid)
      expect(events).toHaveLength(2)
      expect(events[0]).toEqual({ feed: 'inbox', text: 'first', from: 'a', receivedAt: 't1', instanceId: 'feed:inbox[room=a]' })
      expect(events[1]!.from).toBeUndefined()

      // The file is consumed by the read.
      expect(await readSpool(pid)).toEqual([])
      await expect(readFile(file, 'utf8')).rejects.toBeTruthy()
    } finally {
      if (previousCache === undefined) delete process.env.XDG_CACHE_HOME
      else process.env.XDG_CACHE_HOME = previousCache
      await rm(cache, { recursive: true, force: true })
    }
  })

  it('returns [] with no spool file', async () => {
    expect(await readSpool(999999)).toEqual([])
  })
})
