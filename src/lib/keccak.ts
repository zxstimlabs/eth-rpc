/**
 * Ethereum Keccak-256 helpers for account ids, API key hashes and payment
 * memos. This is Ethereum's Keccak (as in Solidity's `keccak256`), NOT NIST
 * SHA3-256 — they pad differently and give different digests.
 *
 * All hex is lowercase and 0x-prefixed, like Ethereum tooling prints it.
 * Concatenation (‖) is abi.encodePacked: tags as raw UTF-8, uint256 as 32
 * bytes big-endian.
 *
 *   account id = keccak256("zxstim-rpc/account/v1" ‖ account_secret)
 *   key hash   = keccak256(api_key)
 *   view key   = keccak256("zxstim-rpc/view/v1" ‖ account_secret)
 *   memo       = keccak256("zxstim-rpc/pay/v2" ‖ view_key ‖ uint256(chainId) ‖ uint256(n))
 *   sealed     = view_key XOR keccak256("zxstim-rpc/seal/v1" ‖ api_key)
 *
 * Secrets and keys are 32 random bytes (the wallet derives them from its
 * seed). The server stores only the account id, key hashes and sealed view
 * keys: without an API key, a sealed view key is indistinguishable from
 * random, so stored data alone can't produce a memo or link a payment to an
 * account. Only hashing and XOR are used — no public-key crypto — so this
 * holds against quantum computers too (Grover's search leaves a 256-bit
 * secret 128 bits of security).
 */

import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

const ACCOUNT_TAG = utf8ToBytes("zxstim-rpc/account/v1");
const VIEW_TAG = utf8ToBytes("zxstim-rpc/view/v1");
const PAY_TAG = utf8ToBytes("zxstim-rpc/pay/v2");
const SEAL_TAG = utf8ToBytes("zxstim-rpc/seal/v1");

/** 32 bytes as hex (with or without 0x, any case) → bytes; anything else → null. */
export const parseHex32 = (value: string | null | undefined): Uint8Array | null => {
  if (typeof value !== "string") return null;
  const hex = value.startsWith("0x") || value.startsWith("0X") ? value.slice(2) : value;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  return hexToBytes(hex.toLowerCase());
};

/** 32 bytes of hex in any accepted form → canonical 0x-lowercase hex, or null. */
export const normalizeHex32 = (value: string | null | undefined): `0x${string}` | null => {
  const bytes = parseHex32(value);
  return bytes ? `0x${bytesToHex(bytes)}` : null;
};

/** keccak256 of the concatenated parts, as 0x-prefixed lowercase hex. */
export const keccakHex = (...parts: Uint8Array[]): `0x${string}` =>
  `0x${bytesToHex(keccak_256(concatBytes(...parts)))}`;

export const accountIdOf = (accountSecret: Uint8Array) => keccakHex(ACCOUNT_TAG, accountSecret);
export const keyHashOf = (apiKey: Uint8Array) => keccakHex(apiKey);

/** The account's view key: what payment memos are derived from. */
export const viewKeyOf = (accountSecret: Uint8Array): Uint8Array =>
  keccak_256(concatBytes(VIEW_TAG, accountSecret));

/** uint256 as 32 bytes, big-endian. */
const uint256 = (value: number | bigint) =>
  hexToBytes(BigInt(value).toString(16).padStart(64, "0"));

/** The memo the wallet pays as its `n`th payment on `chainId` (n = 0, 1, …). */
export const memoOf = (viewKey: Uint8Array, chainId: number, n: number) =>
  keccakHex(PAY_TAG, viewKey, uint256(chainId), uint256(n));

const sealPad = (apiKey: Uint8Array) => keccak_256(concatBytes(SEAL_TAG, apiKey));

const xor = (a: Uint8Array, b: Uint8Array) => a.map((byte, i) => byte ^ b[i]!);

/**
 * The view key sealed with one API key (stored with that key's hash). A
 * one-time pad: each key seals only its account's view key.
 */
export const sealViewKey = (viewKey: Uint8Array, apiKey: Uint8Array): `0x${string}` =>
  `0x${bytesToHex(xor(viewKey, sealPad(apiKey)))}`;

/** The view key back from its sealed form, given the API key it was sealed with. */
export const unsealViewKey = (sealed: Uint8Array, apiKey: Uint8Array): Uint8Array =>
  xor(sealed, sealPad(apiKey));
