/**
 * Tests for the /rpc/* proxy endpoints. Privacy/passthrough behaviour is
 * exercised on /rpc/ethereum (every chain shares `RpcService.proxy`); the
 * routing table is checked for every chain.
 *
 * These tests mock `globalThis.fetch` (mockFetch, a spy) to capture the
 * outbound request. That lets us assert privacy behaviour (stripped
 * headers, fixed User-Agent, byte-exact body passthrough) without making
 * real network calls.
 *
 * `afterEach` restores every mock so none can leak into other test files.
 *
 * Rate-limit counts and the free allowance live in Redis, so these tests
 * need `REDIS_URL` pointing at a disposable Redis. Both are cleared before
 * each test. (`rpc.handle()` has no server, so requests without an
 * `X-Real-IP` header share the "" client key.)
 */

import { afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { freeQuota, rpc, rpcRateLimitStore } from "../modules/rpc";
import { bodyText, mockFetch, rpcErrorOf, urlOf } from "./fakes";
import { redis } from "../lib/redis";
import { RateLimiterUnavailableError } from "../lib/redis-rate-limit";
import { rpcConfig } from "../config/rpc";

beforeAll(async () => {
  await redis.connect();
});

beforeEach(async () => {
  await rpcRateLimitStore.reset();
  await freeQuota.reset();
});

/** One valid JSON-RPC call (the keyless route only forwards valid ones). */
const CALL = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] });

type FetchArgs = { url: string; init: RequestInit | undefined };

const UPSTREAM_RESPONSE_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  result: "0x1234",
});

describe("POST /rpc/ethereum", () => {
  let lastCall: FetchArgs | null;
  let mockStatus: number;
  let unreachable: boolean;

  beforeEach(() => {
    lastCall = null;
    mockStatus = 200;
    unreachable = false;
    // A capturing fetch mock.
    mockFetch(async (input, init) => {
      if (unreachable) throw new Error("connection refused");
      lastCall = { url: urlOf(input), init };
      return new Response(UPSTREAM_RESPONSE_BODY, {
        status: mockStatus,
        headers: { "content-type": "application/json" },
      });
    });
  });

  afterEach(() => {
    mock.restore();
  });

  test("forwards POST body byte-for-byte to upstream", async () => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      method: "eth_blockNumber",
      params: [],
      id: 1,
    });

    const res = await rpc.handle(
      new Request("http://localhost/rpc/ethereum", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      })
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe(UPSTREAM_RESPONSE_BODY);

    // Verify the upstream received the exact same bytes.
    expect(lastCall).not.toBeNull();
    expect(bodyText(lastCall!.init)).toBe(body);
  });

  test("strips identifying headers from the outbound request", async () => {
    await rpc.handle(
      new Request("http://localhost/rpc/ethereum", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "EvilBrowser/6.6 (Linux)",
          "accept-language": "en-US",
          referer: "https://customer.example.com/page",
          origin: "https://customer.example.com",
          cookie: "session=deadbeef",
          "x-forwarded-for": "203.0.113.42",
          "sec-ch-ua": '"Chromium";v="130"',
        },
        body: CALL,
      })
    );

    const fwd = new Headers(lastCall!.init!.headers);

    // User-Agent is overridden to the fixed proxy value.
    expect(fwd.get("user-agent")).toBe("zxstim-rpc/1.0");

    // All identifying headers are dropped.
    expect(fwd.get("accept-language")).toBeNull();
    expect(fwd.get("referer")).toBeNull();
    expect(fwd.get("origin")).toBeNull();
    expect(fwd.get("cookie")).toBeNull();
    expect(fwd.get("x-forwarded-for")).toBeNull();
    expect(fwd.get("sec-ch-ua")).toBeNull();

    // Allowed headers pass through.
    expect(fwd.get("content-type")).toBe("application/json");
  });

  test("upstream unreachable → a JSON-RPC 502, not a bare 500", async () => {
    unreachable = true;
    const res = await rpc.handle(
      new Request("http://localhost/rpc/ethereum", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: CALL,
      })
    );
    expect(res.status).toBe(502);
    expect((await rpcErrorOf(res)).message).toBe("upstream unavailable");
    // The allowance was spent (1 call of 10,000), so the 502 still says what's left.
    expect(res.headers.get("x-free-remaining")).toBe("9999");
  });

  test("preserves the upstream HTTP status code", async () => {
    mockStatus = 503;

    const res = await rpc.handle(
      new Request("http://localhost/rpc/ethereum", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: CALL,
      })
    );

    expect(res.status).toBe(503);
  });

  test("response carries CORS headers for cross-origin callers", async () => {
    const res = await rpc.handle(
      new Request("http://localhost/rpc/ethereum", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://app.example.com",
        },
        body: CALL,
      })
    );

    // With `origin: true, credentials: false` the plugin sets `*`.
    expect(res.headers.get("access-control-allow-origin")).toBeTruthy();
  });

  test("OPTIONS preflight is handled locally (not proxied upstream)", async () => {
    const res = await rpc.handle(
      new Request("http://localhost/rpc/ethereum", {
        method: "OPTIONS",
        headers: {
          origin: "https://app.example.com",
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type",
        },
      })
    );

    // CORS plugin responded — no upstream call was made.
    expect(lastCall).toBeNull();
    expect(res.headers.get("access-control-allow-origin")).toBeTruthy();
  });
});

