/**
 * The operator's ops view (src/modules/ops, src/lib/stats.ts). Applied
 * server-side only.
 */
export const opsConfig = {
  /**
   * The ops listener's port inside the container. Compose publishes it on
   * the host's 127.0.0.1 only (8101 production, 8102 develop); `tailscale
   * serve` puts production's on the tailnet. Never behind nginx.
   */
  port: 8100,

  stats: {
    /** Completed minutes kept and shown (RPC load). */
    minutes: 60,
    /** Completed hours kept and shown (everything). */
    hours: 24,
    /** Upstream response-time histogram: upper bounds in ms, then "inf". */
    latencyBoundsMs: [50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000],
  },
};
