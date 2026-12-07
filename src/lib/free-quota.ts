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
import { int, intTriple, strOrNull } from "./redis-reply";

export type FreeLimit = "minute" | "day" | "total";

/**
 * `dayRemaining`: calls left in this client's allowance for the current UTC
 * day, after this request (the keyless route reports it as X-Free-Remaining).
 */
export type FreeQuotaResult =
  | { ok: true; dayRemaining: number }
  | { ok: false; limit: FreeLimit; retryAfterSec: number; dayRemaining: number };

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
 * Returns {code, minute pttl, client's day count after this request}:
 * code 0 when spent, 1|2|3 for the budget that's out (nothing spent).
 */
const TAKE_SCRIPT = `
local n = tonumber(ARGV[1])
local day = tonumber(redis.call('GET', KEYS[2]) or '0')
if tonumber(redis.call('GET', KEYS[1]) or '0') + n > tonumber(ARGV[2]) then
  return {1, redis.call('PTTL', KEYS[1]), day}
end
if day + n > tonumber(ARGV[4]) then return {2, 0, day} end
if tonumber(redis.call('GET', KEYS[3]) or '0') + n > tonumber(ARGV[5]) then return {3, 0, day} end
redis.call('INCRBY', KEYS[1], n)
if redis.call('PTTL', KEYS[1]) < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[3]) end
for i = 2, 3 do
  redis.call('INCRBY', KEYS[i], n)
  if redis.call('PTTL', KEYS[i]) < 0 then redis.call('PEXPIRE', KEYS[i], ARGV[6]) end
end
return {0, 0, day + n}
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
    const [code, minuteTtl, dayCount] = await runFailClosed(
      this.client,
      this.options.timeoutMs,
      this.reconnect,
      async () =>
        intTriple(await this.client.send("EVAL", [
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

    const dayRemaining = Math.max(0, perDay - dayCount);
    const limit = LIMITS[code];
    if (!limit) return { ok: true, dayRemaining };
    const retryMs = limit === "minute" ? (minuteTtl > 0 ? minuteTtl : minuteMs) : msToMidnight;
    return { ok: false, limit, retryAfterSec: Math.max(1, Math.ceil(retryMs / 1000)), dayRemaining };
  }

  /**
   * Calls served free so far on `now`'s UTC day, across every client: the
   * shared total. For the operator's ops view only; never put it in a
   * client's response (it would reveal the service's traffic).
   */
  async totalOn(now = Date.now()): Promise<number> {
    const day = new Date(now).toISOString().slice(0, 10);
    const reply = await runFailClosed(this.client, this.options.timeoutMs, this.reconnect, async () =>
      strOrNull(await this.client.send("GET", [`${this.options.prefix}total:${day}`]))
    );
    return reply === null ? 0 : int(reply);
  }

  /** Delete every counter (tests). */
  reset(): Promise<void> {
    return new RedisRateLimitContext(this.client, {
      prefix: this.options.prefix,
      timeoutMs: this.options.timeoutMs,
    }).reset();
  }
}
