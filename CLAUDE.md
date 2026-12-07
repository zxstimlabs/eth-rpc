# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A privacy-preserving [Elysia](https://elysiajs.com) / [Bun](https://bun.sh) JSON-RPC proxy for a crypto frontend. It exposes public, browser-callable `/rpc/{chain}` endpoints for Ethereum, Arbitrum and Base mainnets plus their Sepolia testnets (`sepolia`, `arbitrum-sepolia`, `base-sepolia`) and nothing else — this service is **RPC-only** (token lists, prices and swap aggregation were removed). The keyless endpoints are the free tier (no account; a capped daily allowance per IP). Each chain also has a billed form, `/rpc/{chain}/{api-key}`, that spends prepaid credits (Mullvad-style accounts; see README "Billing"). The cross-cutting design goal: the upstream providers cannot distinguish customers, and the server stores no customer PII, writes no request logs (only a privacy-safe operational log: errors without messages, hourly counts), and keeps only billing state (digests and numbers) at rest. Honor that posture in any change — see "Privacy posture" below.

> Billing status: accounts, keys, scans and the lease engine are built. There is no claim call: the server finds an account's payments in the RpcPay contracts (zxstimlabs/rpc-pay-contracts) itself. Only the mainnet contracts on Ethereum, Base and Arbitrum count, in every environment (testnet ETH is free). The wallet side isn't built yet.

## Guardrails

- Run `bun run lint` before saying you're done (a Stop hook runs it too; an edit hook lints each file you touch).
- Lint errors are instructions: fix the root cause. Never add `oxlint-disable`/`eslint-disable` comments or loosen `.oxlintrc.json`/`tsconfig.json` without asking.
- When the user corrects the same mistake twice, ask them to run `/correct` (pstack; only the user can start it) to turn it into a check: architecture > types > lint rule in `tools/lint/agent-rules.js` whose message names the fix > test > docs.

### Rule table

Each rule and what enforces it. When the user corrects a mistake, fix it and add the rule here; a rule that's here but enforced only by "docs" and gets broken again is a repeat — enforce it at the highest level that works, in the same change. Drop a rule once its mistake can't happen.

| Rule | Enforced by |
|---|---|
| Build rate limiters only with `clientRateLimit()`; per-client keys come from `clientKey()` (a bare `rateLimit()` shared one bucket, twice) | architecture (`src/lib/rate-limit.ts`, `src/lib/client-id.ts`) + `agent/no-bare-rate-limit` |
| No `console.*`; log only through `src/lib/log.ts` (no IPs, keys, ids, URLs, messages) | `agent/no-console` + `log.test.ts` + smoke test (every app log line checked) |
| The ops CLI (`cli/`) reads the server only over `GET /stats`, never imports server code, keeps nothing on disk | lint (`cli/**` override in `.oxlintrc.json`) + `cli/test` + docs (no local history) |
| Ops view: counts and sums only, completed buckets only (RPC load per minute, the rest per hour), its own `127.0.0.1` port, never the public app | architecture (`src/lib/stats.ts`, separate listener in `src/index.ts`, compose binds 127.0.0.1) + `stats.test.ts`, `ops.test.ts` + smoke test (public port 404s `/stats`, binding, no IP/key/id/memo/URL in it) |
| Await rejection assertions: `await expectRejection(p, ErrorClass)`, never `expect(p).rejects` | types (`expectRejection` returns a promise → `no-floating-promises`) + `agent/no-expect-rejects` |
| Decode untyped data (Redis replies, JSON) instead of casting | `typescript/no-unsafe-*`, `no-unsafe-type-assertion`; decoders in `src/lib/redis-reply.ts`, `src/test/fakes.ts` |
| Layers: config → nothing, db → no lib/modules, lib → no modules, modules don't import each other; services framework-free | `no-restricted-imports` overrides in `.oxlintrc.json` |
| Services are plain functions | `typescript/no-extraneous-class` |
| `payments` never gets an account column; no timestamps/usage columns | `billing-accounts.test.ts` (row keys) + smoke test (column check) |
| Keccak/memo vectors match the smoke test, rpc-pay-contracts and ethnym-cli (the client's signature → account derivation, README "Deriving the account") | `keccak-calls.test.ts` + contract repo `test_memoVectors` + ethnym-cli `test/rpc-account.test.ts` |
| Unreadable chain / Redis / Postgres → 503, never a false 402 or short balance | route and store tests + smoke test (Redis outage) |
| Only mainnet RpcPay payments (Ethereum, Base, Arbitrum) buy credits, in every environment; never a testnet | types (`PayChain` keys in `src/config/billing.ts`, no testnet set, no env switch) + each upstream's `eth_chainId` checked before a read (`chain.ts`; RpcPay's address can exist on testnets too) + `payments-chain.test.ts` |
| Never smoke-test production | architecture (`smoke-test.sh` refuses stacks not ending in `-dev`) |
| Lint clean before finishing | Stop hook + CI `lint` job |
| No disable comments, no loosening `.oxlintrc.json`/`tsconfig.json` without asking | docs (judgment: needs a human) |
| A new env var goes into `.env.example`, both test envs and the workflow's `.env` writer | docs (hand-synced; not yet a repeated mistake) |
| Actions pinned to commit SHAs; secrets over stdin, never argv or logs | docs |

