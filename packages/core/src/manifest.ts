import { existsSync, promises as fs } from 'node:fs'
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'

import type { FeedEntry, FilterSpec, OnIdle, RawFeedEntry, ScopeField } from './types.js'
import { FEED_NAME_PATTERN } from './types.js'

export const MANIFEST_VERSION = 1

export class ManifestError extends Error {
  constructor(
    message: string,
    readonly source?: string,
  ) {
    super(source ? `${source}: ${message}` : message)
    this.name = 'ManifestError'
  }
}

const MANIFEST_EXTENSIONS = new Set(['.json'])
const ON_IDLE_VALUES: OnIdle[] = ['wake', 'hold']

/**
 * Paths a session's feeds are discovered from, in order:
 * 1. `AGENT_FEEDS_PATH` (OS path-list separated), when set
 * 2. the nearest `.agents/feeds/` at or above `cwd` (project scope)
 * 3. `$XDG_CONFIG_HOME/agent-feeds/feeds/` (default XDG directory)
 *
 * The project scope is the opt-in: a session launched in a tree without an
 * `.agents/feeds/` directory runs no project feeds, the nearest one wins
 * so parent directories never leak feeds into a nested checkout, and — the
 * noise guard — project-scope manifests may only declare optional feeds,
 * so nothing runs until the model subscribes. Returns the discovered paths
 * alongside the project path (null when none), which `loadManifests` uses
 * to enforce that rule.
 */
export function discoverManifestPaths(
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): { paths: string[]; projectPath: string | null } {
  const paths: string[] = []
  const fromEnv = env.AGENT_FEEDS_PATH
  if (fromEnv && fromEnv.trim() !== '') {
    for (const part of fromEnv.split(path.delimiter)) {
      if (part.trim() !== '') paths.push(part)
    }
  }
  const projectPath = nearestAgentsFeeds(cwd)
  if (projectPath) paths.push(projectPath)
  if (env.AGENT_FEEDS_DEFAULTS !== 'false') {
    const configHome = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
    paths.push(path.join(configHome, 'agent-feeds', 'feeds'))
  }
  return { paths, projectPath }
}

/**
 * Walk up from `start` to the filesystem root, returning the first directory
 * that contains `.agents/feeds/`. Missing directories are ignored, not errors.
 */
export function nearestAgentsFeeds(start: string): string | null {
  let dir = path.resolve(start)
  const root = path.parse(dir).root
  for (;;) {
    const candidate = path.join(dir, '.agents', 'feeds')
    if (existsSync(candidate)) return candidate
    if (dir === root) return null
    dir = path.dirname(dir)
  }
}

async function listManifestFiles(discoveredPath: string): Promise<string[]> {
  const absolute = discoveredPath.startsWith('~')
    ? path.join(os.homedir(), discoveredPath.slice(1))
    : path.resolve(discoveredPath)
  let stat
  try {
    stat = await fs.stat(absolute)
  } catch {
    return [] // A missing path is ignored, not an error.
  }
  if (stat.isDirectory()) {
    const names = (await fs.readdir(absolute)).sort()
    return names
      .filter((name) => MANIFEST_EXTENSIONS.has(path.extname(name)))
      .map((name) => path.join(absolute, name))
  }
  // Any non-directory path reads as one manifest — regular files, and
  // streams like bash process substitution (`AGENT_FEEDS_PATH=<(broker)`),
  // which is how a wrapper launcher injects manifests without staging files.
  return [absolute]
}

export interface LoadManifestsOptions {
  /**
   * Paths that count as project scope (`.agents/feeds/` directories).
   * Entries loaded from these paths must declare `optional: true` — project
   * manifests offer feeds the model subscribes to; they never impose
   * always-on processes on every session in the tree.
   */
  projectPaths?: string[]
  /** Working directory for manifest-source commands. Defaults to process.cwd(). */
  cwd?: string
  /** Budget for each manifest-source command. */
  commandTimeoutMs?: number
}

/**
 * Discover manifest files, parse them, and validate every entry.
 * Loading is all-or-nothing: any schema error, duplicate name, or bad shape
 * throws a ManifestError naming the offending file.
 */
