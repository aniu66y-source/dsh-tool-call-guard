/**
 * Live view of the persistent interception counter.
 *
 * The feed is push-only: it yields one opening snapshot and then one snapshot
 * per actually intercepted batch. It owns no timer and performs no polling,
 * and it never writes the count — display refresh choices cannot change
 * counting or persistence. The caller's AbortSignal ends the iteration
 * promptly and releases the counter subscription.
 */

/**
 * Build one stream item. Kept minimal on purpose: only the persisted total is
 * exposed to Clients, never prompts, tool names, session ids, or error text.
 * @param {number} totalBlocked - current count.
 * @returns {{totalBlocked: number}} a fresh JSON-safe snapshot.
 */
export function createStatsSnapshot(totalBlocked) {
  return { totalBlocked }
}

/**
 * Watch the counter for changes.
 *
 * Subscribing before the opening read means an interception that lands while
 * the read is pending is queued rather than lost; snapshots never exceed the
 * opening value twice. Each wakeup or abort resumes a pending wait, so a
 * cancelled consumer (or plugin disposal) never leaves the generator blocked.
 * @param {{read: () => Promise<number>, subscribe: (listener: (value: number) => void) => () => void}} counter - persistent counter.
 * @param {{signal?: AbortSignal}} [options] - cancellation for the stream or its owner.
 * @returns {AsyncGenerator<{totalBlocked: number}, void, void>} opening snapshot followed by one item per interception.
 */
export async function* watchBlockedCount(counter, options = {}) {
  const signal = options?.signal
  if (signal?.aborted) return

  /** @type {number[]} */
  const pending = []
  let wake
  let stopped = false

  const resume = () => {
    if (wake === undefined) return
    const resolve = wake
    wake = undefined
    resolve()
  }
  const onCount = (value) => {
    if (stopped) return
    pending.push(value)
    resume()
  }
  const onAbort = () => {
    stopped = true
    resume()
  }

  const unsubscribe = counter.subscribe(onCount)
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const initial = await counter.read()
    if (stopped || signal?.aborted) return
    let last = initial
    yield createStatsSnapshot(initial)
    while (!stopped && !signal?.aborted) {
      if (pending.length === 0) {
        await new Promise((resolve) => {
          wake = resolve
          if (stopped || signal?.aborted) resume()
        })
        if (stopped || signal?.aborted) return
      }
      while (pending.length > 0) {
        const next = pending.shift()
        if (Number.isSafeInteger(next) && next > last) {
          last = next
          yield createStatsSnapshot(next)
        }
      }
    }
  } finally {
    stopped = true
    unsubscribe()
    signal?.removeEventListener('abort', onAbort)
  }
}