describe("chain routing", () => {
  let upstreamUrl: string | null;

  beforeEach(() => {
    upstreamUrl = null;
    mockFetch(async (input) => {
      upstreamUrl = urlOf(input);
      return new Response(UPSTREAM_RESPONSE_BODY, { status: 200 });
    });
  });

  afterEach(() => {
    mock.restore();
  });

  // Each path must reach the upstream from its own env var. Catches a
  // copy-paste route pointing at the wrong chain (only detectable when the
  // env values differ, which they do in any real config).
  test.each([
    ["/rpc/ethereum", "ETHEREUM_RPC_URL"],
    ["/rpc/arbitrum", "ARBITRUM_RPC_URL"],
    ["/rpc/base", "BASE_RPC_URL"],
    ["/rpc/sepolia", "SEPOLIA_RPC_URL"],
    ["/rpc/arbitrum-sepolia", "ARBITRUM_SEPOLIA_RPC_URL"],
    ["/rpc/base-sepolia", "BASE_SEPOLIA_RPC_URL"],
  ])("%s proxies to %s", async (path, envVar) => {
    const res = await rpc.handle(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: CALL,
      })
    );

    expect(res.status).toBe(200);
    expect(upstreamUrl).toBe(process.env[envVar]!);
  });

  test("an unknown chain is a 404 and never reaches an upstream", async () => {
    const res = await rpc.handle(
      new Request("http://localhost/rpc/dogecoin", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: CALL,
      })
    );
    expect(res.status).toBe(404);
    expect(upstreamUrl).toBeNull();
  });

  test("names that exist on every object (e.g. toString) aren't chains", async () => {
    const res = await rpc.handle(
      new Request("http://localhost/rpc/toString", { method: "POST", body: CALL })
    );
    expect(res.status).toBe(404);
  });
});

/** POST one JSON-RPC call to /rpc/ethereum. */
const post = (headers: Record<string, string> = {}) =>
  rpc.handle(
    new Request("http://localhost/rpc/ethereum", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: CALL,
    })
  );