export async function loadManifests(
  paths: string[],
  options: LoadManifestsOptions = {},
): Promise<FeedEntry[]> {
  const projectPaths = options.projectPaths ?? []
  const inProjectScope = (file: string): boolean =>
    projectPaths.some((projectPath) => {
      const rel = path.relative(projectPath, file)
      return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
    })

  const files: string[] = []
  for (const discovered of paths) files.push(...(await listManifestFiles(discovered)))
  const unique = [...new Set(files)].sort()

  const byName = new Map<string, FeedEntry>()
  const addEntry = (entry: FeedEntry, source: string, projectScope: boolean): void => {
    const existing = byName.get(entry.name)
    if (existing) {
      throw new ManifestError(
        `feed "${entry.name}" is defined by both ${existing.source} and ${source}`,
        source,
      )
    }
    if (projectScope && !entry.optional) {
      throw new ManifestError(
        `feed "${entry.name}" is mandatory, but project-scope feeds must declare "optional": true — always-on feeds load only from the user config directory or AGENT_FEEDS_PATH`,
        source,
      )
    }
    byName.set(entry.name, entry)
  }

  for (const file of unique) {
    const { entries, commands } = parseManifestEnvelope(
      await fs.readFile(file, 'utf8'),
      file,
    )
    const projectScope = inProjectScope(file)
    for (const entry of entries) addEntry(entry, file, projectScope)

    if (commands.length > 0) {
      if (projectScope) {
        throw new ManifestError(
          `"commands" is not allowed in project-scope manifests (.agents/feeds/) — a committed manifest that runs code executes for everyone who clones the repo; declare commands in user-scope manifests only`,
          file,
        )
      }
      for (const command of commands) {
        const source = `command: ${JSON.stringify(command)}`
        const output = await runManifestCommand(command, {
          cwd: options.cwd,
          timeoutMs: options.commandTimeoutMs ?? COMMAND_TIMEOUT_MS,
        })
        // Command output is checked exactly as a file's, but it cannot itself
        // declare commands: one level, like poo.
        const produced = parseManifestEnvelope(output, source, { allowCommands: false })
        for (const entry of produced.entries) addEntry(entry, source, false)
      }
    }
  }
  return [...byName.values()]
}

const COMMAND_TIMEOUT_MS = 30_000

/**
 * Run one manifest-source command: bare argv, host environment inherited,
 * stdin not connected, stdout is a manifest, non-zero exit names the command
 * with its stderr.
 */
async function runManifestCommand(
  command: string[],
  options: { cwd?: string; timeoutMs: number },
): Promise<string> {
  const source = `command: ${JSON.stringify(command)}`
  const child = spawn(command[0]!, command.slice(1), {
    cwd: options.cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  const stdoutChunks: Buffer[] = []
  const stderrChunks: Buffer[] = []
  child.stdout!.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
  child.stderr!.on('data', (chunk: Buffer) => stderrChunks.push(chunk))

  const failure = await new Promise<Error | null>((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      resolve(new ManifestError(`${source} timed out after ${options.timeoutMs}ms`))
    }, options.timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve(new ManifestError(`${source} failed to run: ${error.message}`))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        const stderr = Buffer.concat(stderrChunks).toString('utf8').trim()
        resolve(
          new ManifestError(
            `${source} exited ${code ?? 'abnormal'}${stderr ? `: ${stderr.slice(0, 2000)}` : ''}`,
          ),
        )
        return
      }
      resolve(null)
    })
  })
  if (failure) throw failure
  return Buffer.concat(stdoutChunks).toString('utf8')
}

/** Parse and validate one manifest file's text into its feed entries. */
export function parseManifest(text: string, source: string): FeedEntry[] {
  return parseManifestEnvelope(text, source).entries
}

/**
 * Parse and validate one manifest's text: the `version` envelope, the feed
 * entries, and optional command sources. `allowCommands: false` is used for
 * command output, which may not itself declare commands (one level, like poo).
 */
