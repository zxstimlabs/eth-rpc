/**
 * Tests for the privacy-safe log (src/lib/log.ts): what may and may not be
 * written. Pure: lines are captured in memory.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { BillingUnavailableError, InsufficientCreditsError } from "../lib/billing/errors";
import { captureLog, count, flushSummary, logError, logStarted, unexpectedError } from "../lib/log";
import { RateLimiterUnavailableError } from "../lib/redis-rate-limit";
import { jsonRecord, recordOf, stringsOf } from "./fakes";

// Things that must never reach the log.
const KEY = "22".repeat(32);
const MEMO = `0x${"50670ddd".repeat(8)}`;
const IP4 = "203.0.113.7";
const IP6 = "2001:db8:1:2::beef";
const URL_WITH_KEY = `https://base-mainnet.g.alchemy.com/v2/${"Ab9".repeat(10)}`;
const PRIVATE = [KEY, MEMO.slice(2), IP4, IP6, URL_WITH_KEY, "alchemy", "secret"];

let lines: string[] = [];
let restore: () => void;

beforeEach(() => {
  restore = captureLog((line) => lines.push(line));
  flushSummary(); // start from an empty window
  lines = [];
});

afterEach(() => restore());

const parsed = () => lines.map(jsonRecord);

/** Throws and logs the same kind of error each time (same place, same frame). */
const failTheSameWay = () => {
  try {
    throw new RangeError(`bad ${KEY}`);
  } catch (error) {
    logError("scan.background", error);
  }
};
const expectNothingPrivate = () => {
  const all = lines.join("\n");
  for (const value of PRIVATE) expect(all).not.toContain(value);
};

describe("errors", () => {
  test("only the class name, a code and code locations — never the message", () => {
    const error = Object.assign(
      new TypeError(`secret ${KEY} from ${IP4} via ${URL_WITH_KEY} memo ${MEMO}`),
      { code: "ECONNREFUSED" }
    );
    logError("rpc.keyless", error);

    const [line] = parsed();
    expect(line).toMatchObject({ event: "error", where: "rpc.keyless", error: "TypeError", code: "ECONNREFUSED" });
    expect(Object.keys(line!).toSorted()).toEqual(["code", "error", "event", "stack", "where"]);
    const stack = stringsOf(line!.stack);
    expect(stack.length).toBeGreaterThan(0);
    expect(stack.length).toBeLessThanOrEqual(8);
    for (const frame of stack) expect(frame.startsWith("at ")).toBe(true);
    expect(stack.join("\n")).toContain("log.test.ts");
    expectNothingPrivate();
  });

  test("codes must look like codes; the cause's class and code are kept, its message isn't", () => {
    const cause = Object.assign(new Error(`duplicate key (key_hash)=(${MEMO})`), { errno: "23505" });
    logError("billing", Object.assign(new Error(`Failed query, params: ${KEY}`), { cause, code: `x ${KEY}` }));
    const [line] = parsed();
    expect(line).toMatchObject({ error: "Error", cause: "Error", causeCode: "23505" });
    expect(line!.code).toBeUndefined();
    expectNothingPrivate();
  });

  test("each kind of error is written once per window; repeats are counted", () => {
    failTheSameWay();
    failTheSameWay();
    failTheSameWay();
    expect(parsed().filter((l) => l.event === "error")).toHaveLength(1);

    flushSummary();
    expect(parsed()[parsed().length - 1]).toMatchObject({
      event: "summary",
      counts: { "error.repeated.scan.background": 2 },
    });
    // A new window logs it again.
    failTheSameWay();
    expect(parsed().filter((l) => l.event === "error")).toHaveLength(2);
  });

  test("Redis/Postgres down and out-of-credits are operational: counted, not logged as errors", () => {
    logError("lease.return", new BillingUnavailableError());
    logError("lease.return", new RateLimiterUnavailableError());
    logError("rpc", new InsufficientCreditsError());
    expect(lines).toEqual([]);
    flushSummary();
    expect(parsed()).toHaveLength(1);
    expect(parsed()[0]).toMatchObject({ event: "summary", counts: { "failed.lease.return": 2, "failed.rpc": 1 } });
  });

  test("a place name that isn't a plain identifier, or non-Error throws, still log safely", () => {
    logError(`rpc/${KEY}`, `thrown string ${KEY}`);
    const [line] = parsed();
    expect(line).toMatchObject({ where: "unknown", error: "Error" });
    expectNothingPrivate();
  });
});

describe("counts", () => {
  test("one summary per window: sorted counts, nothing when empty", () => {
    flushSummary(); // empty window
    expect(lines).toEqual([]);

    count("rpc.upstream", "base.429");
    count("rpc.upstream", "base.429");
    count("rpc.free.limited", "day");
    count("scan.chain_failed", 84532);
    count("rpc.out_of_credits");
    flushSummary();
    const [line] = parsed();
    expect(line!.event).toBe("summary");
    expect(typeof line!.windowSec).toBe("number");
    expect(line!.counts).toEqual({
      "rpc.free.limited.day": 1,
      "rpc.out_of_credits": 1,
      "rpc.upstream.base.429": 2,
      "scan.chain_failed.84532": 1,
    });
    const keys = Object.keys(recordOf(line!.counts));
    expect(keys).toEqual(keys.toSorted());

    flushSummary(); // counters reset
    expect(lines).toHaveLength(1);
  });

  test("labels that look like keys, memos or IPs are dropped (counted unlabeled)", () => {
    for (const label of [KEY, MEMO, IP4, IP6, URL_WITH_KEY, "has space"]) count("scan", label);
    flushSummary();
    expect(parsed()[0]!.counts).toEqual({ scan: 6 });
    expectNothingPrivate();
  });
});

describe("unexpectedError (the app-wide error hook)", () => {
  test("a bug: logged privately, answered with a bare 500 that doesn't echo the message", async () => {
    const res = unexpectedError("UNKNOWN", new Error(`upstream ${URL_WITH_KEY} failed`), "/rpc/:chain/:key");
    expect(res!.status).toBe(500);
    const body = await res!.text();
    expect(body).toBe('{"error":"internal error"}');
    expect(parsed()[0]).toMatchObject({ event: "error", where: "/rpc/:chain/:key" });
    expectNothingPrivate();
  });

  test("routine outcomes pass through untouched and unlogged", () => {
    expect(unexpectedError("NOT_FOUND", new Error("x"), undefined)).toBeUndefined();
    expect(unexpectedError("VALIDATION", new Error("x"), "/v1/account/keys")).toBeUndefined();
    expect(unexpectedError("UNKNOWN", new BillingUnavailableError(), "/v1/account")).toBeUndefined();
    expect(unexpectedError("UNKNOWN", new InsufficientCreditsError(), "/rpc/:chain/:key")).toBeUndefined();
    expect(lines).toEqual([]);
  });
});

test("the startup line", () => {
  logStarted(8000);
  expect(parsed()).toEqual([{ event: "started", port: 8000 }]);
});

test("a failing sink never breaks the caller", () => {
  const undo = captureLog(() => {
    throw new Error("disk full");
  });
  try {
    expect(() => logStarted(8000)).not.toThrow();
    expect(() => logError("x", new Error("y"))).not.toThrow();
  } finally {
    undo();
  }
});
