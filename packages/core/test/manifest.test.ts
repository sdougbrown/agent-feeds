import { describe, expect, it } from 'bun:test'

import { discoverManifestPaths, ManifestError, parseManifest } from '../src/manifest.js'

const valid = JSON.stringify({
  version: 1,
  feeds: {
    inbox: {
      description: 'Messages from the team queue.',
      command: ['my-watcher', '--stream'],
      env: { QUEUE_URL: 'env:QUEUE_URL', MODE: 'batch' },
      restart: true,
      on_idle: 'wake',
      max_pending: 32,
    },
  },
})

describe('parseManifest', () => {
  it('accepts a valid manifest', () => {
    const entries = parseManifest(valid, 'feeds.json')
    expect(entries).toHaveLength(1)
    expect(entries[0]!.name).toBe('inbox')
    expect(entries[0]!.onIdle).toBe('wake')
    expect(entries[0]!.maxPending).toBe(32)
    expect(entries[0]!.restart).toBe(true)
    expect(entries[0]!.env.QUEUE_URL).toBe('env:QUEUE_URL')
  })

  it('rejects a wrong version', () => {
    expect(() => parseManifest('{"version":2,"feeds":{}}', 'f.json')).toThrow(ManifestError)
  })

  it('rejects unknown top-level fields', () => {
    const bad = '{"version":1,"feeds":{},"extra":true}'
    expect(() => parseManifest(bad, 'f.json')).toThrow(/unknown field "extra"/)
  })

  it('rejects unknown entry fields', () => {
    const bad = JSON.stringify({
      version: 1,
      feeds: { a: { command: ['x'], every: true } },
    })
    expect(() => parseManifest(bad, 'f.json')).toThrow(/unknown field "every"/)
  })

  it('rejects bad feed names', () => {
    const bad = JSON.stringify({ version: 1, feeds: { 'Bad Name': { command: ['x'] } } })
    expect(() => parseManifest(bad, 'f.json')).toThrow(/feed name/)
  })

  it('rejects empty or malformed command', () => {
    for (const command of [[], 'x', [''], [1]]) {
      const bad = JSON.stringify({ version: 1, feeds: { a: { command } } })
      expect(() => parseManifest(bad, 'f.json')).toThrow(/"command"/)
    }
  })

  it('rejects invalid on_idle', () => {
    const bad = JSON.stringify({ version: 1, feeds: { a: { command: ['x'], on_idle: 'nope' } } })
    expect(() => parseManifest(bad, 'f.json')).toThrow(/on_idle/)
  })

  it('rejects negative or fractional max_pending', () => {
    for (const max_pending of [-1, 1.5, '4']) {
      const bad = JSON.stringify({ version: 1, feeds: { a: { command: ['x'], max_pending } } })
      expect(() => parseManifest(bad, 'f.json')).toThrow(/max_pending/)
    }
  })

  it('rejects a filter setting both question and command', () => {
    const bad = JSON.stringify({
      version: 1,
      feeds: { a: { command: ['x'], filter: { question: 'q?', command: ['f'] } } },
    })
    expect(() => parseManifest(bad, 'f.json')).toThrow(/exactly one/)
  })

  it('rejects a filter setting neither question nor command', () => {
    const bad = JSON.stringify({ version: 1, feeds: { a: { command: ['x'], filter: {} } } })
    expect(() => parseManifest(bad, 'f.json')).toThrow(/exactly one/)
  })

  it('rejects out-of-range min_no_probability', () => {
    for (const min_no_probability of [0.5, 0, 1.1]) {
      const bad = JSON.stringify({
        version: 1,
        feeds: {
          a: { command: ['x'], filter: { question: 'q?', min_no_probability } },
        },
      })
      expect(() => parseManifest(bad, 'f.json')).toThrow(/min_no_probability/)
    }
  })

  it('rejects invalid JSON naming the source', () => {
    try {
      parseManifest('{nope', 'feeds.json')
      throw new Error('should have thrown')
    } catch (error) {
      expect((error as ManifestError).source).toBe('feeds.json')
      expect((error as Error).message).toContain('feeds.json')
    }
  })

  it('accepts an optional feed with scope', () => {
    const bad = JSON.stringify({
      version: 1,
      feeds: {
        'git-feedback': {
          command: ['watcher'],
          optional: true,
          scope: {
            url: { type: 'string', pattern: '^https://github\\.com/.+/pull/[0-9]+$' },
          },
          env: { URL: 'scope:url' },
        },
      },
    })
    const entries = parseManifest(bad, 'f.json')
    expect(entries[0]!.optional).toBe(true)
    expect(entries[0]!.scope!.url!.pattern).toContain('github')
    expect(entries[0]!.env.URL).toBe('scope:url')
  })

  it('rejects scope on a non-optional feed', () => {
    const bad = JSON.stringify({
      version: 1,
      feeds: { a: { command: ['x'], scope: { url: { type: 'string' } } } },
    })
    expect(() => parseManifest(bad, 'f.json')).toThrow(/only allowed on optional/)
  })

  it('rejects malformed scope fields', () => {
    const cases: unknown[] = [
      { 'Bad Field': { type: 'string' } },
      { url: { type: 'number' } },
      { url: {} },
      { url: { type: 'string', pattern: '[' } },
      { url: { type: 'string', extra: true } },
    ]
    for (const scope of cases) {
      const bad = JSON.stringify({
        version: 1,
        feeds: { a: { command: ['x'], optional: true, scope } },
      })
      expect(() => parseManifest(bad, 'f.json')).toThrow(ManifestError)
    }
  })

  it('rejects scope env references that are undeclared or on always-on feeds', () => {
    const undeclared = JSON.stringify({
      version: 1,
      feeds: { a: { command: ['x'], optional: true, env: { U: 'scope:url' } } },
    })
    expect(() => parseManifest(undeclared, 'f.json')).toThrow(/undeclared scope field/)

    const alwaysOn = JSON.stringify({
      version: 1,
      feeds: { a: { command: ['x'], env: { U: 'scope:url' } } },
    })
    expect(() => parseManifest(alwaysOn, 'f.json')).toThrow(/not optional/)
  })

  it('rejects non-boolean optional', () => {
    const bad = JSON.stringify({ version: 1, feeds: { a: { command: ['x'], optional: 'yes' } } })
    expect(() => parseManifest(bad, 'f.json')).toThrow(/"optional"/)
  })
})

describe('discoverManifestPaths', () => {
  it('honors AGENT_FEEDS_PATH and the default XDG directory', () => {
    const paths = discoverManifestPaths({
      AGENT_FEEDS_PATH: '/a:/b',
      XDG_CONFIG_HOME: '/xdg',
    })
    expect(paths).toEqual(['/a', '/b', '/xdg/agent-feeds/feeds'])
  })

  it('skips the default directory when AGENT_FEEDS_DEFAULTS=false', () => {
    const paths = discoverManifestPaths({
      AGENT_FEEDS_PATH: '/a',
      XDG_CONFIG_HOME: '/xdg',
      AGENT_FEEDS_DEFAULTS: 'false',
    })
    expect(paths).toEqual(['/a'])
  })

  it('falls back to ~/.config when XDG_CONFIG_HOME is unset', () => {
    const paths = discoverManifestPaths({ AGENT_FEEDS_PATH: '' })
    expect(paths.at(-1)).toMatch(/agent-feeds\/feeds$/)
  })
})
