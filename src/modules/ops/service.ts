/**
 * OpsService (import as `* as OpsService`)
 * ----------------------------------------
 * The operator's snapshot of health and load (README "Monitoring"), with no
 * Elysia dependency. Aggregates only: counts, sums, up/down. Nothing per
 * client, key, account or payment, and nothing finer in time than the ops
 * stats allow (lib/stats.ts):
 *
 *   minutes, hours   completed buckets only (lib/stats.ts)
 *   freeCallsToday   the shared free total, read from Redis at most once a minute
 *   billing          sums over accounts, keys and payments, read at most once an hour
 *
 * so polling faster sees nothing new.
 */

import { dbHealthy } from "../../db";
import { readBillingTotals } from "../../lib/billing";
import { redisHealthy } from "../../lib/redis";
import { statsSnapshot } from "../../lib/stats";
import { rpcConfig } from "../../config/rpc";

/** What the ops view reads from other modules, passed in by src/index.ts. */
export type OpsDeps = {
  /** Calls served free so far today (UTC), across all clients. */
  freeCallsToday: (now: number) => Promise<number>;
};

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** The commit this build came from (the image sets REVISION), or "dev". */
const REVISION = process.env.REVISION ?? "";
const VERSION = /^[0-9a-f]{7,40}$/.test(REVISION) ? REVISION.slice(0, 12) : "dev";

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * `read`'s result, read at most once per clock-aligned window of `sizeMs`
 * (UTC minutes or hours). A failed read isn't kept: null, retried next call.
 */
const oncePer = <T>(sizeMs: number, read: (now: number) => Promise<T>) => {
  let kept: { window: number; value: T; asOf: number } | undefined;
  return async (now: number): Promise<{ value: T; asOf: number } | null> => {
    const window = Math.floor(now / sizeMs);
    if (kept?.window === window) return kept;
    try {
      kept = { window, value: await read(now), asOf: now };
      return kept;
    } catch {
      return null;
    }
  };
};

/** A snapshot function with its own read-once caches. */
export function snapshotter(deps: OpsDeps) {
  const freeCalls = oncePer(MINUTE_MS, deps.freeCallsToday);
  const billing = oncePer(HOUR_MS, () => readBillingTotals());

  return async (now = Date.now()) => {
    const [redis, postgres] = await Promise.all([redisHealthy(), dbHealthy()]);
    const [free, totals] = await Promise.all([
      redis ? freeCalls(now) : null,
      postgres ? billing(now) : null,
    ]);
    const { startedAt, minutes, hours } = statsSnapshot(now);
    return {
      schema: 1,
      service: "zxstim-rpc",
      version: VERSION,
      now: iso(now),
      startedAt,
      health: { redis, postgres },
      freeCallsToday: free && {
        used: free.value,
        limit: rpcConfig.free.totalPerDay,
        asOf: iso(free.asOf),
      },
      billing: totals && { ...totals.value, asOf: iso(totals.asOf) },
      minutes,
      hours,
    };
  };
}
