/**
 * Ops Module (controller): the operator's view, never public
 * ----------------------------------------------------------
 *   GET /stats   health, load and billing totals (README "Monitoring")
 *
 * Mounted on its own listener (src/index.ts, `opsConfig.port`), not on the
 * public app, so nginx can't reach it. Compose publishes that port on the
 * host's 127.0.0.1 only; on production `tailscale serve` puts it on the
 * tailnet, where only the operator's devices can reach it. So no rate limit,
 * CORS or client handling: there are no clients here.
 *
 * Built by a function because it reads the free allowance through the rpc
 * module, which src/index.ts passes in (modules don't import each other).
 */

import { Elysia } from "elysia";
import * as OpsService from "./service";
import type { OpsDeps } from "./service";

export const ops = (deps: OpsDeps) => {
  const snapshot = OpsService.snapshotter(deps);
  return new Elysia().get("/stats", async ({ set }) => {
    set.headers["cache-control"] = "no-store";
    return snapshot();
  });
};
