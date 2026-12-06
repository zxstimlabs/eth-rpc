/**
 * Decoding Redis replies
 * ----------------------
 * Bun's `RedisClient.send` returns `any`. Each caller decodes the reply it
 * expects with one of these, inside its fail-closed wrapper (runFailClosed,
 * redisOp), so a reply of the wrong shape fails like an unavailable Redis
 * (503) instead of flowing on as a wrong type.
 */

export class RedisReplyError extends Error {
  constructor() {
    super("unexpected Redis reply");
    this.name = "RedisReplyError";
  }
}

/** An integer reply (Lua numbers arrive as integers; some commands answer digit strings). */
export const int = (reply: unknown): number => {
  if (typeof reply === "number" && Number.isInteger(reply)) return reply;
  if (typeof reply === "string" && /^-?\d+$/.test(reply)) return Number(reply);
  throw new RedisReplyError();
};

/** A string reply, or null for a nil reply. */
export const strOrNull = (reply: unknown): string | null => {
  if (reply === null || reply === undefined) return null;
  if (typeof reply === "string") return reply;
  throw new RedisReplyError();
};

export const str = (reply: unknown): string => {
  const value = strOrNull(reply);
  if (value === null) throw new RedisReplyError();
  return value;
};

/** An array of strings (KEYS, ZRANGE, …). */
export const strs = (reply: unknown): string[] => {
  if (!Array.isArray(reply)) throw new RedisReplyError();
  return reply.map(str);
};

/** A two-integer array (what our Lua scripts return as `{a, b}`). */
export const intPair = (reply: unknown): [number, number] => {
  if (!Array.isArray(reply) || reply.length !== 2) throw new RedisReplyError();
  return [int(reply[0]), int(reply[1])];
};

/** A three-integer array (a Lua script's `{a, b, c}`). */
export const intTriple = (reply: unknown): [number, number, number] => {
  if (!Array.isArray(reply) || reply.length !== 3) throw new RedisReplyError();
  return [int(reply[0]), int(reply[1]), int(reply[2])];
};

/** SCAN's reply: the next cursor (kept as a string: cursors are 64-bit) and a page of keys. */
export const scanPage = (reply: unknown): [string, string[]] => {
  if (!Array.isArray(reply) || reply.length !== 2) throw new RedisReplyError();
  const cursor: unknown = reply[0];
  if (typeof cursor === "string" && /^\d+$/.test(cursor)) return [cursor, strs(reply[1])];
  if (typeof cursor === "number" && Number.isInteger(cursor)) return [String(cursor), strs(reply[1])];
  throw new RedisReplyError();
};
