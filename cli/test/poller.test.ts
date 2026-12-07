import { describe, expect, test } from 'bun:test'
import { SnapshotError } from '../src/snapshot'
import { createPoller } from '../src/tui/poller'
import { snapshot } from './fixtures'

describe('createPoller', () => {
  test('polls on the first subscriber and every interval; stops with the last', async () => {
    let polls = 0
    const poller = createPoller(async () => {
      polls++
      return snapshot()
    }, 'http://ops.test', 25)
    expect(polls).toBe(0) // nothing until someone watches

    const stop = poller.subscribe(() => {})
    await Bun.sleep(60)
    expect(polls).toBeGreaterThanOrEqual(3) // at once, then twice more
    expect(poller.getState().snapshot?.version).toBe('341a24f3e35d')

    stop()
    const after = polls
    await Bun.sleep(60)
    expect(polls).toBe(after)
  })

  test('a failed poll keeps the last snapshot and says why; the next good one clears it', async () => {
    let fail = false
    const poller = createPoller(async () => {
      if (fail) throw new SnapshotError('UNREACHABLE', "can't reach http://ops.test")
      return snapshot()
    }, 'http://ops.test', 60_000)
    const stop = poller.subscribe(() => {})
    await Bun.sleep(5)
    fail = true
    await poller.refresh()
    expect(poller.getState()).toMatchObject({ error: "can't reach http://ops.test", snapshot: { version: '341a24f3e35d' } })
    fail = false
    await poller.refresh()
    expect(poller.getState().error).toBeNull()
    stop()
  })

  test('one poll at a time', async () => {
    let polls = 0
    let release: (() => void) | undefined
    const poller = createPoller(
      () =>
        new Promise((resolve) => {
          polls++
          release = () => resolve(snapshot())
        }),
      'http://ops.test',
      60_000,
    )
    const stop = poller.subscribe(() => {})
    const second = poller.refresh() // the first poll is still out
    expect(polls).toBe(1)
    release?.()
    await second
    stop()
  })

  test('each change notifies subscribers with a new state object', async () => {
    let clock = 1_000
    const poller = createPoller(async () => snapshot(), 'http://ops.test', 60_000, () => clock)
    const seen: number[] = []
    const stop = poller.subscribe(() => seen.push(poller.getState().now))
    clock = 2_000
    await poller.refresh()
    const before = poller.getState()
    await poller.refresh()
    expect(poller.getState()).not.toBe(before)
    expect(seen.at(-1)).toBe(2_000)
    stop()
  })
})
