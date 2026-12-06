// @ts-check
/**
 * Our own lint rules, loaded by Oxlint as a JS plugin (`jsPlugins` in
 * .oxlintrc.json). Rule names are "agent/<rule>".
 *
 * A rule goes here only for a mistake that has actually happened twice, and
 * only when stronger options don't fit (architecture > types > a lint rule
 * whose message names the fix > a test > docs). Every message says what to
 * do instead and where. Each rule has a RuleTester suite in
 * tools/lint/agent-rules.test.js (`bun run test:lint-rules`; RuleTester
 * needs Node 22+, not Bun).
 *
 * JS plugins see the syntax tree only, not types.
 */

/** @typedef {Parameters<import("oxlint/plugins-dev").RuleTester["run"]>[1]} Rule */

/**
 * Whether `node` is `expect(…)`, possibly behind modifiers like `.not`.
 * @param {unknown} node
 * @returns {boolean}
 */
const isExpectChain = (node) => {
  if (typeof node !== "object" || node === null || !("type" in node)) return false;
  if (node.type === "CallExpression" && "callee" in node) {
    const callee = node.callee;
    return (
      typeof callee === "object" &&
      callee !== null &&
      "type" in callee &&
      callee.type === "Identifier" &&
      "name" in callee &&
      callee.name === "expect"
    );
  }
  if (node.type === "MemberExpression" && "object" in node) return isExpectChain(node.object);
  return false;
};

/** @type {Record<string, Rule>} */
const rules = {
  // Happened twice: `expect(p).rejects.toX()` written without `await`, which
  // silently skips the assertion. bun-types declares the matcher synchronous,
  // so neither the type checker nor no-floating-promises can catch it.
  "no-expect-rejects": {
    create(context) {
      return {
        MemberExpression(node) {
          if (
            !node.computed &&
            node.property.type === "Identifier" &&
            node.property.name === "rejects" &&
            isExpectChain(node.object)
          ) {
            context.report({
              node,
              message:
                "Don't use expect(...).rejects: bun-types types it as synchronous, so a missing await goes unnoticed. Use await expectRejection(promise, ErrorClass) from src/test/expect.ts.",
            });
          }
        },
      };
    },
  },

  // Happened twice: a bare rateLimit() keyed every client into one "" bucket
  // (a sub-app can't see its server), in the original code and again after
  // the Redis rewrite (fixed in 6502440). clientRateLimit() owns the key.
  "no-bare-rate-limit": {
    create(context) {
      const allowed = context.filename.replaceAll("\\", "/").endsWith("/src/lib/rate-limit.ts");
      return {
        ImportDeclaration(node) {
          if (allowed || node.source.value !== "elysia-rate-limit" || node.importKind === "type") return;
          const valueSpecifiers = node.specifiers.filter(
            (specifier) => !("importKind" in specifier && specifier.importKind === "type")
          );
          if (node.specifiers.length > 0 && valueSpecifiers.length === 0) return;
          context.report({
            node,
            message:
              "Don't build rate limiters with elysia-rate-limit directly: a bare rateLimit() put every client in one bucket (twice). Use clientRateLimit() from src/lib/rate-limit.ts.",
          });
        },
      };
    },
  },

  // Happened twice: console.error/console.log calls written into app code and
  // later removed (65eb1ce, 82a8b0f), and the rate-limit plugin's own
  // console.warn worked around (c1741b9). The app's only log is the
  // privacy-safe one in src/lib/log.ts.
  "no-console": {
    create(context) {
      return {
        MemberExpression(node) {
          if (node.object.type === "Identifier" && node.object.name === "console") {
            context.report({
              node,
              message:
                "Don't log with console.*: it bypasses the privacy filters. Use logError(where, error) or count(metric, label) from src/lib/log.ts (no IPs, keys, ids, URLs or messages).",
            });
          }
        },
      };
    },
  },

  // Template (copy, rename, uncomment, then add its RuleTester suite):
  //
  // "no-fetch-in-services": {
  //   create(context) {
  //     return {
  //       CallExpression(node) {
  //         if (node.callee.type === "Identifier" && node.callee.name === "fetch") {
  //           context.report({
  //             node,
  //             message: "Don't call fetch() in services. Use RpcService.proxy() from src/modules/rpc/service.ts.",
  //           });
  //         }
  //       },
  //     };
  //   },
  // },
};

export default {
  meta: { name: "agent" },
  rules,
};
