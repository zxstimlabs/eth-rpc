/**
 * Client identification for rate limiting
 * ---------------------------------------
 * Turns a request into an opaque identifier that rate-limit stores can
 * bucket on without keeping IPs anywhere.
 *
 * The salt is generated once per process and never persisted. Restart =
 * new salt, so cached hashes from a previous run cannot be correlated.
 * The rate-limit store only ever sees the hex digest.
 */

import { createHash, randomBytes } from "node:crypto";
import type { Elysia } from "elysia";

const IP_HASH_SALT = randomBytes(32);

/**
 * SHA-256(salt || bucket) as a hex string, where the bucket is the IP's
 * rate-limit bucket (`ipBucket`: an IPv6 address counts as its /64). Salt is
 * prepended for domain separation (output cannot be confused with a plain
 * SHA-256(ip) lookup against a precomputed table of known IPs).
 */
export const hashClientIp = (ip: string): string =>
  createHash("sha256").update(IP_HASH_SALT).update(ipBucket(ip)).digest("hex");

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const HEXTET = /^[0-9a-f]{1,4}$/;

/** One side of an IPv6 "::" split into its groups ("" → none). */
const hextets = (part: string) => (part === "" ? [] : part.split(":"));

/**
 * The 8 16-bit groups of an IPv6 address (`::` and a dotted IPv4 tail
 * expanded), or null if it isn't one.
 */
const ipv6Groups = (address: string): number[] | null => {
  let text = address;
  let v4: [number, number] | undefined;
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (tail.includes(".")) {
    const octets = tail.split(".").map(Number);
    if (!IPV4.test(tail) || octets.some((o) => o > 255)) return null;
    v4 = [(octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!];
    text = `${text.slice(0, lastColon + 1)}0:0`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const left = hextets(halves[0]!);
  const right = halves.length === 2 ? hextets(halves[1]!) : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const all = [...left, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...right];
  if (!all.every((g) => HEXTET.test(g))) return null;
  const groups = all.map((g) => parseInt(g, 16));
  if (v4) [groups[6], groups[7]] = v4;
  return groups;
};

/**
 * Which rate-limit bucket an IP falls in. IPv4: the address. IPv6: its /64,
 * because one subscriber is routinely handed a whole /64 and could otherwise
 * rotate through 2^64 buckets. An IPv4-mapped IPv6 address (`::ffff:1.2.3.4`,
 * how a dual-stack socket reports an IPv4 peer) is that IPv4 address.
 * Anything unparseable is its own bucket, as given.
 */
export const ipBucket = (ip: string): string => {
  const address = ip.trim().toLowerCase().replace(/%.*$/, ""); // drop a zone id
  if (!address.includes(":")) return address;
  const groups = ipv6Groups(address);
  if (!groups) return address;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return [groups[6]! >> 8, groups[6]! & 0xff, groups[7]! >> 8, groups[7]! & 0xff].join(".");
  }
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(":")}::/64`;
};

type AppServer = Elysia["server"];

/** All `clientIp` needs from the server: the TCP peer of a request. */
type PeerLookup = { requestIP(request: Request): { address: string } | null };

/**
 * The client's IP, or undefined if it can't be determined.
 *
 * With `trustProxy`, the `X-Real-IP` header wins. Only enable that when
 * the app is reachable solely through a reverse proxy that **overwrites**
 * the header with the real peer address (our nginx does
 * `proxy_set_header X-Real-IP $remote_addr;`, and the container port is
 * bound to 127.0.0.1). Otherwise a client could send its own header and
 * pick its own bucket.
 *
 * Without the header (or without trust), falls back to the direct TCP peer.
 */
export const clientIp = (
  request: Request,
  server: PeerLookup | null | undefined,
  trustProxy: boolean
): string | undefined => {
  if (trustProxy) {
    const real = request.headers.get("x-real-ip")?.trim();
    if (real) return real;
  }
  return server?.requestIP(request)?.address ?? undefined;
};

/**
 * The listening server, for code that runs inside sub-apps. Elysia only
 * sets `.server` on the app that called `.listen()`; a plugin mounted on a
 * sub-app (like the rate limiter on `/rpc`) sees `null` there. `src/index.ts`
 * registers the real server here after `.listen()`.
 */
let listeningServer: AppServer | null = null;
export const setListeningServer = (server: AppServer | null | undefined): void => {
  listeningServer = server ?? null;
};
export const getListeningServer = (): AppServer | null => listeningServer;

/**
 * `TRUST_PROXY=1` → the client IP comes from nginx's `X-Real-IP`
 * (deploy/compose.yaml sets it; safe only because the app port is bound to
 * 127.0.0.1). Read once at module load, like the other env vars.
 */
const TRUST_PROXY = process.env.TRUST_PROXY === "1";

/**
 * The key every per-client limit uses (rate limits, the free allowance, scan
 * rationing): a salted hash of the client's IP bucket, never the IP. It
 * always asks the registered listening server, because a sub-app's own
 * server is null — that put every client in one bucket, twice. Clients
 * whose IP can't be determined share the "" key.
 */
export const clientKey = (request: Request): string => {
  const ip = clientIp(request, getListeningServer(), TRUST_PROXY);
  return ip ? hashClientIp(ip) : "";
};
