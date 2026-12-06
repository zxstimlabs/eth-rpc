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
