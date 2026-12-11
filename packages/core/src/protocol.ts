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
 * the producer) and an optional `image` reference (poo's `{path, media}`,
 * degraded to a delivery marker rather than a fault). `text` is required;
 * `from` is optional; `id` is reserved and ignored; unknown fields are
 * ignored.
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
  // poo's image shape ({path, media}), degraded rather than fatal: a
  // well-formed reference rides along as a text marker; anything else is
  // stripped. An image must never kill the feed attempt — producers advance
  // their cursors on queue, so a faulted attempt loses the message for good.
  if (typeof obj.image === 'object' && obj.image !== null && !Array.isArray(obj.image)) {
    const image = obj.image as Record<string, unknown>
    if (typeof image.path === 'string' && image.path !== '') {
      record.image = { path: image.path }
      if (typeof image.media === 'string' && image.media !== '') {
        record.image.media = image.media
      }
    }
  }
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
 * `<data>` element; a degraded image reference (poo's `{path, media}` shape)
 * becomes an escaped `[image: <path>]` marker in the body.
 */
export function renderFeedElement(record: FeedRecord): string {
  const from = record.from ? ` from="${escapeXml(record.from)}"` : ''
  const data = record.data
    ? `<data>${escapeXml(JSON.stringify(record.data))}</data>`
    : ''
  const image = record.image ? ` [image: ${escapeXml(record.image.path)}]` : ''
  return `<feed name="${escapeXml(record.feed)}"${from}>${data}${escapeXml(record.text)}${image}</feed>`
}
