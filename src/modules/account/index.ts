/**
 * Account Module (controller)
 * ---------------------------
 *   POST   /v1/account/keys            Account auth  {key}  → register an API key
 *   DELETE /v1/account/keys/{keyHash}  Account auth         → revoke it
 *   GET    /v1/account                 Bearer auth          → {credits}, after looking
 *                                                             for new payments
 *
 * The wallet derives the account secret and API keys from its seed and pays
 * on-chain; there is no claim call (payments are found by scanning, see
 * lib/billing/scanner.ts). This module stores only digests and sealed view
 * keys (see AccountService). Per-IP rate limit like /rpc; fails closed (503)
 * without Redis/Postgres.
 */

import { Elysia, t } from "elysia";
import { cors } from "@elysiajs/cors";
import { rateLimit } from "elysia-rate-limit";
import { clientIp, getListeningServer, hashClientIp } from "../../lib/client-id";
import { redis } from "../../lib/redis";
import {
  RateLimiterUnavailableError,
  RedisRateLimitContext,
} from "../../lib/redis-rate-limit";
import { BillingUnavailableError } from "../../lib/billing";
import { normalizeHex32, parseHex32 } from "../../lib/keccak";
import { billingConfig } from "../../config/billing";
import { count } from "../../lib/log";
import type { RegisterOutcome } from "../../lib/billing/accounts";
import * as AccountService from "./service";
import { credential } from "./service";

const TRUST_PROXY = process.env.TRUST_PROXY === "1";

/** Salted hash of the client IP (rate limits and scan rationing), never the IP. */
const clientKey = (request: Request, server: Parameters<typeof clientIp>[1]) => {
  const ip = clientIp(request, server, TRUST_PROXY);
  return ip ? hashClientIp(ip) : "";
};

const hex32 = t.String({ pattern: "^(0x|0X)?[0-9a-fA-F]{64}$" });

/** What key registration answers for each outcome. */
const REGISTER_REPLIES: Record<
  RegisterOutcome,
  { status: number; body: { status: string } | { error: string } }
> = {
  created: { status: 201, body: { status: "created" } },
  exists: { status: 200, body: { status: "exists" } },
  revoked: { status: 409, body: { error: "key was revoked; derive a new one" } },
  conflict: { status: 409, body: { error: "key belongs to another account" } },
  limit: { status: 409, body: { error: `at most ${billingConfig.keys.maxPerAccount} active keys per account` } },
};

/** Exported so tests can reset windows. */
export const accountRateLimitStore = new RedisRateLimitContext(redis, {
  prefix: billingConfig.accountRateLimit.redisKeyPrefix,
  timeoutMs: billingConfig.redisTimeoutMs,
});

export const account = new Elysia({ prefix: "/v1" })
  .use(cors({ origin: true, credentials: false }))
  .use(
    rateLimit({
      max: billingConfig.accountRateLimit.max,
      duration: billingConfig.accountRateLimit.durationMs,
      scoping: "scoped",
      countFailedRequest: true,
      context: accountRateLimitStore,
      injectServer: getListeningServer,
      generator: clientKey,
    })
  )
  .onError(({ error, set }) => {
    if (error instanceof RateLimiterUnavailableError || error instanceof BillingUnavailableError) {
      count("unavailable", error instanceof BillingUnavailableError ? "billing" : "redis");
      set.status = 503;
      set.headers["retry-after"] = String(billingConfig.unavailableRetryAfterSec);
      return { error: "temporarily unavailable" };
    }
    return undefined; // anything else: Elysia's defaults or the app-wide handler (src/index.ts)
  })
  .post(
    "/account/keys",
    async ({ headers, body, set }) => {
      const secret = credential(headers.authorization, "Account");
      if (!secret) {
        set.status = 401;
        return { error: "missing or invalid account secret" };
      }
      // The raw key (it travels in every RPC URL anyway): the server seals
      // the account's view key with it, then keeps only its hash.
      const key = parseHex32(body.key);
      if (!key) {
        set.status = 400;
        return { error: "key must be 32 bytes of hex" };
      }
      const { status, body: reply } = REGISTER_REPLIES[await AccountService.registerKey(secret, key)];
      set.status = status;
      return reply;
    },
    { body: t.Object({ key: hex32 }) }
  )
  .delete(
    "/account/keys/:keyHash",
    async ({ headers, params, set }) => {
      const secret = credential(headers.authorization, "Account");
      if (!secret) {
        set.status = 401;
        return { error: "missing or invalid account secret" };
      }
      const keyHash = normalizeHex32(params.keyHash);
      if (!keyHash || !(await AccountService.revokeKey(secret, keyHash))) {
        set.status = 404;
        return { error: "no such key on this account" };
      }
      set.status = 204;
      return "";
    }
  )
  .get("/account", async ({ headers, request, set }) => {
    const key = credential(headers.authorization, "Bearer");
    const accountId = key ? await AccountService.accountOf(key) : null;
    if (!key || !accountId) {
      set.status = 401;
      return { error: "missing or unknown api key" };
    }
    const { credits, scan } = await AccountService.balance(
      accountId,
      key,
      clientKey(request, getListeningServer())
    );
    // A chain that couldn't be read may hold a payment not credited yet:
    // say so (retry) rather than show a balance that may be short.
    if (scan.status === "scanned" && scan.failed > 0) {
      set.status = 503;
      set.headers["retry-after"] = String(billingConfig.unavailableRetryAfterSec);
      return { error: "temporarily unavailable" };
    }
    return { credits };
  });