## Commands

```bash
bun install                              # install deps
bun run dev                              # watch-reload dev server on :8000
bun run test                             # full test suite
bun run lint                             # oxlint --type-aware --type-check (~0.5 s); lint:fix applies safe fixes
bun run test:lint-rules                  # RuleTester suites for tools/lint/agent-rules.js (Node 22+: RuleTester refuses Bun)
bun run build                            # compile to a standalone binary (./build/zxstim-rpc)
bun run db:generate                      # schema change → new SQL migration in ./drizzle (commit it)
cd cli && bun install && bun test        # the ops CLI (zxrpc): own package, no Redis/Postgres; run its tests locally
cd cli && bun run build                  # → cli/dist/zxrpc
```

- **Single test file:** `bun --env-file=.env.local test src/test/rpc.test.ts`
- **By test name:** `bun --env-file=.env.local test -t "strips headers"`
- `bun run test` passes `--env-file=.env.local` explicitly because **`bun test` deliberately ignores `.env.local`**. The dev server auto-loads it, but `bun test` does not — always pass `--env-file=.env.local` when running tests directly.
- Tests need a disposable **Redis** (`REDIS_URL`) and **Postgres** (`DATABASE_URL`) — they reset counters, briefly pause Redis writes and write accounts/payments, so never point them at ones that serve traffic. Run them in Docker with their own: `docker compose -f deploy/compose.test.yaml run --rm --build test` (then `... down -v`). The user prefers tests run **on the server box**, not this Mac: copy the tree with `git ls-files -co --exclude-standard | grep -v '^\.env' | COPYFILE_DISABLE=1 tar --no-mac-metadata --no-xattrs -czf - -T - | tailscale ssh root@zxstim-rpc '…tar -xzf - -C /root/rpc-test…'` (without `COPYFILE_DISABLE`/`--no-mac-metadata`, macOS adds `._*` files that bun tries to run as tests).
- Tests never hit a real upstream (`rpc.test.ts` mocks `globalThis.fetch`), but the RPC module still needs all six `*_RPC_URL` vars set to load. Any values work, but keep them distinct so the per-chain routing test can catch a route wired to the wrong upstream.

### Environment

Copy `.env.example` → `.env.local` and fill in all keys. Env vars are read **once at module load and throw if any are missing** (fail-fast at boot, not at first request); the server also refuses to start without Redis, Postgres, or if migrations fail. This is intentional. Required: `REDIS_URL`, `DATABASE_URL`, `ETHEREUM_RPC_URL`, `ARBITRUM_RPC_URL`, `BASE_RPC_URL`, `SEPOLIA_RPC_URL`, `ARBITRUM_SEPOLIA_RPC_URL`, `BASE_SEPOLIA_RPC_URL`.

## Architecture

### Feature-module pattern (controller + service)

