/**
 * Tests for the /v1 account endpoints (key registration, balance). Real
 * Redis and Postgres; the chain is faked by replacing the app's
 * paymentSource (RpcPay reads are tested in payments-chain.test.ts), so the
 * real scanner, sealing and crediting run end to end.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db, migrateDb } from "../db";
import { apiKeys } from "../db/schema";
import { creditScanner, paymentSource } from "../lib/billing";
import type { FoundPayment } from "../lib/billing/chain";
import { redis } from "../lib/redis";
import { keyHashOf, memoOf, parseHex32, viewKeyOf } from "../lib/keccak";
import { account, accountRateLimitStore } from "../modules/account";
import { randomHex32 } from "./helpers";

const request = (
  method: string,
  path: string,
  { auth, body }: { auth?: string; body?: unknown } = {}
) =>
  account.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        ...(auth ? { authorization: auth } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    })
  );

/** A wallet: account secret plus one API key, as the wallet would derive them. */
const wallet = () => {
  const secret = randomHex32();
  const key = randomHex32();
  return {
    secret,
    key,
    accountAuth: `Account ${secret}`,
    keyAuth: `Bearer ${key}`,
    keyHash: keyHashOf(parseHex32(key)!),
    /** The memo this wallet pays as its nth payment on `chainId`. */
    memo: (chainId: number, n: number) => memoOf(viewKeyOf(parseHex32(secret)!), chainId, n),
  };
};

const register = (w: ReturnType<typeof wallet>) =>
  request("POST", "/v1/account/keys", { auth: w.accountAuth, body: { key: w.key } });

const balance = (w: ReturnType<typeof wallet>) => request("GET", "/v1/account", { auth: w.keyAuth });

// The chain, faked: memo → USDC amount paid on Base Sepolia. Stands in for
// the app's paymentSource, answering for whatever memos the scan derives.
const paid = new Map<string, bigint>();
let chainDown = false;
let finds = 0;
const originalFind = paymentSource.find;

beforeAll(async () => {
  await redis.connect();
  await migrateDb();
  paymentSource.find = async (memoFor) => {
    finds++;
    const found: FoundPayment[] = [];
    for (let n = 0; n < 20; n++) {
      const memo = memoFor(84532, n);
      const amount = paid.get(memo);
      if (amount) {
        found.push({ chainId: 84532, memo, token: "0x036cbd53842c5426634e7929541ec2318f3dcf7e", amount, paidAt: 1 });
      }
    }
    return { found, failed: chainDown ? 1 : 0 };
  };
});

afterAll(() => {
  paymentSource.find = originalFind;
});

beforeEach(async () => {
  await accountRateLimitStore.reset();
  await creditScanner.reset();
  chainDown = false;
});

describe("/v1 account API", () => {
  test("register a key, then read the (empty) balance with it", async () => {
    const w = wallet();
    expect((await register(w)).status).toBe(201);
    expect((await register(w)).status).toBe(200); // idempotent

    const res = await balance(w);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ credits: 0 });
  });

  test("no claim call: pay the account's memo on-chain, and the balance read finds it", async () => {
    const w = wallet();
    await register(w);
    paid.set(w.memo(84532, 0), 5_000_000n); // $5 → 50,000 credits

    expect(await (await balance(w)).json()).toEqual({ credits: 50_000 });
    // Credited once, however often it's read.
    await creditScanner.reset();
    expect(await (await balance(w)).json()).toEqual({ credits: 50_000 });

    // The next payment, n = 1, after the gap.
    paid.set(w.memo(84532, 1), 2_000_000n);
    await creditScanner.reset();
    expect(await (await balance(w)).json()).toEqual({ credits: 70_000 });
  });

  test("balance reads within the gap don't scan again", async () => {
    const w = wallet();
    await register(w);
    const before = finds;
    await balance(w);
    await balance(w);
    await balance(w);
    expect(finds - before).toBe(1);
  });

  test("the server stores only the key's hash and a sealed view key", async () => {
    const w = wallet();
    await register(w);
    const [row] = await db.select().from(apiKeys).where(eq(apiKeys.keyHash, w.keyHash));
    const stored = JSON.stringify(row);
    expect(stored).not.toContain(w.key.slice(2));
    expect(stored).not.toContain(w.secret.slice(2));
    // Neither the view key nor any of its memos.
    const view = Buffer.from(viewKeyOf(parseHex32(w.secret)!)).toString("hex");
    expect(stored).not.toContain(view);
    expect(stored).not.toContain(w.memo(84532, 0).slice(2));
  });

  test("registration needs the account secret and a 32-byte key", async () => {
    const w = wallet();
    expect((await request("POST", "/v1/account/keys", { body: { key: w.key } })).status).toBe(401);
    expect(
      (await request("POST", "/v1/account/keys", { auth: "Account nope", body: { key: w.key } })).status
    ).toBe(401);
    expect(
      (await request("POST", "/v1/account/keys", { auth: w.accountAuth, body: { key: "0x1234" } })).status
    ).toBe(422); // schema validation
  });

  test("a chain that can't be read → 503 + Retry-After, not a balance that may be short", async () => {
    const w = wallet();
    await register(w);
    chainDown = true;
    const res = await balance(w);
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("5");
  });

  test("the balance needs a registered key", async () => {
    expect((await request("GET", "/v1/account", { auth: `Bearer ${randomHex32()}` })).status).toBe(401);
    expect((await request("GET", "/v1/account")).status).toBe(401);
  });

  test("there is no claim endpoint", async () => {
    const w = wallet();
    await register(w);
    const res = await request("POST", "/v1/claims", { auth: w.keyAuth, body: { secret: randomHex32() } });
    expect(res.status).toBe(404);
  });

  test("revoke a key: it stops working; only the owner can revoke", async () => {
    const w = wallet();
    await register(w);
    const other = wallet();

    expect(
      (await request("DELETE", `/v1/account/keys/${w.keyHash}`, { auth: other.accountAuth })).status
    ).toBe(404);
    expect(
      (await request("DELETE", `/v1/account/keys/${w.keyHash}`, { auth: w.accountAuth })).status
    ).toBe(204);
    expect((await balance(w)).status).toBe(401);
    expect((await register(w)).status).toBe(409); // revoked stays revoked
  });

  test("a key already registered to another account → 409", async () => {
    const w = wallet();
    await register(w);
    const thief = { ...wallet(), key: w.key };
    expect((await register(thief)).status).toBe(409);
  });
});
