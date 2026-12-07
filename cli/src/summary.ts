/**
 * What a snapshot says, worked out: load per chain, latency percentiles,
 * today's totals against the budgets, and what looks wrong. Pure functions
 * over the decoded snapshot (snapshot.ts), so commands and the TUI agree.
 *
 * Count keys are "<metric>.<label>" (README "Monitoring — the ops view").
 * Metric names contain dots too, so labels are read by known prefixes.
 */

import type { Bucket, Snapshot } from './snapshot'

/**
 * Upstream calls a day the provider's plan covers: Alchemy Free is 30M
 * compute units a month, about 40,000 calls a day at ~25 CU per call, shared
 * by production and develop (src/config/rpc.ts).
 */
export const DEFAULT_DAILY_BUDGET = 40_000

/** The server's latency buckets (src/config/ops.ts), in order. */
const LATENCY_BOUNDS = [50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000] as const

export type Route = 'keyless' | 'billed'
export type StatusClasses = { '2xx': number; '4xx': number; '5xx': number }

export type ChainLoad = {
  chain: string
  calls: number
  keyless: number
  billed: number
  /** Upstream failures: 5xx, 429, unreachable. */
  failures: { '5xx': number; '429': number; unreachable: number }
  /** Upper bound of the bucket holding the 50th/95th percentile, in ms; null: no samples, Infinity: over 10 s. */
  p50: number | null
  p95: number | null
}

export type Window = {
  /** Start of the first bucket and end of the last. */
  from: string
  to: string
  calls: number
  chains: ChainLoad[]
  status: Record<Route, StatusClasses>
  peakInFlight: number
}

export type HourActivity = {
  register: Record<string, number>
  balanceReads: number
  revokes: number
  scans: { scanned: number; recent: number; rationed: number; chainFailed: number }
  credited: { payments: number; credits: number }
  freeLimited: { minute: number; day: number; total: number }
  outOfCredits: number
  unavailable: { redis: number; billing: number }
  errors: number
  scanUpstreamCalls: number
}

// --- Reading counts ---------------------------------------------------------------

/** Sum of `counts` over buckets. */
const merge = (buckets: Bucket[]): Map<string, number> => {
  const total = new Map<string, number>()
  for (const b of buckets) {
    for (const [key, n] of Object.entries(b.counts)) total.set(key, (total.get(key) ?? 0) + n)
  }
  return total
}

/** Labels under `metric.` → count (e.g. "rpc.calls" → "keyless.base" → 12). */
const labels = (counts: Map<string, number>, metric: string): Map<string, number> => {
  const out = new Map<string, number>()
  const prefix = `${metric}.`
  for (const [key, n] of counts) {
    if (key.startsWith(prefix)) out.set(key.slice(prefix.length), n)
  }
  return out
}

const get = (counts: Map<string, number>, key: string) => counts.get(key) ?? 0

/** Sum of the counts whose label passes `test`. */
const sumWhere = (map: Map<string, number>, test: (label: string) => boolean = () => true) =>
  [...map].reduce((sum, [label, n]) => (test(label) ? sum + n : sum), 0)

/** "a.b.c" → ["a.b", "c"]: a label's last part, after the chain or route name. */
const splitLast = (label: string): [string, string] => {
  const i = label.lastIndexOf('.')
  return i < 0 ? [label, ''] : [label.slice(0, i), label.slice(i + 1)]
}

/** "a.b.c" → ["a", "b.c"]. */
const splitFirst = (label: string): [string, string] => {
  const i = label.indexOf('.')
  return i < 0 ? [label, ''] : [label.slice(0, i), label.slice(i + 1)]
}

const classOf = (status: string): keyof StatusClasses | undefined => {
  const c = status[0]
  return c === '2' ? '2xx' : c === '4' ? '4xx' : c === '5' ? '5xx' : undefined
}

/** The upper bound (ms) of the bucket holding quantile `q`, from "leN"/"inf" bucket counts. */
export const percentile = (histogram: Map<string, number>, q: number): number | null => {
  let n = 0
  for (const v of histogram.values()) n += v
  if (n === 0) return null
  let seen = 0
  for (const bound of LATENCY_BOUNDS) {
    seen += histogram.get(`le${bound}`) ?? 0
    if (seen >= q * n) return bound
  }
  return Infinity
}

