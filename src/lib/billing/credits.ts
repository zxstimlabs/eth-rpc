/**
 * Crediting: turning an account's on-chain payments into credits
 * --------------------------------------------------------------
 * Given the account's view key (unsealed for this one request; see
 * scanner.ts), read every memo it may have paid on each chain (chain.ts),
 * and credit the ones not credited yet.
 *
 * `payments` holds one row per credited (chain, memo): inserting it is what
 * marks the payment credited, and the primary key makes that happen once.
 * Concurrent scans of one account serialize on that key: exactly one
 * credits each payment. The payment ↔ account link exists only in this
 * request; it is never stored.
 */

import { eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../../db";
import { accounts, payments } from "../../db/schema";
import { memoOf } from "../keccak";
import { ETH_TOKEN, type FoundPayment, type PaymentSource } from "./chain";
import { dbOp } from "./errors";
import { stat } from "../stats";

export type CreditResult = {
  /** Credits added by this scan (0 if nothing new). */
  credited: number;
  /** Chains that couldn't be read: they may hold payments not credited yet. */
  failed: number;
};

/**
 * Credits a payment buys. Stablecoins have 6 decimals and count at $1;
 * ETH (18 decimals) at `ethUsd` (8 decimals). Rounds down.
 */
export const creditsFor = (
  payment: Pick<FoundPayment, "token" | "amount">,
  ethUsd: bigint,
  creditsPerUsd: number
): number => {
  const perUsd = BigInt(creditsPerUsd);
  return Number(
    payment.token === ETH_TOKEN
      ? (payment.amount * ethUsd * perUsd) / 10n ** 26n
      : (payment.amount * perUsd) / 10n ** 6n
  );
};

export const creditPayments = async (
  db: Db,
  source: PaymentSource,
  accountId: string,
  viewKey: Uint8Array,
  creditsPerUsd: number
): Promise<CreditResult> => {
  const { found, failed } = await source.find((chainId, n) => memoOf(viewKey, chainId, n));
  if (found.length === 0) return { credited: 0, failed };

  // Skip what's already credited before pricing it (ETH prices cost calls).
  const done = await dbOp(() =>
    db
      .select({ chainId: payments.chainId, memo: payments.memo })
      .from(payments)
      .where(inArray(payments.memo, found.map((p) => p.memo)))
  );
  const fresh = found.filter(
    (p) => !done.some((d) => d.chainId === p.chainId && d.memo === p.memo)
  );
  if (fresh.length === 0) return { credited: 0, failed };

  const rows: (typeof payments.$inferInsert)[] = [];
  for (const p of fresh) {
    const ethUsd = p.token === ETH_TOKEN ? await source.ethUsdAt(p.paidAt) : 0n;
    rows.push({
      chainId: p.chainId,
      memo: p.memo,
      token: p.token,
      amount: p.amount.toString(),
      credits: creditsFor(p, ethUsd, creditsPerUsd),
    });
  }

  const { credits, paid } = await dbOp(() =>
    db.transaction(async (tx) => {
      const inserted = await tx
        .insert(payments)
        .values(rows)
        .onConflictDoNothing()
        .returning({ credits: payments.credits });
      const sum = inserted.reduce((total, row) => total + row.credits, 0);
      if (inserted.length === 0) return { credits: 0, paid: 0 }; // a concurrent scan got there first
      const updated = await tx
        .update(accounts)
        .set({ balance: sql`${accounts.balance} + ${sum}` })
        .where(eq(accounts.id, accountId))
        .returning({ id: accounts.id });
      if (updated.length === 0) throw new Error("account missing"); // rolls back
      return { credits: sum, paid: inserted.length };
    })
  );
  // Ops stats (hourly totals only): how many payments, and what they bought.
  stat("credited", "payments", paid);
  stat("credited", "credits", credits);
  return { credited: credits, failed };
};
