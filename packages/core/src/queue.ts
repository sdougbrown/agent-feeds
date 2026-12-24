/** Result of {@link BoundedQueue.push}: whether the value itself entered the
 * queue, and whether the cap forced an older item out to make room. */
export interface PushOutcome {
  /** True when the value itself is queued. False only when the cap is 0. */
  enqueued: boolean
  /** True when the cap dropped the oldest item to fit this value. */
  droppedOldest: boolean
}

/**
 * A bounded FIFO queue that drops the oldest entry past its cap,
 * matching poo's `max_pending` semantics.
 */
export class BoundedQueue<T> {
  private items: T[] = []

  constructor(readonly cap: number) {}

  get size(): number {
    return this.items.length
  }

  push(value: T, keep?: (existing: T) => boolean): PushOutcome {
    if (this.cap === 0) return { enqueued: false, droppedOldest: false }
    let droppedOldest = false
    while (this.items.length >= this.cap) {
      const index = this.oldestEvictableIndex(keep)
      if (index === -1) {
        // Every queued item is held back (an async push claim owns it):
        // exceed the cap rather than steal an event the claim will
        // consume or return — eviction must respect the same ownership
        // drains do.
        break
      }
      this.items.splice(index, 1)
      droppedOldest = true
    }
    this.items.push(value)
    return { enqueued: true, droppedOldest }
  }

  /** Index of the oldest item the `keep` predicate does not hold back, or
   * -1 when every item is held. */
  private oldestEvictableIndex(keep?: (item: T) => boolean): number {
    for (let i = 0; i < this.items.length; i++) {
      if (!keep || !keep(this.items[i]!)) return i
    }
    return -1
  }

  drainAll(): T[] {
    const out = this.items
    this.items = []
    return out
  }

  /** Drain every item the `keep` predicate does not hold back. Held-back
   * items stay queued, in order — used for push claims still in flight. */
  drainAllExcept(keep: (item: T) => boolean): T[] {
    const out: T[] = []
    const remaining: T[] = []
    for (const item of this.items) {
      if (keep(item)) remaining.push(item)
      else out.push(item)
    }
    this.items = remaining
    return out
  }

  sizeExcept(keep: (item: T) => boolean): number {
    let count = 0
    for (const item of this.items) {
      if (!keep(item)) count += 1
    }
    return count
  }

  peekLast(): T | undefined {
    return this.items.at(-1)
  }

  /** Remove and return the most recent item (a push consumer claiming delivery). */
  removeLast(): T | undefined {
    return this.items.pop()
  }

  /**
   * Remove a specific item by identity. An async push consumer resolves its
   * claim after later items have queued, so removal cannot assume recency.
   */
  remove(value: T): boolean {
    const index = this.items.indexOf(value)
    if (index === -1) return false
    this.items.splice(index, 1)
    return true
  }

  clear(): void {
    this.items = []
  }
}
