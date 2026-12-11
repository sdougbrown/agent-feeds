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
 * The v1 protocol is one JSON object per line: `{"text": "...", "from": "..."}`,
 * with an optional structured `data` object (poo #588: derivation stays with
 * the producer). `text` is required; `from` is optional; `id` is reserved and
 * ignored; unknown fields are ignored; images are not supported in v1.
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
  if (obj.data !== undefined &&
      (typeof obj.data !== 'object' || obj.data === null || Array.isArray(obj.data))) {
    throw new ProtocolError('"data" must be a JSON object')
  }
  const record: FeedRecord = { feed: feedName, text: obj.text }
  if (typeof obj.from === 'string' && obj.from !== '') record.from = obj.from
  if (obj.data !== undefined) record.data = obj.data as Record<string, unknown>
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
 * a model. Structured `data` (poo #588) rides inside as an escaped nested
 * `<data>` element so the model sees the derivation alongside the text.
 */
export function renderFeedElement(record: FeedRecord): string {
  const from = record.from ? ` from="${escapeXml(record.from)}"` : ''
  const data = record.data
    ? `<data>${escapeXml(JSON.stringify(record.data))}</data>`
    : ''
  return `<feed name="${escapeXml(record.feed)}"${from}>${data}${escapeXml(record.text)}</feed>`
}
