/**
 * Free (keyless) allowance
 * ------------------------
 * Counts the JSON-RPC calls served on the keyless route (a batch of N counts
 * N) against three budgets, checked and spent in one atomic Redis script:
 *
 *   per client, per minute     bursts (a wallet's page load)
 *   per client, per UTC day    the daily free allowance
 *   all clients, per UTC day   a ceiling, so free traffic can't spend the
 *                              upstream's monthly quota early
 *
 * All or nothing: when a request's calls don't fit in every budget, none are
 * spent and it's refused (the controller answers 429). Fails closed like the
 * rate limiter: no Redis → `RateLimiterUnavailableError` → 503.
 *
 * Privacy: clients are salted IP hashes (`hashClientIp`), never IPs. Minute
 * counters live for their minute, day counters until the UTC day ends, in
 * Redis memory only (persistence is off); the total is a bare number.
 */

import type { RedisClient } from "bun";
import { RedisRateLimitContext, runFailClosed } from "./redis-rate-limit";
import { intPair } from "./redis-reply";

export type FreeLimit = "minute" | "day" | "total";

export type FreeQuotaResult =
  | { ok: true }
  | { ok: false; limit: FreeLimit; retryAfterSec: number };

export type FreeQuotaOptions = {
  /** Key namespace in Redis, e.g. "zxstim-rpc:free:". */
  prefix: string;
  /** Per-command deadline; slower counts as unavailable. */
  timeoutMs: number;
  perMinute: number;
  perDay: number;
  totalPerDay: number;
  minuteMs: number;
};

/**
 * KEYS: client minute, client day, total day.
 * ARGV: calls, perMinute, minuteMs, perDay, totalPerDay, day ttl ms.
 * Returns {0} when spent, or {1|2|3, minute pttl} for the budget that's out.
 */
const TAKE_SCRIPT = `
local n = tonumber(ARGV[1])
if tonumber(redis.call('GET', KEYS[1]) or '0') + n > tonumber(ARGV[2]) then
  return {1, redis.call('PTTL', KEYS[1])}
end
if tonumber(redis.call('GET', KEYS[2]) or '0') + n > tonumber(ARGV[4]) then return {2, 0} end
if tonumber(redis.call('GET', KEYS[3]) or '0') + n > tonumber(ARGV[5]) then return {3, 0} end
redis.call('INCRBY', KEYS[1], n)
if redis.call('PTTL', KEYS[1]) < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[3]) end
for i = 2, 3 do
  redis.call('INCRBY', KEYS[i], n)
  if redis.call('PTTL', KEYS[i]) < 0 then redis.call('PEXPIRE', KEYS[i], ARGV[6]) end
end
return {0, 0}
`;

const LIMITS: Record<number, FreeLimit> = { 1: "minute", 2: "day", 3: "total" };

const DAY_MS = 24 * 60 * 60_000;

export class FreeQuota {
  private readonly reconnect = { lastAttempt: 0 };

  constructor(
    private readonly client: RedisClient,
    private readonly options: FreeQuotaOptions
  ) {}

  /**
   * Spend `calls` from `client`'s allowance, or say which budget is out and
   * when to retry. `now` is for tests.
   */
  async take(client: string, calls: number, now = Date.now()): Promise<FreeQuotaResult> {
    const { prefix, perMinute, perDay, totalPerDay, minuteMs } = this.options;
    const day = new Date(now).toISOString().slice(0, 10); // UTC date
    const msToMidnight = DAY_MS - (now % DAY_MS);
    const [code, minuteTtl] = await runFailClosed(
      this.client,
      this.options.timeoutMs,
      this.reconnect,
      async () =>
        intPair(await this.client.send("EVAL", [
          TAKE_SCRIPT,
          "3",
          `${prefix}min:${client}`,
          `${prefix}day:${day}:${client}`,
          `${prefix}total:${day}`,
          String(calls),
          String(perMinute),
          String(minuteMs),
          String(perDay),
          String(totalPerDay),
          // A day key is dead after midnight (the date is in its name);
          // this just clears it away.
          String(msToMidnight + 60_000),
        ]))
    );

    const limit = LIMITS[code];
    if (!limit) return { ok: true };
    const retryMs = limit === "minute" ? (minuteTtl > 0 ? minuteTtl : minuteMs) : msToMidnight;
    return { ok: false, limit, retryAfterSec: Math.max(1, Math.ceil(retryMs / 1000)) };
  }

  /** Delete every counter (tests). */
  reset(): Promise<void> {
    return new RedisRateLimitContext(this.client, {
      prefix: this.options.prefix,
      timeoutMs: this.options.timeoutMs,
    }).reset();
  }
}
