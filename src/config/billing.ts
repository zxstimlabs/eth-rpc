/**
 * Server-side defaults for prepaid credits (billing).
 *
 * Model: 1 credit = 1 JSON-RPC call (a batch of N costs N). Credits are
 * bought on-chain (see zxstimlabs/rpc-pay-contracts) by paying one of the
 * account's memos; the server finds those payments itself (lib/billing/
 * scanner.ts). Never accepted from the client.
 *
 * Hot path: credits are spent from a per-account *lease* in Redis, refilled
 * from the durable balance in Postgres `lease.size` credits at a time. Each
 * credit is in exactly one place: Postgres `accounts.balance`, or a Redis
 * lease (tracked in Postgres as `accounts.leased`). See lib/billing/leases.ts.
 */

/** An RpcPay contract on one chain (see `billingConfig.payments`). */
export type PayContract = {
  chainId: number;
  address: string;
  /**
   * A payment counts once it's this many seconds old (by its block's
   * timestamp, `paidAt`), i.e. a few blocks deep. Reorgs that deep are
   * vanishingly rare; the `safe` tag would make users wait 2–14 minutes.
   */
  confirmSec: number;
};

/**
 * The chains whose RpcPay payments buy credits: mainnets only, in every
 * environment. Testnet ETH is free, so a testnet contract that counted
 * would hand out free credits.
 */
export type PayChain = "ethereum" | "base" | "arbitrum";

/**
 * RpcPay's address on all three mainnets (deployed with CREATE3 through
 * CreateX from zxstimlabs/rpc-pay-contracts 3157092; verified on the block
 * explorers and Sourcify). The same deploy on a testnet would land here too,
 * so the address alone doesn't tell mainnet from testnet: every read also
 * checks the upstream's chain id (lib/billing/chain.ts).
 */
const RPC_PAY = "0xA429f17A2402ceC6cBBec9253F0a636e2b09Bac2";

export const billingConfig = {
  /** Credits per US dollar paid: 1 credit = 1 call, $1 = 10,000 calls. */
  creditsPerUsd: 10_000,

  /**
   * Where credits are bought: the ownerless RpcPay contract
   * (zxstimlabs/rpc-pay-contracts) on each mainnet, keyed by the chain's
   * /rpc path name, whose upstream (lib/upstreams.ts) is used to read it.
   * No testnets, in any environment (see `PayChain`).
   *
   * A scan reads `paymentsBatch(memos)` from each contract (one eth_call
   * per 20 memos per chain, no log scanning). Stablecoins (6 decimals: USDC
   * everywhere, USDT on Ethereum, USD₮0 on Arbitrum; the contract accepts
   * nothing else) count at $1 per unit; ETH at the Chainlink ETH/USD price
   * when it was paid.
   */
  payments: {
    contracts: {
      ethereum: { chainId: 1, address: RPC_PAY, confirmSec: 36 }, // 3 blocks
      base: { chainId: 8453, address: RPC_PAY, confirmSec: 20 }, // 10 blocks
      arbitrum: { chainId: 42161, address: RPC_PAY, confirmSec: 5 }, // ~20 blocks
    } satisfies Record<PayChain, PayContract>,
    /**
     * Chainlink ETH/USD (8 decimals) on Ethereum mainnet. ETH is the same
     * asset on every chain, so this one feed prices ETH paid on any of them.
     */
    ethUsdFeed: {
      chain: "ethereum",
      chainId: 1,
      address: "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419",
      /**
       * A round older than this when the payment was made means the feed
       * had stalled; the first round after the payment is used instead (the
       * feed's heartbeat is 1 hour).
       */
      maxAgeSec: 3 * 60 * 60,
    },
    /** Per upstream call; slower counts as unavailable (503, retry). */
    rpcTimeoutMs: 5_000,
  },

  /**
   * Scans: finding an account's payments. The wallet pays memo n = 0, 1, …
   * on each chain and makes no claim call; a request carrying one of the
   * account's API keys unseals its view key and the server reads that
   * account's memos (lib/billing/scanner.ts). Each scan costs a few upstream
   * calls and accounts are free to create, so scans are rationed.
   */
  scan: {
    /** Memos read per `paymentsBatch` call; a batch with nothing paid ends the scan. */
    gapLimit: 20,
    /** At most this many batches per chain per scan (bounds one scan's cost). */
    maxBatches: 25,
    /**
     * Minimum gap between scans of one account when asked (balance read,
     * out of credits)...
     */
    askedGapMs: 30_000,
    /** ...and when running low, in the background while it still has credits. */
    backgroundGapMs: 10 * 60_000,
    /** Below this many credits left, scan in the background. */
    lowBalance: 2_000,
    /** Scans per client IP per UTC day. */
    perIpPerDay: 200,
    /** Scans per UTC day in total (≈ 3 upstream calls each on 3 chains). */
    totalPerDay: 2_000,
  },

  /** Namespace for billing keys in Redis (leases, locks, key cache). */
  redisKeyPrefix: "zxstim-rpc:bill:",
  /** Redis must answer within this many ms, or the request fails closed (503). */
  redisTimeoutMs: 500,
  /** `Retry-After` (seconds) on 503s when Redis or Postgres is unavailable. */
  unavailableRetryAfterSec: 5,

  lease: {
    /** Credits moved from Postgres into Redis per refill ($0.10 at $1 = 10,000). */
    size: 1_000,
    /** Below this many credits left in a lease, refill in the background. */
    lowWater: 200,
    /** A lease not refilled for this long goes back to Postgres. */
    idleReturnMs: 5 * 60_000,
    /** How often the idle-lease return job runs. */
    returnEveryMs: 60_000,
    /** Per-account refill/return lock lifetime (guards against a crashed holder). */
    lockTtlMs: 10_000,
    /** How long a request waits for another request's refill before giving up (503). */
    refillWaitMs: 2_000,
  },

  keys: {
    /** Active (non-revoked) API keys per account. */
    maxPerAccount: 20,
    /** Redis cache of key hash → account id. */
    cacheMs: 24 * 60 * 60_000,
    /** Unknown keys are cached as unknown this long (bounds DB lookups for junk keys). */
    unknownCacheMs: 30_000,
  },

  /** Per-client (IP) limit on the /v1/* account endpoints. */
  accountRateLimit: {
    max: 60,
    durationMs: 60_000,
    redisKeyPrefix: "zxstim-rpc:rl:account:",
  },
};
