/**
 * A /stats response as the server sends it (README "Monitoring — the ops
 * view"): now 14:03:30 UTC, running since 08:12:40, the last 60 completed
 * minutes (13:03–14:02) and the completed hours since the start (08:00–13:00).
 */

import { spyOn } from 'bun:test'
import type { Snapshot } from '../src/snapshot'

export const NOW = '2026-12-07T14:03:30.000Z'
const MIN = 60_000
const HOUR = 60 * MIN
const at = (ms: number) => new Date(ms).toISOString()
const minuteZero = Date.parse('2026-12-07T13:03:00.000Z')
const hourZero = Date.parse('2026-12-07T08:00:00.000Z')

/** The newest minute (14:02): busy on base, a little billed traffic on ethereum. */
export const LAST_MINUTE: Record<string, number> = {
  'rpc.calls.keyless.base': 120,
  'rpc.calls.billed.ethereum': 30,
  'rpc.http.keyless.2xx': 40,
  'rpc.http.billed.2xx': 10,
  'rpc.http.billed.4xx': 2,
  'rpc.latency.base.le100': 30,
  'rpc.latency.base.le250': 8,
  'rpc.latency.base.le500': 2,
  'rpc.latency.ethereum.le250': 10,
  'rpc.upstream.base.429': 1,
}

/** The newest hour (13:00–14:00). */
export const LAST_HOUR: Record<string, number> = {
  'rpc.calls.keyless.base': 6_000,
  'rpc.calls.billed.ethereum': 900,
  'rpc.http.keyless.200': 2_000,
  'rpc.http.keyless.429': 3,
  'rpc.http.billed.200': 300,
  'rpc.http.billed.402': 3,
  'rpc.out_of_credits': 3,
  'http.account.register.201': 2,
  'account.register.created': 2,
  'http.account.balance.200': 5,
  'http.account.balance.401': 1,
  'http.account.revoke.204': 1,
  'scan.scanned': 5,
  'scan.rationed': 1,
  'scan.upstream_calls': 40,
  'credited.payments': 1,
  'credited.credits': 50_000,
  'rpc.free.limited.minute': 2,
}

export const snapshot = (overrides: Partial<Snapshot> = {}): Snapshot => ({
  schema: 1,
  service: 'zxstim-rpc',
  version: '341a24f3e35d',
  now: NOW,
  startedAt: '2026-12-07T08:12:40.000Z',
  health: { redis: true, postgres: true },
  freeCallsToday: { used: 1_234, limit: 20_000, asOf: '2026-12-07T14:03:02.000Z' },
  billing: {
    accounts: 12,
    keys: { active: 20, revoked: 1 },
    credits: { balance: 1_230_000, leased: 5_000 },
    payments: { count: 7, credits: 700_000 },
    asOf: '2026-12-07T14:00:05.000Z',
  },
  minutes: Array.from({ length: 60 }, (_, i) => ({
    start: at(minuteZero + i * MIN),
    peakInFlight: i === 59 ? 3 : 1,
    counts: i === 59 ? LAST_MINUTE : { 'rpc.calls.keyless.base': 100 },
  })),
  hours: Array.from({ length: 6 }, (_, i) => ({
    start: at(hourZero + i * HOUR),
    peakInFlight: 9,
    counts: i === 5 ? LAST_HOUR : { 'rpc.calls.keyless.base': 1_000 },
  })),
  ...overrides,
})

export type FetchHandler = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

/** Replace fetch until `mock.restore()`; Bun's fetch also carries `preconnect`. */
export const mockFetch = (handler: FetchHandler) =>
  spyOn(globalThis, 'fetch').mockImplementation(Object.assign(handler, { preconnect: () => {} }))

export const urlOf = (input: string | URL | Request) => (input instanceof Request ? input.url : input.toString())

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
