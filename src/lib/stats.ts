/**
 * Ops stats: the operator's view of load and health
 * -------------------------------------------------
 * Rolling counts, in process memory only: nothing is written anywhere, and
 * they're gone when the process restarts (every deploy). Served only by the
 * ops listener (src/modules/ops), which is never public: 127.0.0.1 on the
 * host, put on the tailnet by `tailscale serve` (README "Monitoring").
 *
 * The same rules as the log (log.ts): counts of what happened, never who.
 * Metric names and labels are closed vocabularies; a label that isn't a
 * short identifier, or looks like a key, hash or IP, is dropped. No IPs
 * (even hashed), keys, account ids, memos, URLs or paths (`route` is the
 * route's template, "/rpc/:chain/:key", never the path with the key in it).
 *
 * Time resolution is part of the privacy budget. When traffic is low, a fine
 * timeline of rare events is close to a request log ("a balance read, then a
 * payment credited, in the same second"), and that link between a payment
 * and an account is exactly what billing never records. So:
 *
 *   RPC load: calls per chain, upstream outcomes    per minute (last 60) and per hour
 *   and latency, status classes, peak in flight
 *
 *   everything else: account operations, scans,     per hour only (last 24)
 *   credits, free-tier limits, errors
 *
 * and only COMPLETED buckets are shown. The current minute and hour stay
 * hidden until they end, so polling can't watch a counter tick.
 */

import { Elysia, StatusMap } from "elysia";
import { opsConfig } from "../config/ops";
import { safeIdent } from "./ident";

export type StatMetric =
  // RPC load: per minute and per hour.
  | "rpc.http" //              label: "<keyless|billed>.<status>" (per minute: <route>.<2xx|4xx|5xx>)
  | "rpc.calls" //             label: "<keyless|billed>.<chain>": JSON-RPC calls sent upstream
  | "rpc.latency" //           label: "<chain>.<le50|…|le10000|inf>": upstream response time, ms
  | "rpc.upstream" //          label: "<chain>.<5xx|429|unreachable>"
  // Per hour only.
  | "rpc.free.limited" //      label: minute | day | total
  | "rpc.out_of_credits"
  | "http" //                  label: "<account.register|account.revoke|account.balance|health|other>.<status>"
  | "account.register" //      label: created | exists | revoked | conflict | limit
  | "credited" //              label: payments | credits
  | "scan" //                  label: scanned | recent | rationed
  | "scan.chain_failed" //     label: chain id
  | "scan.wrong_chain" //      label: chain id
  | "scan.upstream_calls" //   JSON-RPC calls scans made (they spend the upstream's quota too)
  | "unavailable" //           label: redis | billing (a 503 was served)
  | "failed" //                label: where a background task failed
  | "errors" //                label: where an unexpected error (a bug) happened
  | "error.repeated"; //       label: where

const PER_MINUTE: ReadonlySet<StatMetric> = new Set<StatMetric>([
  "rpc.http",
  "rpc.calls",
  "rpc.latency",
  "rpc.upstream",
]);

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

type Bucket = { start: number; counts: Map<string, number>; peakInFlight: number };

const bucket = (start: number, peakInFlight = 0): Bucket => ({ start, counts: new Map(), peakInFlight });

/** Upstream requests in flight right now (RPC proxy only). */
let inFlight = 0;

/** Fixed, clock-aligned windows (UTC minutes or hours); keeps the last `keep` completed ones. */
class Window {
  private current: Bucket;
  private readonly done = new Map<number, Bucket>();

  constructor(
    private readonly sizeMs: number,
    private readonly keep: number,
    now: number
  ) {
    this.current = bucket(this.startOf(now));
  }

  private startOf(now: number) {
    return now - (now % this.sizeMs);
  }

  /** The bucket counting `now`, closing the current one once its time is up. */
  at(now: number): Bucket {
    const start = this.startOf(now);
    // A clock that steps back keeps counting into the current bucket.
    if (start > this.current.start) {
      this.done.set(this.current.start, this.current);
      for (const old of this.done.keys()) {
        if (old < start - this.keep * this.sizeMs) this.done.delete(old);
      }
      this.current = bucket(start, inFlight);
    }
    return this.current;
  }

  /** The last `keep` completed buckets, oldest first, none before `since`; quiet ones as zeros. */
  completed(now: number, since: number): Bucket[] {
    const start = this.at(now).start;
    const out: Bucket[] = [];
    for (let i = this.keep; i >= 1; i--) {
      const s = start - i * this.sizeMs;
      if (s + this.sizeMs > since) out.push(this.done.get(s) ?? bucket(s));
    }
    return out;
  }
}

let startedAt = Date.now();
let minutes = new Window(MINUTE_MS, opsConfig.stats.minutes, startedAt);
let hours = new Window(HOUR_MS, opsConfig.stats.hours, startedAt);

const add = (b: Bucket, key: string, n: number) => {
  b.counts.set(key, (b.counts.get(key) ?? 0) + n);
};

/** "keyless.402" → "keyless.4xx": per minute, statuses are shown only by class. */
const statusClass = (label: string) => label.replace(/\.([1-5])\d\d$/, ".$1xx");

