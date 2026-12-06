/**
 * Tests for AccountStore (keys) and creditPayments against a real Redis and
 * Postgres. Fresh random ids per test; a private Redis prefix per run.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db, migrateDb } from "../db";
import { payments } from "../db/schema";
import { redis } from "../lib/redis";
import { AccountStore, type AccountOptions } from "../lib/billing/accounts";
import { creditPayments, creditsFor } from "../lib/billing/credits";
import { ETH_TOKEN, type FoundPayment, type PaymentSource } from "../lib/billing/chain";
import { memoOf, parseHex32 } from "../lib/keccak";
import { BillingUnavailableError } from "../lib/billing/errors";
import { RedisRateLimitContext } from "../lib/redis-rate-limit";
import { accountRow, newAccount, randomHex32 } from "./helpers";

const RUN = `test:${crypto.randomUUID()}:`;
const USDC = "0x036cbd53842c5426634e7929541ec2318f3dcf7e";
/** Any 32 bytes stand in for a sealed view key here. */
const SEALED = `0x${"5e".repeat(32)}`;

const makeStore = (overrides: Partial<AccountOptions> = {}) =>
  new AccountStore(redis, db, {
    prefix: RUN,
    timeoutMs: 500,
    maxKeysPerAccount: 20,
    keyCacheMs: 60_000,
    unknownKeyCacheMs: 60_000,
    ...overrides,
  });

beforeAll(async () => {
  await redis.connect();
  await migrateDb();
});

afterAll(async () => {
  await new RedisRateLimitContext(redis, { prefix: RUN, timeoutMs: 2_000 }).reset();
});

describe("AccountStore", () => {
  test("register creates the account on first use; the key then resolves to it", async () => {
    const store = makeStore();
    const accountId = randomHex32();
    const keyHash = randomHex32();

    expect(await store.registerKey(accountId, keyHash, SEALED)).toBe("created");
    expect(await store.resolveKey(keyHash)).toBe(accountId);
    expect((await accountRow(accountId)).balance).toBe(0);
    expect(await store.registerKey(accountId, keyHash, SEALED)).toBe("exists");
  });

  test("a key hash belongs to one account", async () => {
    const store = makeStore();
    const keyHash = randomHex32();
    await store.registerKey(randomHex32(), keyHash, SEALED);
    expect(await store.registerKey(randomHex32(), keyHash, SEALED)).toBe("conflict");
  });

  test("unknown keys resolve to null and are negative-cached; registering clears that", async () => {
    const store = makeStore();
    const keyHash = randomHex32();

    expect(await store.resolveKey(keyHash)).toBeNull();
    expect(await redis.get(`${RUN}key:${keyHash}`)).toBe(""); // cached as unknown

    const accountId = randomHex32();
    await store.registerKey(accountId, keyHash, SEALED);
    expect(await store.resolveKey(keyHash)).toBe(accountId);
  });

  test("revoked keys stop resolving immediately and can't be re-registered", async () => {
    const store = makeStore();
    const accountId = randomHex32();
    const keyHash = randomHex32();
    await store.registerKey(accountId, keyHash, SEALED);
    expect(await store.resolveKey(keyHash)).toBe(accountId); // now cached

    expect(await store.revokeKey(accountId, keyHash)).toBe(true);
    expect(await store.resolveKey(keyHash)).toBeNull();
    expect(await store.registerKey(accountId, keyHash, SEALED)).toBe("revoked");
  });

  test("only the owning account can revoke a key", async () => {
    const store = makeStore();
    const owner = randomHex32();
    const keyHash = randomHex32();
    await store.registerKey(owner, keyHash, SEALED);

    expect(await store.revokeKey(randomHex32(), keyHash)).toBe(false);
    expect(await store.resolveKey(keyHash)).toBe(owner);
  });

  test("active keys per account are capped", async () => {
    const store = makeStore({ maxKeysPerAccount: 2 });
    const accountId = randomHex32();
    const first = randomHex32();
    await store.registerKey(accountId, first, SEALED);
    await store.registerKey(accountId, randomHex32(), SEALED);
    expect(await store.registerKey(accountId, randomHex32(), SEALED)).toBe("limit");

    // Revoking one frees a slot.
    await store.revokeKey(accountId, first);
    expect(await store.registerKey(accountId, randomHex32(), SEALED)).toBe("created");
  });

  test("each key keeps its sealed view key; revoked and unknown keys have none", async () => {
    const store = makeStore();
    const accountId = randomHex32();
    const keyHash = randomHex32();
    const sealed = randomHex32();
    await store.registerKey(accountId, keyHash, sealed);
    expect(await store.sealedViewOf(keyHash)).toBe(sealed);
    expect(await store.sealedViewOf(randomHex32())).toBeNull();
    await store.revokeKey(accountId, keyHash);
    expect(await store.sealedViewOf(keyHash)).toBeNull();
  });
});

