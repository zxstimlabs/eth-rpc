/**
 * Pure unit tests: Ethereum keccak helpers (src/lib/keccak.ts) and JSON-RPC
 * call counting (src/lib/calls.ts). No Redis or Postgres needed.
 */

import { describe, expect, test } from "bun:test";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  accountIdOf,
  keccakHex,
  keyHashOf,
  memoOf,
  normalizeHex32,
  parseHex32,
  sealViewKey,
  unsealViewKey,
  viewKeyOf,
} from "../lib/keccak";
import { countCalls } from "../lib/calls";

const hex = (byte: string) => parseHex32(`0x${byte.repeat(32)}`)!;
const text = (t: string) => new TextEncoder().encode(t);
const uint256 = (k: number) => parseHex32(k.toString(16).padStart(64, "0"))!;

describe("keccak", () => {
  test("is Ethereum's Keccak-256, not NIST SHA3-256", () => {
    // keccak256("") — SHA3-256("") would be 0xa7ffc6f8…
    expect(keccakHex(new Uint8Array())).toBe(
      "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"
    );
  });

  // Fixed vectors, shared with deploy/smoke-test.sh, the wallet and
  // zxstimlabs/rpc-pay-contracts (test_memoVectors, checked in Solidity and
  // with cast). Don't change them on one side only.
  test("account id and key hash vectors", () => {
    expect(accountIdOf(hex("11"))).toBe(
      "0x0363c4eebeccc707e44b819fa9dfe2df56f4e9ed7b656c8580c0611c22a9df5f"
    );
    expect(keyHashOf(hex("22"))).toBe(
      "0xc4bd59e1394781d1c7bf20a2c0b30c2acc9fbdd52dc5e0d76917de4034ebdf59"
    );
  });

  test("view key and memo vectors (v2: one sequence per chain)", () => {
    const view = viewKeyOf(hex("11"));
    expect(`0x${bytesToHex(view)}`).toBe(
      "0x1cdf374baadd05bb90fcae2a504ad851382abcdfd94f5aaf1386c6c7471aef0a"
    );
    const vectors: [number, number, string][] = [
      [11155111, 0, "0x96d8ae9f552b95d88e676aca85fd396bc8b5e54ed9fb1b5c23e718ae189fcf9d"],
      [11155111, 1, "0xa0fa9baf5150828a23254e61828038f23215806476391ddb1dc6a0845d1224c0"],
      [84532, 0, "0x50670ddd154eaf8220c9a94e8c7929eed839aa2bdca4ec41b6777fb069ac2d8c"],
      [84532, 1, "0xd40b33bbe0a64d9a429acfe2914ec13c0337f91d0dfac51c2648dfa63c6b4980"],
      [421614, 0, "0xfc3aeaac76b9477a6d1d24d909a97ed6f59f6045a9985306b46a023fa7030f5f"],
      [421614, 1, "0x9ed79cd3567cf60112c21d861216d94df5e73004e05ae5b7ac34b6777f192837"],
      // Mainnet (billing counts only these); the smoke test checks none is stored or logged.
      [1, 0, "0x5e9642ccd51a3646fc92804d8dfb206c99fbbb89987aff9adeddf84f2b6f885b"],
      [8453, 0, "0x54a73d6891420ecadbdea4efc913a009346bdd63106434bb5f0e691c8f2fafb7"],
      [42161, 0, "0x903fb0a3dbac7fbebb4192145ba44151c649d808f0368055787ffa384cf3f1b5"],
    ];
    for (const [chainId, n, memo] of vectors) {
      expect([chainId, n, memoOf(view, chainId, n) as string]).toEqual([chainId, n, memo]);
    }
  });

  // The client-side account derivation (README "Deriving the account"),
  // shared with ethnym-cli test/rpc-account.test.ts: Anvil's first key signs
  // the account message; the server only ever sees the results below.
  test("account derivation vectors: signature → secret → account id, API keys, view key, memo", () => {
    const signature =
      "0xfcea15ef6c504204654de0f03f262d9eb031df9b4912bd3f8f0f94150406ce0d26d2332d3eff5364706f13bfc730ae2caddcab46192a5538163ea418cf736c0a1b";
    const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const s = BigInt(`0x${signature.slice(66, 130)}`);
    expect(s <= n / 2n).toBe(true); // already low-s, so r ‖ s is the signature without v
    const rs = parseHex32(signature.slice(2, 66))!;
    const ss = parseHex32(signature.slice(66, 130))!;

    const secretHex = keccakHex(text("zxstim-rpc/secret/v1"), rs, ss);
    expect(secretHex).toBe("0xab1018a91535019ecf27fe98c9a04af87ab4f8cbcc2bc1975997963545087682");
    const secret = parseHex32(secretHex)!;
    expect(accountIdOf(secret)).toBe("0x7663da2e734c873e169df56d8b53429ca1e2e155501d2eb244f548d1c7b69ed2");
    expect([0, 1].map((k) => keccakHex(text("zxstim-rpc/key/v1"), secret, uint256(k)))).toEqual([
      "0xf8045c35e936dc5f544b104abc046a7c15c285c705c982781fb6937e426ec206",
      "0x126703df80815cbc88adc0016be1e6f442d56303b94a7f7b13a9694a2f274f0b",
    ]);
    const view = viewKeyOf(secret);
    expect(`0x${bytesToHex(view)}`).toBe("0xf0d4ee8c0142c343d7b75456d25cb1e9a43ee9e8983c6e4a1288e9e59f6521af");
    expect(memoOf(view, 8453, 0) as string).toBe("0x3a750b0d0e4cb0f3706bb3f7c39a85c37842a234140c26c9fe99226cec16a084");
  });

  test("sealing: only the API key it was sealed with opens it; the sealed form reveals nothing", () => {
    const view = viewKeyOf(hex("11"));
    const sealed = sealViewKey(view, hex("22"));
    expect(sealed).toBe("0x5bbb515d795c195434a845263b53fd31661b83cde307062244d23a02e630b1a9");
    expect(unsealViewKey(parseHex32(sealed)!, hex("22"))).toEqual(view);
    expect(unsealViewKey(parseHex32(sealed)!, hex("23"))).not.toEqual(view);
    // Each key seals differently, and none equals the view key itself.
    expect(sealViewKey(view, hex("23"))).not.toBe(sealed);
    expect(sealed).not.toBe(`0x${bytesToHex(view)}`);
  });

  test("parseHex32 accepts 32 bytes of hex with or without 0x, nothing else", () => {
    expect(parseHex32("ab".repeat(32))).toEqual(hex("ab"));
    expect(normalizeHex32("0X" + "AB".repeat(32))).toBe(`0x${"ab".repeat(32)}`);
    expect(parseHex32("ab".repeat(31))).toBeNull();
    expect(parseHex32("zz".repeat(32))).toBeNull();
    expect(parseHex32(undefined)).toBeNull();
  });
});

