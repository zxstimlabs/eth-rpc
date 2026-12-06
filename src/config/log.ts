/**
 * The operational log (src/lib/log.ts). Applied server-side only.
 */
export const logConfig = {
  /**
   * Counted outcomes are written once per window, and each kind of error at
   * most once per window. Hourly keeps any line from mapping to a request.
   */
  summaryEveryMs: 60 * 60_000,
};
