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

  /** Push a value; returns false when the value itself was dropped. */
  push(value: T): boolean {
    if (this.cap === 0) return false
    let delivered = true
    while (this.items.length >= this.cap) {
      this.items.shift()
      delivered = false
    }
    this.items.push(value)
    return delivered
  }

  drainAll(): T[] {
    const out = this.items
    this.items = []
    return out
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
