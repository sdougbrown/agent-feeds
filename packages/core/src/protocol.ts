import type { FeedRecord } from './types.js'

export const MAX_LINE_BYTES = 1024 * 1024 // 1 MiB

export class ProtocolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProtocolError'
  }
}

/**
 * Parse one stdout line from a feed command into a message record.
 *
 * The v1 protocol is one JSON object per line: `{"text": "...", "from": "..."}`.
 * `text` is required; `from` is optional; `id` is reserved and ignored;
 * unknown fields are ignored; images are not supported in v1.
 *
 * Blank lines are skipped by the caller. Any other violation throws a
 * ProtocolError, which fails the feed's attempt.
 */
export function parseMessageLine(line: string, feedName: string): FeedRecord {
  if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
    throw new ProtocolError(`line exceeds ${MAX_LINE_BYTES} bytes`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch (error) {
    throw new ProtocolError(`malformed JSON: ${(error as Error).message}`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ProtocolError('message must be a JSON object')
  }
  const obj = parsed as Record<string, unknown>
  if (obj.image !== undefined) {
    throw new ProtocolError('"image" is not supported in v1')
  }
  if (typeof obj.text !== 'string' || obj.text === '') {
    throw new ProtocolError('"text" is required and must be a non-empty string')
  }
  if (obj.from !== undefined && typeof obj.from !== 'string') {
    throw new ProtocolError('"from" must be a string')
  }
  const record: FeedRecord = { feed: feedName, text: obj.text }
  if (typeof obj.from === 'string' && obj.from !== '') record.from = obj.from
  return record
}

/** XML-escape a value so payload content cannot close a `<feed>` element. */
export function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

/**
 * Render an event as the `<feed name="..." from="...">` element delivered to
 * a model. `name` may already carry scope suffixes for scoped subscriptions.
 */
export function renderFeedElement(record: FeedRecord): string {
  const from = record.from ? ` from="${escapeXml(record.from)}"` : ''
  return `<feed name="${escapeXml(record.feed)}"${from}>${escapeXml(record.text)}</feed>`
}
