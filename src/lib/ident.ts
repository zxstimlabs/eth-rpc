/**
 * Safe identifiers
 * ----------------
 * The one test for a string that the operational log (log.ts) or the ops
 * stats (stats.ts) may write or show: a short identifier from a closed
 * vocabulary ("rpc.keyless", "base.429", "8453"), never data about a client.
 */

const IDENT = /^[A-Za-z0-9_.:/-]{1,64}$/;

/**
 * Long hex (keys, hashes, memos, addresses), a URL ("scheme://": upstream
 * URLs carry provider keys), or anything shaped like an IPv4 or IPv6
 * address ("::", or 3+ hex groups and colons; a stack frame's
 * "file:line:col" has only two colons).
 */
export const LOOKS_PRIVATE = /[0-9a-fA-F]{16,}|:\/\/|\d{1,3}(\.\d{1,3}){3}|::|(?:[0-9a-fA-F]{1,4}:){3,}/;

/** `value` if it's a short identifier that doesn't look private, else undefined. */
export const safeIdent = (value: unknown): string | undefined =>
  typeof value === "string" && IDENT.test(value) && !LOOKS_PRIVATE.test(value) ? value : undefined;
