/**
 * Tests for CreditScanner (src/lib/billing/scanner.ts) against a real Redis
 * and Postgres, with a fake PaymentSource: the view key is unsealed with the
 * presented API key, payments are credited, and scans are rationed.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { RedisClient } from "bun";
import { db, migrateDb } from "../db";
import { redis } from "../lib/redis";
import { AccountStore } from "../lib/billing/accounts";
import type { FoundPayment, MemoFor, PaymentSource } from "../lib/billing/chain";
import { BillingUnavailableError } from "../lib/billing/errors";
import { LeaseStore } from "../lib/billing/leases";
import { CreditScanner, type ScannerOptions } from "../lib/billing/scanner";
import {
  accountIdOf,
  keyHashOf,
  memoOf,
  parseHex32,
  sealViewKey,
  viewKeyOf,
} from "../lib/keccak";
import { RedisRateLimitContext } from "../lib/redis-rate-limit";
import { strs } from "../lib/redis-reply";
import { accountRow, randomHex32 } from "./helpers";
import { expectRejection } from "./expect";

const RUN = `test:${crypto.randomUUID()}:`;
const USDC = "0x036cbd53842c5426634e7929541ec2318f3dcf7e";
const NOON = Date.UTC(2026, 11, 6, 12, 0, 0);

const accounts = new AccountStore(redis, db, {
  prefix: RUN,
  timeoutMs: 500,
  maxKeysPerAccount: 20,
  keyCacheMs: 60_000,
  unknownKeyCacheMs: 60_000,
});
const leases = new LeaseStore(redis, db, {
  prefix: RUN,
  timeoutMs: 500,
  size: 10,
  lowWater: 3,
  idleReturnMs: 60_000,
  lockTtlMs: 5_000,
  refillWaitMs: 2_000,
});

/** Payments to accounts' memos: "accountSecretHex:chainId:n" → amount (USDC units). */
let paid: Map<string, bigint>;
let finds: number;

/** Pays every memo of the secret's view key that `paid` lists; nothing else. */
const source: PaymentSource = {
  find: async (memoFor: MemoFor) => {
    finds++;
    const found: FoundPayment[] = [];
    for (const [entry, amount] of paid) {
      const [secret, chainId, n] = entry.split(":");
      const memo = memoOf(viewKeyOf(parseHex32(secret)!), Number(chainId), Number(n));
      if (memoFor(Number(chainId), Number(n)) === memo) {
        found.push({ chainId: Number(chainId), memo, token: USDC, amount, paidAt: 1 });
      }
    }
    return { found, failed: 0 };
  },
  ethUsdAt: async () => 2_000n * 10n ** 8n,
};

const scannerWith = (overrides: Partial<ScannerOptions> = {}, src: PaymentSource = source) =>
  new CreditScanner(redis, db, accounts, leases, src, {
    prefix: `${RUN}${crypto.randomUUID()}:`,
    timeoutMs: 500,
    askedGapMs: 30_000,
    backgroundGapMs: 600_000,
    perIpPerDay: 100,
    totalPerDay: 1_000,
    creditsPerUsd: 10_000,
    ...overrides,
  });

/** A registered account: its secret, id and one API key (bytes). */
const newAccount = async () => {
  const secret = randomHex32();
  const secretBytes = parseHex32(secret)!;
  const key = parseHex32(randomHex32())!;
  const accountId = accountIdOf(secretBytes);
  await accounts.registerKey(accountId, keyHashOf(key), sealViewKey(viewKeyOf(secretBytes), key));
  return { secret, accountId, key };
};

beforeAll(async () => {
  await redis.connect();
  await migrateDb();
  paid = new Map();
  finds = 0;
});

afterAll(async () => {
  await new RedisRateLimitContext(redis, { prefix: RUN, timeoutMs: 2_000 }).reset();
});