describe("rate limiting (Redis-backed)", () => {
  let upstreamCalls: number;

  beforeEach(() => {
    upstreamCalls = 0;
    mockFetch(async () => {
      upstreamCalls++;
      return new Response(UPSTREAM_RESPONSE_BODY, { status: 200 });
    });
  });

  afterEach(() => {
    mock.restore();
  });

  test("allows `max` requests per window, then answers 429 without proxying", async () => {
    const { max } = rpcConfig.rateLimit;

    for (let i = 0; i < max; i++) {
      const res = await post();
      expect(res.status).toBe(200);
    }
    expect(upstreamCalls).toBe(max);

    const limited = await post();
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBeTruthy();
    expect(limited.headers.get("ratelimit-remaining")).toBe("0");
    expect(upstreamCalls).toBe(max); // the 429 never reached the upstream
  });

  // Needs TRUST_PROXY=1 at module load (set in deploy/compose.test.yaml and CI).
  test.if(process.env.TRUST_PROXY === "1")(
    "each client (X-Real-IP from nginx) gets its own bucket",
    async () => {
      const { max } = rpcConfig.rateLimit;
      for (let i = 0; i < max; i++) {
        expect((await post({ "x-real-ip": "203.0.113.1" })).status).toBe(200);
      }
      expect((await post({ "x-real-ip": "203.0.113.1" })).status).toBe(429);
      // A different client is unaffected by the first one's usage.
      expect((await post({ "x-real-ip": "203.0.113.2" })).status).toBe(200);
    }
  );

  test("fails closed: limiter unavailable → 503 with Retry-After and CORS, no upstream call", async () => {
    spyOn(rpcRateLimitStore, "increment").mockImplementation(async () => {
      throw new RateLimiterUnavailableError();
    });
    const res = await post({ origin: "https://app.example.com" });

    expect(res.status).toBe(503);
    expect(await res.text()).toBe("rate limiter unavailable");
    expect(res.headers.get("retry-after")).toBe(String(rpcConfig.rateLimit.unavailableRetryAfterSec));
    expect(res.headers.get("access-control-allow-origin")).toBeTruthy();
    expect(upstreamCalls).toBe(0);
  });
});

/** A JSON-RPC batch of `n` calls. */
const batchOf = (n: number, method = "eth_blockNumber") =>
  JSON.stringify(Array.from({ length: n }, (_, id) => ({ jsonrpc: "2.0", id, method, params: [] })));

/** One eth_getLogs call over fromBlock..toBlock. */
const getLogs = (fromBlock: string, toBlock: string) =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getLogs", params: [{ fromBlock, toBlock }] });

/** Send `body` to /rpc/ethereum (GET sends none). */
const send = (body: string, headers: Record<string, string> = {}, method = "POST") =>
  rpc.handle(
    new Request("http://localhost/rpc/ethereum", {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: method === "GET" ? undefined : body,
    })
  );

