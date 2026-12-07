/**
 * The commands end to end through incur (`cli.serve` with argv), against a
 * faked ops view.
 */

import { afterEach, describe, expect, mock, test } from 'bun:test'
import cli from '../src/cli'
import { json, mockFetch, snapshot, urlOf } from './fixtures'
import type { Snapshot } from '../src/snapshot'

afterEach(() => mock.restore())

const ENV = { ZXRPC_OPS_URL: 'http://ops.test' }

/** Serve the faked `body`; run zxrpc with `argv`; the JSON it printed and its exit code. */
async function run(argv: string[], body: Snapshot | null = snapshot()) {
  const urls: string[] = []
  mockFetch(async (input) => {
    urls.push(urlOf(input))
    if (body === null) throw new TypeError('connect ECONNREFUSED')
    return json(body)
  })
  let out = ''
  let code = 0
  await cli.serve([...argv, '--json'], {
    env: ENV,
    stdout: (s) => {
      out += s
    },
    exit: (c) => {
      code = c
    },
  })
  const parsed: unknown = JSON.parse(out)
  if (typeof parsed !== 'object' || parsed === null) throw new TypeError('expected a JSON object')
  return { out: parsed, code, urls }
}

describe('status', () => {
  test('reads ZXRPC_OPS_URL/stats and reports health, load, today and billing', async () => {
    const { out, code, urls } = await run(['status'])
    expect(code).toBe(0)
    expect(urls).toEqual(['http://ops.test/stats'])
    expect(out).toMatchObject({
      version: '341a24f3e35d',
      up: '5h 50m',
      healthy: true,
      problems: [],
      lastMinute: { at: '14:02 UTC', calls: 150, chains: [{ chain: 'base', p95: '≤250ms', upstreamFailures: 1 }, { chain: 'ethereum' }] },
      lastHour: { calls: 6_900, activity: { register: { created: 2 }, credited: { payments: 1, credits: 50_000 } } },
      today: { upstreamCalls: 12_290, budget: 40_000, free: { used: 1_234, limit: 20_000 } },
      billing: { accounts: 12 },
    })
  })

  test('--url wins over ZXRPC_OPS_URL', async () => {
    const { urls } = await run(['status', '--url', 'http://other.test/'])
    expect(urls).toEqual(['http://other.test/stats'])
  })

  test('unreachable: exit 1, retryable, with a hint', async () => {
    const { out, code } = await run(['status'], null)
    expect(code).toBe(1)
    expect(out).toMatchObject({ code: 'UNREACHABLE', retryable: true })
  })
})

test('load: one row per bucket, newest last; --chain narrows to one chain', async () => {
  const minutes = await run(['load', '--last', '2'])
  expect(minutes.out).toMatchObject({
    rows: [
      { start: '2026-12-07T14:01:00.000Z', calls: 100 },
      { start: '2026-12-07T14:02:00.000Z', calls: 150, keyless: 120, billed: 30, '2xx': 50, '4xx': 2, upstreamFailures: 1, p95: '≤250ms', peakInFlight: 3 },
    ],
  })
  const hours = await run(['load', '-w', 'hours', '-n', '1', '--chain', 'ethereum'])
  expect(hours.out).toMatchObject({ rows: [{ start: '2026-12-07T13:00:00.000Z', calls: 900, keyless: 0, billed: 900 }] })
})

describe('check', () => {
  test('healthy: exit 0, warnings listed', async () => {
    const { out, code } = await run(['check', '--budget', '10000'])
    expect(code).toBe(0)
    expect(out).toEqual({ ok: true, version: '341a24f3e35d', warnings: ['upstream calls today at 123% of the 10,000 budget'] })
  })

  test('--strict fails on warnings', async () => {
    const { out, code } = await run(['check', '--budget', '10000', '--strict'])
    expect(code).toBe(1)
    expect(out).toMatchObject({ code: 'UNHEALTHY' })
  })

  test('Redis down fails even without --strict', async () => {
    const { out, code } = await run(['check'], snapshot({ health: { redis: false, postgres: true } }))
    expect(code).toBe(1)
    expect(out).toMatchObject({ code: 'UNHEALTHY', message: 'Redis is down: every request gets a 503' })
  })
})

test("watch refuses without a terminal: agents use status", async () => {
  const { out, code } = await run(['watch'])
  expect(code).toBe(1)
  expect(out).toMatchObject({ code: 'TTY_REQUIRED' })
})
