import { existsSync } from 'node:fs'
import { promises as fs } from 'node:fs'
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
  if (stat.isFile()) return [absolute]
  const names = (await fs.readdir(absolute)).sort()
  return names
    .filter((name) => MANIFEST_EXTENSIONS.has(path.extname(name)))
    .map((name) => path.join(absolute, name))
}

export interface LoadManifestsOptions {
  /**
   * Paths that count as project scope (`.agents/feeds/` directories).
   * Entries loaded from these paths must declare `optional: true` — project
   * manifests offer feeds the model subscribes to; they never impose
   * always-on processes on every session in the tree.
   */
  projectPaths?: string[]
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
  for (const file of unique) {
    const entries = parseManifest(await fs.readFile(file, 'utf8'), file)
    for (const entry of entries) {
      const existing = byName.get(entry.name)
      if (existing) {
        throw new ManifestError(
          `feed "${entry.name}" is defined by both ${existing.source} and ${file}`,
          file,
        )
      }
      if (inProjectScope(file) && !entry.optional) {
        throw new ManifestError(
          `feed "${entry.name}" is mandatory, but project-scope feeds must declare "optional": true — always-on feeds load only from the user config directory or AGENT_FEEDS_PATH`,
          file,
        )
      }
      byName.set(entry.name, entry)
    }
  }
  return [...byName.values()]
}

/** Parse and validate one manifest file's text. */
export function parseManifest(text: string, source: string): FeedEntry[] {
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
  const allowed = new Set(['version', 'feeds'])
  for (const key of Object.keys(root)) {
    if (!allowed.has(key)) throw new ManifestError(`unknown field "${key}"`, source)
  }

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
  return entries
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
  const allowed = new Set(['question', 'min_no_probability', 'command'])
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
    return { question: f.question, minNoProbability: min }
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