describe("free allowance (keyless)", () => {
  let upstreamCalls: number;

  beforeEach(() => {
    upstreamCalls = 0;
    mockFetch(async () => {
      upstreamCalls++;
      return new Response(UPSTREAM_RESPONSE_BODY, { status: 200 });
    });
  });

  afterEach(() => {
    mock.restore();
  });

  test("each answer says exactly what's left of the day's allowance, and browsers may read it", async () => {
    const { maxBatch } = rpcConfig.calls;
    const origin = { origin: "https://app.example.com" };
    const first = await send(batchOf(maxBatch), origin); // 9,900 left
    expect(first.status).toBe(200);
    expect(first.headers.get("x-free-remaining")).toBe("9900");
    expect(first.headers.get("x-free-limit")).toBe(String(rpcConfig.free.perDay));
    const exposed = (first.headers.get("access-control-expose-headers") ?? "").toLowerCase();
    expect(exposed).toContain("x-free-remaining");
    expect(exposed).toContain("x-free-limit");

    expect((await send(CALL)).headers.get("x-free-remaining")).toBe("9899"); // a call counts 1
    expect((await send(batchOf(maxBatch - 1))).headers.get("x-free-remaining")).toBe("9800"); // a batch counts each call

    // Refused by the minute (200 calls spent): nothing more is spent, and the 429 says so.
    const limited = await send(CALL);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("x-free-remaining")).toBe("9800");
  });

  test("counts calls, not requests: two batches of 100 use up the minute", async () => {
    const { perMinute } = rpcConfig.free;
    const { maxBatch } = rpcConfig.calls;
    for (let sent = 0; sent < perMinute; sent += maxBatch) {
      expect((await send(batchOf(maxBatch))).status).toBe(200);
    }
    const limited = await send(CALL);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await rpcErrorOf(limited)).toEqual({ code: -32005, message: "rate limited" });
    expect(upstreamCalls).toBe(perMinute / maxBatch);
  });

  test("only well-formed JSON-RPC POSTs are forwarded, and refusals spend nothing", async () => {
    const { maxBatch } = rpcConfig.calls;
    const cases: [string, Response, number, number][] = [
      ["GET", await send("", {}, "GET"), 405, -32600],
      ["not JSON", await send("{oops"), 400, -32700],
      ["not a call", await send("{}"), 400, -32600],
      ["empty batch", await send("[]"), 400, -32600],
      ["batch too large", await send(batchOf(maxBatch + 1)), 400, -32600],
      ["debug_*", await send(batchOf(1, "debug_traceTransaction")), 400, -32601],
      ["trace_* inside a batch", await send(`[${CALL},${batchOf(1, "trace_block").slice(1, -1)}]`), 400, -32601],
      ["eth_getLogs over 10 blocks", await send(getLogs("0x100", "0x10a")), 400, -32600],
    ];
    for (const [name, res, status, code] of cases) {
      expect([name, res.status, (await rpcErrorOf(res)).code]).toEqual([name, status, code]);
      // The allowance was never checked, so nothing is reported.
      expect([name, res.headers.get("x-free-remaining")]).toEqual([name, null]);
    }
    expect(upstreamCalls).toBe(0);
    // Nothing above was spent: the whole minute is still there.
    expect((await send(batchOf(maxBatch))).status).toBe(200);
    expect((await send(batchOf(maxBatch))).status).toBe(200);
  });

  test("eth_getLogs within 10 blocks (inclusive) is forwarded", async () => {
    const res = await send(getLogs("0x100", "0x109"));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-free-remaining")).toBe(String(rpcConfig.free.perDay - 1));
    expect(upstreamCalls).toBe(1);
  });

  test("daily allowance and daily total: 429 with when to retry, CORS kept, not proxied", async () => {
    const take = spyOn(freeQuota, "take");
    for (const [limit, message] of [
      ["day", "daily free allowance used up; use an API key for more"],
      ["total", "free tier at capacity for today; use an API key"],
    ] as const) {
      take.mockImplementation(async () => ({ ok: false, limit, retryAfterSec: 3600, dayRemaining: 1_234 }));
      const res = await send(CALL, { origin: "https://app.example.com" });
      expect(res.status).toBe(429);
      expect(res.headers.get("retry-after")).toBe("3600");
      // The client's own count, never the shared daily total.
      expect(res.headers.get("x-free-remaining")).toBe("1234");
      expect(res.headers.get("access-control-allow-origin")).toBeTruthy();
      expect(await rpcErrorOf(res)).toEqual({ code: -32005, message });
    }
    expect(upstreamCalls).toBe(0);
  });

  test("fails closed: allowance unavailable → 503 with Retry-After, not proxied", async () => {
    spyOn(freeQuota, "take").mockImplementation(async () => {
      throw new RateLimiterUnavailableError();
    });
    const res = await send(CALL);
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe(String(rpcConfig.rateLimit.unavailableRetryAfterSec));
    expect(upstreamCalls).toBe(0);
  });

  // Needs TRUST_PROXY=1 at module load (set in deploy/compose.test.yaml and CI).
  test.if(process.env.TRUST_PROXY === "1")("each client has its own allowance", async () => {
    const { maxBatch } = rpcConfig.calls;
    const a = { "x-real-ip": "203.0.113.1" };
    expect((await send(batchOf(maxBatch), a)).status).toBe(200);
    expect((await send(batchOf(maxBatch), a)).status).toBe(200);
    expect((await send(CALL, a)).status).toBe(429);
    expect((await send(CALL, { "x-real-ip": "203.0.113.2" })).status).toBe(200);
    // Same IPv6 /64 = same client.
    expect((await send(batchOf(maxBatch), { "x-real-ip": "2001:db8::1" })).status).toBe(200);
    expect((await send(batchOf(maxBatch), { "x-real-ip": "2001:db8::2" })).status).toBe(200);
    expect((await send(CALL, { "x-real-ip": "2001:db8::3" })).status).toBe(429);
  });
});
