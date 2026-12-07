import { afterEach, describe, expect, mock, test } from 'bun:test'
import { DEFAULT_URL, decodeSnapshot, fetchSnapshot, resolveUrl, SnapshotError } from '../src/snapshot'
import { json, mockFetch, snapshot, urlOf } from './fixtures'

afterEach(() => mock.restore())

/** The SnapshotError a promise rejects with (fails the test if it resolves or throws something else). */
const rejection = async (p: Promise<unknown>): Promise<SnapshotError> => {
  try {
    await p
  } catch (error) {
    if (error instanceof SnapshotError) return error
    throw error
  }
  throw new Error('expected a SnapshotError')
}

const thrown = (fn: () => unknown): SnapshotError => {
  try {
    fn()
  } catch (error) {
    if (error instanceof SnapshotError) return error
    throw error
  }
  throw new Error('expected a SnapshotError')
}

describe('decodeSnapshot', () => {
  test('a schema 1 response; fields it doesn\'t know are dropped', () => {
    const s = snapshot()
    expect(decodeSnapshot({ ...s, somethingNew: { x: 1 } })).toEqual(s)
  })

  test('another schema says to update the CLI', () => {
    const e = thrown(() => decodeSnapshot({ ...snapshot(), schema: 2 }))
    expect(e.code).toBe('SCHEMA_CHANGED')
    expect(e.message).toContain('schema 2')
  })

  test('a wrong shape names where', () => {
    const { health: _, ...missing } = snapshot()
    expect(thrown(() => decodeSnapshot(missing))).toMatchObject({ code: 'BAD_RESPONSE', message: 'unexpected /stats response (at health)' })
    const negative = snapshot({ minutes: [{ start: 'x', peakInFlight: 0, counts: { 'rpc.calls.keyless.base': -1 } }] })
    expect(thrown(() => decodeSnapshot(negative)).code).toBe('BAD_RESPONSE')
  })
})

describe('fetchSnapshot', () => {
  test('GET <url>/stats, decoded', async () => {
    const urls: string[] = []
    mockFetch(async (input) => {
      urls.push(urlOf(input))
      return json(snapshot())
    })
    expect((await fetchSnapshot('http://ops.test')).version).toBe('341a24f3e35d')
    expect(urls).toEqual(['http://ops.test/stats'])
  })

  test('unreachable, a bad status, or not JSON: a SnapshotError saying which', async () => {
    mockFetch(async () => {
      throw new TypeError('connect ECONNREFUSED')
    })
    expect((await rejection(fetchSnapshot('http://ops.test'))).code).toBe('UNREACHABLE')
    mock.restore()
    mockFetch(async () => json({ error: 'nope' }, 503))
    expect(await rejection(fetchSnapshot('http://ops.test'))).toMatchObject({ code: 'BAD_STATUS', message: 'http://ops.test/stats answered HTTP 503' })
    mock.restore()
    mockFetch(async () => new Response('<html>'))
    expect((await rejection(fetchSnapshot('http://ops.test'))).code).toBe('BAD_RESPONSE')
  })
})

test('resolveUrl: --url, then ZXRPC_OPS_URL, then production; no trailing slash', () => {
  expect(resolveUrl('http://a/', 'http://b')).toBe('http://a')
  expect(resolveUrl(undefined, 'http://b//')).toBe('http://b')
  expect(resolveUrl(undefined, undefined)).toBe(DEFAULT_URL)
})