/** One JSON-RPC call object. */
const call = (method: string) => ({ jsonrpc: "2.0", id: 1, method, params: [] });
/** One call taking a log filter. */
const filter = (method: string, f: unknown) => JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [f] });
const getLogs = (f: unknown) => filter("eth_getLogs", f);

describe("countCalls", () => {
  const opts = { maxBatch: 3, blockedMethodPrefixes: ["debug_", "trace_"], maxLogsBlockRange: 10 };

  test("one call → 1; a batch of N → N", () => {
    expect(countCalls(JSON.stringify(call("eth_chainId")), opts)).toEqual({ ok: true, calls: 1 });
    expect(countCalls(JSON.stringify([call("a"), call("b"), call("c")]), opts)).toEqual({
      ok: true,
      calls: 3,
    });
  });

  test.each([
    ["not json", "{", -32700],
    ["empty batch", "[]", -32600],
    ["batch too big", JSON.stringify([call("a"), call("b"), call("c"), call("d")]), -32600],
    ["no method", JSON.stringify({ id: 1 }), -32600],
    ["a scalar", "42", -32600],
    ["blocked debug_", JSON.stringify(call("debug_traceTransaction")), -32601],
    ["blocked trace_ in a batch", JSON.stringify([call("eth_call"), call("trace_block")]), -32601],
  ])("rejects %s", (_name, body, code) => {
    const result = countCalls(body, opts);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe(code);
  });

  // Alchemy Free's rule, measured: fromBlock N to N + 9 passes, N to N + 10 is a 400.
  describe("log filters span at most maxLogsBlockRange blocks", () => {
    test.each([
      ["10 blocks, inclusive", { fromBlock: "0x100", toBlock: "0x109" }],
      ["one block", { fromBlock: "0x100", toBlock: "0x100" }],
      ["earliest to block 9", { fromBlock: "earliest", toBlock: "0x9" }],
      ["toBlock below fromBlock (an empty result)", { fromBlock: "0x200", toBlock: "0x100" }],
      ["no range (latest)", { address: "0xa429f17a2402cec6cbbec9253f0a636e2b09bac2" }],
      ["moving tags", { fromBlock: "safe", toBlock: "latest" }],
      ["a fixed block to latest (depends on the chain's head: the upstream decides)", { fromBlock: "0x100", toBlock: "latest" }],
      ["a fixed block, no toBlock", { fromBlock: "0x100" }],
      ["blockHash", { blockHash: `0x${"ab".repeat(32)}` }],
      ["malformed bounds (the upstream answers)", { fromBlock: 5, toBlock: "0xzz" }],
      ["no params", undefined],
    ])("forwards %s", (_name, f) => {
      expect(countCalls(getLogs(f), opts)).toEqual({ ok: true, calls: 1 });
    });

    test.each([
      ["11 blocks, inclusive", getLogs({ fromBlock: "0x100", toBlock: "0x10a" })],
      ["a huge range", getLogs({ fromBlock: "0x0", toBlock: "0xffffffffffffffff" })],
      ["earliest to block 10", getLogs({ fromBlock: "earliest", toBlock: "0xa" })],
      ["earliest to latest (the whole chain)", getLogs({ fromBlock: "earliest", toBlock: "latest" })],
      ["earliest, no toBlock", getLogs({ fromBlock: "earliest" })],
      ["eth_newFilter (the upstream caps it the same way)", filter("eth_newFilter", { fromBlock: "0x1", toBlock: "0x100" })],
      ["a wide filter inside a batch", `[${getLogs({ fromBlock: "0x1", toBlock: "0x2" })},${getLogs({ fromBlock: "0x1", toBlock: "0x20" })}]`],
    ])("rejects %s", (_name, body) => {
      const result = countCalls(body, opts);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe(-32600);
        expect(result.message).toContain("at most 10 blocks per request");
      }
    });

    test("other methods' params aren't read as filters", () => {
      expect(countCalls(filter("eth_call", { fromBlock: "0x1", toBlock: "0x100" }), opts)).toEqual({ ok: true, calls: 1 });
    });
  });
});
