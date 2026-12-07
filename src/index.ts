import { Elysia } from "elysia";
import { openapi } from "@elysia/openapi";
import { freeQuota, rpc, rpcKeyed } from "./modules/rpc";
import { account } from "./modules/account";
import { ops } from "./modules/ops";
import { connectRedis, redisHealthy } from "./lib/redis";
import { dbHealthy, migrateDb } from "./db";
import { leaseStore } from "./lib/billing";
import { setListeningServer } from "./lib/client-id";
import { billingConfig } from "./config/billing";
import { logConfig } from "./config/log";
import { opsConfig } from "./config/ops";
import { flushSummary, logError, logStarted, unexpectedError } from "./lib/log";
import { trackResponses } from "./lib/stats";

// Bugs that escape everything else: logged without their message (see
// lib/log.ts), then the process exits and Docker restarts it.
process.on("unhandledRejection", (error) => logError("process", error));
process.on("uncaughtException", (error) => {
  logError("process", error);
  flushSummary();
  process.exit(1);
});

// The rate limiter and billing fail closed without Redis, and billing keeps
// its balances in Postgres, so refuse to start until both are reachable and
// the schema is current (the container supervisor restarts us). Same
// fail-fast idea as the required env vars.
await connectRedis();
await migrateDb();

const app = new Elysia()
  // Unexpected errors anywhere: logged privately, answered with a bare 500
  // (never the error's message). Known failures fall through to the modules.
  .onError({ as: "global" }, ({ code, error, route }) => unexpectedError(code, error, route))
  // Ops stats: every response counted by route template and status, in
  // memory (lib/stats.ts). Before the modules, so it sees all their routes.
  .use(trackResponses)
  .use(openapi())
  .get("/", () => "Hello, World!")
  // For deploy checks and monitoring: 200 only if Redis and Postgres both
  // answer. Not rate-limited, no client data.
  .get("/health", async ({ set }) => {
    const [redisOk, dbOk] = await Promise.all([redisHealthy(), dbHealthy()]);
    if (redisOk && dbOk) return "ok";
    set.status = 503;
    return redisOk ? "database unavailable" : "redis unavailable";
  })
  .use(rpc)
  .use(rpcKeyed)
  .use(account)
  .listen(8000);

// Sub-apps (the rate limiters) can't see the server themselves.
setListeningServer(app.server);

// The operator's view (modules/ops), on its own port so the public app (and
// nginx) never serves it. Loopback unless OPS_HOST says otherwise: the
// container sets 0.0.0.0 so Docker can forward the port, which compose
// publishes on the host's 127.0.0.1 only.
new Elysia()
  .onError({ as: "global" }, ({ code, error, route }) => unexpectedError(code, error, route))
  .use(ops({ freeCallsToday: (now) => freeQuota.totalOn(now) }))
  .listen({ port: opsConfig.port, hostname: process.env.OPS_HOST ?? "127.0.0.1" });

// Hand leases that went idle back to Postgres. Failures are retried on the
// next tick (and only counted while Redis/Postgres are down).
setInterval(() => {
  leaseStore.returnIdle().catch((error) => logError("lease.return", error));
}, billingConfig.lease.returnEveryMs);

// Counted outcomes, once per window (lib/log.ts); the last window on shutdown.
setInterval(() => flushSummary(), logConfig.summaryEveryMs);
process.on("SIGTERM", () => {
  flushSummary();
  process.exit(0);
});

logStarted(app.server?.port ?? 8000);