describe("CreditScanner", () => {
  test("unseals the view key with the presented API key and credits that account's payments", async () => {
    const scanner = scannerWith();
    const a = await newAccount();
    const b = await newAccount();
    paid.set(`${a.secret}:84532:0`, 5_000_000n);
    paid.set(`${b.secret}:84532:0`, 2_000_000n);

    expect(await scanner.scan(a.accountId, a.key, "client", "asked", NOON)).toEqual({
      status: "scanned",
      credited: 50_000,
      failed: 0,
    });
    expect((await accountRow(a.accountId)).balance).toBe(50_000);
    expect((await accountRow(b.accountId)).balance).toBe(0); // b's payment isn't a's
    // Spendable right away.
    expect(await leases.available(a.accountId)).toBe(50_000);
  });

  test("a different key of the same account opens the same view key", async () => {
    const scanner = scannerWith();
    const a = await newAccount();
    const secondKey = parseHex32(randomHex32())!;
    await accounts.registerKey(
      a.accountId,
      keyHashOf(secondKey),
      sealViewKey(viewKeyOf(parseHex32(a.secret)!), secondKey)
    );
    paid.set(`${a.secret}:421614:0`, 1_000_000n);
    expect(await scanner.scan(a.accountId, secondKey, "client", "asked", NOON)).toMatchObject({
      credited: 10_000,
    });
  });

  test("asked scans of one account are at least askedGapMs apart; background ones backgroundGapMs", async () => {
    const scanner = scannerWith();
    const a = await newAccount();
    const scan = (mode: "asked" | "background", at: number) =>
      scanner.scan(a.accountId, a.key, "client", mode, at);

    expect((await scan("asked", NOON)).status).toBe("scanned");
    expect((await scan("asked", NOON + 29_000)).status).toBe("recent");
    expect((await scan("background", NOON + 31_000)).status).toBe("recent"); // < 10 min
    expect((await scan("asked", NOON + 31_000)).status).toBe("scanned");
    expect((await scan("background", NOON + 31_000 + 600_000)).status).toBe("scanned");
  });

  test("a recent or rationed scan doesn't touch the chains", async () => {
    const scanner = scannerWith({ perIpPerDay: 1 });
    const a = await newAccount();
    const b = await newAccount();
    const before = finds;
    await scanner.scan(a.accountId, a.key, "client", "asked", NOON);
    await scanner.scan(a.accountId, a.key, "client", "asked", NOON + 1_000); // recent
    await scanner.scan(b.accountId, b.key, "client", "asked", NOON + 2_000); // rationed
    expect(finds - before).toBe(1);
  });

  test("each client IP gets perIpPerDay scans a UTC day; everyone together totalPerDay", async () => {
    const scanner = scannerWith({ perIpPerDay: 2, totalPerDay: 3 });
    const results: string[] = [];
    for (const client of ["ip-a", "ip-a", "ip-a", "ip-b", "ip-c"]) {
      const { accountId, key } = await newAccount();
      results.push((await scanner.scan(accountId, key, client, "asked", NOON)).status);
    }
    expect(results).toEqual(["scanned", "scanned", "rationed", "scanned", "rationed"]);

    // A new UTC day, new budgets.
    const { accountId, key } = await newAccount();
    const tomorrow = NOON + 24 * 60 * 60_000;
    expect((await scanner.scan(accountId, key, "ip-a", "asked", tomorrow)).status).toBe("scanned");
  });

  test("rationing state is salted digests and numbers that expire", async () => {
    const prefix = `${RUN}ration:`;
    const scanner = scannerWith({ prefix: `${RUN}ration:` });
    const { accountId, key } = await newAccount();
    await scanner.scan(accountId, key, "opaque-client-digest", "asked", Date.now());
    const keys = strs(await redis.send("KEYS", [`${prefix}scan:*`]));
    expect(keys).toHaveLength(3);
    for (const k of keys) {
      expect(Number(await redis.send("PTTL", [k]))).toBeGreaterThan(0);
    }
  });

  test("a key revoked meanwhile scans nothing", async () => {
    const scanner = scannerWith();
    const a = await newAccount();
    paid.set(`${a.secret}:84532:0`, 5_000_000n);
    await accounts.revokeKey(a.accountId, keyHashOf(a.key));
    expect(await scanner.scan(a.accountId, a.key, "client", "asked", NOON)).toEqual({
      status: "scanned",
      credited: 0,
      failed: 0,
    });
  });

  test("fails closed: Redis not connected → BillingUnavailableError", async () => {
    const dead = new RedisClient("redis://127.0.0.1:1", {
      autoReconnect: false,
      enableOfflineQueue: false,
      connectionTimeout: 200,
    });
    const scanner = new CreditScanner(dead, db, accounts, leases, source, {
      prefix: RUN,
      timeoutMs: 500,
      askedGapMs: 30_000,
      backgroundGapMs: 600_000,
      perIpPerDay: 100,
      totalPerDay: 1_000,
      creditsPerUsd: 10_000,
    });
    const a = await newAccount();
    await expectRejection(scanner.scan(a.accountId, a.key, "client", "asked"), BillingUnavailableError);
    dead.close();
  });
});
