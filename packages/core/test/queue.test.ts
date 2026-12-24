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

  it('cap eviction skips items the keep predicate holds back (in-flight claims)', () => {
    const held = { text: 'held' }
    const queue = new BoundedQueue<{ text: string }>(2)
    queue.push(held)
    queue.push({ text: 'old' })
    // Overflow: the oldest evictable item is the second one, not the held.
    const outcome = queue.push({ text: 'new' }, (item) => item === held)
    expect(outcome.droppedOldest).toBe(true)
    const drained = queue.drainAllExcept((item) => item === held)
    expect(drained.map((item) => item.text)).toEqual(['new'])
    expect(queue.sizeExcept((item) => item === held)).toBe(0)
    expect(queue.size).toBe(1) // the held item stays queued
  })

  it('push never steals a held item even when every queued item is held (cap exceeded instead)', () => {
    const heldA = { text: 'a' }
    const heldB = { text: 'b' }
    const queue = new BoundedQueue<{ text: string }>(1)
    queue.push(heldA)
    const outcome = queue.push(heldB, (item) => item === heldA || item === heldB)
    expect(outcome.droppedOldest).toBe(false)
    expect(queue.size).toBe(2) // cap temporarily exceeded, nothing lost
    expect(queue.sizeExcept(() => true)).toBe(0)
  })
})
