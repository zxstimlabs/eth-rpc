/**
 * The `status` and `load` reports: a snapshot's summary as plain data, ready
 * for incur to print as a table for people or JSON/TOON for agents.
 * Latencies are labels ("≤250ms"), times ISO strings.
 */

import { clock, duration, latency } from './format'
import type { Snapshot } from './snapshot'
import {
  activityOf,
  type ChainLoad,
  type HourActivity,
  problemsOf,
  type Route,
  type StatusClasses,
  type Today,
  todayOf,
  windowOf,
} from './summary'

const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000

type ChainRow = {
  chain: string
  calls: number
  keyless: number
  billed: number
  upstreamFailures: number
  p50: string
  p95: string
}

const chainRow = (c: ChainLoad): ChainRow => ({
  chain: c.chain,
  calls: c.calls,
  keyless: c.keyless,
  billed: c.billed,
  upstreamFailures: c.failures['5xx'] + c.failures['429'] + c.failures.unreachable,
  p50: latency(c.p50),
  p95: latency(c.p95),
})

export type StatusReport = {
  service: string
  version: string
  /** Time since the server process started (counts reset then). */
  up: string
  healthy: boolean
  health: { redis: boolean; postgres: boolean }
  problems: string[]
  lastMinute: { at: string; calls: number; peakInFlight: number; status: Record<Route, StatusClasses>; chains: ChainRow[] } | null
  lastHour: { from: string; calls: number; peakInFlight: number; chains: ChainRow[]; activity: HourActivity } | null
  today: Today
  billing: Snapshot['billing']
}

export function statusReport(s: Snapshot, budget: number): StatusReport {
  const problems = problemsOf(s, budget)
  const minute = windowOf(s.minutes.slice(-1), MINUTE_MS)
  const lastHour = s.hours.at(-1)
  const hour = lastHour ? windowOf([lastHour], HOUR_MS) : null
  return {
    service: s.service,
    version: s.version,
    up: duration(Date.parse(s.now) - Date.parse(s.startedAt)),
    healthy: !problems.some((p) => p.severity === 'error'),
    health: s.health,
    problems: problems.map((p) => `${p.severity}: ${p.message}`),
    lastMinute: minute && {
      at: clock(minute.from),
      calls: minute.calls,
      peakInFlight: minute.peakInFlight,
      status: minute.status,
      chains: minute.chains.map(chainRow),
    },
    lastHour:
      hour && lastHour
        ? {
            from: hour.from,
            calls: hour.calls,
            peakInFlight: hour.peakInFlight,
            chains: hour.chains.map(chainRow),
            activity: activityOf([lastHour]),
          }
        : null,
    today: todayOf(s, budget),
    billing: s.billing,
  }
}

export type LoadRow = {
  start: string
  calls: number
  keyless: number
  billed: number
  '2xx': number
  '4xx': number
  '5xx': number
  upstreamFailures: number
  p95: string
  peakInFlight: number
}

/** One row per bucket (oldest first), optionally for one chain only. */
export function loadRows(s: Snapshot, window: 'minutes' | 'hours', last: number, chain?: string): LoadRow[] {
  const buckets = s[window].slice(-last)
  const size = window === 'minutes' ? MINUTE_MS : HOUR_MS
  return buckets.map((b) => {
    const w = windowOf([b], size)
    const rows = (w?.chains ?? []).filter((c) => chain === undefined || c.chain === chain)
    const sum = (pick: (c: ChainLoad) => number) => rows.reduce((total, c) => total + pick(c), 0)
    const status = w ? [w.status.keyless, w.status.billed] : []
    const statusSum = (k: keyof StatusClasses) => status.reduce((total, x) => total + x[k], 0)
    return {
      start: b.start,
      calls: sum((c) => c.calls),
      keyless: sum((c) => c.keyless),
      billed: sum((c) => c.billed),
      // Status classes are per route, not per chain: shown for all chains.
      '2xx': statusSum('2xx'),
      '4xx': statusSum('4xx'),
      '5xx': statusSum('5xx'),
      upstreamFailures: sum((c) => c.failures['5xx'] + c.failures['429'] + c.failures.unreachable),
      p95: chain === undefined ? latency(worst(rows.map((c) => c.p95))) : latency(rows[0]?.p95 ?? null),
      peakInFlight: b.peakInFlight,
    }
  })
}

/** The slowest of some percentiles (null when none). */
const worst = (values: (number | null)[]): number | null =>
  values.reduce<number | null>((max, v) => (v === null ? max : max === null ? v : Math.max(max, v)), null)
