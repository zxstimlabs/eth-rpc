/**
 * Per-client rate limits: the one way to build one
 * ------------------------------------------------
 * A bare `rateLimit()` from elysia-rate-limit keys on what the plugin can
 * see. Inside a sub-app that's no server, so every client landed in one ""
 * bucket — in the original code and again after the Redis rewrite (fixed in
 * 6502440) — and its default key is the raw IP. `clientRateLimit` fixes the
 * parts that must never vary; agent/no-bare-rate-limit makes it the only
 * way to build a limiter.
 *
 * Register CORS before it, so preflights don't spend budget.
 */

import { rateLimit } from "elysia-rate-limit";
import { clientKey, getListeningServer } from "./client-id";
import type { RedisRateLimitContext } from "./redis-rate-limit";

export type ClientRateLimitOptions = {
  /** Requests allowed per window. */
  max: number;
  durationMs: number;
  /** Where the counts live (Redis, fails closed: RateLimiterUnavailableError → 503). */
  store: RedisRateLimitContext;
};

export const clientRateLimit = ({ max, durationMs, store }: ClientRateLimitOptions) =>
  rateLimit({
    max,
    duration: durationMs,
    // Only this module's routes; the plugin's default ("global") throttles `/` too.
    scoping: "scoped",
    // 4xx/5xx spend budget too, so erroring requests aren't free.
    countFailedRequest: true,
    context: store,
    // The plugin reads the server from the app it's mounted on (none, in a sub-app).
    injectServer: getListeningServer,
    // Salted IP hash from the registered server; never the raw IP, never one shared bucket.
    generator: clientKey,
  });
