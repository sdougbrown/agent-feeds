import { describe, expect, it } from 'bun:test'
import fs from 'node:fs'
import path from 'node:path'

import {
  discoverManifestPaths,
  loadManifests,
  ManifestError,
  nearestAgentsFeeds,
  parseManifest,
} from '../src/manifest.js'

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

  it('validates the delivery field', () => {
    const good = JSON.stringify({
      version: 1,
      feeds: { a: { command: ['x'], delivery: 'steer' } },
    })
    expect(parseManifest(good, 'f.json')[0]!.delivery).toBe('steer')

    const omitted = parseManifest('{"version":1,"feeds":{"a":{"command":["x"]}}}', 'f.json')
    expect(omitted[0]!.delivery).toBeUndefined()

    const bad = JSON.stringify({ version: 1, feeds: { a: { command: ['x'], delivery: 'urgent' } } })
    expect(() => parseManifest(bad, 'f.json')).toThrow(/"delivery" must be "steer" or "followUp"/)
  })
})

describe('discoverManifestPaths', () => {
  it('honors AGENT_FEEDS_PATH, the nearest .agents/feeds, and the default XDG directory', () => {
    const root = path.join('/tmp', `agent-feeds-walk-${Date.now()}`)
    const project = path.join(root, '.agents', 'feeds')
    fs.mkdirSync(project, { recursive: true })
    try {
      const { paths, projectPath } = discoverManifestPaths(
        { AGENT_FEEDS_PATH: '/a:/b', XDG_CONFIG_HOME: '/xdg' },
        path.join(root, 'deep', 'nested'),
      )
      expect(paths).toEqual(['/a', '/b', project, '/xdg/agent-feeds/feeds'])
      expect(projectPath).toBe(project)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('nearest .agents/feeds wins over ancestors', () => {
    const outer = path.join('/tmp', `agent-feeds-walk-outer-${Date.now()}`)
    const inner = path.join(outer, 'pkg', '.agents', 'feeds')
    fs.mkdirSync(inner, { recursive: true })
    try {
      expect(nearestAgentsFeeds(path.join(outer, 'pkg', 'src'))).toBe(inner)
    } finally {
      fs.rmSync(outer, { recursive: true, force: true })
    }
  })

  it('returns null with no .agents/feeds anywhere up the tree', () => {
    // /tmp has none; the walk from a fresh dir under it finds nothing before root.
    expect(nearestAgentsFeeds('/tmp')).toBeNull()
  })

  it('projectPath is null when the tree has none and defaults are off', () => {
    const { paths, projectPath } = discoverManifestPaths(
      { AGENT_FEEDS_PATH: '/a', XDG_CONFIG_HOME: '/xdg', AGENT_FEEDS_DEFAULTS: 'false' },
      '/tmp',
    )
    expect(paths).toEqual(['/a'])
    expect(projectPath).toBeNull()
  })

  it('falls back to ~/.config when XDG_CONFIG_HOME is unset', () => {
    const { paths } = discoverManifestPaths({ AGENT_FEEDS_PATH: '' }, '/tmp')
    expect(paths.at(-1)).toMatch(/agent-feeds\/feeds$/)
  })
})

describe('manifest-source commands', () => {
  const dir = path.join('/tmp', `agent-feeds-cmds-${Date.now()}`)

  it('executes commands at load and validates their output like a file', async () => {
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'feeds.json')
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        commands: [
          [
            'node',
            '-e',
            `console.log(JSON.stringify({ version: 1, feeds: { "from-command": { command: ['node', '-e', 'console.log(JSON.stringify({text:"hello-command"}))'] } } }))`,
          ],
        ],
        feeds: {},
      }),
    )
    try {
      const entries = await loadManifests([file], { cwd: dir })
      expect(entries).toHaveLength(1)
      expect(entries[0]!.name).toBe('from-command')
      expect(entries[0]!.source).toContain('"node"')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects commands in project scope', async () => {
    const project = path.join(dir, 'proj', '.agents', 'feeds')
    fs.mkdirSync(project, { recursive: true })
    const file = path.join(project, 'feeds.json')
    fs.writeFileSync(
      file,
      JSON.stringify({ version: 1, commands: [['node', '-e', 'console.log(1)']], feeds: {} }),
    )
    try {
      const error = await loadManifests([project], { projectPaths: [project] }).then(
        () => null,
        (e: unknown) => e as Error,
      )
      expect(error!.message).toContain('not allowed in project-scope')
      expect(error!.message).toContain(file)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects a duplicate name across a file and a command, naming both', async () => {
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'feeds.json')
    const emitted = path.join(dir, 'emit.mjs')
    fs.writeFileSync(
      emitted,
      `console.log(JSON.stringify({ version: 1, feeds: { clash: { command: ['x'] } } }))`,
    )
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        commands: [['node', emitted]],
        feeds: { clash: { command: ['y'] } },
      }),
    )
    try {
      const error = await loadManifests([file], { cwd: dir }).then(
        () => null,
        (e: unknown) => e as Error,
      )
      expect(error!.message).toContain('defined by both')
      expect(error!.message).toContain('clash')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fails the load naming the command on non-zero exit and bad output', async () => {
    fs.mkdirSync(dir, { recursive: true })
    const badExit = path.join(dir, 'bad-exit.json')
    const badOutput = path.join(dir, 'bad-output.json')
    fs.writeFileSync(
      badExit,
      JSON.stringify({
        version: 1,
        commands: [['node', '-e', 'console.error("boom"); process.exit(3)']],
        feeds: {},
      }),
    )
    fs.writeFileSync(
      badOutput,
      JSON.stringify({
        version: 1,
        commands: [['node', '-e', 'console.log("not a manifest")']],
        feeds: {},
      }),
    )
    try {
      const exitError = await loadManifests([badExit]).then(() => null, (e: unknown) => e as Error)
      expect(exitError!.message).toContain('exited 3')
      expect(exitError!.message).toContain('boom')

      const outputError = await loadManifests([badOutput]).then(
        () => null,
        (e: unknown) => e as Error,
      )
      expect(outputError!.message).toContain('not a manifest')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('times out a hung command within its budget', async () => {
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'hung.json')
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        commands: [['node', '-e', 'setInterval(() => {}, 1000)']],
        feeds: {},
      }),
    )
    try {
      const error = await loadManifests([file], { commandTimeoutMs: 500 }).then(
        () => null,
        (e: unknown) => e as Error,
      )
      expect(error!.message).toMatch(/timed out after 500ms/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('streamed manifests (non-directory paths)', () => {
  it('reads a fifo as one manifest — the process-substitution path', async () => {
    const dir = path.join('/tmp', `agent-feeds-fifo-${Date.now()}`)
    fs.mkdirSync(dir, { recursive: true })
    const fifo = path.join(dir, 'feeds.fifo')
    await new Promise<void>((resolve, reject) => {
      const { execFile } = require('node:child_process')
      execFile('mkfifo', [fifo], (error: Error | null) => (error ? reject(error) : resolve()))
    })
    const manifest = JSON.stringify({
      version: 1,
      feeds: { piped: { command: ['x'], optional: true } },
    })
    try {
      // The writer blocks on open until the reader opens; start it first.
      const writer = Bun.spawn(['node', '-e', `require('node:fs').writeFileSync(process.argv[1], ${JSON.stringify(manifest)})`, fifo])
      const read = loadManifests([fifo])
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('fifo read hung')), 5_000),
      )
      const entries = await Promise.race([read, timeout])
      expect(entries).toHaveLength(1)
      expect(entries[0]!.name).toBe('piped')
      await writer.exited
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('project-scope opt-in rule', () => {  const dir = path.join('/tmp', `agent-feeds-scope-${Date.now()}`)

  it('rejects a mandatory feed loaded from project scope', async () => {
    const project = path.join(dir, 'proj', '.agents', 'feeds')
    fs.mkdirSync(project, { recursive: true })
    const file = path.join(project, 'feeds.json')
    fs.writeFileSync(
      file,
      JSON.stringify({ version: 1, feeds: { forced: { command: ['x'] } } }),
    )
    try {
      const error = await loadManifests([project], { projectPaths: [project] }).then(
        () => null,
        (e: unknown) => e as Error,
      )
      expect(error).not.toBeNull()
      expect(error!.message).toContain('project-scope feeds must declare "optional": true')
      expect(error!.message).toContain(file)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('accepts an optional feed from project scope', async () => {
    const project = path.join(dir, 'proj', '.agents', 'feeds')
    fs.mkdirSync(project, { recursive: true })
    const file = path.join(project, 'feeds.json')
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        feeds: {
          offered: {
            command: ['x'],
            optional: true,
            scope: { url: { type: 'string' } },
          },
        },
      }),
    )
    try {
      const entries = await loadManifests([project], { projectPaths: [project] })
      expect(entries).toHaveLength(1)
      expect(entries[0]!.optional).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('the same mandatory feed is fine from user scope', async () => {
    const user = path.join(dir, 'user-feeds')
    fs.mkdirSync(user, { recursive: true })
    const file = path.join(user, 'feeds.json')
    fs.writeFileSync(
      file,
      JSON.stringify({ version: 1, feeds: { always: { command: ['x'] } } }),
    )
    try {
      // No projectPaths: user scope, mandatory allowed.
      const entries = await loadManifests([file])
      expect(entries[0]!.name).toBe('always')
      expect(entries[0]!.optional).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