Every feature lives in `src/modules/<feature>/` (currently `rpc`, `account` and `ops`):
- **`index.ts` (controller)** — an Elysia instance owning a route prefix. Mounts `cors` + `rateLimit`, validates input, and delegates to the service. Route handlers are thin.
- **`service.ts` (service)** — plain exported functions with **no Elysia dependency** (enforced by `no-restricted-imports`), so business logic is unit-testable without an HTTP server. Controllers import it as a namespace: `import * as RpcService from "./service"`.

`src/index.ts` mounts each module with `.use(...)`. **Adding a feature = new folder under `modules/` + one `.use()` call.**

### Controller conventions

Copy `src/modules/rpc/index.ts` when adding a module:
- `cors({ origin: true, credentials: false })` registered **before** the rate limit (so CORS preflights short-circuit and don't consume rate-limit budget).
- The rate limit is `clientRateLimit({ max, durationMs, store })` from `src/lib/rate-limit.ts`, the only way to build one (`agent/no-bare-rate-limit` rejects importing `elysia-rate-limit` anywhere else). It fixes what must never vary: `scoping: "scoped"`, `countFailedRequest: true`, the Redis store, and the key `clientKey(request)` from `src/lib/client-id.ts`, a salted hash of the IP read through the registered listening server. A bare `rateLimit()` put every client in one bucket, twice. Other per-client limits (the free allowance, scan rationing) use `clientKey` too.
- **`hashClientIp`** (`src/lib/client-id.ts`) = `sha256(per-process-random-salt || ipBucket(ip))`, where an IPv6 address counts as its /64 (and `::ffff:a.b.c.d` as the IPv4 address) so one subscriber can't rotate through 2^64 buckets. The salt lives only in memory and dies with the process, so the rate-limit store (Redis) holds opaque digests, not IPs.
- **Rate-limit counts live in Redis** via `RedisRateLimitContext` (`src/lib/redis-rate-limit.ts`, implements the plugin's `context` interface; one atomic Lua `EVAL` per request; fixed window). It **fails closed**: Redis down/slow/erroring → `RateLimiterUnavailableError` → the controller's `.onError` returns **503** + `Retry-After` (via `set`, so CORS headers survive). The shared client (`src/lib/redis.ts`) has `enableOfflineQueue: false` so an outage fails fast instead of hanging requests. `src/index.ts` awaits `connectRedis()` before `.listen()`; `GET /health` is 200 only while Redis answers PING. Shared in `lib/` so any future module reuses it rather than duplicating it.

### Directory roles

- `src/config/<feature>.ts` — server-side defaults (rate-limit budgets, timeouts). **Applied server-side and never accepted from the client.**
- `src/lib/` — cross-module helpers (`client-id.ts`, `redis.ts`, `redis-rate-limit.ts`, `calls.ts`, `free-quota.ts`, `keccak.ts`, `ident.ts`, `log.ts`, `stats.ts`, `upstreams.ts`, `billing/`).
- `src/db/` — Drizzle schema + Bun SQL client (`drizzle-orm/bun-sql`, no extra Postgres package). Migrations in `drizzle/` are generated (`bun run db:generate`), committed, copied into the image and applied at startup by `migrateDb()`. Migrations only move forward and a rollback runs the previous image against the new schema, so keep schema changes backward-compatible.
- `Dockerfile` (deps → test → build → distroless `runtime` with `drizzle/`), `deploy/compose.yaml` (app + Redis 8.12 + Postgres 19, app on `127.0.0.1:${HOST_PORT:-8001}`), `deploy/compose.test.yaml` (tests + throwaway Redis and Postgres).
- `cli/` — `zxrpc`, the operator's ops CLI ([cli/README.md](cli/README.md)): incur commands (`status`, `load`, `check`, `watch`) and an Ink 8 dashboard over `GET /stats`. A separate package (own `package.json`, `bun.lock`, `tsconfig.json`, `bunfig.toml` with `[test] root = "test"`), not a workspace, so the server's install, image and tests don't see it (`.dockerignore` drops it; the root `bun test` only looks in `src`). The root `bun run lint` does lint it, type-aware against `cli/node_modules`, so `bun install` in `cli/` first (CI's lint job does). JSX uses the automatic runtime; the React lint plugin (hooks, keys, purity) is on, so the dashboard reads a poller through `useSyncExternalStore` instead of setting state in effects. `/stats` is its whole contract: decode it in `cli/src/snapshot.ts` (zod) and bump the server's `schema` when a field changes meaning.

### Billing (`src/lib/billing/`, `src/modules/account/`)

- **Accounts are Mullvad-style**: an account id is `keccak256("zxstim-rpc/account/v1" ‖ secret)`; API keys are stored as `keccak256(key)`; the account's view key `keccak256("zxstim-rpc/view/v1" ‖ secret)` gives one memo sequence per chain, `keccak256("zxstim-rpc/pay/v2" ‖ view_key ‖ uint256(chainId) ‖ uint256(n))`. The view key is stored only **sealed with each API key** (`view_key XOR keccak256("zxstim-rpc/seal/v1" ‖ api_key)`), so stored data alone can't derive a memo; never store it, or the raw key, in readable form. All in `src/lib/keccak.ts` (Ethereum Keccak, not NIST SHA3). Hashing and XOR only — the user wants anything cryptographic to be quantum-resistant, so don't introduce public-key encryption or signatures here. Clients derive the account secret from a wallet signature of a fixed, domain-free message (README "Deriving the account"; several apps share accounts); the server never sees it. Test vectors are shared with `deploy/smoke-test.sh`, zxstimlabs/rpc-pay-contracts and ethnym-cli; don't change them on one side only.
- **Leases** (`leases.ts`, the hot path): every credit is in exactly one place — Postgres `accounts.balance` or a Redis lease. A billed request is one Redis script; refills move ≤1,000 credits under a per-account lock (Postgres `balance -= take, leased += take`, then Redis). Redis restarts are handled by the `epoch` key: a dead epoch's `leased` is refunded in full on the next refill. Don't turn this into a cache in front of Postgres, and never add a per-request Postgres write.
- **No claim call — scans** (`scanner.ts`, `credits.ts`, `chain.ts`): the wallet only pays on-chain (the user wants no wallet API call for payments). A request carrying an API key (out of credits → before the 402; running low → background; `GET /v1/account`) unseals the view key in memory, reads the account's memos with `paymentsBatch` (20 per `eth_call` per chain, until a batch has nothing paid), credits payments older than `confirmSec`, and forgets the key. No `eth_getLogs` (Alchemy's free tier caps it at 10 blocks), no indexer. Scans are rationed in Redis (`billingConfig.scan`: per-account gap, per-IP and daily budgets) because accounts are free to create. Only RpcPay on Ethereum, Base and Arbitrum mainnet counts, **in every environment**: testnet ETH is free, so never add a testnet contract or an env switch for one. RpcPay is at the same address on all three (CREATE3) and a testnet deploy can land there too, so every read first checks the upstream's `eth_chainId` (a mismatch is a failed chain, 503). Stablecoins count at $1, ETH at Chainlink's mainnet ETH/USD **as of `paidAt`** (round search), so waiting for a price rise buys nothing. One transaction inserts the credited `(chain_id, memo)` rows (the primary key makes it happen once) and credits the account. `payments` deliberately has **no account column** — keep it that way. An unreadable chain means 503 (retry), never a false 402 or a short balance.
- Billed route: 1 credit per JSON-RPC call (batches count each), refund on upstream 5xx/429/unreachable, 402 out of credits (a key with no credits gets 402, never a fallback to the free allowance). Its rate limit is per IP (not per key), so random keys can't mint fresh buckets.

