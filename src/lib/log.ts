/**
 * Privacy-safe operational log
 * ----------------------------
 * Enough to find and fix bugs, nothing about who uses the service. One JSON
 * object per line on stdout (Docker keeps 2 × 1 MB, then drops the oldest).
 *
 * What gets written:
 *
 *   {"event":"started","port":8000}
 *   {"event":"error","where":"rpc.keyless","error":"TypeError","stack":["at …(src/x.ts:12:3)"]}
 *       An unexpected error — a bug. Only its class name, a code from a
 *       closed format (ECONNREFUSED, SQLSTATE 23505, …) and the stack's code
 *       locations. Never its message: messages embed data (Postgres errors
 *       quote values, fetch errors quote URLs, which hold provider keys).
 *       Logged once per kind per summary window; repeats are only counted.
 *   {"event":"summary","windowSec":3600,"counts":{"upstream.base.429":3,…}}
 *       Expected failures and outcomes (upstream errors, Redis/Postgres
 *       unavailable, free-tier limits, scans), counted and written once per
 *       window, so no line maps to a request.
 *
 * What never gets written, by construction: IPs (even hashed), API keys,
 * account ids, memos, secrets, URLs or paths (they carry keys), headers,
 * bodies, error messages, per-request lines. Field names and metric names
 * are closed lists; string values must be short identifiers, and anything
 * that looks like a hash, key or IP address is dropped even then.
 *
 * Docker stamps each line with the time it was written; hourly summaries
 * and once-per-window errors keep that from saying anything about requests.
 */

import { BillingUnavailableError, InsufficientCreditsError } from "./billing/errors";
import { RateLimiterUnavailableError } from "./redis-rate-limit";

/** Counted outcomes. Labels are closed vocabularies too (see `count`). */
export type Metric =
  | "rpc.upstream" //            label: "<chain>.<5xx|429|unreachable>"
  | "rpc.free.limited" //        label: minute | day | total
  | "rpc.out_of_credits"
  | "unavailable" //             label: redis | billing (a 503 was served)
  | "scan" //                    label: scanned | recent | rationed
  | "scan.chain_failed" //       label: chain id
  | "scan.wrong_chain" //        label: chain id (its upstream is on another chain)
  | "failed" //                  label: where a background task failed (Redis/Postgres down)
  | "error.repeated"; //         label: where (repeats of an already-logged error)

type Fields = Record<string, string | number | string[] | Record<string, number>>;

const IDENT = /^[A-Za-z0-9_.:/-]{1,64}$/;
/**
 * Long hex (keys, hashes, memos, addresses) or anything shaped like an IPv4
 * or IPv6 address ("::", or 3+ hex groups and colons; a stack frame's
 * "file:line:col" has only two colons).
 */
const LOOKS_PRIVATE = /[0-9a-fA-F]{16,}|\d{1,3}(\.\d{1,3}){3}|::|(?:[0-9a-fA-F]{1,4}:){3,}/;

/** A string value that's safe to write, or undefined. */
const safe = (value: unknown): string | undefined =>
  typeof value === "string" && IDENT.test(value) && !LOOKS_PRIVATE.test(value) ? value : undefined;

let sink = (line: string) => {
  process.stdout.write(`${line}\n`);
};

/** Tests capture lines here. Returns a function that restores stdout. */
export const captureLog = (capture: (line: string) => void): (() => void) => {
  const previous = sink;
  sink = capture;
  return () => {
    sink = previous;
  };
};

const write = (event: "started" | "error" | "summary", fields: Fields) => {
  try {
    sink(JSON.stringify({ event, ...fields }));
  } catch {
    // Logging must never break serving.
  }
};

export const logStarted = (port: number) => write("started", { port });

// --- Counters ---------------------------------------------------------------

const counts = new Map<string, number>();
let windowStart = Date.now();

/** Count one outcome. A label that isn't a safe identifier is dropped (counted unlabeled). */
export const count = (metric: Metric, label?: string | number) => {
  const tag = safe(label === undefined ? undefined : String(label));
  const key = tag ? `${metric}.${tag}` : metric;
  counts.set(key, (counts.get(key) ?? 0) + 1);
};

/** Write the window's counts (if any) and start a new window. */
export const flushSummary = (now = Date.now()) => {
  if (counts.size > 0) {
    write("summary", {
      windowSec: Math.round((now - windowStart) / 1000),
      counts: Object.fromEntries([...counts].toSorted(([a], [b]) => a.localeCompare(b))),
    });
  }
  counts.clear();
  seen.clear();
  windowStart = now;
};

// --- Errors -------------------------------------------------------------------

/** Error kinds already written this window. */
const seen = new Set<string>();
const MAX_KINDS_PER_WINDOW = 50;

/** Known operational failures: expected, counted, not bugs. */
const isOperational = (error: unknown) =>
  error instanceof RateLimiterUnavailableError ||
  error instanceof BillingUnavailableError ||
  error instanceof InsufficientCreditsError;

const codeOf = (error: object): string | undefined => {
  for (const key of ["code", "errno"] as const) {
    const value: unknown = key in error ? Reflect.get(error, key) : undefined;
    const text = typeof value === "number" ? String(value) : value;
    if (typeof text === "string" && /^[A-Z0-9_]{2,40}$/.test(text)) return text;
  }
  return undefined;
};

/** Code locations only: frames are "at fn (file:line:col)"; the message line is dropped. */
const framesOf = (error: Error): string[] =>
  (error.stack ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("at ") && !LOOKS_PRIVATE.test(line))
    .map((line) => line.slice(0, 200))
    .slice(0, 8);

/**
 * Record an unexpected error (a bug) at `where`, a fixed place name like
 * "rpc.keyless". Operational failures (Redis/Postgres down, out of credits)
 * are only counted under `failed.<where>`.
 */
export const logError = (where: string, error: unknown) => {
  const place = safe(where) ?? "unknown";
  if (isOperational(error)) {
    count("failed", place);
    return;
  }
  const err = error instanceof Error ? error : new Error("non-error thrown");
  const name = safe(err.name) ?? "Error";
  const code = codeOf(err);
  const cause = err.cause instanceof Error ? err.cause : undefined;
  const stack = framesOf(err);
  const kind = [place, name, code, stack[0]].join("|");
  if (seen.has(kind) || seen.size >= MAX_KINDS_PER_WINDOW) {
    count("error.repeated", place);
    return;
  }
  seen.add(kind);
  const fields: Fields = { where: place, error: name, stack };
  if (code) fields.code = code;
  if (cause) {
    fields.cause = safe(cause.name) ?? "Error";
    const causeCode = codeOf(cause);
    if (causeCode) fields.causeCode = causeCode;
  }
  write("error", fields);
};

/**
 * For the app-wide error hook: an unexpected error (Elysia code UNKNOWN or
 * INTERNAL_SERVER_ERROR, and not an operational failure the modules answer
 * themselves) is logged and answered with a bare 500. Elysia's default 500
 * would echo the error's message to the client, and messages can carry
 * upstream URLs (provider keys) or query values. Anything else: undefined,
 * so the normal handling (404, 422, the modules' 402/503) applies.
 */
export const unexpectedError = (
  code: string | number,
  error: unknown,
  route: string | undefined
): Response | undefined => {
  if ((code !== "UNKNOWN" && code !== "INTERNAL_SERVER_ERROR") || isOperational(error)) {
    return undefined;
  }
  logError(route || "http", error);
  return new Response(JSON.stringify({ error: "internal error" }), {
    status: 500,
    headers: { "content-type": "application/json" },
  });
};