export function parseManifestEnvelope(
  text: string,
  source: string,
  options: { allowCommands?: boolean } = {},
): { entries: FeedEntry[]; commands: string[][] } {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new ManifestError(`invalid JSON: ${(error as Error).message}`, source)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ManifestError('manifest must be a JSON object', source)
  }
  const root = parsed as Record<string, unknown>
  if (root.version !== MANIFEST_VERSION) {
    throw new ManifestError(`"version" must be ${MANIFEST_VERSION}`, source)
  }
  if (typeof root.feeds !== 'object' || root.feeds === null || Array.isArray(root.feeds)) {
    throw new ManifestError('"feeds" must be an object', source)
  }
  const allowed = new Set(['version', 'feeds', 'commands'])
  for (const key of Object.keys(root)) {
    if (!allowed.has(key)) throw new ManifestError(`unknown field "${key}"`, source)
  }
  const commands = validateCommands(root.commands, source)

  const entries: FeedEntry[] = []
  for (const [name, raw] of Object.entries(root.feeds as Record<string, RawFeedEntry>)) {
    if (!FEED_NAME_PATTERN.test(name)) {
      throw new ManifestError(
        `feed name "${name}" must match ${FEED_NAME_PATTERN}`,
        source,
      )
    }
    entries.push(validateEntry(name, raw, source))
  }
  return { entries, commands }
}

const COMMAND_ARGV_PATTERN = (parts: unknown): parts is string[] =>
  Array.isArray(parts) && parts.length > 0 && parts.every((part) => typeof part === 'string' && part !== '')

function validateCommands(commands: unknown, source: string): string[][] {
  if (commands === undefined) return []
  if (!Array.isArray(commands)) {
    throw new ManifestError('"commands" must be an array of argv arrays', source)
  }
  return commands.map((argv, index) => {
    if (!COMMAND_ARGV_PATTERN(argv)) {
      throw new ManifestError(
        `"commands"[${index}] must be a non-empty array of non-empty strings`,
        source,
      )
    }
    return argv as string[]
  })
}

function validateEntry(name: string, raw: RawFeedEntry, source: string): FeedEntry {
  const allowed = new Set([
    'description',
    'command',
    'env',
    'restart',
    'on_idle',
    'max_pending',
    'filter',
    'optional',
    'scope',
    'delivery',
  ])
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new ManifestError(`feed "${name}": unknown field "${key}"`, source)
    }
  }

  const command = raw.command
  if (
    !Array.isArray(command) ||
    command.length === 0 ||
    command.some((part) => typeof part !== 'string' || part === '')
  ) {
    throw new ManifestError(
      `feed "${name}": "command" must be a non-empty array of strings`,
      source,
    )
  }

  const env: Record<string, string> = {}
  if (raw.env !== undefined) {
    if (typeof raw.env !== 'object' || raw.env === null || Array.isArray(raw.env)) {
      throw new ManifestError(`feed "${name}": "env" must be an object`, source)
    }
    for (const [key, value] of Object.entries(raw.env as Record<string, unknown>)) {
      if (typeof value !== 'string') {
        throw new ManifestError(`feed "${name}": env "${key}" must be a string`, source)
      }
      env[key] = value
    }
  }

  const optional = raw.optional === true
  if (raw.optional !== undefined && typeof raw.optional !== 'boolean') {
    throw new ManifestError(`feed "${name}": "optional" must be a boolean`, source)
  }

  const scope = validateScope(name, raw.scope, optional, source)

  let delivery: 'steer' | 'followUp' | undefined
  if (raw.delivery !== undefined) {
    if (raw.delivery !== 'steer' && raw.delivery !== 'followUp') {
      throw new ManifestError(
        `feed "${name}": "delivery" must be "steer" or "followUp"`,
        source,
      )
    }
    delivery = raw.delivery
  }

  for (const [key, value] of Object.entries(env)) {
    if (value.startsWith('scope:')) {
      const field = value.slice('scope:'.length)
      if (!optional) {
        throw new ManifestError(
          `feed "${name}": env "${key}" references scope:${field} but the feed is not optional`,
          source,
        )
      }
      if (!scope || !(field in scope)) {
        throw new ManifestError(
          `feed "${name}": env "${key}" references undeclared scope field "${field}"`,
          source,
        )
      }
    }
  }

  const onIdle = raw.on_idle === undefined ? 'wake' : raw.on_idle
  if (!ON_IDLE_VALUES.includes(onIdle as OnIdle)) {
    throw new ManifestError(
      `feed "${name}": "on_idle" must be "wake" or "hold"`,
      source,
    )
  }

  const maxPending = raw.max_pending === undefined ? 16 : raw.max_pending
  if (typeof maxPending !== 'number' || !Number.isInteger(maxPending) || maxPending < 0) {
    throw new ManifestError(
      `feed "${name}": "max_pending" must be a non-negative integer`,
      source,
    )
  }

  const filter = validateFilter(name, raw.filter, source)

  return {
    name,
    description: typeof raw.description === 'string' ? raw.description : '',
    command: command as string[],
    env,
    restart: raw.restart === true,
    onIdle: onIdle as OnIdle,
    maxPending,
    filter,
    optional,
    delivery,
    scope,
    source,
  }
}

