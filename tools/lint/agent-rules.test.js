// @ts-check
/**
 * Tests for our own lint rules (agent-rules.js), with Oxlint's RuleTester.
 * Run with `bun run test:lint-rules`: RuleTester needs Node 22+ (it refuses
 * Bun), so this uses Node's built-in runner, outside `bun test`.
 *
 * Every rule in the plugin needs a suite here; the first test fails until it
 * has one.
 */

import assert from "node:assert/strict";
import { describe, it, test } from "node:test";
import { RuleTester } from "oxlint/plugins-dev";
import plugin from "./agent-rules.js";

// node:test's describe/it return promises the runner tracks itself;
// RuleTester wants plain registration functions.
RuleTester.describe = (name, fn) => {
  void describe(name, fn);
};
RuleTester.it = (name, fn) => {
  void it(name, fn);
};

const ruleTester = new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } });

const REJECTS =
  "Don't use expect(...).rejects: bun-types types it as synchronous, so a missing await goes unnoticed. Use await expectRejection(promise, ErrorClass) from src/test/expect.ts.";

const NO_CONSOLE =
  "Don't log with console.*: it bypasses the privacy filters. Use logError(where, error) or count(metric, label) from src/lib/log.ts (no IPs, keys, ids, URLs or messages).";

const BARE_RATE_LIMIT =
  "Don't build rate limiters with elysia-rate-limit directly: a bare rateLimit() put every client in one bucket (twice). Use clientRateLimit() from src/lib/rate-limit.ts.";

/** @type {Record<string, Parameters<RuleTester["run"]>[2]>} Rule name → its valid and invalid cases. */
const suites = {
  "no-expect-rejects": {
    valid: [
      "await expectRejection(store.spend(id, 1), InsufficientCreditsError);",
      "expect(value).toBe(1);",
      "expect(promise).resolves;",
      "const rejects = thing.rejects;",
      "other(value).rejects.toThrow();",
      'expect(value)["rejects"];',
    ],
    invalid: [
      {
        code: "await expect(store.spend(id, 1)).rejects.toBeInstanceOf(InsufficientCreditsError);",
        errors: [{ message: REJECTS }],
      },
      {
        code: "expect(p).rejects.toThrow();", // the forgotten-await case
        errors: [{ message: REJECTS }],
      },
      {
        code: "await expect(p).not.rejects.toThrow();",
        errors: [{ message: REJECTS }],
      },
    ],
  },
  "no-bare-rate-limit": {
    valid: [
      { code: 'import { rateLimit } from "elysia-rate-limit";', filename: "/repo/src/lib/rate-limit.ts" },
      { code: 'import type { Context, Options } from "elysia-rate-limit";', filename: "/repo/src/lib/redis-rate-limit.ts" },
      { code: 'import { type Context } from "elysia-rate-limit";', filename: "/repo/src/lib/redis-rate-limit.ts" },
      { code: 'import { clientRateLimit } from "../../lib/rate-limit";', filename: "/repo/src/modules/rpc/index.ts" },
    ],
    invalid: [
      {
        code: 'import { rateLimit } from "elysia-rate-limit";',
        filename: "/repo/src/modules/rpc/index.ts",
        errors: [{ message: BARE_RATE_LIMIT }],
      },
      {
        code: 'import * as rl from "elysia-rate-limit";',
        filename: "/repo/src/modules/account/index.ts",
        errors: [{ message: BARE_RATE_LIMIT }],
      },
      {
        code: 'import { rateLimit, type Context } from "elysia-rate-limit";',
        filename: "/repo/src/lib/other.ts",
        errors: [{ message: BARE_RATE_LIMIT }],
      },
    ],
  },
  "no-console": {
    valid: [
      'logError("rpc.keyless", error);',
      'count("rpc.upstream", "base.429");',
      "const consoleLike = { log() {} }; consoleLike.log();",
      "process.stdout.write(line);",
    ],
    invalid: [
      { code: 'console.error("[markets] refresh failed:", err);', errors: [{ message: NO_CONSOLE }] },
      { code: "console.log(`page ${page}`);", errors: [{ message: NO_CONSOLE }] },
      { code: "const warn = console.warn;", errors: [{ message: NO_CONSOLE }] },
    ],
  },
  // Template:
  // "no-fetch-in-services": {
  //   valid: ["RpcService.proxy(request, upstream);"],
  //   invalid: [
  //     {
  //       code: "fetch(url);",
  //       errors: [{ message: "Don't call fetch() in services. Use RpcService.proxy() from src/modules/rpc/service.ts." }],
  //     },
  //   ],
  // },
};

await test("the plugin is named agent, and every rule has a suite", () => {
  assert.equal(plugin.meta.name, "agent");
  assert.deepEqual(new Set(Object.keys(suites)), new Set(Object.keys(plugin.rules)));
});

for (const [name, cases] of Object.entries(suites)) {
  const rule = plugin.rules[name];
  if (rule) ruleTester.run(name, rule, cases);
}
