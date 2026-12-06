/**
 * Tests for ChainPayments (src/lib/billing/chain.ts): scanning RpcPay's
 * `paymentsBatch(memos)` and pricing ETH with Chainlink's rounds over
 * JSON-RPC. Pure: `fetch` is mocked with a tiny fake chain per URL, so no
 * Redis, Postgres or upstream.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  ChainPayments,
  ETH_TOKEN,
  GET_ROUND_DATA_SELECTOR,
  LATEST_ROUND_DATA_SELECTOR,
  PAYMENTS_BATCH_SELECTOR,
  type ChainContract,
} from "../lib/billing/chain";
import { billingConfig } from "../config/billing";
import { BillingUnavailableError } from "../lib/billing/errors";
import { expectRejection } from "./expect";
import { bodyText, jsonRecord, mockFetch, recordOf, urlOf } from "./fakes";

const USDC = "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238";
const NOW = 1_765_000_000; // unix seconds, pinned
const PHASE = 7n;

const word = (v: bigint | number) => BigInt.asUintN(256, BigInt(v)).toString(16).padStart(64, "0");
/** A recognisable memo per (chain, n). */
const memoFor = (chainId: number, n: number) => `0x${word(chainId * 1_000_000 + n)}`;

type FakeChain = {
  contract: string;
  /** What the upstream answers to eth_chainId. */
  chainId: number;
  /** memo → payment. */
  paid: Map<string, { token: string; amount: bigint; paidAt: number }>;
  /** Make every call fail this way. */
  broken?: "http" | "rpc-error" | "throws" | "not-rpcpay" | "short";
};

let chains: Map<string, FakeChain>;
/** Chainlink rounds of the current phase: aggregator round id i + 1. */
let rounds: { answer: bigint; updatedAt: number }[];
let calls: { url: string; method: string; headers: Headers }[];
/** Make the price feed answer garbage. */
let feedGarbage: boolean;
/** What the price feed's upstream answers to eth_chainId. */
let feedChainId: number;

