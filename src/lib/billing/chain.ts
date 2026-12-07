/**
 * Reading payments from the RpcPay contracts
 * ------------------------------------------
 * RpcPay stores every payment by memo:
 *
 *   paymentsBatch(bytes32[] memos) → Payment[]   (address token, uint64 amount, uint32 paidAt)
 *
 * amount 0 = unpaid. An account's memos are a sequence per chain (n = 0, 1,
 * …; lib/keccak.ts), paid in order by the wallet, so finding its payments is
 * one `eth_call` per 20 memos per chain: read batches until one has nothing
 * paid. No log scanning, no indexer, nothing running between scans. A payment
 * counts once its block is `confirmSec` old.
 *
 * ETH is priced at Chainlink ETH/USD as of `paidAt`: the feed's rounds are
 * walked back from the latest (usually zero or one step), so waiting for the
 * price to rise buys nothing.
 *
 * Every upstream must first answer `eth_chainId` with the chain the contract
 * is configured for. RpcPay has the same address on every chain it's on, and
 * a testnet deploy can land there too, so an upstream URL pointing at the
 * wrong network would otherwise let free testnet ETH buy credits. A wrong
 * chain counts as a failed chain (503, retry) and as `scan.wrong_chain`.
 *
 * Every failure (network, timeout, JSON-RPC error, a result that isn't
 * RpcPay- or Chainlink-shaped) is a BillingUnavailableError, or counts as a
 * failed chain. Nothing is logged.
 */

import type { PayContract } from "../../config/billing";
import { keccakHex } from "../keccak";
import { BillingUnavailableError } from "./errors";
import { count } from "../log";
import { stat } from "../stats";

/** RpcPay records ETH payments with token = address(0). */
export const ETH_TOKEN = "0x0000000000000000000000000000000000000000";

const selector = (signature: string) =>
  keccakHex(new TextEncoder().encode(signature)).slice(0, 10);

export const PAYMENTS_BATCH_SELECTOR = selector("paymentsBatch(bytes32[])");
export const LATEST_ROUND_DATA_SELECTOR = selector("latestRoundData()");
export const GET_ROUND_DATA_SELECTOR = selector("getRoundData(uint80)");

/** Fixed, like the RPC proxy's: nothing identifies the request. */
const USER_AGENT = "zxstim-rpc/1.0";

export type FoundPayment = {
  chainId: number;
  memo: string;
  token: string;
  amount: bigint;
  /** Block timestamp of the payment (unix seconds). */
  paidAt: number;
};

/** The memo of the account's `n`th payment on `chainId`. */
export type MemoFor = (chainId: number, n: number) => string;

export interface PaymentSource {
  /**
   * The account's confirmed payments on every chain, and how many chains
   * couldn't be read (so "nothing found" can be told apart from "couldn't
   * look").
   */
  find(memoFor: MemoFor): Promise<{ found: FoundPayment[]; failed: number }>;
  /** ETH/USD (8 decimals) as of `paidAt`. Throws BillingUnavailableError if unknown. */
  ethUsdAt(paidAt: number): Promise<bigint>;
}

export type ChainContract = PayContract & { rpcUrl: string };

export type ChainPaymentsOptions = {
  contracts: ChainContract[];
  ethUsdFeed: { rpcUrl: string; chainId: number; address: string; maxAgeSec: number };
  timeoutMs: number;
  gapLimit: number;
  maxBatches: number;
  /** Unix seconds; tests pin it. */
  now?: () => number;
};

/** The 32-byte word `index` of an ABI-encoded result, as a bigint. */
const word = (hex: string, index: number) =>
  BigInt(`0x${hex.slice(2 + index * 64, 2 + (index + 1) * 64)}`);

const uint = (value: number | bigint) => BigInt(value).toString(16).padStart(64, "0");

type Round = { answer: bigint; updatedAt: number };

const AGGREGATOR_ROUND_MASK = (1n << 64n) - 1n;

export class ChainPayments implements PaymentSource {
  private readonly now: () => number;
  /** "chainId@url" pairs whose upstream answered that chain id (an upstream doesn't change chains). */
  private readonly checkedChains = new Set<string>();

  constructor(private readonly options: ChainPaymentsOptions) {
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
  }

  async find(memoFor: MemoFor): Promise<{ found: FoundPayment[]; failed: number }> {
    const scans = await Promise.allSettled(
      this.options.contracts.map((contract) => this.scanChain(contract, memoFor))
    );
    const found: FoundPayment[] = [];
    let failed = 0;
    scans.forEach((scan, i) => {
      if (scan.status === "fulfilled") {
        found.push(...scan.value);
        return;
      }
      failed++;
      count("scan.chain_failed", this.options.contracts[i]!.chainId);
    });
    return { found, failed };
  }

