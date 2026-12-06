/**
 * Server-side defaults for the `/rpc/*` JSON-RPC proxy.
 *
 * Rate limits, the free (keyless) allowance, and the JSON-RPC rules both
 * routes enforce. Other RPC knobs (timeouts, provider rotation, etc.)
 * belong here too as they get added.
 */

export const rpcConfig = {
  /**
   * Per-client rate-limit tunables. Adjust these to change throughput.
   *
   *   max       — requests allowed inside the window
   *   durationMs — window length in milliseconds
   *
   * The current setting (200 per 60s per client) is chosen to absorb the
   * typical burst of calls a wallet/dapp makes on page load without
   * exhausting the upstream provider quota. Wallets like MetaMask can
   * fire 50–100 calls in the first few seconds of a page load (chainId,
   * blockNumber, balance, allowance, multicall reads, etc.) — 200/min
   * leaves headroom for two or three such page loads per minute.
   *
   * The limiter is keyed by a salted IP hash (see `hashClientIp`), so
   * each public IP (IPv6: each /64) gets its own bucket. Fixed 60s window
   * from the client's first request. Counts HTTP requests; `free` below
   * counts the calls inside them.
   */
  rateLimit: {
    max: 200,
    durationMs: 60_000,

    /** Namespace for this limiter's keys in Redis. */
    redisKeyPrefix: "zxstim-rpc:rl:rpc:",
    /**
     * Redis must answer within this many ms, or the request is refused
     * (503). Redis on the same host answers in well under 1 ms; this only
     * trips when Redis is stalled.
     */
    redisTimeoutMs: 500,
    /** `Retry-After` (seconds) sent with the 503 when Redis is unavailable. */
    unavailableRetryAfterSec: 5,
  },

  /**
   * What a JSON-RPC body may contain, on both routes. Checked before
   * anything is counted or forwarded.
   */
  calls: {
    /** Largest batch accepted (every call in it counts). */
    maxBatch: 100,
    /** Methods refused (expensive upstream, not needed by wallets or dapps). */
    blockedMethodPrefixes: ["debug_", "trace_"],
    /**
     * Most blocks an eth_getLogs or eth_newFilter filter may span (fromBlock
     * to toBlock, inclusive). Matches the upstream: Alchemy Free answers wider
     * ranges with a 400, which would still be charged or counted, so they're
     * refused here first, for free. Raise it with the upstream plan.
     */
    maxLogsBlockRange: 10,
  },

  /**
   * The free allowance: what the keyless route serves, counted in JSON-RPC
   * calls (a batch of N counts N), on top of the per-request limit above.
   * Free means no account; accounts never get free credits (anyone can make
   * unlimited accounts, so the only scarce thing is the client's IP).
   *
   * Sized for the upstream's free plan, which every route and environment
   * shares: Alchemy Free is 30M compute units a month, about 40,000 calls a
   * day at ~25 CU per call. `totalPerDay` keeps free traffic to about half of
   * that, so it can't spend the month's quota early.
   */
  free: {
    /** Calls per client (IP) per minute: room for a wallet's page-load burst. Keep ≥ calls.maxBatch, or a full batch could never fit. */
    perMinute: 200,
    /** Calls per client (IP) per UTC day. */
    perDay: 10_000,
    /** Calls per UTC day across every keyless client together. */
    totalPerDay: 20_000,
    minuteMs: 60_000,
    /** Namespace for the allowance's counters in Redis. */
    redisKeyPrefix: "zxstim-rpc:free:",
  },

  /**
   * Per-client (IP) limit on billed `/rpc/{chain}/{key}` routes. Higher than
   * the keyless budget (every call is paid for); still per IP rather than
   * per key, so minting random keys can't buy fresh buckets.
   */
  keyedRateLimit: {
    max: 1_200,
    durationMs: 60_000,
    redisKeyPrefix: "zxstim-rpc:rl:keyed:",
  },
};
