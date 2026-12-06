/**
 * Count the JSON-RPC calls in a request body and apply the rules both /rpc
 * routes share (batch size, blocked methods, log-filter block ranges; see
 * `rpcConfig.calls`). Each
 * call counts: 1 credit on the billed route, 1 against the free allowance on
 * the keyless one, so a batch of N counts N. The body is only parsed to
 * count; the proxy still forwards the original bytes untouched.
 */

export type CallCount =
  | { ok: true; calls: number }
  | { ok: false; code: number; message: string };

export type CallRules = {
  maxBatch: number;
  blockedMethodPrefixes: string[];
  /** Most blocks an eth_getLogs / eth_newFilter filter may span (fromBlock to toBlock, inclusive). */
  maxLogsBlockRange: number;
};

/** Methods taking a log filter whose block range the upstream caps. */
const FILTER_METHODS = new Set(["eth_getLogs", "eth_newFilter"]);

/** Block tags that move with the chain; a missing bound means "latest". */
const MOVING_TAGS = new Set(["latest", "pending", "safe", "finalized"]);

/** A filter bound: a fixed block number, a tag that moves with the chain, or malformed. */
const boundOf = (value: unknown): bigint | "moving" | "malformed" => {
  if (value === undefined || value === null) return "moving";
  if (typeof value !== "string") return "malformed";
  if (MOVING_TAGS.has(value)) return "moving";
  if (value === "earliest") return 0n;
  return /^0x[0-9a-fA-F]{1,64}$/.test(value) ? BigInt(value) : "malformed";
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Whether a log filter spans more than `max` blocks, as far as that's known
 * without asking the chain. Such a request would only come back as the
 * upstream's 400 (Alchemy Free allows 10 blocks), after being counted or
 * charged. Unknown means no: a `blockHash` (one block), a malformed filter
 * (the upstream answers it), or a fixed block up to a moving tag, whose span
 * depends on the chain's current block.
 */
const spansTooManyBlocks = (call: object, max: number): boolean => {
  const params: unknown = "params" in call ? call.params : undefined;
  if (!Array.isArray(params)) return false;
  const list: unknown[] = params;
  const filter = list[0];
  if (!isRecord(filter) || filter.blockHash !== undefined) return false;
  const from = boundOf(filter.fromBlock);
  const to = boundOf(filter.toBlock);
  // toBlock below fromBlock is an empty result, not an error.
  if (typeof from === "bigint" && typeof to === "bigint") return to - from + 1n > BigInt(max);
  // From block 0 up to a moving tag spans the whole chain, and every chain
  // here is millions of blocks long.
  return from === 0n && to === "moving";
};

const isCall = (value: unknown): value is { method: string } =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { method?: unknown }).method === "string";

export const countCalls = (
  body: string,
  { maxBatch, blockedMethodPrefixes, maxLogsBlockRange }: CallRules
): CallCount => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { ok: false, code: -32700, message: "parse error" };
  }

  const calls = Array.isArray(parsed) ? parsed : [parsed];
  if (calls.length === 0) return { ok: false, code: -32600, message: "empty batch" };
  if (calls.length > maxBatch) {
    return { ok: false, code: -32600, message: `batch larger than ${maxBatch} calls` };
  }
  for (const call of calls) {
    if (!isCall(call)) return { ok: false, code: -32600, message: "invalid request" };
    if (blockedMethodPrefixes.some((prefix) => call.method.startsWith(prefix))) {
      return { ok: false, code: -32601, message: `method not available: ${call.method}` };
    }
    if (FILTER_METHODS.has(call.method) && spansTooManyBlocks(call, maxLogsBlockRange)) {
      return {
        ok: false,
        code: -32600,
        message: `${call.method}: at most ${maxLogsBlockRange} blocks per request (fromBlock to toBlock, inclusive); split the range`,
      };
    }
  }
  return { ok: true, calls: calls.length };
};
