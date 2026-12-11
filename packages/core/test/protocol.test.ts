import { describe, expect, it } from 'bun:test'

import { BoundedQueue } from '../src/queue.js'
import { escapeXml, parseMessageLine, ProtocolError, renderFeedElement } from '../src/protocol.js'

describe('parseMessageLine', () => {
  it('parses text and from', () => {
    const record = parseMessageLine(
      '{"text": "PR #42 has a new review comment.", "from": "alice"}',
      'inbox',
    )
    expect(record).toEqual({ feed: 'inbox', text: 'PR #42 has a new review comment.', from: 'alice' })
  })

  it('omits from when absent or empty', () => {
    expect(parseMessageLine('{"text":"hi"}', 'f').from).toBeUndefined()
    expect(parseMessageLine('{"text":"hi","from":""}', 'f').from).toBeUndefined()
  })

  it('ignores reserved and unknown fields', () => {
    const record = parseMessageLine('{"text":"hi","id":"9","zzz":1}', 'f')
    expect(record.text).toBe('hi')
  })

  it('rejects missing or empty text', () => {
    expect(() => parseMessageLine('{"from":"a"}', 'f')).toThrow(ProtocolError)
    expect(() => parseMessageLine('{"text":""}', 'f')).toThrow(ProtocolError)
  })

  it('rejects malformed JSON and non-objects', () => {
    expect(() => parseMessageLine('{nope', 'f')).toThrow(ProtocolError)
    expect(() => parseMessageLine('"hi"', 'f')).toThrow(ProtocolError)
    expect(() => parseMessageLine('[]', 'f')).toThrow(ProtocolError)
  })

  it('rejects images in v1', () => {
    expect(() => parseMessageLine('{"image":{"path":"a.png"}}', 'f')).toThrow(/not supported/)
  })

  it('accepts a structured data object (poo #588)', () => {
    const record = parseMessageLine(
      '{"text":"PR updated","from":"bot","data":{"author":"alice","body":"looks good"}}',
      'f',
    )
    expect(record.data).toEqual({ author: 'alice', body: 'looks good' })
  })

  it('rejects non-object data', () => {
    expect(() => parseMessageLine('{"text":"x","data":[1,2]}', 'f')).toThrow(/"data" must be a JSON object/)
    expect(() => parseMessageLine('{"text":"x","data":"nope"}', 'f')).toThrow(/"data" must be a JSON object/)
  })
})

describe('renderFeedElement', () => {
  it('escapes payload content and carries structured data', () => {
    const xml = renderFeedElement({
      feed: 'inbox',
      text: 'a <b>',
      from: 'x&y',
      data: { author: 'ali"ce', body: 'line<1>' },
    })
    expect(xml).toBe(
      '<feed name="inbox" from="x&amp;y"><data>{&quot;author&quot;:&quot;ali\\&quot;ce&quot;,&quot;body&quot;:&quot;line&lt;1&gt;&quot;}</data>a &lt;b&gt;</feed>',
    )
  })

  it('omits from when absent', () => {
    expect(renderFeedElement({ feed: 'f', text: 'hi' })).toBe('<feed name="f">hi</feed>')
  })

  it('escapeXml covers the dangerous set', () => {
    expect(escapeXml('<>&"')).toBe('&lt;&gt;&amp;&quot;')
  })
})

describe('BoundedQueue', () => {
  it('drops the oldest past the cap', () => {
    const queue = new BoundedQueue<number>(2)
    expect(queue.push(1)).toBe(true)
    expect(queue.push(2)).toBe(true)
    expect(queue.push(3)).toBe(false) // 3 delivered; 1 dropped
    expect(queue.size).toBe(2)
    expect(queue.drainAll()).toEqual([2, 3])
    expect(queue.size).toBe(0)
  })

  it('drops everything with a zero cap', () => {
    const queue = new BoundedQueue<number>(0)
    expect(queue.push(1)).toBe(false)
    expect(queue.size).toBe(0)
  })
})