/**
 * Count `n` of `metric`. A label that isn't a safe identifier is dropped
 * (counted unlabeled). `now` is for tests.
 */
export const stat = (metric: StatMetric, label?: string | number, n = 1, now = Date.now()) => {
  if (!Number.isSafeInteger(n) || n <= 0) return;
  const tag = label === undefined ? undefined : safeIdent(String(label));
  add(hours.at(now), tag ? `${metric}.${tag}` : metric, n);
  if (PER_MINUTE.has(metric)) {
    const minuteTag = tag && metric === "rpc.http" ? statusClass(tag) : tag;
    add(minutes.at(now), minuteTag ? `${metric}.${minuteTag}` : metric, n);
  }
};

/** One upstream response time, into the chain's histogram. */
export const observeUpstream = (chain: string, ms: number, now = Date.now()) => {
  const bound = opsConfig.stats.latencyBoundsMs.find((b) => ms <= b);
  stat("rpc.latency", `${chain}.${bound === undefined ? "inf" : `le${bound}`}`, 1, now);
};

/** An upstream request started; the minute's and hour's peak follow it. Pair with `upstreamFinished`. */
export const upstreamStarted = (now = Date.now()) => {
  inFlight++;
  for (const b of [minutes.at(now), hours.at(now)]) b.peakInFlight = Math.max(b.peakInFlight, inFlight);
};

export const upstreamFinished = () => {
  inFlight = Math.max(0, inFlight - 1);
};

// --- Responses, by route --------------------------------------------------------

/** Route templates (never paths) of the RPC routes. */
const RPC_ROUTES: ReadonlyMap<string, "keyless" | "billed"> = new Map([
  ["/rpc/:chain", "keyless"],
  ["/rpc/:chain/:key", "billed"],
]);

/** "<method> <route template>" → name; anything else is "other". */
const ROUTE_NAMES: ReadonlyMap<string, string> = new Map([
  ["POST /v1/account/keys", "account.register"],
  ["DELETE /v1/account/keys/:keyHash", "account.revoke"],
  ["GET /v1/account", "account.balance"],
  ["GET /health", "health"],
]);

/** Count one response: RPC routes per minute and hour, the rest per hour. */
export const recordResponse = (method: string, route: string | undefined, status: number, now = Date.now()) => {
  if (method === "OPTIONS") return; // CORS preflights, answered by the cors plugin
  const rpc = route === undefined ? undefined : RPC_ROUTES.get(route);
  if (rpc) {
    stat("rpc.http", `${rpc}.${status}`, 1, now);
    return;
  }
  stat("http", `${ROUTE_NAMES.get(`${method} ${route ?? ""}`) ?? "other"}.${status}`, 1, now);
};

const STATUS_CODES: ReadonlyMap<string, number> = new Map(Object.entries(StatusMap));

/**
 * The status a response went out with: a returned Response carries its own;
 * otherwise `set.status` (the modules' error handlers set it), a number or
 * Elysia's name for one ("Not Found").
 */
export const responseStatus = (responseValue: unknown, setStatus: unknown): number => {
  if (responseValue instanceof Response) return responseValue.status;
  if (typeof setStatus === "number") return setStatus;
  return (typeof setStatus === "string" ? STATUS_CODES.get(setStatus) : undefined) ?? 200;
};

/**
 * Mount on the root app, after its global `onError` and before the modules:
 * counts every response by route template and status. (Without an error
 * handler on the root, Elysia skips after-response hooks for unmatched
 * paths whenever a sub-app has its own, so their 404s would go uncounted.)
 */
export const trackResponses = new Elysia({ name: "stats.responses" }).onAfterResponse(
  { as: "global" },
  ({ request, route, set, responseValue }) => {
    recordResponse(request.method, route, responseStatus(responseValue, set.status));
  }
);

// --- Reading --------------------------------------------------------------------

export type StatsBucket = {
  /** Start of the minute or hour (UTC). */
  start: string;
  /** Most upstream requests in flight at once. */
  peakInFlight: number;
  /** "<metric>.<label>" → count, sorted; metrics with nothing counted are left out. */
  counts: Record<string, number>;
};

const view = (b: Bucket): StatsBucket => ({
  start: new Date(b.start).toISOString(),
  peakInFlight: b.peakInFlight,
  counts: Object.fromEntries([...b.counts].toSorted(([x], [y]) => x.localeCompare(y))),
});

/** Completed minutes and hours since this process started, oldest first. */
export const statsSnapshot = (now = Date.now()) => ({
  startedAt: new Date(startedAt).toISOString(),
  minutes: minutes.completed(now, startedAt).map(view),
  hours: hours.completed(now, startedAt).map(view),
});

/** Start over as if the process had just started (tests). */
export const resetStats = (now = Date.now()) => {
  startedAt = now;
  inFlight = 0;
  minutes = new Window(MINUTE_MS, opsConfig.stats.minutes, now);
  hours = new Window(HOUR_MS, opsConfig.stats.hours, now);
};
