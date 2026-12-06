/**
 * Assertions bun:test's types get wrong. Pure: no Redis or Postgres.
 */

import { expect } from "bun:test";

/**
 * Assert that `promise` rejects with an instance of `type`. Must be awaited,
 * and because it returns a real promise, forgetting `await` is a
 * no-floating-promises error. `expect(p).rejects.toX()` is banned
 * (agent/no-expect-rejects): it needs `await` too, but bun-types declares it
 * synchronous, so a missing `await` silently skips the assertion.
 */
export const expectRejection = async (
  promise: Promise<unknown>,
  type: abstract new (...args: never[]) => unknown
): Promise<void> => {
  const outcome = await promise.then(
    () => ({ rejected: false as const, error: undefined }),
    (error: unknown) => ({ rejected: true as const, error })
  );
  expect(outcome.rejected).toBe(true);
  expect(outcome.error).toBeInstanceOf(type);
};
