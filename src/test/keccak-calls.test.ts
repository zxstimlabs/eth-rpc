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

describe("countCalls", () => {
  const opts = { maxBatch: 3, blockedMethodPrefixes: ["debug_", "trace_"] };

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
});