/** The eth_call a ChainPayments request makes: target, calldata and block tag. */
const ethCallOf = (init: RequestInit | undefined) => {
  const { method, params } = jsonRecord(bodyText(init));
  if (!Array.isArray(params)) throw new TypeError("params must be an array");
  const list: unknown[] = params;
  const { to, data } = recordOf(list[0]);
  const tag = list[1];
  if (typeof method !== "string" || typeof to !== "string" || typeof data !== "string" || typeof tag !== "string") {
    throw new TypeError("not an eth_call");
  }
  return { method, params: list, to, data, tag };
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ok = (result: string) => json({ jsonrpc: "2.0", id: 1, result });
const revert = () => json({ jsonrpc: "2.0", id: 1, error: { code: 3, message: "execution reverted" } });

const roundResult = (r: bigint) => {
  const round = rounds[Number(r) - 1];
  if (!round) return revert();
  const id = (PHASE << 64n) | r;
  return ok(`0x${word(id)}${word(round.answer)}${word(round.updatedAt)}${word(round.updatedAt)}${word(id)}`);
};

beforeEach(() => {
  chains = new Map();
  rounds = [{ answer: 2_000n * 10n ** 8n, updatedAt: NOW - 600 }];
  calls = [];
  feedGarbage = false;
  feedChainId = 1;
  mockFetch(async (input, init) => {
    const url = urlOf(input);
    const { method } = jsonRecord(bodyText(init));
    calls.push({ url, method: typeof method === "string" ? method : "", headers: new Headers(init?.headers) });
    const chain = chains.get(url);
    if (chain?.broken === "throws") throw new Error("connection refused");
    if (chain?.broken === "http") return new Response("bad gateway", { status: 502 });
    if (chain?.broken === "rpc-error") return revert();
    if (method === "eth_chainId") return ok(`0x${(chain?.chainId ?? feedChainId).toString(16)}`);

    const { to, data, tag } = ethCallOf(init);
    expect(method).toBe("eth_call");
    expect(tag).toBe("latest");

    if (url === "http://feed.test") {
      if (feedGarbage) return ok("0x1234");
      if (data === LATEST_ROUND_DATA_SELECTOR) return roundResult(BigInt(rounds.length));
      expect(data.slice(0, 10)).toBe(GET_ROUND_DATA_SELECTOR);
      const id = BigInt(`0x${data.slice(10)}`);
      expect(id >> 64n).toBe(PHASE);
      return roundResult(id & ((1n << 64n) - 1n));
    }

    if (!chain) throw new Error(`no fake chain at ${url}`);
    if (chain.broken === "not-rpcpay" || to !== chain.contract) return ok("0x");
    expect(data.slice(0, 10)).toBe(PAYMENTS_BATCH_SELECTOR);
    const body = data.slice(10);
    expect(body.slice(0, 64)).toBe(word(32));
    const count = Number(BigInt(`0x${body.slice(64, 128)}`));
    let result = `0x${word(32)}${word(count)}`;
    for (let i = 0; i < count; i++) {
      const memo = `0x${body.slice(128 + i * 64, 192 + i * 64)}`;
      const p = chain.paid.get(memo);
      result += p ? `${p.token.slice(2).padStart(64, "0")}${word(p.amount)}${word(p.paidAt)}` : word(0).repeat(3);
    }
    if (chain.broken === "short") result = result.slice(0, -64);
    return ok(result);
  });
});

afterEach(() => {
  mock.restore();
});

/** A fake chain at `url`, and its contract entry. */
const addChain = (url: string, chainId: number, confirmSec = 30): ChainContract => {
  const contract = `0x${chainId.toString(16).padStart(40, "c")}`;
  chains.set(url, { contract, chainId, paid: new Map() });
  return { chainId, address: contract, confirmSec, rpcUrl: url };
};

/** Mark the account's nth memo on `contract`'s chain paid. */
const pay = (contract: ChainContract, n: number, amount = 5_000_000n, paidAt = NOW - 3_600, token = USDC) =>
  chains.get(contract.rpcUrl)!.paid.set(memoFor(contract.chainId, n), { token, amount, paidAt });

const reader = (contracts: ChainContract[], opts: { gapLimit?: number; maxBatches?: number; maxAgeSec?: number } = {}) =>
  new ChainPayments({
    contracts,
    ethUsdFeed: { rpcUrl: "http://feed.test", chainId: 1, address: "0xfeed", maxAgeSec: opts.maxAgeSec ?? 3 * 3600 },
    timeoutMs: 1_000,
    gapLimit: opts.gapLimit ?? 4,
    maxBatches: opts.maxBatches ?? 25,
    now: () => NOW,
  });

/** eth_calls made to `url` (chain-id checks not counted). */
const chainCalls = (url: string) => calls.filter((c) => c.url === url && c.method === "eth_call").length;

describe("which payments count", () => {
  test("only the RpcPay contracts on Ethereum, Base and Arbitrum mainnet, never a testnet", () => {
    const contracts = Object.fromEntries(
      Object.entries(billingConfig.payments.contracts).map(([chain, c]) => [chain, `${c.chainId} ${c.address.toLowerCase()}`])
    );
    const rpcPay = "0xa429f17a2402cec6cbbec9253f0a636e2b09bac2";
    expect(contracts).toEqual({ ethereum: `1 ${rpcPay}`, base: `8453 ${rpcPay}`, arbitrum: `42161 ${rpcPay}` });
    expect(billingConfig.payments.ethUsdFeed).toMatchObject({ chain: "ethereum", chainId: 1 });
  });

  test("each upstream's chain id is checked once, before its first read", async () => {
    const base = addChain("http://base.test", 8453);
    const payments = reader([base]);
    await payments.find(memoFor);
    await payments.find(memoFor);
    expect(calls.filter((c) => c.url === base.rpcUrl).map((c) => c.method)).toEqual(["eth_chainId", "eth_call", "eth_call"]);
  });

  test("an upstream on another chain (a testnet behind a mainnet URL) is a failed chain: nothing read, nothing counted", async () => {
    const good = addChain("http://base.test", 8453);
    const wrong = addChain("http://eth.test", 1);
    pay(good, 0);
    pay(wrong, 0); // RpcPay's address, but on Sepolia
    chains.get(wrong.rpcUrl)!.chainId = 11155111;
    const payments = reader([good, wrong]);
    for (let i = 0; i < 2; i++) {
      // ...every time: a wrong answer isn't remembered as checked.
      const { found, failed } = await payments.find(memoFor);
      expect(found.map((p) => p.memo)).toEqual([memoFor(8453, 0)]);
      expect(failed).toBe(1);
    }
    expect(chainCalls(wrong.rpcUrl)).toBe(0);
  });

  test("a price feed upstream on another chain → BillingUnavailableError", async () => {
    feedChainId = 11155111;
    await expectRejection(reader([]).ethUsdAt(NOW), BillingUnavailableError);
    expect(chainCalls("http://feed.test")).toBe(0);
  });
});

describe("selectors", () => {
  test("match `cast sig`", () => {
    expect(PAYMENTS_BATCH_SELECTOR).toBe("0x6154fa04"); // paymentsBatch(bytes32[])
    expect(LATEST_ROUND_DATA_SELECTOR).toBe("0xfeaf968c"); // latestRoundData()
    expect(GET_ROUND_DATA_SELECTOR).toBe("0x9a6fc8f5"); // getRoundData(uint80)
  });
});

describe("ChainPayments.find", () => {
  test("reads batches of memos until one has nothing paid, and decodes them", async () => {
    const base = addChain("http://base.test", 84532);
    for (let n = 0; n < 6; n++) pay(base, n, BigInt(n + 1) * 1_000_000n, NOW - 1_000 - n);
    const { found, failed } = await reader([base]).find(memoFor);

    expect(failed).toBe(0);
    expect(found).toEqual(
      Array.from({ length: 6 }, (_, n) => ({
        chainId: 84532,
        memo: memoFor(84532, n),
        token: USDC,
        amount: BigInt(n + 1) * 1_000_000n,
        paidAt: NOW - 1_000 - n,
      }))
    );
    // n 0–3 (all paid), 4–7 (two paid), 8–11 (none): three calls.
    expect(chainCalls(base.rpcUrl)).toBe(3);
  });

  test("a payment counts once it's confirmSec old; a newer one still keeps the scan going", async () => {
    const base = addChain("http://base.test", 84532, 20);
    pay(base, 0, 1n, NOW - 20); // exactly old enough
    for (let n = 1; n < 4; n++) pay(base, n, 1n, NOW - 19); // too new
    pay(base, 4, 2n, NOW - 100); // next batch, old enough
    const { found } = await reader([base]).find(memoFor);
    expect(found.map((p) => p.memo)).toEqual([memoFor(84532, 0), memoFor(84532, 4)]);
  });

  test("nothing paid: one call per chain, nothing found", async () => {
    const base = addChain("http://base.test", 84532);
    expect(await reader([base]).find(memoFor)).toEqual({ found: [], failed: 0 });
    expect(chainCalls(base.rpcUrl)).toBe(1);
  });

  test("a scan reads at most maxBatches batches per chain", async () => {
    const base = addChain("http://base.test", 84532);
    for (let n = 0; n < 40; n++) pay(base, n);
    const { found } = await reader([base], { maxBatches: 3 }).find(memoFor);
    expect(found).toHaveLength(12);
    expect(chainCalls(base.rpcUrl)).toBe(3);
  });

  test("each chain gets its own memos; chains that fail are counted, the rest still read", async () => {
    const good = addChain("http://good.test", 11155111);
    pay(good, 0);
    const broken = (["http", "rpc-error", "throws", "not-rpcpay", "short"] as const).map((mode, i) => {
      const contract = addChain(`http://broken-${mode}.test`, 900 + i);
      pay(contract, 0);
      chains.get(contract.rpcUrl)!.broken = mode;
      return contract;
    });
    const { found, failed } = await reader([good, ...broken]).find(memoFor);
    expect(found.map((p) => p.memo)).toEqual([memoFor(11155111, 0)]);
    expect(failed).toBe(broken.length);
  });

  test("talks to the upstream with fixed headers and nothing identifying", async () => {
    const base = addChain("http://base.test", 84532);
    await reader([base]).find(memoFor);
    const headers = calls[0]!.headers;
    expect(headers.get("user-agent")).toBe("zxstim-rpc/1.0");
    expect(headers.get("content-type")).toBe("application/json");
    expect([...headers.keys()].toSorted()).toEqual(["content-type", "user-agent"]);
  });
});

const feedCalls = () => chainCalls("http://feed.test");

/** `count` rounds an hour apart, the last one 10 minutes ago; price = 1000 + i dollars. */
const hourly = (count: number) => {
  rounds = Array.from({ length: count }, (_, i) => ({
    answer: BigInt(1_000 + i) * 10n ** 8n,
    updatedAt: NOW - 600 - (count - 1 - i) * 3_600,
  }));
};

describe("ChainPayments.ethUsdAt", () => {
  test("no update since the payment: the latest round, in one call", async () => {
    hourly(50);
    expect(await reader([]).ethUsdAt(NOW - 60)).toBe(1_049n * 10n ** 8n);
    expect(feedCalls()).toBe(1);
  });

  test("updated since: the last round at or before paidAt", async () => {
    hourly(50);
    const last = rounds[49]!.updatedAt;
    expect(await reader([]).ethUsdAt(last - 1)).toBe(1_048n * 10n ** 8n); // just before the latest
    expect(await reader([]).ethUsdAt(last - 3_600)).toBe(1_048n * 10n ** 8n); // exactly on round 49
    expect(await reader([]).ethUsdAt(last - 3_601)).toBe(1_047n * 10n ** 8n);
  });

  test("finds the right round anywhere in a long history, in a logarithmic number of calls", async () => {
    hourly(5_000);
    for (const back of [1, 2, 3, 17, 640, 2_500, 4_998]) {
      calls = [];
      const paidAt = rounds[4_999 - back]!.updatedAt + 1_800; // mid-way after round (4999 − back)
      expect(await reader([]).ethUsdAt(paidAt)).toBe(BigInt(1_000 + 4_999 - back) * 10n ** 8n);
      expect(feedCalls()).toBeLessThanOrEqual(2 + 2 * Math.ceil(Math.log2(back + 1)) + 1);
    }
  });

  test("irregular rounds: always the last update at or before paidAt", async () => {
    const times = [100, 105, 400, 401, 402, 9_000, 9_500, 20_000].map((t) => NOW - 30_000 + t);
    rounds = times.map((updatedAt, i) => ({ answer: BigInt(i + 1), updatedAt }));
    for (let t = times[0]!; t < times[times.length - 1]! + 10; t += 7) {
      const expected = times.filter((u) => u <= t).length; // answer = index + 1
      expect(await reader([]).ethUsdAt(t)).toBe(BigInt(expected));
    }
  });

  test("paid before this phase's first round: that first round's price", async () => {
    hourly(10);
    expect(await reader([]).ethUsdAt(rounds[0]!.updatedAt - 100_000)).toBe(1_000n * 10n ** 8n);
  });

  test("a feed that had stalled when the payment was made: the first price after it", async () => {
    rounds = [
      { answer: 1_500n * 10n ** 8n, updatedAt: NOW - 50_000 },
      { answer: 1_600n * 10n ** 8n, updatedAt: NOW - 1_000 }, // 13.6 h later
      { answer: 1_700n * 10n ** 8n, updatedAt: NOW - 500 },
    ];
    expect(await reader([]).ethUsdAt(NOW - 2_000)).toBe(1_600n * 10n ** 8n);
    // Within maxAgeSec of a round: that round.
    expect(await reader([]).ethUsdAt(NOW - 49_000)).toBe(1_500n * 10n ** 8n);
  });

  test("a non-positive price, a broken feed or a missing round → BillingUnavailableError", async () => {
    rounds = [{ answer: 0n, updatedAt: NOW - 60 }];
    await expectRejection(reader([]).ethUsdAt(NOW), BillingUnavailableError);

    hourly(3);
    rounds[1] = { answer: 1n, updatedAt: 0 }; // a round that doesn't exist
    await expectRejection(reader([]).ethUsdAt(rounds[0]!.updatedAt + 10), BillingUnavailableError);

    feedGarbage = true;
    await expectRejection(reader([]).ethUsdAt(NOW), BillingUnavailableError);
  });

  test("ETH is token address(0)", () => {
    expect(ETH_TOKEN).toBe("0x0000000000000000000000000000000000000000");
  });
});
