/**
 * The app's billing stores, wired to the shared Redis and Postgres clients
 * and `billingConfig`. Tests build their own instances with a private
 * Redis prefix and small lease sizes.
 */

import { billingConfig, type PayNetwork } from "../../config/billing";
import { db } from "../../db";
import { redis } from "../redis";
import { upstreamFor } from "../upstreams";
import { AccountStore } from "./accounts";
import { ChainPayments } from "./chain";
import { LeaseStore } from "./leases";
import { CreditScanner } from "./scanner";

/**
 * Which RpcPay contracts this environment credits (`PAY_NETWORK`): mainnet
 * in production, testnet everywhere else. Required, like the upstream URLs.
 */
const payNetwork = ((): PayNetwork => {
  const value = process.env.PAY_NETWORK;
  if (value !== "mainnet" && value !== "testnet") {
    throw new Error("PAY_NETWORK must be mainnet or testnet");
  }
  return value;
})();

const upstream = (chain: string): string => {
  const url = upstreamFor(chain);
  if (!url) throw new Error(`billing config names unknown chain ${chain}`);
  return url;
};

export const paymentSource = new ChainPayments({
  contracts: Object.entries(billingConfig.payments.networks[payNetwork]).map(
    ([chain, contract]) => ({ ...contract, rpcUrl: upstream(chain) })
  ),
  ethUsdFeed: {
    rpcUrl: upstream(billingConfig.payments.ethUsdFeed.chain),
    address: billingConfig.payments.ethUsdFeed.address,
    maxAgeSec: billingConfig.payments.ethUsdFeed.maxAgeSec,
  },
  timeoutMs: billingConfig.payments.rpcTimeoutMs,
  gapLimit: billingConfig.scan.gapLimit,
  maxBatches: billingConfig.scan.maxBatches,
});

export const leaseStore = new LeaseStore(redis, db, {
  prefix: billingConfig.redisKeyPrefix,
  timeoutMs: billingConfig.redisTimeoutMs,
  ...billingConfig.lease,
});

export const accountStore = new AccountStore(redis, db, {
  prefix: billingConfig.redisKeyPrefix,
  timeoutMs: billingConfig.redisTimeoutMs,
  maxKeysPerAccount: billingConfig.keys.maxPerAccount,
  keyCacheMs: billingConfig.keys.cacheMs,
  unknownKeyCacheMs: billingConfig.keys.unknownCacheMs,
});

export const creditScanner = new CreditScanner(redis, db, accountStore, leaseStore, paymentSource, {
  prefix: billingConfig.redisKeyPrefix,
  timeoutMs: billingConfig.redisTimeoutMs,
  askedGapMs: billingConfig.scan.askedGapMs,
  backgroundGapMs: billingConfig.scan.backgroundGapMs,
  perIpPerDay: billingConfig.scan.perIpPerDay,
  totalPerDay: billingConfig.scan.totalPerDay,
  creditsPerUsd: billingConfig.creditsPerUsd,
});

export { BillingUnavailableError, InsufficientCreditsError } from "./errors";
