/**
 * Polls the ops view on a timer, as an external store for React's
 * useSyncExternalStore: the dashboard renders whatever state it holds and
 * never sets state from effects. It starts with the first subscriber and
 * stops with the last. Only the latest snapshot is kept, in memory.
 */

import { type Snapshot, SnapshotError } from '../snapshot'

export type PollState = {
  snapshot: Snapshot | null
  /** Why the last poll failed (the previous snapshot stays). */
  error: string | null
  fetchedAt: number | null
  /** The clock, ticking every second, for "updated 12s ago". */
  now: number
}

export type Poller = {
  subscribe: (listener: () => void) => () => void
  getState: () => PollState
  /** Poll now (one at a time; a poll already running wins). */
  refresh: () => Promise<void>
}

export function createPoller(
  load: (url: string) => Promise<Snapshot>,
  url: string,
  intervalMs: number,
  clock: () => number = Date.now,
): Poller {
  let state: PollState = { snapshot: null, error: null, fetchedAt: null, now: clock() }
  const listeners = new Set<() => void>()
  let timers: ReturnType<typeof setInterval>[] = []
  let busy = false

  const update = (patch: Partial<PollState>) => {
    state = { ...state, ...patch }
    for (const listener of listeners) listener()
  }

  const refresh = async () => {
    if (busy) return
    busy = true
    try {
      const snapshot = await load(url)
      const now = clock()
      update({ snapshot, error: null, fetchedAt: now, now })
    } catch (error) {
      update({ error: error instanceof SnapshotError ? error.message : 'failed to read the ops view' })
    } finally {
      busy = false
    }
  }

  return {
    getState: () => state,
    refresh,
    subscribe(listener) {
      listeners.add(listener)
      if (listeners.size === 1) {
        void refresh()
        timers = [
          setInterval(() => void refresh(), intervalMs),
          setInterval(() => update({ now: clock() }), 1_000),
        ]
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size > 0) return
        for (const timer of timers) clearInterval(timer)
        timers = []
      }
    },
  }
}