// --- Windows ---------------------------------------------------------------------

/** Load over `buckets` (minutes or hours), per chain, busiest first. */
export function windowOf(buckets: Bucket[], bucketMs: number): Window | null {
  const first = buckets[0]
  const last = buckets.at(-1)
  if (!first || !last) return null
  const counts = merge(buckets)

  const chains = new Map<string, ChainLoad>()
  const chain = (name: string): ChainLoad => {
    let c = chains.get(name)
    if (!c) {
      c = { chain: name, calls: 0, keyless: 0, billed: 0, failures: { '5xx': 0, '429': 0, unreachable: 0 }, p50: null, p95: null }
      chains.set(name, c)
    }
    return c
  }
  for (const [label, n] of labels(counts, 'rpc.calls')) {
    const [route, name] = splitFirst(label)
    const c = chain(name)
    c.calls += n
    if (route === 'keyless') c.keyless += n
    if (route === 'billed') c.billed += n
  }
  for (const [label, n] of labels(counts, 'rpc.upstream')) {
    const [name, kind] = splitLast(label)
    if (kind === '5xx' || kind === '429' || kind === 'unreachable') chain(name).failures[kind] += n
  }
  const histograms = new Map<string, Map<string, number>>()
  for (const [label, n] of labels(counts, 'rpc.latency')) {
    const [name, bound] = splitLast(label)
    const h = histograms.get(name) ?? new Map<string, number>()
    h.set(bound, (h.get(bound) ?? 0) + n)
    histograms.set(name, h)
  }
  for (const [name, h] of histograms) {
    const c = chain(name)
    c.p50 = percentile(h, 0.5)
    c.p95 = percentile(h, 0.95)
  }

  const status: Record<Route, StatusClasses> = {
    keyless: { '2xx': 0, '4xx': 0, '5xx': 0 },
    billed: { '2xx': 0, '4xx': 0, '5xx': 0 },
  }
  for (const [label, n] of labels(counts, 'rpc.http')) {
    const [route, code] = splitFirst(label)
    // Per minute the server sends classes ("2xx"); per hour, exact codes ("200").
    const cls = classOf(code)
    if ((route === 'keyless' || route === 'billed') && cls) status[route][cls] += n
  }

  const list = [...chains.values()].toSorted((a, b) => b.calls - a.calls || a.chain.localeCompare(b.chain))
  return {
    from: first.start,
    to: new Date(Date.parse(last.start) + bucketMs).toISOString(),
    calls: list.reduce((sum, c) => sum + c.calls, 0),
    chains: list,
    status,
    peakInFlight: Math.max(...buckets.map((b) => b.peakInFlight)),
  }
}

/** Account, billing and error activity in hour buckets. */
export function activityOf(hours: Bucket[]): HourActivity {
  const counts = merge(hours)
  const http = labels(counts, 'http')
  const scan = labels(counts, 'scan')
  return {
    register: Object.fromEntries(labels(counts, 'account.register')),
    balanceReads: sumWhere(http, (l) => splitLast(l)[0] === 'account.balance'),
    revokes: sumWhere(http, (l) => l === 'account.revoke.204'),
    scans: {
      scanned: get(scan, 'scanned'),
      recent: get(scan, 'recent'),
      rationed: get(scan, 'rationed'),
      chainFailed: sumWhere(labels(counts, 'scan.chain_failed')) + sumWhere(labels(counts, 'scan.wrong_chain')),
    },
    credited: { payments: get(counts, 'credited.payments'), credits: get(counts, 'credited.credits') },
    freeLimited: {
      minute: get(counts, 'rpc.free.limited.minute'),
      day: get(counts, 'rpc.free.limited.day'),
      total: get(counts, 'rpc.free.limited.total'),
    },
    outOfCredits: get(counts, 'rpc.out_of_credits'),
    unavailable: { redis: get(counts, 'unavailable.redis'), billing: get(counts, 'unavailable.billing') },
    errors: sumWhere(labels(counts, 'errors')) + get(counts, 'errors'),
    scanUpstreamCalls: get(counts, 'scan.upstream_calls'),
  }
}

