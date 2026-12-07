/**
 * zxrpc: the operator's view of zxstim-rpc, for people and agents.
 *
 * Reads only the server's ops view, GET /stats (README "Monitoring — the ops
 * view"), on the tailnet. Needs no account secret or API key, and writes
 * nothing to disk: the server keeps its counts coarse on purpose, and a local
 * history would rebuild the timeline it refuses to keep.
 */

import { Cli, z } from 'incur'
import { type LoadRow, loadRows, type StatusReport, statusReport } from './report'
import { fetchSnapshot, resolveUrl, type Snapshot, SnapshotError } from './snapshot'
import { DEFAULT_DAILY_BUDGET, problemsOf } from './summary'
import { runTui } from './tui/run'
import { VERSION } from './version'

const env = z.object({
  ZXRPC_OPS_URL: z.string().optional().describe("The ops view's base URL, instead of production's over the tailnet"),
})

const url = z.string().optional().describe("The ops view's base URL (default: production over the tailnet, or ZXRPC_OPS_URL)")
const budget = z
  .number()
  .int()
  .positive()
  .default(DEFAULT_DAILY_BUDGET)
  .describe('Upstream calls a day the provider plan covers (Alchemy Free ≈ 40,000)')

/** The snapshot, or why there's none (unreachable, wrong schema, …). */
async function snapshotAt(base: string): Promise<Snapshot | SnapshotError> {
  try {
    return await fetchSnapshot(base)
  } catch (error) {
    if (error instanceof SnapshotError) return error
    throw error
  }
}

/**
 * What a command answers when there's no snapshot. Pass to `c.error` and
 * return its result: incur's `error()` returns the failure, it doesn't throw.
 */
const failure = (error: SnapshotError) => ({
  code: error.code,
  message: error.message,
  retryable: error.code === 'UNREACHABLE' || error.code === 'BAD_STATUS',
  hint: error.code === 'UNREACHABLE' ? 'Check `tailscale status`, then the service: curl <url>/stats' : undefined,
})

const cli = Cli.create('zxrpc', {
  version: VERSION,
  description:
    "zxstim-rpc's health and load, from its ops view (tailnet only). Run with no arguments in a terminal for the live dashboard.",
  // No self-updater: this CLI lives in the zxstim-rpc repo.
  update: false,
})

cli.command('status', {
  description: 'Health, problems, the last minute and hour per chain, today against the budgets, billing totals',
  options: z.object({ url, budget }),
  env,
  examples: [
    { description: 'Production, over the tailnet' },
    { options: { url: 'http://127.0.0.1:8101' }, description: 'On the server itself' },
  ],
  async run(c): Promise<StatusReport> {
    const s = await snapshotAt(resolveUrl(c.options.url, c.env.ZXRPC_OPS_URL))
    if (s instanceof SnapshotError) return c.error(failure(s))
    return statusReport(s, c.options.budget)
  },
})

cli.command('load', {
  description: 'Load per minute (last 60) or per hour (last 24): calls, statuses, upstream failures, p95 latency',
  options: z.object({
    url,
    window: z.enum(['minutes', 'hours']).default('minutes').describe('Bucket size'),
    last: z.number().int().positive().default(15).describe('How many buckets, newest last'),
    chain: z.string().optional().describe('One chain only, e.g. base (statuses stay for all chains)'),
  }),
  alias: { window: 'w', last: 'n', chain: 'c' },
  env,
  examples: [
    { description: 'The last 15 minutes' },
    { options: { window: 'hours', last: 24 }, description: 'The last day, hour by hour' },
    { options: { chain: 'ethereum', last: 60 }, description: 'One chain, the last hour by minute' },
  ],
  async run(c): Promise<{ rows: LoadRow[] }> {
    const s = await snapshotAt(resolveUrl(c.options.url, c.env.ZXRPC_OPS_URL))
    if (s instanceof SnapshotError) return c.error(failure(s))
    return { rows: loadRows(s, c.options.window, c.options.last, c.options.chain) }
  },
})

cli.command('check', {
  description: 'Exit 1 if something is wrong (service unreachable, Redis or Postgres down; with --strict, any warning too). For cron and agents.',
  options: z.object({
    url,
    budget,
    strict: z.boolean().default(false).describe('Fail on warnings too (budgets near their limit, upstream failures, errors, 503s)'),
  }),
  env,
  async run(c): Promise<{ ok: true; version: string; warnings: string[] }> {
    const s = await snapshotAt(resolveUrl(c.options.url, c.env.ZXRPC_OPS_URL))
    if (s instanceof SnapshotError) return c.error(failure(s))
    const problems = problemsOf(s, c.options.budget)
    const failing = problems.filter((p) => c.options.strict || p.severity === 'error')
    if (failing.length > 0) {
      return c.error({ code: 'UNHEALTHY', message: failing.map((p) => p.message).join('; '), retryable: true })
    }
    return { ok: true, version: s.version, warnings: problems.map((p) => p.message) }
  },
})

cli.command('watch', {
  description: 'The live dashboard (needs a terminal); the same as running zxrpc with no arguments',
  options: z.object({
    url,
    budget,
    interval: z.number().int().min(10).default(30).describe('Seconds between polls (the server changes once a minute)'),
  }),
  env,
  mcp: false,
  async run(c): Promise<void> {
    if (c.agent) {
      return c.error({ code: 'TTY_REQUIRED', message: '`zxrpc watch` is for people at a terminal', hint: 'Agents use `zxrpc status --json`.' })
    }
    await runTui({
      url: resolveUrl(c.options.url, c.env.ZXRPC_OPS_URL),
      budget: c.options.budget,
      intervalMs: c.options.interval * 1_000,
    })
  },
})

export default cli
