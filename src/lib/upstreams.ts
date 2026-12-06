/**
 * Upstream JSON-RPC endpoints, one per supported chain, keyed by the
 * chain's `/rpc/{chain}` path name. Read once at module load; the process
 * refuses to start without any of them (fail fast rather than 500s later).
 *
 * Used by the RPC proxy (both routes) and by billing scans, which read payments
 * from the RpcPay contracts. To add a chain, add a line here (path → env var).
 */

const requireEnv = (name: string): string => {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set`);
  }
  return value;
};

// A Map, so names every object has (`toString`, `__proto__`) aren't chains.
export const UPSTREAMS: ReadonlyMap<string, string> = new Map([
  // Mainnets
  ["ethereum", requireEnv("ETHEREUM_RPC_URL")],
  ["arbitrum", requireEnv("ARBITRUM_RPC_URL")],
  ["base", requireEnv("BASE_RPC_URL")],
  // Testnets (Sepolia-based)
  ["sepolia", requireEnv("SEPOLIA_RPC_URL")],
  ["arbitrum-sepolia", requireEnv("ARBITRUM_SEPOLIA_RPC_URL")],
  ["base-sepolia", requireEnv("BASE_SEPOLIA_RPC_URL")],
]);

export const upstreamFor = (chain: string): string | undefined => UPSTREAMS.get(chain);