### The `rpc` module

`.all("/:chain", ...)` (keyless) and `.all("/:chain/:key", ...)` (billed, separate `rpcKeyed` instance with its own limiter) proxy JSON-RPC byte-for-byte; both look the chain up in the `UPSTREAMS` map. Both accept only a JSON-RPC POST and check it first with `countCalls` (`src/lib/calls.ts`, rules in `rpcConfig.calls`: batches ≤100, `debug_*`/`trace_*` blocked, `eth_getLogs`/`eth_newFilter` ranges ≤10 blocks inclusive, matching Alchemy Free, whose 400 would otherwise still be counted or charged; a range from a fixed block to a moving tag like `latest` depends on the chain's head, so the upstream judges those); nothing invalid is counted or forwarded.

**The free tier is the keyless route — free means no account.** Never give accounts free credits: anyone can make unlimited accounts, so the IP is the only scarce thing an anonymous client has. `FreeQuota` (`src/lib/free-quota.ts`, budgets in `rpcConfig.free`) counts calls, not requests: per IP per minute (200), per IP per UTC day (10,000), and a daily total across all keyless clients (20,000) sized for the upstream's free plan (Alchemy Free, 30M CU/month, shared by every route and environment; the user is staying on it). One atomic Redis script, all-or-nothing, fails closed (503). Every keyless answer after the check (upstream response, 502, the allowance's 429) carries `X-Free-Remaining` (the client's **exact** calls left today — the user wants exact, so nobody can claim the count is fudged) and `X-Free-Limit`; never expose the shared daily total. The per-request `rateLimit` plugin (200/min) still runs before it. `RpcService.proxy` uses a header **allowlist** (new fingerprinting headers are blocked by default) and overwrites `User-Agent` to a fixed value so the upstream can't distinguish customers. It strips `content-encoding` / `content-length` / `transfer-encoding` from the upstream response because Bun's `fetch` has already decompressed the body. To add a chain: add a `[path, requireEnv(...)]` entry to `UPSTREAMS` in `src/lib/upstreams.ts`, the var in `.env.example`, the GitHub environments and test env (see Deployment), and a row in the routing `test.each` in `src/test/rpc.test.ts`. One rate-limit budget (`src/config/rpc.ts`) covers all chains.

## Deployment

- `.github/workflows/ci-cd.yml`: push `develop` → GitHub env **develop** → stack `zxstim-rpc-dev` (127.0.0.1:8002) → `deploy/smoke-test.sh` on the server → **torn down** (containers, Redis, `.env`). develop is throwaway: the user tests there instead of on their laptop; push `main` → env **production** → stack `zxstim-rpc` (127.0.0.1:8001, behind nginx). Each stack's ops view is on its port + 100 (8101 / 8102, `deploy.sh` sets `OPS_HOST_PORT`), 127.0.0.1 only. PRs run tests only. Actions are pinned by commit SHA; keep it that way when bumping.
- Server = Tailscale machine `zxstim-rpc` (Hetzner, Ubuntu 26.04). The runner joins as `tag:ci` via a per-environment Tailscale OIDC credential (GitHub vars `TS_CLIENT_ID`/`TS_AUDIENCE`) and SSHes as `deploy` (the only user tag:ci may use). `deploy/deploy.sh` runs there: swaps `.env.next` → `.env`, pulls, restarts, checks `/health`, rolls back on failure.
- `deploy/smoke-test.sh` stops Redis on purpose, writes test accounts and gives the public test account (secret 0x11…11) credits directly in Postgres (its scans read the real mainnet contracts and find nothing; never pay its memos on-chain, since anyone can spend them), and refuses any stack not ending in `-dev`. Never run it against production.
- The stack's Postgres password is generated on the server by `deploy.sh` into `/opt/<stack>/db.env` (mode 600, never leaves the box, not in GitHub). Never delete production's `db.env`: its data volume was initialised with that password. develop's teardown removes it with the volume. Postgres backups (encrypted, off-box) are still to be set up.
- **Public repo ⇒ public workflow logs.** Never echo secrets, `.env` contents, or container logs in the workflow or `deploy.sh`. Secrets go over SSH stdin, never argv.
- Adding an env var the app needs: add it to both GitHub environments, to the `.env` writer step in the workflow, to `.env.example`, and to the test env (`deploy/compose.test.yaml` and the workflow's test job).
- `TRUST_PROXY=1` (set in `deploy/compose.yaml`) makes the rate limiter key on nginx's `X-Real-IP`. It's only safe because the app port is bound to 127.0.0.1. Never publish the app port publicly with it on.

## Privacy posture (do not regress)

- **No request logging; only the privacy-safe operational log** (`src/lib/log.ts`, which the user asked for to debug without leaking anything). It writes three JSON events to stdout: `started`; `error` for unexpected errors (bugs) — class name, a code-shaped `code`, stack frames (code locations), **never the message** (messages embed query values and upstream URLs with provider keys), once per kind per window; and an hourly `summary` of counts (upstream failures per chain, 503s, 402s, free-tier limits, scan outcomes). Use only `logError(where, error)`, `count(metric, label)` and `logStarted`; metric names and labels are closed vocabularies, and values that look like hex, keys or IPs are dropped. `console.*` is a lint error (`agent/no-console`). Never log IPs (even hashed), keys, account ids, memos, URLs/paths, headers, bodies, or anything per request. Swallowed background errors go through `logError` (operational failures are only counted). The app-wide error hook (`unexpectedError`) also keeps Elysia from echoing error messages in 500 bodies. The smoke test checks every app log line is one of the three events and contains no test IP, key, memo or URL. Postgres runs with `log_min_error_statement=panic` and `client_min_messages=warning`; keep query text and NOTICEs out of logs.
- **The ops view counts, it doesn't record** (`src/lib/stats.ts`, `src/modules/ops`; the user asked for CLI monitoring of health and load, "does that go against the privacy angle?"). `GET /stats` on a second listener (`opsConfig.port` 8100; host `127.0.0.1:8101` prod / `8102` dev; production's is on the tailnet via `tailscale serve --http=8101`, never nginx). In-memory counts only, lost on restart. `stat(metric, label, n)` for counts that only the ops view shows; `count()` (log.ts) feeds both the log summary and the stats. Closed metric/label vocabularies, labels through `safeIdent` (`src/lib/ident.ts`, shared with the log). Responses are counted by route **template** (`trackResponses`), never the path (the billed path holds the key). Time resolution is the privacy budget: RPC load per minute, account/billing/scan/error counts per hour only, and only completed buckets are shown; the shared free total is read at most once a minute and billing sums once an hour. Never add per-client, per-key or per-account breakdowns (not even "top N" or hashed), a live event feed, or a finer resolution for billing events. The shared free total may appear here (operator-only), never in a client response.
- **No client PII persisted.** No cookies, no IPs in plaintext (rate-limit store holds salted hashes only; counters expire with their window — a minute, or the end of the UTC day for the free allowance). Redis runs with persistence off. The only data at rest is billing state in Postgres: account ids, key hashes with sealed view keys, balances, credited payments (chain, memo, amount) — no IPs, no timestamps, no request records, no wallet addresses, nothing linking a payment to an account. Don't add `created_at`/`last_used` columns or usage history.
- **Header allowlist, not denylist** for the RPC proxy; fixed outbound `User-Agent`.
- **Client IP for rate limiting:** `clientIp()` in `src/lib/client-id.ts`. Behind nginx it uses `X-Real-IP` (only with `TRUST_PROXY=1`); otherwise the TCP peer, via the server registered with `setListeningServer()` (sub-apps can't see `app.server`; before this fix every client shared the "" bucket). If a CDN proxy (e.g. Cloudflare orange-cloud) is ever put in front, nginx must restore the real client IP (`real_ip_header`) or everyone collapses into the CDN's IPs.

## Conventions

- TypeScript `strict` is on, plus `noUncheckedIndexedAccess`, `noImplicitOverride` and `noFallthroughCasesInSwitch`; `moduleResolution: "bundler"` (TypeScript 7, which type-aware Oxlint uses, removed `node`). ESM package (`"type": "module"`). No path aliases — use relative imports.
- Layers are enforced by lint: `src/config` imports nothing local, `src/db` nothing from `lib`/`modules`, `src/lib` nothing from `modules`, and modules don't import each other.
- Untyped data (Redis replies, JSON) is decoded, not cast: `src/lib/redis-reply.ts` in app code, `src/test/fakes.ts` in tests (fetch mocks via `mockFetch`, stubs via `spyOn`). For rejections use `await expectRejection(promise, ErrorClass)` from `src/test/expect.ts`.
- `bunfig.toml` sets `minimumReleaseAge` (7 days) on installs, so brand-new package versions won't resolve immediately, and `exact = true`, so `bun add` saves pinned versions (no `^`/`~`).
