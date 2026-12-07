import { describe, expect, test } from 'bun:test'
import { render } from 'ink-testing-library'
import { SnapshotError } from '../src/snapshot'
import { App } from '../src/tui/App'
import { snapshot } from './fixtures'

/** Render the dashboard with `load`, let the first poll land, return the frame. */
async function frame(load: () => Promise<ReturnType<typeof snapshot>>) {
  const ui = render(<App url="http://ops.test" budget={40_000} intervalMs={30_000} load={load} />)
  await Bun.sleep(20)
  const text = ui.lastFrame() ?? ''
  ui.unmount()
  return text
}

describe('dashboard', () => {
  test('header, the last minute per chain, the trend, today, the last hour, billing', async () => {
    const text = await frame(async () => snapshot())
    for (const expected of [
      'zxstim-rpc 341a24f3e35d · up 5h 50m',
      'Redis',
      'Postgres',
      'LAST MINUTE 14:02 UTC',
      '150 calls · peak 3 in flight',
      'base',
      'ethereum',
      '≤250ms',
      'LAST 60 MINUTES',
      'TODAY (UTC) · since 08:12 UTC',
      '12,290 / 40,000',
      '1,234 / 20,000',
      'LAST HOUR 13:00–14:00 UTC',
      'keys 2 created',
      'credited 1 payments → 50,000 credits',
      'BILLING · as of 14:00 UTC',
      '12 accounts',
      'q quit',
      'updated 0s ago, every 30s',
      'unspent credits ≤ 1,230,000 in balances + 5,000 leased',
    ]) {
      expect(text).toContain(expected)
    }
  })

  test('problems at the top', async () => {
    const text = await frame(async () => snapshot({ health: { redis: false, postgres: true } }))
    expect(text).toContain('✗ Redis is down')
  })

  test("can't reach the ops view: says why", async () => {
    const text = await frame(async () => {
      throw new SnapshotError('UNREACHABLE', "can't reach http://ops.test")
    })
    expect(text).toContain("✗ can't reach http://ops.test")
  })
})
