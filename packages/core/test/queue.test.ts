import { describe, expect, it } from 'bun:test'

import { BoundedQueue } from '../src/queue.js'

describe('BoundedQueue', () => {
  it('removes a claimed item by identity while later items stay queued', () => {
    const queue = new BoundedQueue<string>(8)
    queue.push('a')
    queue.push('b')
    queue.push('c')
    expect(queue.remove('b')).toBe(true)
    expect(queue.drainAll()).toEqual(['a', 'c'])
  })

  it('removing an absent value returns false without touching the queue', () => {
    const queue = new BoundedQueue<string>(8)
    queue.push('a')
    expect(queue.remove('missing')).toBe(false)
    expect(queue.drainAll()).toEqual(['a'])
  })

  it('removes the exact object passed, not a deep-equal twin (identity, not equality)', () => {
    const queue = new BoundedQueue<{ text: string }>(8)
    const first = { text: 'same' }
    const second = { text: 'same' }
    queue.push(first)
    queue.push(second)
    expect(queue.remove(second)).toBe(true)
    const drained = queue.drainAll()
    expect(drained).toHaveLength(1)
    expect(drained[0]).toBe(first)
  })
})