const SCOPE_FIELD_PATTERN = /^[a-z][a-z0-9_]*$/

function validateScope(
  name: string,
  scope: unknown,
  optional: boolean,
  source: string,
): Record<string, ScopeField> | undefined {
  if (scope === undefined) return undefined
  if (!optional) {
    throw new ManifestError(
      `feed "${name}": "scope" is only allowed on optional feeds`,
      source,
    )
  }
  if (typeof scope !== 'object' || scope === null || Array.isArray(scope)) {
    throw new ManifestError(`feed "${name}": "scope" must be an object`, source)
  }
  const out: Record<string, ScopeField> = {}
  for (const [field, rawField] of Object.entries(scope as Record<string, unknown>)) {
    if (!SCOPE_FIELD_PATTERN.test(field)) {
      throw new ManifestError(
        `feed "${name}": scope field "${field}" must match ${SCOPE_FIELD_PATTERN}`,
        source,
      )
    }
    if (typeof rawField !== 'object' || rawField === null || Array.isArray(rawField)) {
      throw new ManifestError(`feed "${name}": scope "${field}" must be an object`, source)
    }
    const f = rawField as Record<string, unknown>
    const allowed = new Set(['type', 'pattern'])
    for (const key of Object.keys(f)) {
      if (!allowed.has(key)) {
        throw new ManifestError(`feed "${name}": unknown scope field key "${key}"`, source)
      }
    }
    if (f.type !== 'string') {
      throw new ManifestError(
        `feed "${name}": scope "${field}" requires "type": "string"`,
        source,
      )
    }
    if (f.pattern !== undefined) {
      if (typeof f.pattern !== 'string') {
        throw new ManifestError(`feed "${name}": scope "${field}" pattern must be a string`, source)
      }
      try {
        new RegExp(f.pattern)
      } catch (error) {
        throw new ManifestError(
          `feed "${name}": scope "${field}" has an invalid pattern: ${(error as Error).message}`,
          source,
        )
      }
    }
    out[field] = { type: 'string', pattern: f.pattern as string | undefined }
  }
  return out
}

function validateFilter(name: string, filter: unknown, source: string): FilterSpec | undefined {
  if (filter === undefined) return undefined
  if (typeof filter !== 'object' || filter === null || Array.isArray(filter)) {
    throw new ManifestError(`feed "${name}": "filter" must be an object`, source)
  }
  const f = filter as Record<string, unknown>
  const allowed = new Set(['question', 'min_no_probability', 'command', 'data'])
  for (const key of Object.keys(f)) {
    if (!allowed.has(key)) {
      throw new ManifestError(`feed "${name}": unknown filter field "${key}"`, source)
    }
  }
  const hasQuestion = f.question !== undefined
  const hasCommand = f.command !== undefined
  if (hasQuestion === hasCommand) {
    throw new ManifestError(
      `feed "${name}": "filter" must set exactly one of "question" or "command"`,
      source,
    )
  }
  if (hasQuestion) {
    if (typeof f.question !== 'string' || f.question === '') {
      throw new ManifestError(`feed "${name}": filter "question" must be a non-empty string`, source)
    }
    const min = f.min_no_probability ?? 0.6
    if (typeof min !== 'number' || min <= 0.5 || min > 1) {
      throw new ManifestError(
        `feed "${name}": "min_no_probability" must be > 0.5 and <= 1`,
        source,
      )
    }
    let dataKeys: string[] | undefined
    if (f.data !== undefined) {
      if (!Array.isArray(f.data) || f.data.some((key: unknown) => typeof key !== 'string' || key === '')) {
        throw new ManifestError(
          `feed "${name}": filter "data" must be an array of non-empty strings`,
          source,
        )
      }
      dataKeys = f.data as string[]
    }
    return { question: f.question, minNoProbability: min, data: dataKeys }
  }
  if (
    !Array.isArray(f.command) ||
    f.command.length === 0 ||
    f.command.some((part: unknown) => typeof part !== 'string' || part === '')
  ) {
    throw new ManifestError(
      `feed "${name}": filter "command" must be a non-empty array of strings`,
      source,
    )
  }
  return { command: f.command as string[] }
}
