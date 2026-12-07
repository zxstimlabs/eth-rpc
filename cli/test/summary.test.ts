import { describe, expect, test } from 'bun:test'
import { activityOf, percentile, problemsOf, todayOf, windowOf } from '../src/summary'
import { LAST_HOUR, snapshot } from './fixtures'

const MIN = 60_000
const HOUR = 60 * MIN

describe('windowOf', () => {
  test('load per chain, busiest first, with upstream failures and latency percentiles', () => {
    const w = windowOf(snapshot().minutes.slice(-1), MIN)
    expect(w).toMatchObject({ from: '2026-12-07T14:02:00.000Z', to: '2026-12-07T14:03:00.000Z', calls: 150, peakInFlight: 3 })
    expect(w?.chains).toEqual([
      { chain: 'base', calls: 120, keyless: 120, billed: 0, failures: { '5xx': 0, '429': 1, unreachable: 0 }, p50: 100, p95: 250 },
      { chain: 'ethereum', calls: 30, keyless: 0, billed: 30, failures: { '5xx': 0, '429': 0, unreachable: 0 }, p50: 250, p95: 250 },
    ])
  })

  test('status classes: as sent per minute, classified from exact codes per hour', () => {
    expect(windowOf(snapshot().minutes.slice(-1), MIN)?.status).toEqual({
      keyless: { '2xx': 40, '4xx': 0, '5xx': 0 },
      billed: { '2xx': 10, '4xx': 2, '5xx': 0 },
    })
    expect(windowOf(snapshot().hours.slice(-1), HOUR)?.status).toEqual({
      keyless: { '2xx': 2_000, '4xx': 3, '5xx': 0 },
      billed: { '2xx': 300, '4xx': 3, '5xx': 0 },
    })
  })

  test('sums over several buckets; none → null', () => {
    expect(windowOf(snapshot().minutes.slice(-3), MIN)?.calls).toBe(350)
    expect(windowOf([], MIN)).toBeNull()
  })
})

test('percentile: the bucket bound holding the quantile; nothing → null; past 10 s → Infinity', () => {
  expect(percentile(new Map(), 0.5)).toBeNull()
  expect(percentile(new Map([['le50', 50], ['le100', 50]]), 0.5)).toBe(50)
  expect(percentile(new Map([['le50', 50], ['le100', 50]]), 0.51)).toBe(100)
  expect(percentile(new Map([['inf', 1]]), 0.5)).toBe(Infinity)
})

test('activityOf: account operations, scans, credits, limits and errors in an hour', () => {
  expect(activityOf(snapshot().hours.slice(-1))).toEqual({
    register: { created: 2 },
    balanceReads: 6,
    revokes: 1,
    scans: { scanned: 5, recent: 0, rationed: 1, chainFailed: 0 },
    credited: { payments: 1, credits: 50_000 },
    freeLimited: { minute: 2, day: 0, total: 0 },
    outOfCredits: 3,
    unavailable: { redis: 0, billing: 0 },
    errors: 0,
    scanUpstreamCalls: 40,
  })
})

describe('todayOf', () => {
  test("upstream calls: completed hours since midnight UTC (with scans) plus this hour's completed minutes", () => {
    const today = todayOf(snapshot(), 40_000)
    // 08:00–12:00: 5 × 1,000; 13:00: 6,900 calls + 40 scan calls; 14:00–14:02: 100 + 100 + 150.
    expect(today).toEqual({
      since: '2026-12-07T08:12:40.000Z',
      upstreamCalls: 5_000 + 6_940 + 350,
      budget: 40_000,
      free: { used: 1_234, limit: 20_000 },
    })
  })

  test("yesterday's hours don't count; a process older than today counts from midnight", () => {
    const s = snapshot({
      startedAt: '2026-12-06T20:00:00.000Z',
      hours: [{ start: '2026-12-06T23:00:00.000Z', peakInFlight: 1, counts: { 'rpc.calls.keyless.base': 999 } }],
      minutes: [],
    })
    expect(todayOf(s)).toMatchObject({ since: '2026-12-07T00:00:00.000Z', upstreamCalls: 0 })
  })
})

/** A snapshot whose only minute had `calls` calls on base, `failed` of them failing upstream, plus `counts`. */
const failing = (calls: number, failed: number, counts: Record<string, number> = {}) =>
  snapshot({
    minutes: [
      {
        start: '2026-12-07T14:02:00.000Z',
        peakInFlight: 1,
        counts: { 'rpc.calls.keyless.base': calls, 'rpc.upstream.base.5xx': failed, ...counts },
      },
    ],
  })

describe('problemsOf', () => {
  test('a healthy snapshot has none', () => {
    expect(problemsOf(snapshot())).toEqual([])
  })

  test('Redis or Postgres down is an error', () => {
    expect(problemsOf(snapshot({ health: { redis: false, postgres: false } })).map((p) => p.severity)).toEqual(['error', 'error'])
  })

  test('budgets at 90% are warnings', () => {
    const s = snapshot({ freeCallsToday: { used: 18_000, limit: 20_000, asOf: '2026-12-07T14:03:02.000Z' } })
    expect(problemsOf(s, 12_000)).toEqual([
      { severity: 'warning', message: "free tier at 90% of today's total" },
      { severity: 'warning', message: 'upstream calls today at 102% of the 12,000 budget' },
    ])
  })

  test("a chain's upstream failures over 5% in the last 5 minutes, once it has enough calls to judge", () => {
    expect(problemsOf(failing(100, 6))).toEqual([{ severity: 'warning', message: 'base: 6 of 100 upstream calls failed in the last 5 minutes' }])
    expect(problemsOf(failing(100, 5))).toEqual([])
    expect(problemsOf(failing(10, 9))).toEqual([]) // too few to judge
    // Judged per chain: a busy chain doesn't make one failed call on a quiet chain a rate.
    expect(problemsOf(failing(100, 0, { 'rpc.calls.keyless.arbitrum': 1, 'rpc.upstream.arbitrum.unreachable': 1 }))).toEqual([])
  })

  test("the last hour's unexpected errors and 503s are warnings", () => {
    const s = snapshot()
    const last = s.hours.at(-1)
    if (!last) throw new Error('fixture has hours')
    last.counts = { ...LAST_HOUR, 'errors.rpc.keyless': 2, 'unavailable.redis': 4 }
    expect(problemsOf(s).map((p) => p.message)).toEqual([
      '2 unexpected error(s) in the last hour: see the server log',
      '4 request(s) got a 503 in the last hour',
    ])
  })
})
