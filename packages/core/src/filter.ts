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
    const outRecord: FeedRecord = { feed: record.feed, text: obj.text }
    if (typeof obj.from === 'string' && obj.from !== '') outRecord.from = obj.from
    out.push(outRecord)
  }
  return out
}

export function totalBytesOf(chunks: Buffer[]): number {
  return chunks.reduce((sum, chunk) => sum + chunk.length, 0)
}
