/**
 * Tests for FreeQuota (src/lib/free-quota.ts) against a real Redis
 * (`REDIS_URL`), with small budgets. Each run uses its own key prefix.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { RedisClient } from "bun";
import { redis } from "../lib/redis";
import { FreeQuota, type FreeQuotaOptions } from "../lib/free-quota";
import { RateLimiterUnavailableError } from "../lib/redis-rate-limit";
import { int, strs } from "../lib/redis-reply";
import { expectRejection } from "./expect";

const RUN = `test:${crypto.randomUUID()}:`;

const makeQuota = (name: string, overrides: Partial<FreeQuotaOptions> = {}) =>
  new FreeQuota(redis, {
    prefix: `${RUN}${name}:`,
    timeoutMs: 500,
    perMinute: 5,
    perDay: 8,
    totalPerDay: 12,
    minuteMs: 60_000,
    ...overrides,
  });

/** 2026-12-06 23:59:00 UTC: one minute before the day's budgets reset. */
const LATE = Date.UTC(2026, 11, 6, 23, 59, 0);
const NEXT_DAY = Date.UTC(2026, 11, 7, 0, 0, 1);

/** A key's remaining time to live, in ms. */
const ttl = async (key: string) => int(await redis.send("PTTL", [key]));

beforeAll(async () => {
  await redis.connect();
});

afterAll(async () => {
  await makeQuota("").reset();
});

describe("FreeQuota", () => {
  test("counts calls; a request that doesn't fit spends nothing", async () => {
    const quota = makeQuota("minute");
    expect(await quota.take("a", 3)).toMatchObject({ ok: true });

    const refused = await quota.take("a", 3); // 6 > 5 a minute
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.limit).toBe("minute");
    expect(refused.retryAfterSec).toBeGreaterThanOrEqual(59);
    expect(refused.retryAfterSec).toBeLessThanOrEqual(60);

    expect(await quota.take("a", 2)).toMatchObject({ ok: true }); // exactly 5
    expect((await quota.take("a", 1)).ok).toBe(false);
    expect(await quota.take("b", 5)).toMatchObject({ ok: true }); // separate client
  });

  test("reports the client's remaining daily allowance, after this request, refused or not", async () => {
    const quota = makeQuota("remaining", { perMinute: 5, perDay: 8 });
    expect(await quota.take("a", 3, LATE)).toEqual({ ok: true, dayRemaining: 5 });
    // Refused by the minute: nothing spent, still 5 left today.
    expect(await quota.take("a", 3, LATE)).toMatchObject({ ok: false, limit: "minute", dayRemaining: 5 });
    expect(await quota.take("a", 2, LATE)).toEqual({ ok: true, dayRemaining: 3 });
    expect(await quota.take("b", 1, LATE)).toEqual({ ok: true, dayRemaining: 7 }); // per client
    expect(await quota.take("b", 1, NEXT_DAY)).toEqual({ ok: true, dayRemaining: 7 }); // a new day: b's 1 is forgotten
  });

  test("the minute window resets", async () => {
    const quota = makeQuota("window", { minuteMs: 150 });
    expect(await quota.take("a", 5)).toMatchObject({ ok: true });
    expect((await quota.take("a", 1)).ok).toBe(false);
    await Bun.sleep(250);
    expect(await quota.take("a", 1)).toMatchObject({ ok: true });
  });

  test("the daily allowance holds across minutes and resets at UTC midnight", async () => {
    const quota = makeQuota("day", { minuteMs: 100 });
    expect(await quota.take("a", 5, LATE)).toMatchObject({ ok: true });
    await Bun.sleep(150);
    expect(await quota.take("a", 3, LATE)).toMatchObject({ ok: true }); // 8 = perDay
    await Bun.sleep(150);
    expect(await quota.take("a", 1, LATE)).toMatchObject({ ok: false, limit: "day", retryAfterSec: 60 });
    expect(await quota.take("b", 1, LATE)).toMatchObject({ ok: true }); // other clients unaffected
    expect(await quota.take("a", 5, NEXT_DAY)).toMatchObject({ ok: true }); // a new day
  });

  test("the daily total caps every client together", async () => {
    const quota = makeQuota("total");
    expect(await quota.take("a", 5, LATE)).toMatchObject({ ok: true });
    expect(await quota.take("b", 5, LATE)).toMatchObject({ ok: true });
    expect(await quota.take("c", 3, LATE)).toMatchObject({ ok: false, limit: "total", retryAfterSec: 60 });
    expect(await quota.take("c", 2, LATE)).toMatchObject({ ok: true }); // exactly 12
    expect((await quota.take("d", 1, LATE)).ok).toBe(false);
    expect(await quota.totalOn(LATE)).toBe(12); // the operator's view of the shared total
    expect(await quota.take("d", 1, NEXT_DAY)).toMatchObject({ ok: true });
    expect(await quota.totalOn(NEXT_DAY)).toBe(1);
    expect(await makeQuota("never-used").totalOn(LATE)).toBe(0);
  });

  test("every counter expires: minute keys with the window, day keys after midnight", async () => {
    const quota = makeQuota("ttl");
    await quota.take("client-digest", 1, LATE);
    const keys = strs(await redis.send("KEYS", [`${RUN}ttl:*`])).toSorted();
    expect(keys).toEqual([
      `${RUN}ttl:day:2026-12-06:client-digest`,
      `${RUN}ttl:min:client-digest`,
      `${RUN}ttl:total:2026-12-06`,
    ]);
    expect(await ttl(keys[1]!)).toBeGreaterThan(59_000);
    expect(await ttl(keys[1]!)).toBeLessThanOrEqual(60_000);
    for (const key of [keys[0]!, keys[2]!]) {
      // One minute to midnight, plus a minute of slack.
      expect(await ttl(key)).toBeGreaterThan(119_000);
      expect(await ttl(key)).toBeLessThanOrEqual(120_000);
    }
  });

  test("fails closed: Redis not connected → RateLimiterUnavailableError", async () => {
    const dead = new RedisClient("redis://127.0.0.1:1", {
      autoReconnect: false,
      enableOfflineQueue: false,
      connectionTimeout: 200,
    });
    const quota = new FreeQuota(dead, {
      prefix: RUN,
      timeoutMs: 500,
      perMinute: 5,
      perDay: 8,
      totalPerDay: 12,
      minuteMs: 60_000,
    });
    await expectRejection(quota.take("a", 1), RateLimiterUnavailableError);
    dead.close();
  });
});
