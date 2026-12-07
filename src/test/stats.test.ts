/**
 * Tests for the ops stats (src/lib/stats.ts): what's counted, at which time
 * resolution, and that only completed buckets are shown. Pure: in memory,
 * with a pinned clock.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import {
  observeUpstream,
  recordResponse,
  resetStats,
  responseStatus,
  stat,
  statsSnapshot,
  trackResponses,
  upstreamFinished,
  upstreamStarted,
} from "../lib/stats";

/** 2026-12-07 10:00:00 UTC, on an hour boundary. */
const T = Date.UTC(2026, 11, 7, 10, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;

beforeEach(() => resetStats(T));

const lastMinute = (now: number) => statsSnapshot(now).minutes.at(-1);
const lastHour = (now: number) => statsSnapshot(now).hours.at(-1);

describe("time resolution", () => {
  test("only completed buckets are shown: the current minute and hour stay hidden", () => {
    stat("rpc.calls", "keyless.base", 3, T + 5_000);
    stat("account.register", "created", 1, T + 5_000);

    const now = statsSnapshot(T + 30_000);
    expect(now.minutes).toEqual([]);
    expect(now.hours).toEqual([]);

    expect(lastMinute(T + MIN)).toEqual({
      start: new Date(T).toISOString(),
      peakInFlight: 0,
      counts: { "rpc.calls.keyless.base": 3 },
    });
    expect(lastHour(T + HOUR - 1)).toBeUndefined(); // still the same hour
    expect(lastHour(T + HOUR)?.counts).toEqual({
      "account.register.created": 1,
      "rpc.calls.keyless.base": 3,
    });
  });

  test("RPC load is per minute and per hour; everything else per hour only", () => {
    for (const metric of ["rpc.http", "rpc.calls", "rpc.latency", "rpc.upstream"] as const) {
      stat(metric, "x", 1, T);
    }
    stat("rpc.out_of_credits", undefined, 1, T);
    stat("rpc.free.limited", "day", 1, T);
    stat("account.register", "created", 1, T);
    stat("credited", "credits", 50_000, T);
    stat("scan", "scanned", 1, T);
    stat("http", "account.balance.200", 1, T);
    stat("errors", "rpc.keyless", 1, T);

    expect(Object.keys(lastMinute(T + MIN)!.counts)).toEqual([
      "rpc.calls.x",
      "rpc.http.x",
      "rpc.latency.x",
      "rpc.upstream.x",
    ]);
    expect(Object.keys(lastHour(T + HOUR)!.counts)).toHaveLength(11);
  });

  test("per minute, statuses only by class; per hour, exact", () => {
    stat("rpc.http", "billed.402", 1, T);
    stat("rpc.http", "billed.401", 1, T);
    stat("rpc.http", "keyless.200", 2, T);
    stat("rpc.http", "keyless.503", 1, T);
    expect(lastMinute(T + MIN)!.counts).toEqual({
      "rpc.http.billed.4xx": 2,
      "rpc.http.keyless.2xx": 2,
      "rpc.http.keyless.5xx": 1,
    });
    expect(lastHour(T + HOUR)!.counts).toEqual({
      "rpc.http.billed.401": 1,
      "rpc.http.billed.402": 1,
      "rpc.http.keyless.200": 2,
      "rpc.http.keyless.503": 1,
    });
  });

  test("the last 60 minutes and 24 hours, oldest first, quiet ones as zeros, none before the start", () => {
    expect(statsSnapshot(T + 3 * MIN).minutes.map((m) => m.start)).toEqual([
      new Date(T).toISOString(),
      new Date(T + MIN).toISOString(),
      new Date(T + 2 * MIN).toISOString(),
    ]);
    stat("rpc.calls", "keyless.base", 1, T + 3 * HOUR);
    const later = statsSnapshot(T + 3 * HOUR + 2 * MIN);
    expect(later.minutes).toHaveLength(60);
    expect(later.minutes.at(-2)?.counts).toEqual({ "rpc.calls.keyless.base": 1 });
    expect(later.minutes.at(-1)?.counts).toEqual({});
    expect(later.hours).toHaveLength(3);
    expect(statsSnapshot(T + 3 * 24 * HOUR).hours).toHaveLength(24);
  });

  test("a clock that steps back keeps counting into the current bucket", () => {
    stat("rpc.calls", "keyless.base", 1, T + 2 * MIN);
    stat("rpc.calls", "keyless.base", 1, T + MIN); // NTP stepped back
    expect(lastMinute(T + 3 * MIN)?.counts).toEqual({ "rpc.calls.keyless.base": 2 });
  });
});

describe("privacy", () => {
  test("labels must be short identifiers; keys, hashes and IPs are dropped (counted unlabeled)", () => {
    const key = `0x${"ab".repeat(32)}`;
    stat("errors", key, 1, T);
    stat("errors", "203.0.113.7", 1, T);
    stat("errors", "2001:db8:1:2::beef", 1, T);
    stat("errors", "https://base-mainnet.g.alchemy.com/v2/abc", 1, T);
    expect(lastHour(T + HOUR)!.counts).toEqual({ errors: 4 });
  });

  test("responses are counted by route template, never by path (the billed path holds the key)", async () => {
    const key = "22".repeat(32);
    class Unavailable extends Error {}
    // Wired like src/index.ts: a global error hook first (unexpectedError there).
    const app = new Elysia()
      .onError({ as: "global" }, () => undefined)
      .use(trackResponses)
      .use(
        new Elysia({ prefix: "/rpc" })
          .onError(({ error, set }) => {
            if (!(error instanceof Unavailable)) return undefined;
            set.status = 503;
            return "unavailable";
          })
          .all("/:chain", () => "ok")
          .all("/:chain/:key", ({ params }) => {
            if (params.chain === "base") return new Response("out of credits", { status: 402 });
            throw new Unavailable();
          })
      )
      .get("/health", () => "ok");

    resetStats(Date.now());
    for (const path of ["/rpc/base", `/rpc/base/${key}`, `/rpc/ethereum/${key}`, "/health", `/nope/${key}`]) {
      await app.handle(new Request(`http://localhost${path}`, { method: path === "/health" ? "GET" : "POST" }));
    }
    await app.handle(new Request("http://localhost/rpc/base", { method: "OPTIONS" }));
    await Bun.sleep(10); // onAfterResponse runs after the response is handed back

    const counts = lastHour(Date.now() + HOUR)!.counts;
    expect(counts).toEqual({
      "http.health.200": 1,
      "http.other.404": 1,
      "rpc.http.billed.402": 1,
      "rpc.http.billed.503": 1,
      "rpc.http.keyless.200": 1,
    });
    expect(JSON.stringify(statsSnapshot(Date.now() + HOUR))).not.toContain(key);
  });

  test("route names come from a closed list", () => {
    recordResponse("POST", "/v1/account/keys", 201, T);
    recordResponse("DELETE", "/v1/account/keys/:keyHash", 204, T);
    recordResponse("GET", "/v1/account", 401, T);
    recordResponse("PUT", "/v1/account", 404, T);
    recordResponse("GET", undefined, 404, T);
    recordResponse("OPTIONS", "/rpc/:chain", 204, T);
    expect(lastHour(T + HOUR)!.counts).toEqual({
      "http.account.balance.401": 1,
      "http.account.register.201": 1,
      "http.account.revoke.204": 1,
      "http.other.404": 2,
    });
  });
});

describe("load", () => {
  test("upstream response times go into a histogram per chain", () => {
    observeUpstream("base", 40, T);
    observeUpstream("base", 120, T);
    observeUpstream("base", 250, T);
    observeUpstream("arbitrum-sepolia", 60_000, T);
    expect(lastMinute(T + MIN)!.counts).toEqual({
      "rpc.latency.arbitrum-sepolia.inf": 1,
      "rpc.latency.base.le250": 2,
      "rpc.latency.base.le50": 1,
    });
  });

  test("peak upstream requests in flight, per minute and per hour", () => {
    upstreamStarted(T);
    upstreamStarted(T);
    upstreamStarted(T);
    upstreamFinished();
    upstreamStarted(T + MIN); // 3 in flight again, in the next minute
    upstreamFinished();
    upstreamFinished();
    upstreamFinished();
    upstreamFinished(); // never below zero
    upstreamStarted(T + 2 * MIN);

    const { minutes } = statsSnapshot(T + 3 * MIN);
    expect(minutes.map((m) => m.peakInFlight)).toEqual([3, 3, 1]);
    expect(lastHour(T + HOUR)?.peakInFlight).toBe(3);
  });

  test("a response's status: its own when it's a Response, else set.status", () => {
    expect(responseStatus(new Response("", { status: 402 }), 200)).toBe(402);
    expect(responseStatus("unavailable", 503)).toBe(503);
    expect(responseStatus(undefined, "Not Found")).toBe(404);
    expect(responseStatus("ok", undefined)).toBe(200);
  });
});
