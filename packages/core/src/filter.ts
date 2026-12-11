import { spawn } from 'node:child_process'

import type { FeedRecord } from './types.js'

export const MAX_RECORD_BYTES = 1024 * 1024 // per record, input and output
export const MAX_TOTAL_BYTES = 4 * 1024 * 1024
export const MAX_RECORDS = 256
export const FILTER_TIMEOUT_MS = 30_000

export class FilterError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FilterError'
  }
}

/** Default cap on the JSON decision state sent to a question-filter decider (poo #588). */
export const DECIDER_STATE_MAX_BYTES = 16 * 1024

/** The nested state a question-filter decider reads: poo #588's shape. */
export type DeciderState = {
  feed: string
  from?: string
  text: string
  data?: Record<string, unknown>
  truncated?: boolean
}

/**
 * Build the decider state for one record: `{feed, from, text, data}` where
 * `data` carries only the filter's allowlisted top-level keys (an omitted or
 * empty allowlist sends none). The whole state is capped at `maxBytes` —
 * oversized state is shortened and still screened, marked `truncated: true`
 * so the decider knows it read a partial record. Truncation drops fields or
 * shortens string values; it never cuts the serialized JSON mid-object.
 */
export function buildDeciderState(
  record: FeedRecord,
  allowlist: string[] | undefined,
  maxBytes = DECIDER_STATE_MAX_BYTES,
): DeciderState {
  let data: Record<string, unknown> | undefined
  if (record.data && allowlist && allowlist.length > 0) {
    data = {}
    for (const key of allowlist) {
      if (key in record.data) data[key] = record.data[key]
    }
  }

  const state: DeciderState = {
    feed: record.feed,
    ...(record.from ? { from: record.from } : {}),
    text: record.text,
    ...(data && Object.keys(data).length > 0 ? { data } : {}),
  }

  if (Buffer.byteLength(JSON.stringify(state), 'utf8') <= maxBytes) return state

  // Over cap: shorten and mark. Drop data fields first, then shorten string
  // values, so the state stays a valid JSON object throughout.
  let truncated = false
  if (data) {
    for (const key of Object.keys(data)) {
      delete data[key]
      truncated = true
      if (Buffer.byteLength(JSON.stringify(state), 'utf8') <= maxBytes) {
        return { ...state, truncated }
      }
    }
    // Even the empty object was over cap; drop data entirely.
    delete (state as { data?: Record<string, unknown> }).data
    truncated = true
    if (Buffer.byteLength(JSON.stringify(state), 'utf8') <= maxBytes) {
      return { ...state, truncated }
    }
  }

  // Shorten the text itself, reserving room for the marker.
  const marker = '…'
  let text = state.text
  while (text.length > 0 &&
         Buffer.byteLength(JSON.stringify({ ...state, text, truncated }), 'utf8') > maxBytes) {
    text = text.slice(0, Math.max(0, Math.floor(text.length / 2))) + marker
    truncated = true
  }
  return { ...state, text, truncated }
}

/**
 * Run a command filter over one source record. The source JSON record is
 * written to the filter's stdin; the filter writes JSON record objects to
 * stdout (compact or pretty-printed). Empty stdout drops the record; multiple
 * objects fan one source record out into many.
 *
 * Fails closed: a nonzero exit, invalid JSON output, or exceeding a cap
 * throws a FilterError. Callers suspend the feed on FilterError.
 */
export async function runCommandFilter(
  command: string[],
  record: FeedRecord,
  options: { cwd?: string; env?: Record<string, string> },
): Promise<FeedRecord[]> {
  const child = spawn(command[0]!, command.slice(1), {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  const stdoutChunks: Buffer[] = []
  const stderrChunks: Buffer[] = []
  let totalBytes = 0
  let stdoutBytes = 0

  child.stdout!.on('data', (chunk: Buffer) => {
    stdoutBytes += chunk.length
    if (stdoutBytes > MAX_TOTAL_BYTES) {
      child.kill('SIGKILL')
      return
    }
    stdoutChunks.push(chunk)
  })
  child.stderr!.on('data', (chunk: Buffer) => {
    stderrChunks.push(chunk)
  })

  let stdinError: Error | undefined
  child.stdin!.on('error', (error: Error) => {
    stdinError = error
  })
  child.stdin!.end(JSON.stringify(record) + '\n')

  const timedOut = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      resolve(true)
    }, FILTER_TIMEOUT_MS)
    child.on('close', () => {
      clearTimeout(timer)
      resolve(false)
    })
    child.on('error', () => {
      clearTimeout(timer)
      resolve(false)
    })
  })

  if (stdinError) {
    throw new FilterError(`filter stdin failed: ${stdinError.message}`)
  }
  if (timedOut) {
    throw new FilterError(`filter exceeded ${FILTER_TIMEOUT_MS}ms`)
  }
  const stderr = Buffer.concat(stderrChunks).toString('utf8')
  if (child.exitCode !== 0) {
    throw new FilterError(
      `filter exited ${child.exitCode ?? 'with error'}${stderr ? `: ${stderr.slice(0, 2000)}` : ''}`,
    )
  }

  const stdout = Buffer.concat(stdoutChunks).toString('utf8')
  if (stdoutBytes > MAX_TOTAL_BYTES) {
    throw new FilterError(`filter output exceeds ${MAX_TOTAL_BYTES} bytes`)
  }
  if (stdout.trim() === '') return []

  const text = stdout.trim()
  let objects: unknown[]
  try {
    // Accept a single JSON value: an object or an array of objects.
    const parsed: unknown = JSON.parse(text)
    objects = Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    // Otherwise treat stdout as a stream of JSON records, one per line
    // (compact or pretty-printed single-line records).
    objects = []
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch (error) {
        throw new FilterError(`filter output is not valid JSON: ${(error as Error).message}`)
      }
      objects.push(parsed)
    }
  }
  if (objects.length > MAX_RECORDS) {
    throw new FilterError(`filter produced more than ${MAX_RECORDS} records`)
  }

  const out: FeedRecord[] = []
  for (const item of objects) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new FilterError('filter record must be a JSON object')
    }
    const obj = item as Record<string, unknown>
    if (typeof obj.text !== 'string' || obj.text === '') {
      throw new FilterError('filter record requires a non-empty "text"')
    }
    if (Buffer.byteLength(obj.text, 'utf8') > MAX_RECORD_BYTES) {
      throw new FilterError(`filter record exceeds ${MAX_RECORD_BYTES} bytes`)
    }
    if (obj.data !== undefined &&
        (typeof obj.data !== 'object' || obj.data === null || Array.isArray(obj.data))) {
      throw new FilterError('filter record "data" must be a JSON object')
    }
    const outRecord: FeedRecord = { feed: record.feed, text: obj.text }
    if (typeof obj.from === 'string' && obj.from !== '') outRecord.from = obj.from
    if (obj.data !== undefined) outRecord.data = obj.data as Record<string, unknown>
    // Image passthrough, same degrade-as-marker contract as the protocol.
    if (typeof obj.image === 'object' && obj.image !== null && !Array.isArray(obj.image)) {
      const image = obj.image as Record<string, unknown>
      if (typeof image.path === 'string' && image.path !== '') {
        outRecord.image = { path: image.path }
        if (typeof image.media === 'string' && image.media !== '') {
          outRecord.image.media = image.media
        }
      }
    }
    out.push(outRecord)
  }
  return out
}
