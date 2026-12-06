/**
 * Tests for client identification (src/lib/client-id.ts): which IP the
 * rate limiter keys on, and that only a salted digest leaves the helper.
 */

import { describe, expect, test } from "bun:test";
import { clientIp, hashClientIp, ipBucket } from "../lib/client-id";

/** Minimal stand-in for Bun's server: the TCP peer is always `peer`. */
const serverWithPeer = (peer: string) =>
  ({ requestIP: () => ({ address: peer, family: "IPv4", port: 1 }) }) as never;

const req = (headers: Record<string, string> = {}) =>
  new Request("http://localhost/rpc/ethereum", { headers });

describe("clientIp", () => {
  test("trustProxy: X-Real-IP wins over the TCP peer", () => {
    expect(clientIp(req({ "x-real-ip": "203.0.113.7" }), serverWithPeer("172.18.0.1"), true)).toBe(
      "203.0.113.7"
    );
  });

  test("without trustProxy, a client-sent X-Real-IP is ignored", () => {
    expect(clientIp(req({ "x-real-ip": "203.0.113.7" }), serverWithPeer("198.51.100.9"), false)).toBe(
      "198.51.100.9"
    );
  });

  test("trustProxy but no (or blank) header → falls back to the TCP peer", () => {
    expect(clientIp(req(), serverWithPeer("172.18.0.1"), true)).toBe("172.18.0.1");
    expect(clientIp(req({ "x-real-ip": "  " }), serverWithPeer("172.18.0.1"), true)).toBe("172.18.0.1");
  });

  test("no server and no header → undefined (caller uses the shared '' bucket)", () => {
    expect(clientIp(req(), null, true)).toBeUndefined();
    expect(clientIp(req(), undefined, false)).toBeUndefined();
  });

  test("IPv6 addresses pass through unchanged", () => {
    expect(clientIp(req({ "x-real-ip": "2001:db8::1" }), null, true)).toBe("2001:db8::1");
  });
});

describe("hashClientIp", () => {
  test("is a 64-hex digest that doesn't contain the IP", () => {
    const h = hashClientIp("203.0.113.7");
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).not.toContain("203.0.113.7");
  });

  test("same IP → same key (within this process); different IPs → different keys", () => {
    expect(hashClientIp("203.0.113.7")).toBe(hashClientIp("203.0.113.7"));
    expect(hashClientIp("203.0.113.7")).not.toBe(hashClientIp("203.0.113.8"));
  });
});

describe("ipBucket", () => {
  test("IPv4 is its own bucket", () => {
    expect(ipBucket("203.0.113.7")).toBe("203.0.113.7");
    expect(ipBucket(" 203.0.113.7 ")).toBe("203.0.113.7");
  });

  test("IPv6 counts as its /64, however it's written", () => {
    const want = "2001:db8:1:2::/64";
    for (const ip of [
      "2001:db8:1:2::1",
      "2001:db8:1:2:ffff:ffff:ffff:ffff",
      "2001:0DB8:0001:0002:0:0:0:abcd",
      "2001:db8:1:2::1%eth0",
      "2001:db8:1:2:0:0:192.0.2.1",
    ]) {
      expect(ipBucket(ip)).toBe(want);
    }
    expect(ipBucket("2001:db8:1:3::1")).toBe("2001:db8:1:3::/64");
    expect(ipBucket("::1")).toBe("0:0:0:0::/64");
    expect(ipBucket("fe80::1")).toBe("fe80:0:0:0::/64");
  });

  test("an IPv4-mapped IPv6 address is the IPv4 address", () => {
    expect(ipBucket("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(ipBucket("::FFFF:cb00:7107")).toBe("203.0.113.7");
    expect(ipBucket("0:0:0:0:0:ffff:203.0.113.7")).toBe("203.0.113.7");
  });

  test("anything unparseable is its own bucket, as given", () => {
    for (const ip of ["2001:db8::1::2", "1:2:3:4:5:6:7:8:9", "1:2:3:4:5:6:7::8", "::ffff:300.1.1.1", "x:y::z", "unknown"]) {
      expect(ipBucket(ip)).toBe(ip);
    }
  });

  test("hashClientIp keys on the bucket: one /64 is one client", () => {
    expect(hashClientIp("2001:db8:1:2::1")).toBe(hashClientIp("2001:db8:1:2::beef"));
    expect(hashClientIp("2001:db8:1:2::1")).not.toBe(hashClientIp("2001:db8:1:3::1"));
    expect(hashClientIp("::ffff:203.0.113.7")).toBe(hashClientIp("203.0.113.7"));
  });
});