// --- Today and the budgets ------------------------------------------------------------

export type Today = {
  /** Where this count starts: midnight UTC, or the process start if later. */
  since: string
  /** Upstream calls this stack made today (proxied + scans), as far as the snapshot shows. */
  upstreamCalls: number
  budget: number
  free: { used: number; limit: number } | null
}

const HOUR_MS = 3_600_000
const MINUTE_MS = 60_000

/** JSON-RPC calls the proxy sent upstream (both routes, every chain). */
const proxied = (counts: Map<string, number>) => sumWhere(labels(counts, 'rpc.calls'))

/**
 * Today's upstream calls: completed hours since midnight UTC, plus the
 * completed minutes of the current hour (their scan calls aren't shown per
 * minute, so those few are missing until the hour completes).
 */
export function todayOf(s: Snapshot, budget = DEFAULT_DAILY_BUDGET): Today {
  const now = Date.parse(s.now)
  const midnight = now - (now % (24 * HOUR_MS))
  const hourStart = now - (now % HOUR_MS)
  const hours = merge(s.hours.filter((h) => Date.parse(h.start) >= midnight))
  const minutes = merge(s.minutes.filter((m) => Date.parse(m.start) >= hourStart))
  return {
    since: new Date(Math.max(midnight, Date.parse(s.startedAt))).toISOString(),
    upstreamCalls: proxied(hours) + get(hours, 'scan.upstream_calls') + proxied(minutes),
    budget,
    free: s.freeCallsToday && { used: s.freeCallsToday.used, limit: s.freeCallsToday.limit },
  }
}

// --- What looks wrong -----------------------------------------------------------------

export type Problem = { severity: 'error' | 'warning'; message: string }

/** Thresholds for `problemsOf`. */
export const THRESHOLDS = {
  /** Share of the free total or the upstream budget used today that's worth a warning. */
  budgetWarn: 0.9,
  /** A chain's upstream failure rate over the last 5 minutes worth a warning, once it has enough calls to judge. */
  failureRate: 0.05,
  minCallsToJudge: 20,
}

export function problemsOf(s: Snapshot, budget = DEFAULT_DAILY_BUDGET): Problem[] {
  const out: Problem[] = []
  if (!s.health.redis) out.push({ severity: 'error', message: 'Redis is down: every request gets a 503' })
  if (!s.health.postgres) out.push({ severity: 'error', message: 'Postgres is down: billing answers 503' })

  const today = todayOf(s, budget)
  if (today.free && today.free.used >= THRESHOLDS.budgetWarn * today.free.limit) {
    out.push({ severity: 'warning', message: `free tier at ${pct(today.free.used, today.free.limit)} of today's total` })
  }
  if (today.upstreamCalls >= THRESHOLDS.budgetWarn * budget) {
    out.push({ severity: 'warning', message: `upstream calls today at ${pct(today.upstreamCalls, budget)} of the ${budget.toLocaleString('en-US')} budget` })
  }

  // Judged per chain: one failed call on a quiet chain isn't a failure rate.
  for (const c of windowOf(s.minutes.slice(-5), MINUTE_MS)?.chains ?? []) {
    const failed = c.failures['5xx'] + c.failures['429'] + c.failures.unreachable
    if (c.calls >= THRESHOLDS.minCallsToJudge && failed / c.calls > THRESHOLDS.failureRate) {
      out.push({ severity: 'warning', message: `${c.chain}: ${failed} of ${c.calls} upstream calls failed in the last 5 minutes` })
    }
  }

  const lastHour = s.hours.at(-1)
  if (lastHour) {
    const a = activityOf([lastHour])
    if (a.errors > 0) out.push({ severity: 'warning', message: `${a.errors} unexpected error(s) in the last hour: see the server log` })
    const unavailable = a.unavailable.redis + a.unavailable.billing
    if (unavailable > 0) out.push({ severity: 'warning', message: `${unavailable} request(s) got a 503 in the last hour` })
  }
  return out
}

const pct = (part: number, whole: number) => `${Math.round((100 * part) / Math.max(1, whole))}%`
