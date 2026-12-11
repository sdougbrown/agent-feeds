/**
 * Shared types for the agent-feeds runtime.
 *
 * The manifest schema mirrors poo's feeds manifests (v1, core subset):
 * see docs/manifests.md for the reference.
 */

export const FEED_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/

export type OnIdle = 'wake' | 'hold'

/**
 * Filter declared on a feed entry. Exactly one of `question` or `command`
 * may be set; the manifest loader rejects files that set both or neither.
 */
export interface FilterSpec {
  /** Question-filter predicate: phrase it so TRUE means deliver. */
  question?: string
  /** Threshold for the question filter: 0.5 < p <= 1. */
  minNoProbability?: number
  /** Command filter: external process that transforms or drops records. */
  command?: string[]
}

/** A feed entry exactly as written in a manifest file (snake_case keys). */
export interface RawFeedEntry {
  description?: unknown
  command?: unknown
  env?: unknown
  restart?: unknown
  on_idle?: unknown
  max_pending?: unknown
  filter?: unknown
  optional?: unknown
  scope?: unknown
  [key: string]: unknown
}

/** One declared scope field: a string with an optional regex pattern. */
export interface ScopeField {
  type: 'string'
  pattern?: string
}

/** A feed manifest file's top-level envelope. */
export interface RawFeedManifest {
  version?: unknown
  feeds?: unknown
  commands?: unknown
  [key: string]: unknown
}

/** A validated, normalized feed entry (camelCase). */
export interface FeedEntry {
  name: string
  description: string
  command: string[]
  env: Record<string, string>
  restart: boolean
  onIdle: OnIdle
  maxPending: number
  filter?: FilterSpec
  /** When true, the feed starts only via a subscribe call. */
  optional: boolean
  /** Declared scope schema; present only on optional feeds. */
  scope?: Record<string, ScopeField>
  /** File (or `command:` source) the entry was loaded from. */
  source: string
}

/** One message parsed from a feed command's stdout line. */
export interface FeedRecord {
  feed: string
  text: string
  from?: string
}

/** A record that has passed filtering and entered the delivery queue. */
export interface FeedEvent extends FeedRecord {
  receivedAt: string
}

export type FeedState =
  | 'starting'
  | 'running'
  | 'restarting'
  | 'suspended'
  | 'faulted'
  | 'stopped'

export interface FeedStatusRow {
  name: string
  /** The instance key: the feed name for manifest feeds, `feed:<name>[...]` for subscribed instances. */
  id: string
  description: string
  state: FeedState
  lastError?: string
  pid?: number
  queued: number
  restarts: number
}

/** One resolved env-var form: literal, `env:NAME`, `env?:NAME`, `session:id`, `scope:NAME`. */
export interface EnvResolutionContext {
  sessionId?: string
  /** Scrubbed host environment `env:` references resolve against. */
  hostEnv: Record<string, string | undefined>
  /** Subscription scope values `scope:NAME` references resolve against. */
  scope?: Record<string, string>
}

export type QuestionDecider = (
  feed: string,
  question: string,
  record: FeedRecord,
) => Promise<boolean | null>

export interface RunnerLogger {
  (level: 'debug' | 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>): void
}