describe("creditsFor", () => {
  test("stablecoins at $1 (6 decimals), ETH at the feed price (8 decimals); rounds down", () => {
    expect(creditsFor({ token: USDC, amount: 5_000_000n }, 0n, 10_000)).toBe(50_000);
    expect(creditsFor({ token: USDC, amount: 2_000_000n }, 0n, 10_000)).toBe(20_000);
    expect(creditsFor({ token: ETH_TOKEN, amount: 10n ** 15n }, 2_000n * 10n ** 8n, 10_000)).toBe(20_000);
    // 0.05 ETH at $1,355.88662341 = $67.79433117 → 677,943 credits
    expect(creditsFor({ token: ETH_TOKEN, amount: 5n * 10n ** 16n }, 135_588_662_341n, 10_000)).toBe(677_943);
  });
});

describe("creditPayments", () => {
  type Paid = { chainId: number; n: number; token?: string; amount: bigint; paidAt?: number };

  /**
   * A PaymentSource holding payments to the account's nth memo per chain.
   * It derives the memos with the memoFor it's given, like ChainPayments.
   */
  const source = (
    paid: Paid[],
    { failed = 0, price = () => 2_000n * 10n ** 8n }: { failed?: number; price?: (paidAt: number) => bigint } = {}
  ): PaymentSource & { pricedAt: number[] } => {
    const s = {
      pricedAt: [] as number[],
      find: async (memoFor: (chainId: number, n: number) => string) => ({
        found: paid.map(
          (p): FoundPayment => ({
            chainId: p.chainId,
            memo: memoFor(p.chainId, p.n),
            token: p.token ?? USDC,
            amount: p.amount,
            paidAt: p.paidAt ?? 1_765_000_000,
          })
        ),
        failed,
      }),
      ethUsdAt: async (paidAt: number) => {
        s.pricedAt.push(paidAt);
        return price(paidAt);
      },
    };
    return s;
  };
  const credit = (src: PaymentSource, accountId: string, viewKey: Uint8Array) =>
    creditPayments(db, src, accountId, viewKey, 10_000);
  const newViewKey = () => parseHex32(randomHex32())!;

  test("credits each payment once, under the memo derived from the view key", async () => {
    const accountId = await newAccount(5);
    const view = newViewKey();
    const src = source([{ chainId: 84532, n: 0, amount: 5_000_000n }]);

    expect(await credit(src, accountId, view)).toEqual({ credited: 50_000, failed: 0 });
    expect((await accountRow(accountId)).balance).toBe(50_005);
    expect(await credit(src, accountId, view)).toEqual({ credited: 0, failed: 0 });
    expect((await accountRow(accountId)).balance).toBe(50_005);

    const rows = await db.select().from(payments).where(eq(payments.memo, memoOf(view, 84532, 0)));
    expect(rows).toHaveLength(1);
  });

  test("ETH is priced as of when it was paid, each payment at its own time; only ETH reads prices", async () => {
    const accountId = await newAccount();
    const view = newViewKey();
    const src = source(
      [
        { chainId: 11155111, n: 0, token: ETH_TOKEN, amount: 10n ** 15n, paidAt: 1_000 },
        { chainId: 11155111, n: 1, token: ETH_TOKEN, amount: 10n ** 15n, paidAt: 2_000 },
        { chainId: 84532, n: 0, amount: 2_000_000n },
      ],
      { price: (paidAt) => (paidAt === 1_000 ? 2_000n : 3_000n) * 10n ** 8n }
    );
    // 0.001 ETH at $2,000 + 0.001 ETH at $3,000 + $2.
    expect(await credit(src, accountId, view)).toEqual({ credited: 20_000 + 30_000 + 20_000, failed: 0 });
    expect(src.pricedAt.sort()).toEqual([1_000, 2_000]);

    // Already credited: not priced again.
    await credit(src, accountId, view);
    expect(src.pricedAt).toHaveLength(2);
  });

  test("payments on several chains credit together; new ones later credit on their own", async () => {
    const accountId = await newAccount();
    const view = newViewKey();
    const paid: Paid[] = [
      { chainId: 84532, n: 0, amount: 2_000_000n },
      { chainId: 421614, n: 0, amount: 5_000_000n },
    ];
    expect(await credit(source(paid), accountId, view)).toEqual({ credited: 70_000, failed: 0 });
    paid.push({ chainId: 84532, n: 1, amount: 10_000_000n });
    expect(await credit(source(paid), accountId, view)).toEqual({ credited: 100_000, failed: 0 });
    expect((await accountRow(accountId)).balance).toBe(170_000);
  });

  test("unreadable chains are reported, with or without something credited", async () => {
    const accountId = await newAccount();
    const view = newViewKey();
    expect(await credit(source([], { failed: 1 }), accountId, view)).toEqual({ credited: 0, failed: 1 });
    expect(
      await credit(source([{ chainId: 84532, n: 0, amount: 2_000_000n }], { failed: 2 }), accountId, view)
    ).toEqual({ credited: 20_000, failed: 2 });
  });

  test("an ETH price that can't be read fails the scan without recording anything", async () => {
    const accountId = await newAccount();
    const view = newViewKey();
    const src = source(
      [
        { chainId: 84532, n: 0, amount: 2_000_000n },
        { chainId: 1, n: 0, token: ETH_TOKEN, amount: 10n ** 15n },
      ],
      {
        price: () => {
          throw new BillingUnavailableError();
        },
      }
    );
    await expect(credit(src, accountId, view)).rejects.toBeInstanceOf(BillingUnavailableError);
    expect(await db.select().from(payments).where(eq(payments.memo, memoOf(view, 84532, 0)))).toEqual([]);
    expect((await accountRow(accountId)).balance).toBe(0);
  });

  test("concurrent scans credit a payment exactly once", async () => {
    const accountId = await newAccount();
    const view = newViewKey();
    const src = source([{ chainId: 84532, n: 0, amount: 10_000n }]); // 100 credits

    const results = await Promise.all([1, 2, 3].map(() => credit(src, accountId, view)));
    expect(results.reduce((sum, r) => sum + r.credited, 0)).toBe(100);
    expect((await accountRow(accountId)).balance).toBe(100);
  });

  test("the payments table never records which account a payment credited", async () => {
    const accountId = await newAccount();
    const view = newViewKey();
    await credit(source([{ chainId: 84532, n: 0, amount: 2_000_000n }]), accountId, view);

    const [row] = await db.select().from(payments).where(eq(payments.memo, memoOf(view, 84532, 0)));
    expect(Object.keys(row!).sort()).toEqual(["amount", "chainId", "credits", "memo", "token"]);
    expect(JSON.stringify(row)).not.toContain(accountId.slice(2));
  });
});
