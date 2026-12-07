/**
 * Reading the ops view: GET /stats (README "Monitoring — the ops view").
 *
 * The response is decoded, never cast: a server speaking another schema is a
 * clear error, not a wrong number on screen. New fields and metrics may appear
 * at any time (zod drops what it doesn't know); `schema` changes only when a
 * field changes meaning or goes away.
 */

import { z } from 'incur'

/** Production's ops view, on the tailnet only (`tailscale serve`). */
export const DEFAULT_URL = 'http://zxstim-rpc.tail2e11cd.ts.net:8101'

const count = z.number().int().nonnegative()

const Bucket = z.object({
  start: z.string(),
  peakInFlight: count,
  counts: z.record(z.string(), count),
})

export const Snapshot = z.object({
  schema: z.literal(1),
  service: z.string(),
  version: z.string(),
  now: z.string(),
  startedAt: z.string(),
  health: z.object({ redis: z.boolean(), postgres: z.boolean() }),
  freeCallsToday: z.object({ used: count, limit: count, asOf: z.string() }).nullable(),
  billing: z
    .object({
      accounts: count,
      keys: z.object({ active: count, revoked: count }),
      credits: z.object({ balance: count, leased: count }),
      payments: z.object({ count, credits: count }),
      asOf: z.string(),
    })
    .nullable(),
  minutes: z.array(Bucket),
  hours: z.array(Bucket),
})

export type Snapshot = z.output<typeof Snapshot>
export type Bucket = z.output<typeof Bucket>

/** Why a snapshot couldn't be had. `code` is for agents; `message` for people. */
export class SnapshotError extends Error {
  constructor(
    readonly code: 'UNREACHABLE' | 'BAD_STATUS' | 'BAD_RESPONSE' | 'SCHEMA_CHANGED',
    message: string,
  ) {
    super(message)
    this.name = 'SnapshotError'
  }
}

/** The ops view's base URL: the --url option, else ZXRPC_OPS_URL, else production's. */
export const resolveUrl = (option: string | undefined, env: string | undefined): string =>
  (option ?? env ?? DEFAULT_URL).replace(/\/+$/, '')

/** GET <url>/stats, decoded. Throws SnapshotError. */
export async function fetchSnapshot(url: string, timeoutMs = 10_000): Promise<Snapshot> {
  let response: Response
  try {
    response = await fetch(`${url}/stats`, { signal: AbortSignal.timeout(timeoutMs) })
  } catch {
    throw new SnapshotError(
      'UNREACHABLE',
      `can't reach ${url}: is this device on the tailnet, and is the service up?`,
    )
  }
  if (!response.ok) throw new SnapshotError('BAD_STATUS', `${url}/stats answered HTTP ${response.status}`)
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new SnapshotError('BAD_RESPONSE', `${url}/stats didn't answer JSON`)
  }
  return decodeSnapshot(body)
}

export function decodeSnapshot(body: unknown): Snapshot {
  const schema = z.object({ schema: z.number() }).safeParse(body)
  if (schema.success && schema.data.schema !== 1) {
    throw new SnapshotError(
      'SCHEMA_CHANGED',
      `the server speaks schema ${schema.data.schema}; this zxrpc understands 1. Update the CLI.`,
    )
  }
  const parsed = Snapshot.safeParse(body)
  if (!parsed.success) {
    const where = parsed.error.issues[0]?.path.join('.') || 'the response'
    throw new SnapshotError('BAD_RESPONSE', `unexpected /stats response (at ${where})`)
  }
  return parsed.data
}
