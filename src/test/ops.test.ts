/**
 * Tests for the ops view (src/modules/ops): what GET /stats shows, that it
 * reads the shared free total and the billing totals at most once a minute
 * and once an hour, and that nothing in it names an account or key. Needs
 * the test Redis and Postgres (billing totals are real sums).
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { migrateDb } from "../db";
import { ops } from "../modules/ops";
import * as OpsService from "../modules/ops/service";
import { redis } from "../lib/redis";
import { resetStats, stat } from "../lib/stats";
import { rpcConfig } from "../config/rpc";
import { newAccount } from "./helpers";
import { recordOf } from "./fakes";

/** 2026-12-07 10:00:00 UTC, on an hour boundary. */
const T = Date.UTC(2026, 11, 7, 10, 0, 0);
const HOUR = 3_600_000;

beforeAll(async () => {
  await redis.connect();
  await migrateDb(); // test files run in any order; this one may be first on a fresh database
});

/** The number at `path` (dot-separated) in a snapshot. */
const numberAt = (value: unknown, path: string): number => {
  const leaf = path.split(".").reduce<unknown>((node, key) => recordOf(node)[key], value);
  if (typeof leaf !== "number") throw new TypeError(`${path} isn't a number`);
  return leaf;
};

describe("GET /stats", () => {
  test("health, the free total, billing sums and completed buckets; never cached by a client", async () => {
    const accountId = await newAccount(1_234);
    resetStats(Date.now() - HOUR); // so a completed hour exists
    const app = ops({ freeCallsToday: async () => 42 });

    const res = await app.handle(new Request("http://localhost/stats"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const text = await res.text();
    const body = recordOf(JSON.parse(text));

    expect(body).toMatchObject({
      schema: 1,
      service: "zxstim-rpc",
      health: { redis: true, postgres: true },
      freeCallsToday: { used: 42, limit: rpcConfig.free.totalPerDay },
    });
    expect(numberAt(body, "billing.accounts")).toBeGreaterThanOrEqual(1);
    expect(numberAt(body, "billing.credits.balance")).toBeGreaterThanOrEqual(1_234);
    for (const path of ["billing.keys.active", "billing.keys.revoked", "billing.credits.leased", "billing.payments.count", "billing.payments.credits"]) {
      expect(numberAt(body, path)).toBeGreaterThanOrEqual(0);
    }
    expect(Array.isArray(body.minutes) && body.minutes.length).toBe(60);
    expect(Array.isArray(body.hours) && body.hours.length).toBeGreaterThanOrEqual(1);
    expect(text).not.toContain(accountId.slice(2));
  });

  test("anything but GET /stats is a 404", async () => {
    const app = ops({ freeCallsToday: async () => 0 });
    expect((await app.handle(new Request("http://localhost/"))).status).toBe(404);
    expect((await app.handle(new Request("http://localhost/stats", { method: "POST" }))).status).toBe(404);
  });
});

describe("read at most once per window, so polling faster sees nothing new", () => {
  test("the free total at most once a minute, billing sums at most once an hour", async () => {
    let freeReads = 0;
    const snapshot = OpsService.snapshotter({
      freeCallsToday: async () => {
        freeReads++;
        return freeReads * 100;
      },
    });

    const first = await snapshot(T);
    await newAccount(); // after the hour's sums were read
    const sameMinute = await snapshot(T + 59_000);
    expect(freeReads).toBe(1);
    expect(sameMinute.freeCallsToday).toEqual(first.freeCallsToday);
    expect(sameMinute.billing).toEqual(first.billing);

    const nextMinute = await snapshot(T + 60_000);
    expect(freeReads).toBe(2);
    expect(nextMinute.freeCallsToday?.used).toBe(200);
    expect(nextMinute.billing).toEqual(first.billing); // still this hour

    const nextHour = await snapshot(T + HOUR);
    expect(nextHour.billing?.accounts).toBeGreaterThan(first.billing?.accounts ?? Infinity);
    expect(nextHour.billing?.asOf).toBe(new Date(T + HOUR).toISOString());
  });

  test("a failed read shows null and is retried on the next call", async () => {
    let fail = true;
    const snapshot = OpsService.snapshotter({
      freeCallsToday: async () => {
        if (fail) throw new Error("redis hiccup");
        return 7;
      },
    });
    expect((await snapshot(T)).freeCallsToday).toBeNull();
    fail = false;
    expect((await snapshot(T + 1_000)).freeCallsToday?.used).toBe(7);
  });

  test("buckets come from the stats: only completed ones", async () => {
    resetStats(T);
    stat("rpc.calls", "keyless.base", 5, T + 1_000);
    const snapshot = OpsService.snapshotter({ freeCallsToday: async () => 0 });
    expect((await snapshot(T + 30_000)).minutes).toEqual([]);
    expect((await snapshot(T + 60_000)).minutes.at(-1)?.counts).toEqual({ "rpc.calls.keyless.base": 5 });
  });
});
