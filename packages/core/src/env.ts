import type { EnvResolutionContext } from './types.js'

export class EnvResolutionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EnvResolutionError'
  }
}

/**
 * Resolve a manifest `env` map into concrete values.
 *
 * Value forms:
 * - a literal string is used as-is
 * - `env:NAME` requires NAME in the scrubbed host environment
 * - `env?:NAME` is omitted when NAME is absent from the host environment
 * - `session:id` resolves to the session's native ID
 * - `scope:NAME` resolves to the subscription's scope value for NAME
 *
 * Unresolved required references throw before the feed command starts.
 */
export function resolveEnv(
  entryName: string,
  entryEnv: Record<string, string>,
  context: EnvResolutionContext,
): Record<string, string> {
  const resolved: Record<string, string> = {}
  for (const [key, value] of Object.entries(entryEnv)) {
    if (value === 'session:id') {
      if (!context.sessionId) {
        throw new EnvResolutionError(
          `feed "${entryName}": env "${key}" references session:id but no session ID is set`,
        )
      }
      resolved[key] = context.sessionId
      continue
    }
    if (value.startsWith('scope:')) {
      const field = value.slice('scope:'.length)
      const scopeValue = context.scope?.[field]
      if (scopeValue === undefined) {
        throw new EnvResolutionError(
          `feed "${entryName}": env "${key}" references scope:${field} but no scope value is bound`,
        )
      }
      resolved[key] = scopeValue
      continue
    }
    const optional = value.startsWith('env?:')
    const prefix = optional ? 'env?:' : 'env:'
    if (value.startsWith(prefix)) {
      const name = value.slice(prefix.length)
      const host = context.hostEnv[name]
      if (host === undefined) {
        if (optional) continue
        throw new EnvResolutionError(
          `feed "${entryName}": env "${key}" references missing environment variable ${name}`,
        )
      }
      resolved[key] = host
      continue
    }
    resolved[key] = value
  }
  return resolved
}

/**
 * The benign environment a feed command inherits, before the manifest's own
 * `env` entries are merged on top. Deliberately narrow: the host's full
 * environment is never passed through unasked.
 */
const BENIGN_ENV_KEYS = [
  'HOME',
  'LANG',
  'LC_ALL',
  'PATH',
  'SHELL',
  'TMPDIR',
  'TZ',
  'USER',
] as const

export function benignEnv(hostEnv: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of BENIGN_ENV_KEYS) {
    const value = hostEnv[key]
    if (value !== undefined) env[key] = value
  }
  return env
}
