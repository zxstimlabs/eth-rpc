/**
 * Billing totals for the operator's ops view: sums over all accounts, never
 * a row. Nothing here is per account, key or payment.
 */

import { type AnyColumn, count, sql } from "drizzle-orm";
import type { Db } from "../../db";
import { accounts, apiKeys, payments } from "../../db/schema";
import { dbOp } from "./errors";

export type BillingTotals = {
  accounts: number;
  keys: { active: number; revoked: number };
  /**
   * `balance`: credits in Postgres. `leased`: credits moved into Redis
   * leases, some of them spent since. Unspent credits ≤ balance + leased.
   */
  credits: { balance: number; leased: number };
  /** Every payment credited so far, and the credits they bought. */
  payments: { count: number; credits: number };
};

/** sum(column) as a number; 0 over no rows. */
const total = (column: AnyColumn) => sql`coalesce(sum(${column}), 0)`.mapWith(Number);

export const billingTotals = (db: Db): Promise<BillingTotals> =>
  dbOp(async () => {
    const [a] = await db
      .select({
        n: count(),
        balance: total(accounts.balance),
        leased: total(accounts.leased),
      })
      .from(accounts);
    const [k] = await db
      .select({
        active: sql`count(*) filter (where not ${apiKeys.revoked})`.mapWith(Number),
        revoked: sql`count(*) filter (where ${apiKeys.revoked})`.mapWith(Number),
      })
      .from(apiKeys);
    const [p] = await db
      .select({ n: count(), credits: total(payments.credits) })
      .from(payments);
    return {
      accounts: a?.n ?? 0,
      keys: { active: k?.active ?? 0, revoked: k?.revoked ?? 0 },
      credits: { balance: a?.balance ?? 0, leased: a?.leased ?? 0 },
      payments: { count: p?.n ?? 0, credits: p?.credits ?? 0 },
    };
  });
