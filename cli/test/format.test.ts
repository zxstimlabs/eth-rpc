import { expect, test } from 'bun:test'
import { bar, clock, duration, latency, num, percent, span, sparkline } from '../src/format'

test('num: thousands separators', () => {
  expect(num(1_234_567)).toBe('1,234,567')
})

test('latency: a bucket bound, past the last bucket, or nothing', () => {
  expect(latency(250)).toBe('≤250ms')
  expect(latency(2_500)).toBe('≤2.5s')
  expect(latency(Infinity)).toBe('>10s')
  expect(latency(null)).toBe('–')
})

test('duration: the two largest units', () => {
  expect(duration(40_000)).toBe('40s')
  expect(duration(12 * 60_000 + 5_000)).toBe('12m')
  expect(duration((3 * 60 + 12) * 60_000)).toBe('3h 12m')
  expect(duration((3 * 24 + 4) * 3_600_000)).toBe('3d 4h')
  expect(duration(-5)).toBe('0s')
})

test('clock and span: UTC times of day', () => {
  expect(clock('2026-12-07T14:02:00.000Z')).toBe('14:02 UTC')
  expect(span('2026-12-07T13:00:00.000Z', '2026-12-07T14:00:00.000Z')).toBe('13:00–14:00 UTC')
})

test('percent and bar: share of a whole, capped bar, no division by zero', () => {
  expect(percent(1, 3)).toBe('33%')
  expect(percent(5, 0)).toBe('500%')
  expect(bar(5, 10, 10)).toBe('█████░░░░░')
  expect(bar(50, 10, 10)).toBe('██████████')
})

test('sparkline: scaled to the largest; zero is a dot, any calls at least ▁', () => {
  expect(sparkline([0, 1, 50, 100])).toBe('·▁▅█')
  expect(sparkline([0, 0])).toBe('··')
  expect(sparkline([])).toBe('')
})
