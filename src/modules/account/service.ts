/**
 * AccountService (import as `* as AccountService`)
 * ------------------------------------------------
 * Request-level logic for the /v1 account endpoints, with no Elysia
 * dependency. Storage and the credit rules live in lib/billing.
 *
 * Two credentials, both 32 bytes of hex sent over TLS and never stored:
 *
 *   Authorization: Account <account_secret>   manage keys (the master secret)
 *   Authorization: Bearer <api_key>           balance (what apps hold)
 *
 * The server keeps only their keccak256 digests, plus the account's view key
 * sealed with each API key (lib/keccak.ts). There is no claim endpoint:
 * payments are found by scanning (lib/billing/scanner.ts).
 */

import { accountStore, creditScanner, leaseStore } from "../../lib/billing";
import type { RegisterOutcome } from "../../lib/billing/accounts";
import type { ScanOutcome } from "../../lib/billing/scanner";
import {
  accountIdOf,
  keyHashOf,
  parseHex32,
  sealViewKey,
  viewKeyOf,
} from "../../lib/keccak";

/** The 32-byte credential in an `Authorization: <scheme> <hex>` header, or null. */
export const credential = (header: string | undefined, scheme: "Account" | "Bearer") => {
  if (!header) return null;
  const [given, value, ...rest] = header.trim().split(/\s+/);
  if (rest.length > 0 || given?.toLowerCase() !== scheme.toLowerCase()) return null;
  return parseHex32(value);
};

/**
 * Register `apiKey` for the account of `accountSecret`. Stored: the key's
 * hash and the account's view key sealed with the key.
 */
export function registerKey(accountSecret: Uint8Array, apiKey: Uint8Array): Promise<RegisterOutcome> {
  return accountStore.registerKey(
    accountIdOf(accountSecret),
    keyHashOf(apiKey),
    sealViewKey(viewKeyOf(accountSecret), apiKey)
  );
}

export function revokeKey(accountSecret: Uint8Array, keyHash: string): Promise<boolean> {
  return accountStore.revokeKey(accountIdOf(accountSecret), keyHash);
}

/** The account a (non-revoked) API key belongs to, or null. */
export function accountOf(apiKey: Uint8Array): Promise<string | null> {
  return accountStore.resolveKey(keyHashOf(apiKey));
}

/** Look for new payments (rationed), then report the balance. */
export async function balance(
  accountId: string,
  apiKey: Uint8Array,
  client: string
): Promise<{ credits: number; scan: ScanOutcome }> {
  const scan = await creditScanner.scan(accountId, apiKey, client, "asked");
  return { credits: await leaseStore.available(accountId), scan };
}
