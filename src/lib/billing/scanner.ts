/**
 * Scans: finding an account's payments without a claim call
 * ---------------------------------------------------------
 * The wallet pays the account's next memo on-chain and does nothing else.
 * Memos come from the account's view key, which the server stores only
 * sealed with each API key (lib/keccak.ts). A request that presents an API
 * key — a billed RPC call, or a balance read — lets the server unseal the
 * view key in memory, read the account's memos on every chain, credit new
 * payments (credits.ts), and forget the view key again.
 *
 * When: on a balance read and before answering "out of credits" (asked),
 * and in the background once an account runs low. Each scan costs upstream
 * calls and accounts are free to create, so scans are rationed in Redis:
 * a minimum gap per account, and a daily budget per client IP and in total.
 * Rationing fails closed like everything in billing (BillingUnavailableError).
 */

import type { RedisClient } from "bun";
import type { Db } from "../../db";
import { keyHashOf, parseHex32, unsealViewKey } from "../keccak";
import { RedisRateLimitContext } from "../redis-rate-limit";
import type { AccountStore } from "./accounts";
import type { PaymentSource } from "./chain";
import { creditPayments } from "./credits";
import { redisOp } from "./errors";
import type { LeaseStore } from "./leases";
import { count, logError } from "../log";
import { int } from "../redis-reply";

export type ScanMode = "asked" | "background";

export type ScanOutcome =
  | { status: "scanned"; credited: number; failed: number }
  /** This account was scanned within the gap; nothing new to look at yet. */
  | { status: "recent" }
  /** The client's or the day's scan budget is spent. */
  | { status: "rationed" };

export type ScannerOptions = {
  /** Redis key namespace, e.g. "zxstim-rpc:bill:". */
  prefix: string;
  timeoutMs: number;
  askedGapMs: number;
  backgroundGapMs: number;
  perIpPerDay: number;
  totalPerDay: number;
  creditsPerUsd: number;
};

/**
 * KEYS: account's last scan, client's scans today, all scans today.
 * ARGV: now ms, gap ms, per-client cap, total cap, day ttl ms, last-scan ttl ms.
 * 0 = go (counted), 1 = scanned within the gap, 2 = budget spent.
 */
const GATE_SCRIPT = `
local now = tonumber(ARGV[1])
if now - tonumber(redis.call('GET', KEYS[1]) or '0') < tonumber(ARGV[2]) then return 1 end
if tonumber(redis.call('GET', KEYS[2]) or '0') >= tonumber(ARGV[3]) then return 2 end
if tonumber(redis.call('GET', KEYS[3]) or '0') >= tonumber(ARGV[4]) then return 2 end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[6])
for i = 2, 3 do
  redis.call('INCR', KEYS[i])
  if redis.call('PTTL', KEYS[i]) < 0 then redis.call('PEXPIRE', KEYS[i], ARGV[5]) end
end
return 0
`;

const DAY_MS = 24 * 60 * 60_000;

export class CreditScanner {
  constructor(
    private readonly redis: RedisClient,
    private readonly db: Db,
    private readonly accounts: AccountStore,
    private readonly leases: LeaseStore,
    private readonly source: PaymentSource,
    private readonly options: ScannerOptions
  ) {}

  /**
   * Scan the account that `apiKey` belongs to, if rationing allows.
   * `client` is the requester's salted IP hash.
   */
  async scan(
    accountId: string,
    apiKey: Uint8Array,
    client: string,
    mode: ScanMode,
    now = Date.now()
  ): Promise<ScanOutcome> {
    const gate = await this.gate(accountId, client, mode, now);
    count("scan", gate === "go" ? "scanned" : gate);
    if (gate !== "go") return { status: gate };

    const sealed = parseHex32(await this.accounts.sealedViewOf(keyHashOf(apiKey)));
    if (!sealed) return { status: "scanned", credited: 0, failed: 0 }; // key gone meanwhile
    const result = await creditPayments(
      this.db,
      this.source,
      accountId,
      unsealViewKey(sealed, apiKey),
      this.options.creditsPerUsd
    );
    if (result.credited > 0) {
      await this.leases
        .noteCredited(accountId, result.credited)
        .catch((error) => logError("lease.note_credited", error));
    }
    return { status: "scanned", ...result };
  }

  /** Delete all rationing state (tests). */
  reset(): Promise<void> {
    return new RedisRateLimitContext(this.redis, {
      prefix: `${this.options.prefix}scan:`,
      timeoutMs: this.options.timeoutMs,
    }).reset();
  }

  private async gate(
    accountId: string,
    client: string,
    mode: ScanMode,
    now: number
  ): Promise<"go" | "recent" | "rationed"> {
    const { prefix, askedGapMs, backgroundGapMs, perIpPerDay, totalPerDay } = this.options;
    const day = new Date(now).toISOString().slice(0, 10); // UTC date
    const code = await redisOp(
      this.redis.connected,
      async () =>
        int(await this.redis.send("EVAL", [
          GATE_SCRIPT,
          "3",
          `${prefix}scan:last:${accountId}`,
          `${prefix}scan:ip:${day}:${client}`,
          `${prefix}scan:total:${day}`,
          String(now),
          String(mode === "asked" ? askedGapMs : backgroundGapMs),
          String(perIpPerDay),
          String(totalPerDay),
          String(DAY_MS - (now % DAY_MS) + 60_000),
          String(Math.max(askedGapMs, backgroundGapMs)),
        ])),
      this.options.timeoutMs
    );
    return code === 0 ? "go" : code === 1 ? "recent" : "rationed";
  }
}