  async ethUsdAt(paidAt: number): Promise<bigint> {
    const latest = await this.latestRound();
    const phase = latest.roundId >> 64n;
    const top = latest.roundId & AGGREGATOR_ROUND_MASK;
    const at = (r: bigint) => this.round((phase << 64n) | r);

    let chosen: Round;
    if (latest.updatedAt <= paidAt) {
      chosen = latest; // no update since the payment (the usual case)
    } else {
      // Find the last round updated at or before paidAt: step back
      // exponentially, then bisect. `hi` is always updated after paidAt.
      let hi = top;
      let hiRound: Round = latest;
      let lo = top;
      let loRound: Round | null = null;
      for (let step = 1n; ; step *= 2n) {
        lo = top - step > 1n ? top - step : 1n;
        loRound = await at(lo);
        if (loRound.updatedAt <= paidAt) break;
        hi = lo;
        hiRound = loRound;
        // Paid before this phase began (rare: Chainlink upgraded the
        // aggregator since): its first round is the closest price we have.
        if (lo === 1n) break;
      }
      if (loRound.updatedAt > paidAt) {
        chosen = loRound;
      } else {
        while (hi - lo > 1n) {
          const mid = (lo + hi) / 2n;
          const midRound = await at(mid);
          if (midRound.updatedAt <= paidAt) [lo, loRound] = [mid, midRound];
          else [hi, hiRound] = [mid, midRound];
        }
        // A round long before the payment means the feed had stalled; the
        // first update after the payment is the better price.
        chosen = paidAt - loRound.updatedAt > this.options.ethUsdFeed.maxAgeSec ? hiRound : loRound;
      }
    }
    if (chosen.answer <= 0n) throw new BillingUnavailableError();
    return chosen.answer;
  }

  /** One chain: batches of `gapLimit` memos until a batch has nothing paid. */
  private async scanChain(contract: ChainContract, memoFor: MemoFor): Promise<FoundPayment[]> {
    const { gapLimit, maxBatches } = this.options;
    await this.checkChain(contract.rpcUrl, contract.chainId);
    const confirmedBy = this.now() - contract.confirmSec;
    const found: FoundPayment[] = [];
    for (let batch = 0; batch < maxBatches; batch++) {
      const memos = Array.from({ length: gapLimit }, (_, i) =>
        memoFor(contract.chainId, batch * gapLimit + i)
      );
      const records = await this.readBatch(contract, memos);
      let anyPaid = false;
      records.forEach((record, i) => {
        if (record.amount === 0n) return;
        anyPaid = true;
        if (record.paidAt <= confirmedBy) {
          found.push({ chainId: contract.chainId, memo: memos[i]!, ...record });
        }
      });
      if (!anyPaid) break;
    }
    return found;
  }

  private async readBatch(contract: ChainContract, memos: string[]) {
    // paymentsBatch(bytes32[]): offset, length, then the memos.
    const data =
      PAYMENTS_BATCH_SELECTOR +
      uint(32) +
      uint(memos.length) +
      memos.map((memo) => memo.slice(2)).join("");
    const out = await this.call(contract.rpcUrl, "eth_call", [
      { to: contract.address, data },
      "latest",
    ]);
    // Payment[] (static structs): offset 32, length, then 3 words each.
    // Anything else means it isn't RpcPay.
    const words = 2 + 3 * memos.length;
    if (
      !new RegExp(`^0x[0-9a-fA-F]{${words * 64}}$`).test(out) ||
      word(out, 0) !== 32n ||
      word(out, 1) !== BigInt(memos.length)
    ) {
      throw new BillingUnavailableError();
    }
    return memos.map((_, i) => ({
      token: `0x${out.slice(2 + (2 + 3 * i) * 64 + 24, 2 + (3 + 3 * i) * 64)}`.toLowerCase(),
      amount: word(out, 3 + 3 * i),
      paidAt: Number(word(out, 4 + 3 * i)),
    }));
  }

  private async latestRound(): Promise<Round & { roundId: bigint }> {
    const out = await this.feedCall(LATEST_ROUND_DATA_SELECTOR);
    return { roundId: word(out, 0), ...this.decodeRound(out) };
  }

  private async round(roundId: bigint): Promise<Round> {
    return this.decodeRound(await this.feedCall(GET_ROUND_DATA_SELECTOR + uint(roundId)));
  }

  private async feedCall(data: string): Promise<string> {
    const { rpcUrl, chainId, address } = this.options.ethUsdFeed;
    await this.checkChain(rpcUrl, chainId);
    const out = await this.call(rpcUrl, "eth_call", [{ to: address, data }, "latest"]);
    // (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
    if (!/^0x[0-9a-fA-F]{320}$/.test(out)) throw new BillingUnavailableError();
    return out;
  }

  private decodeRound(out: string): Round {
    const updatedAt = word(out, 3);
    if (updatedAt === 0n) throw new BillingUnavailableError(); // round doesn't exist
    return { answer: BigInt.asIntN(256, word(out, 1)), updatedAt: Number(updatedAt) };
  }

  /** Throws unless the upstream at `url` is on `chainId` (see the top of this file). */
  private async checkChain(url: string, chainId: number): Promise<void> {
    const key = `${chainId}@${url}`;
    if (this.checkedChains.has(key)) return;
    const answer = await this.call(url, "eth_chainId", []);
    if (!/^0x[0-9a-fA-F]{1,16}$/.test(answer) || BigInt(answer) !== BigInt(chainId)) {
      count("scan.wrong_chain", chainId);
      throw new BillingUnavailableError();
    }
    this.checkedChains.add(key);
  }

  /** One JSON-RPC call; returns its (string) result. */
  private async call(url: string, method: string, params: unknown[]): Promise<string> {
    stat("scan.upstream_calls");
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": USER_AGENT },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
      if (!response.ok) throw new BillingUnavailableError();
      const body: unknown = await response.json();
      const result = typeof body === "object" && body !== null && "result" in body ? body.result : undefined;
      if (typeof result !== "string") throw new BillingUnavailableError();
      return result;
    } catch {
      throw new BillingUnavailableError();
    }
  }
}
