/**
 * Postgres schema (Drizzle). Migrations are generated from this file with
 * `bun run db:generate` into ./drizzle and applied by the app at startup.
 *
 * Privacy: no IPs, no timestamps, no request records, and nothing links a
 * payment to an account. An account is an opaque id derived from a secret
 * only its owner holds; its view key (which payment memos come from) is
 * stored only sealed with an API key the server doesn't keep (lib/keccak.ts).
 */

import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  numeric,
  pgTable,
  primaryKey,
  text,
} from "drizzle-orm/pg-core";

/**
 * One row per account. Credits live either here (`balance`) or in a Redis
 * lease; `leased` is how many were moved into the lease, under Redis
 * incarnation `lease_epoch`. See lib/billing/leases.ts.
 */
export const accounts = pgTable(
  "accounts",
  {
    /** keccak256("zxstim-rpc/account/v1" ‖ account_secret), 0x-hex. */
    id: text("id").primaryKey(),
    balance: bigint("balance", { mode: "number" }).notNull().default(0),
    leased: bigint("leased", { mode: "number" }).notNull().default(0),
    leaseEpoch: text("lease_epoch"),
  },
  (t) => [
    check("accounts_balance_nonnegative", sql`${t.balance} >= 0`),
    check("accounts_leased_nonnegative", sql`${t.leased} >= 0`),
  ]
);

/**
 * API keys, stored only as keccak256(key). Keys are derived by the wallet.
 * Each carries the account's view key sealed with that key: a request
 * presenting the key can unseal it to find the account's payments; the
 * stored value alone is random-looking.
 */
export const apiKeys = pgTable(
  "api_keys",
  {
    keyHash: text("key_hash").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id),
    /** view_key XOR keccak256("zxstim-rpc/seal/v1" ‖ api_key), 0x-hex. */
    sealedView: text("sealed_view").notNull(),
    revoked: boolean("revoked").notNull().default(false),
  },
  (t) => [index("api_keys_account_id_idx").on(t.accountId)]
);

/**
 * Credited payments: one row per (chain, memo), written by the scan that
 * credited it (RpcPay accepts each memo once per chain). The row's existence
 * is what makes a payment credited, once. Deliberately no account column: the
 * link between a payment and the account it credited is never written down.
 */
export const payments = pgTable(
  "payments",
  {
    chainId: integer("chain_id").notNull(),
    /** The memo paid on-chain (see lib/keccak.ts), 0x-hex — the RpcPay storage key. */
    memo: text("memo").notNull(),
    /** Token address, or 0x000…000 for ETH. */
    token: text("token").notNull(),
    /** Raw on-chain amount (wei / token units). */
    amount: numeric("amount", { precision: 78, scale: 0 }).notNull(),
    credits: bigint("credits", { mode: "number" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.chainId, t.memo] }),
    check("payments_credits_nonnegative", sql`${t.credits} >= 0`),
  ]
);
