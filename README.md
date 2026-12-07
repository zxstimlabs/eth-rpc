# zxstim-rpc

An [Elysia](https://elysiajs.com) / [Bun](https://bun.sh) backend that exposes privacy-preserving, browser-callable JSON-RPC proxies for a crypto frontend:

| Chain            | Path                    | Env var                    |
| ---------------- | ----------------------- | -------------------------- |
| Ethereum         | `/rpc/ethereum`         | `ETHEREUM_RPC_URL`         |
| Arbitrum One     | `/rpc/arbitrum`         | `ARBITRUM_RPC_URL`         |
| Base             | `/rpc/base`             | `BASE_RPC_URL`             |
| Sepolia          | `/rpc/sepolia`          | `SEPOLIA_RPC_URL`          |
| Arbitrum Sepolia | `/rpc/arbitrum-sepolia` | `ARBITRUM_SEPOLIA_RPC_URL` |
| Base Sepolia     | `/rpc/base-sepolia`     | `BASE_SEPOLIA_RPC_URL`     |

Every endpoint is designed to be called directly from a browser: open CORS, per-client rate limiting, zero request logging, and no client data at rest. The keyless paths are the **free tier**: no account, a daily allowance per client (see [Free allowance](#free-allowance)). Each path also has a **billed** form, `/rpc/{chain}/{api-key}`, that spends prepaid credits (see [Billing](#billing-prepaid-credits)).

## Getting Started

```bash
bun install
cp .env.example .env.local   # then fill in REDIS_URL, DATABASE_URL and all six *_RPC_URL values
bun run dev
```

Open http://localhost:8000/ with your browser to see the result.

Every variable in `.env.example` is required — the server reads them once at load and refuses to start if any is missing, if Redis or Postgres is unreachable, or if its migrations fail.

## Scripts

| Command               | What it does                                                        |
| --------------------- | ------------------------------------------------------------------- |
| `bun run dev`         | Start the dev server on `:8000` with file-watch reload.             |
| `bun run test`        | Run the Bun test suite (`src/test/**/*.test.ts`).                   |
| `bun run lint`        | Oxlint, type-aware, with TypeScript errors (`--type-check`). ~0.5 s. |
| `bun run lint:fix`    | Apply Oxlint's safe fixes.                                          |
| `bun run test:lint-rules` | Test our own lint rules (Node 22+; RuleTester refuses Bun).     |
| `bun run build`       | Compile a standalone binary to `./build/zxstim-rpc`.                |
| `bun run db:generate` | Generate a SQL migration in `./drizzle` from `src/db/schema.ts`.    |

`bun run test` loads `.env.local` explicitly via `--env-file`, because `bun test` deliberately ignores `.env.local` by default.

## Project Structure

```
src/
├── index.ts              # Root app — connects Redis, migrates Postgres, mounts modules, /health, :8000
├── config/
│   ├── rpc.ts            # Rate limits, the free allowance, batch cap, blocked methods. Never client-supplied.
│   ├── billing.ts        # Pricing, RpcPay contracts, scans, lease sizes, key limits
│   ├── log.ts            # Log summary window
│   └── ops.ts            # Ops listener port, stats windows, latency buckets
├── db/
│   ├── schema.ts         # Drizzle schema: accounts, api_keys (+ sealed view keys), payments (credited)
│   └── index.ts          # Bun SQL client + Drizzle, migrateDb(), dbHealthy()
├── lib/
│   ├── client-id.ts      # Salted SHA-256 hash of the client's IP bucket (IPv6: /64), the rate-limit key
│   ├── calls.ts          # Count and check the JSON-RPC calls in a body (both routes)
│   ├── free-quota.ts     # The free allowance: calls per client per minute/day, daily total
│   ├── ident.ts          # The one check for what the log and the stats may write: short, non-private identifiers
│   ├── keccak.ts         # Ethereum keccak256: account ids, key hashes, view keys, memos, sealing
│   ├── log.ts            # Privacy-safe operational log: errors without messages, hourly counts
│   ├── stats.ts          # Ops stats: in-memory counts per minute (RPC load) and hour, completed buckets only
│   ├── redis.ts          # Shared Redis client
│   ├── redis-rate-limit.ts
│   ├── upstreams.ts      # Chain path → upstream URL
│   └── billing/          # Leases (hot path), accounts/keys, scans + crediting, RpcPay/Chainlink reads
├── modules/
│   ├── rpc/              # JSON-RPC proxy: keyless and billed routes (controller + service)
│   ├── account/          # /v1 key registration, balance (controller + service)
│   └── ops/              # GET /stats on its own port (:8100), never public (controller + service)
└── test/                 # bun:test suites; expect.ts (expectRejection) and fakes.ts (typed mocks/decoders)
drizzle/                  # Generated SQL migrations (committed), applied at startup
cli/                      # zxrpc, the ops CLI (incur + Ink): its own package, reads only GET /stats
tools/lint/               # agent-rules.js: our own Oxlint rules (agent/*), with RuleTester tests
.oxlintrc.json            # Oxlint config: type-aware, correctness + suspicious as errors, layer boundaries
.claude/                  # Claude Code hooks: lint each edited file, full lint before stopping
```

### Architecture

The app follows Elysia's recommended **feature-based module** pattern ([MVC guide](https://elysiajs.com/patterns/mvc.html)): each feature lives under `src/modules/<feature>/` with a controller (`index.ts`) and a service (`service.ts`).

- **Controller (`index.ts`)** — an Elysia instance that owns the prefix, mounts plugins (`@elysiajs/cors`, `elysia-rate-limit`), and registers routes. Route handlers are thin wrappers that delegate to the service.
- **Service (`service.ts`)** — plain exported functions with no Elysia dependency, which makes them trivial to unit-test without spinning up an HTTP server.
- **Root app (`src/index.ts`)** — imports each module and mounts it via `.use(module)`. Adding a new feature = add a new folder under `modules/` and one `.use()` call.
- **Per-feature config (`src/config/`)** — server-side defaults (rate-limit budgets, timeouts) kept out of the controllers. These are applied server-side and never accepted from the client.

**Privacy primitives live in `src/lib/`.** `client-id.ts` exports `hashClientIp(ip)`: a SHA-256 over a process-lifetime random salt plus the IP. The rate limiter calls it, so Redis stores only opaque hex digests. The salt never leaves the process. `keccak.ts` derives the only identifiers billing stores (see below).

## Endpoints

### `POST /rpc/{chain}` — JSON-RPC proxy

Drop-in replacement for the chain's upstream RPC URL in a browser frontend. Forwards the request body byte-for-byte to the upstream and streams the response back. `{chain}` is one of `ethereum`, `arbitrum`, `base`, `sepolia`, `arbitrum-sepolia`, `base-sepolia`.

**Usage:**
```
http://localhost:8000/rpc/ethereum
http://localhost:8000/rpc/base-sepolia
```
Point viem / ethers / web3.js at that URL instead of your Alchemy/Infura/etc. URL.

**What the upstream provider sees:**
- This server's IP (not the end-user's).
- A fixed `User-Agent: zxstim-rpc/1.0` — every request looks identical, so customers cannot be distinguished by browser fingerprint.
- `content-type: application/json` and `accept` from the client; everything else (`user-agent`, `accept-language`, `sec-ch-ua-*`, `sec-fetch-*`, `referer`, `origin`, `cookie`, `x-forwarded-*`, `dnt`, etc.) is stripped by `RpcService.proxy`.

**CORS:** `Access-Control-Allow-Origin: *`, credentials off. `OPTIONS` preflights are short-circuited by `@elysiajs/cors` and never proxied upstream.

#### Free allowance

The keyless route is the free tier. Free means **no account**: accounts never get free credits, because anyone can make unlimited accounts, so the only scarce thing a client has is its IP. Counted in JSON-RPC calls (a batch of N counts N), per client IP (IPv6: per /64), in `rpcConfig.free`:

| Budget | Calls |
|---|---|
| per client, per minute | 200 (a wallet's page-load burst) |
| per client, per UTC day | 10,000 ($1 of credits) |
| every keyless client together, per UTC day | 20,000 |

The daily total exists because every route and environment shares the upstream's free plan (Alchemy Free: 30M compute units a month, about 40,000 calls a day); it keeps free traffic to about half, so it can't spend the month's quota early. Paid traffic isn't counted against it.

| Response | When |
|---|---|
| upstream's response + `X-Free-Remaining` | counted against the allowance |
| `400` | not JSON-RPC, a batch over 100 calls, a blocked method (`debug_*`, `trace_*`), or an `eth_getLogs`/`eth_newFilter` range over 10 blocks — nothing counted or forwarded |
| `405` | not a POST |
| `429` + `Retry-After` + `X-Free-Remaining` | the minute, the day's allowance or the day's total is used up (JSON-RPC error `-32005`); a request that doesn't fit is refused whole |
| `502` + `X-Free-Remaining` | upstream unreachable (the calls were still counted) |
| `503` + `Retry-After` | Redis unavailable — fails closed, nothing proxied |

Log ranges follow the upstream's free plan: an `eth_getLogs` or `eth_newFilter` filter spans at most 10 blocks, inclusive (`fromBlock` N to `toBlock` N + 9; `blockHash` is one block). Wider fixed ranges are refused here, so they cost nothing; a range from a block number up to a moving tag like `latest` depends on the chain's current block, so the upstream judges it (and its 400 is counted or charged like any answer). Both routes apply the same rule.

**What's left, on every answer:** once the allowance has been checked (the upstream's response of any status, a 502, a 429 from the allowance), the response carries `X-Free-Remaining`, the exact calls this client (IP, or IPv6 /64) has left today after this request, and `X-Free-Limit`, the daily allowance (10,000). Both are CORS-exposed, so a wallet can show "8,766 of 10,000 free calls left today" without an extra request. A count kept in the wallet can't be right, since everyone on the same IP shares the bucket. The shared daily total is never reported. Responses refused before the allowance is checked (400, 404, 405, the per-request limit's 429, 503) don't carry them.

On top of that, the per-request rate limit (200 requests/min per client) still applies.

**Adding a chain:** add a `[path, requireEnv("…_RPC_URL")]` entry to `UPSTREAMS` in `src/lib/upstreams.ts` (both the keyless and billed routes use it), the var in `.env.example`, and a row in the routing test in `src/test/rpc.test.ts`.

### `POST /rpc/{chain}/{api-key}` — billed JSON-RPC proxy

Same proxy, same privacy, but each JSON-RPC call costs 1 credit (a batch of N costs N). The key is in the path because a wallet's "custom RPC" setting only takes a URL; nginx keeps no access log, so it isn't written anywhere.

| Response | When |
|---|---|
| upstream's response + `X-Credits-Remaining` | charged; JSON-RPC errors such as `execution reverted` count (the upstream did the work) |
| upstream 5xx / 429, or 502 | upstream failed → **refunded** |
| `400` | not JSON-RPC, a batch over 100 calls, a blocked method (`debug_*`, `trace_*`), or an `eth_getLogs`/`eth_newFilter` range over 10 blocks — not charged |
| `401` / `402` | unknown or revoked key / out of credits, after looking on-chain for new payments (JSON-RPC error body) |
| `503` + `Retry-After` | Redis or Postgres unavailable, or out of credits while a chain couldn't be read — fails closed, nothing proxied |

Rate limit: 1,200 requests/min per client IP (`rpcConfig.keyedRateLimit`), per IP rather than per key so minting random keys can't buy fresh buckets.

### `/v1` — accounts, keys, balance

| Endpoint | Auth | |
|---|---|---|
| `POST /v1/account/keys` `{key}` | `Authorization: Account <account-secret>` | register an API key; creates the account on first use. Stored: the key's hash and the account's view key sealed with the key |
| `DELETE /v1/account/keys/{keyHash}` | `Account …` | revoke a key (revoked keys stay revoked) |
| `GET /v1/account` | `Authorization: Bearer <api-key>` | `{credits}`, after looking on-chain for new payments; `503` if a chain couldn't be read (retry) |

There is no claim endpoint: paying on-chain is all the wallet does.

60 requests/min per client IP. All values are 32 bytes of hex (`0x` optional).

## Billing (prepaid credits)

Mullvad-style: no email, no username, no wallet address. **An account is a 32-byte secret** that the wallet derives from a signature (below), so the wallet's key is the backup. The server only ever stores keccak256 digests:

```
account id = keccak256("zxstim-rpc/account/v1" ‖ account_secret)
key hash   = keccak256(api_key)                      (API keys are derived by the wallet too, below)
view key   = keccak256("zxstim-rpc/view/v1" ‖ account_secret)
memo       = keccak256("zxstim-rpc/pay/v2" ‖ view_key ‖ uint256(chainId) ‖ uint256(n))   (goes on-chain; n = 0, 1, … per chain)
sealed     = view_key XOR keccak256("zxstim-rpc/seal/v1" ‖ api_key)                       (stored with each key)
```

Only hashing and XOR, no public-key cryptography, so nothing here is weakened by quantum computers beyond Grover's square root (a 256-bit secret keeps 128 bits of security). Secrets and keys must be 32 random bytes: a key hash is stored, so a guessable key could be brute-forced from a database copy.

**Deriving the account (client side; every app must do the same).** Any wallet can sign it, and the same wallet gets the same account in every app. The message is deliberately bound to no domain and no address, because several apps share the accounts. The server never sees the signature or the address.

1. Sign this message with `personal_sign` (EIP-191). The lines are joined with `\n`, with no trailing newline:
   ```
   zxstim-rpc account

   Signing this opens your prepaid RPC account. Anyone with this signature controls the account and its credits, so sign it only in a wallet or app you trust.

   Version: 1
   ```
2. Canonical signature: `r ‖ s` with low `s` (if `s > n/2`, use `n − s`), and `v` dropped. So `v` = 27/28 or 0/1, and the high-`s` twin, all give the same account. Sign twice and refuse if the two canonical forms differ: some hardware and MPC signers aren't deterministic, and they'd lose the account on the next sign-in.
3. `account_secret = keccak256("zxstim-rpc/secret/v1" ‖ r ‖ s)`
4. `api_key(k) = keccak256("zxstim-rpc/key/v1" ‖ account_secret ‖ uint256(k))` for k = 0, 1, 2, … Register it with `POST /v1/account/keys`. On sign-in, a `409` "revoked" means try k + 1. To replace a key, register k + 1, then `DELETE` the old one.

`‖` is `abi.encodePacked` throughout. Vectors for Anvil's first test key (`0xac09…ff80`, address `0xf39F…2266`), checked in `src/test/keccak-calls.test.ts` and ethnym-cli `test/rpc-account.test.ts`:

```
signature   0xfcea15ef6c504204654de0f03f262d9eb031df9b4912bd3f8f0f94150406ce0d26d2332d3eff5364706f13bfc730ae2caddcab46192a5538163ea418cf736c0a1b
secret      0xab1018a91535019ecf27fe98c9a04af87ab4f8cbcc2bc1975997963545087682
account id  0x7663da2e734c873e169df56d8b53429ca1e2e155501d2eb244f548d1c7b69ed2
api_key(0)  0xf8045c35e936dc5f544b104abc046a7c15c285c705c982781fb6937e426ec206
api_key(1)  0x126703df80815cbc88adc0016be1e6f442d56303b94a7f7b13a9694a2f274f0b
view key    0xf0d4ee8c0142c343d7b75456d25cb1e9a43ee9e8983c6e4a1288e9e59f6521af
memo, Base (8453), n = 0   0x3a750b0d0e4cb0f3706bb3f7c39a85c37842a234140c26c9fe99226cec16a084
```

What this means for users:
- **The signature is the account.** Anyone who gets a user to sign this exact message (a phishing page, say) can take the account and its credits, though never the wallet's funds. The message says so, and the `Version` line allows a new derivation later.
- **ECDSA wallets only.** Smart-contract wallets that sign through ERC-1271 (a Safe, for instance) and non-deterministic signers can't derive a stable account.
- **Quantum.** The account is as safe as the wallet key that signs it. A quantum attacker who could recover that key could also derive the account, but it would already have the wallet's funds.

**Paying.** The wallet calls the ownerless payment contract ([zxstimlabs/rpc-pay-contracts](https://github.com/zxstimlabs/rpc-pay-contracts)), at `0xA429f17A2402ceC6cBBec9253F0a636e2b09Bac2` on Ethereum, Base and Arbitrum, with a fresh `memo_n`: ETH (0.001 / 0.002 / 0.005 / 0.01 / 0.02 / 0.05) or stablecoins ($2 / $5 / $10 / $50 / $100: USDC on all three, USDT on Ethereum, USD₮0 on Arbitrum). Fixed amounts make payments hard to tell apart; one-time memos make them unlinkable. Funds go straight to the treasury (a Safe); the contract holds nothing and has no owner.

**Only mainnet payments count, in every environment.** Testnet ETH is free, so a testnet contract that counted would hand out free credits. RpcPay's testnet deploys exist (for the contract's own tests), and a future one can land at the mainnet address, so the server checks each upstream's `eth_chainId` before it reads a contract: an upstream URL pointing at the wrong network means a failed chain (503), never credits.

**Crediting — no claim call.** The contract stores each payment by memo (`paymentsBatch(memos) → (token, amount, paidAt)[]`; a memo can be paid once). The server finds an account's payments itself, without learning anything it keeps:

- At key registration the server stores the account's view key **sealed with that API key**, and of the key only its hash. A database copy alone can't unseal it, so it can't derive any memo or link any payment to an account.
- Every billed request and balance read carries the API key. When the account is out of credits, running low (below 2,000), or the wallet reads its balance, the server unseals the view key in memory, reads the account's memos on each chain (`paymentsBatch`, 20 at a time until a batch has nothing paid; one `eth_call` for most accounts), credits new payments once they're a few blocks deep, and forgets the view key. A new account's first request picks up its payment in the same request.
- $1 = 10,000 credits: stablecoins at $1, ETH at Chainlink's ETH/USD **as of `paidAt`** (rounds walked back from the latest), so waiting for the price to rise buys nothing.
- Scans cost upstream calls and accounts are free to create, so they're rationed: one per account per 30 s when asked (10 min in the background), 200 per client IP and 2,000 in total per UTC day (`billingConfig.scan`).
- **`payments` has no account column**; the payment ↔ account link exists only during a scan. After a lost phone, the same wallet signs again and re-derives the account and its keys, and nothing was ever waiting to be claimed.
- Caveat: an operator who started logging API keys could link payments while doing so (as with any server-side secret); Postgres's write-ahead log briefly holds a credit's payment row and balance update together until it's recycled.

**Spending — leases.** Every credit is in exactly one place: Postgres `accounts.balance`, or a Redis *lease* (`src/lib/billing/leases.ts`):

- A billed request is one atomic Redis script: lease ≥ n → subtract; otherwise refill.
- A refill moves up to 1,000 credits from Postgres into the lease (`balance -= take`, `leased += take`) under a per-account lock, in the background once a lease falls below 200. One Postgres write per ~1,000 calls instead of one per call, no hot-row contention, and requests keep flowing through a brief Postgres outage.
- Leases idle for 5 minutes go back to Postgres. Crediting only touches Postgres; the next refill picks it up — there's no cache to invalidate.
- **Redis keeps nothing on disk.** If it restarts, the leases are gone; a random `epoch` key changes, and each account's next refill sees its `leased` belongs to a dead epoch and **refunds all of it**. The customer loses nothing; we give away at most one lease ($0.10) per active account.

**Not built yet:** the wallet side. Open: Postgres backups (encrypted, off the box).

## Rate limiting

The rpc and account modules use [`elysia-rate-limit`](https://github.com/rayriffy/elysia-rate-limit), with budgets in `src/config/` (keyless: 200 requests per fixed 60s window per client, shared across all chains). **Counts live in Redis** (`src/lib/redis-rate-limit.ts`, Bun's built-in client), not in process memory.

- **`countFailedRequest: true`** — 4xx/5xx responses still consume the budget, so an attacker cannot spam deliberately-erroring calls for free.
- **`scoping: "scoped"`** — each limiter's hooks apply only to its module; `/` and `/health` are never throttled.
- **Client key** — the custom generator (see `src/lib/client-id.ts`) returns `sha256(salt || bucket)` as a hex string, where the bucket is the IP, or for IPv6 its /64 (one subscriber usually gets a whole /64; per-address buckets would hand them 2^64 of them). Redis stores that digest (under `zxstim-rpc:rl:*` and `zxstim-rpc:free:*`), never the IP. Each key expires with its window (a minute; the free allowance's daily counters at the end of the UTC day). Unidentifiable clients share one bucket under the empty-string key.
- **Fails closed** — if Redis is down, stalled (> 500 ms) or erroring, requests get **503** with `Retry-After: 5` (CORS headers intact) instead of being served uncounted. `GET /health` returns 200 only while Redis and Postgres both answer.
- **Redis config** (`deploy/compose.yaml`) — persistence off (`--save ""`, no AOF), 64 MB cap, no published port. Counters and the key cache expire; credit leases don't, so they're never evicted.
- The salt is per-process, so counts reset when the app restarts.

## Privacy posture

The goal across the whole app is: **the upstream RPC provider cannot distinguish customers, and this server never stores who its customers are.** Concretely:

- **No request logging — only a privacy-safe operational log.** No access logs, no request/response bodies, nothing per request. The app writes (`src/lib/log.ts`) a startup line, unexpected errors as class name + code + stack frames — **never the message**, which can embed query values or upstream URLs holding provider keys — at most once per kind per hour, and an hourly summary of counts. Field and metric names are closed lists, and any value that looks like a key, hash or IP is dropped. Postgres runs with `log_min_error_statement=panic` (never logs query text) and no connection logging.
- **Billing state only, no client data, at rest.** Postgres holds account ids, API key hashes with sealed view keys (unreadable without the API key), balances and credited payments (chain, memo, amount) — digests and numbers. No IPs, no timestamps, no request records, no wallet addresses, and nothing links a payment to an account. Redis holds salted-hash rate-limit and scan-rationing counters (each expiring with its window: a minute, or the end of the UTC day for the daily ones), credit leases, and a key-hash cache, in memory only.
- **IPs are not stored in plaintext.** The rate limiter stores salted hashes only; the salt is in-process memory and dies with the process.
- **The operator's ops view counts, it doesn't record.** In-memory counts (lost on restart), served on a port nginx never reaches; only completed minutes (RPC load) and hours (everything else) are shown, so it never becomes a timeline of individual requests. See [Monitoring](#monitoring--the-ops-view).
- **Customer headers are dropped, not passed through.** `RpcService.proxy` uses an allowlist (not a denylist), so new browser fingerprinting headers are blocked by default.
- **User-Agent is overwritten.** Every outbound request carries `zxstim-rpc/1.0` regardless of what the customer sent.

## Logs — reading them on the server

```bash
docker compose -p zxstim-rpc -f /opt/zxstim-rpc/compose.yaml logs app        # add --timestamps for Docker's times
```

One JSON object per line; nothing in them identifies a client:

```json
{"event":"started","port":8000}
{"event":"error","where":"/rpc/:chain/:key","error":"TypeError","stack":["at spendOrScan (src/modules/rpc/index.ts:133:11)", "…"]}
{"event":"summary","windowSec":3600,"counts":{"rpc.upstream.base.429":3,"scan.scanned":12,"unavailable.billing":1}}
```

- `error` — a bug. Code locations come from the source map embedded in the binary. The same kind of error is written once per hour; repeats show up as `error.repeated.<where>` in the summary. Redis/Postgres outages and out-of-credits aren't bugs: they're counted (`unavailable.*`, `failed.*`, `rpc.out_of_credits`).
- `summary` — counts for the past hour, written only if something happened (also on shutdown): `rpc.upstream.<chain>.<5xx|429|unreachable>`, `rpc.free.limited.<minute|day|total>`, `rpc.out_of_credits`, `unavailable.<redis|billing>`, `scan.<scanned|recent|rationed>`, `scan.chain_failed.<chainId>`, `failed.<where>`, `error.repeated.<where>`.
- Where it's kept: Docker's `json-file` driver writes the app's stdout to a file on the server, capped at 2 × 1 MB (oldest dropped), and deletes it when the container is replaced, i.e. on every deploy. A restart after a crash keeps it.

## Monitoring — the ops view

`GET /stats` answers on a second port (`8100` in the container), published on the server's `127.0.0.1` only (production `8101`, develop `8102`) and never behind nginx. On production, `tailscale serve` puts it on the tailnet, so the operator's devices can reach it and nothing else can (`tag:ci` may only reach SSH):

```bash
zxrpc                                                            # the live dashboard (cli/, see below)
zxrpc status                                                     # or one snapshot, summarized
curl -s http://zxstim-rpc.tail2e11cd.ts.net:8101/stats | jq      # or the raw counts, from any of your tailnet devices
```

One-time setup on the server (survives reboots; `tailscale serve status` shows it, `tailscale serve --http=8101 off` removes it):

```bash
tailscale serve --bg --http=8101 http://127.0.0.1:8101
```

**What it may show, and what it never will.** Counts and sums, never who: no IPs (even hashed), keys, account ids, memos, URLs or paths (responses are counted by route template, `/rpc/:chain/:key`, never by path). Time resolution is limited on purpose, because at low traffic a fine timeline of rare events is nearly a request log ("a balance read, then a payment credited, in the same second"), and that payment ↔ account link is exactly what billing never records:

| Data | Resolution |
|---|---|
| RPC load: calls per route and chain, upstream outcomes and latency, status classes, peak in flight | per minute (last 60) and per hour |
| Account operations, scans, credited payments, free-tier limits, 402s/503s, errors | per hour only (last 24) |
| `freeCallsToday` (the shared free total) | read at most once a minute |
| `billing` (sums over accounts, keys, payments) | read at most once an hour |

Only **completed** minutes and hours are shown: the current ones stay hidden until they end, so polling faster sees nothing new. Counts live in process memory and reset on every restart and deploy; `startedAt` says where coverage begins. For month-long trends, use the upstream's own dashboard (Alchemy counts production and develop together, which is the number that actually limits you).

**Response** (`schema` changes only when a field changes meaning or goes away; new fields and metrics may appear at any time):

```json
{
  "schema": 1,
  "service": "zxstim-rpc",
  "version": "e30db68c3a1f",
  "now": "2026-12-07T14:03:27.000Z",
  "startedAt": "2026-12-07T08:12:40.000Z",
  "health": { "redis": true, "postgres": true },
  "freeCallsToday": { "used": 1234, "limit": 20000, "asOf": "2026-12-07T14:03:02.000Z" },
  "billing": {
    "accounts": 12,
    "keys": { "active": 20, "revoked": 1 },
    "credits": { "balance": 1230000, "leased": 5000 },
    "payments": { "count": 7, "credits": 700000 },
    "asOf": "2026-12-07T14:00:05.000Z"
  },
  "minutes": [
    { "start": "2026-12-07T14:02:00.000Z", "peakInFlight": 3,
      "counts": { "rpc.calls.keyless.base": 120, "rpc.http.keyless.2xx": 40, "rpc.latency.base.le250": 38, "rpc.latency.base.le500": 2 } }
  ],
  "hours": [
    { "start": "2026-12-07T13:00:00.000Z", "peakInFlight": 9,
      "counts": { "account.register.created": 2, "http.account.balance.200": 5, "rpc.calls.billed.ethereum": 900, "rpc.http.billed.200": 300, "scan.scanned": 5 } }
  ]
}
```

- `version` — the commit the image was built from (`dev` locally). `health` — Redis and Postgres answering now. `freeCallsToday`, `billing` — `null` while their store is down (or the read failed). `billing.credits.leased` is what moved into Redis leases, partly spent since: unspent credits ≤ `balance + leased`.
- `minutes` — the last 60 completed minutes, oldest first (fewer just after a start); quiet minutes appear with empty `counts`. `hours` — the same for the last 24 hours. `peakInFlight` — most upstream requests open at once.
- `counts` — `"<metric>.<label>"` → count; a metric that counted nothing is absent. Per minute, only the `rpc.calls`, `rpc.http`, `rpc.latency` and `rpc.upstream` metrics, with `rpc.http` statuses as classes (`2xx`/`4xx`/`5xx`). Per hour, everything:

| Metric | Labels | What |
|---|---|---|
| `rpc.calls` | `<keyless\|billed>.<chain>` | JSON-RPC calls sent upstream (a batch of N counts N) |
| `rpc.http` | `<keyless\|billed>.<status>` | responses on `/rpc/{chain}` and `/rpc/{chain}/{key}` |
| `rpc.latency` | `<chain>.<le50\|le100\|le250\|le500\|le1000\|le2500\|le5000\|le10000\|inf>` | upstream response time histogram (ms) |
| `rpc.upstream` | `<chain>.<5xx\|429\|unreachable>` | upstream failures |
| `rpc.free.limited` | `minute\|day\|total` | keyless requests refused by the free allowance |
| `rpc.out_of_credits` | — | billed requests answered 402 |
| `http` | `<account.register\|account.revoke\|account.balance\|health\|other>.<status>` | every other response (`other` includes unknown paths) |
| `account.register` | `created\|exists\|revoked\|conflict\|limit` | key registrations by outcome |
| `scan` | `scanned\|recent\|rationed` | payment scans |
| `scan.chain_failed`, `scan.wrong_chain` | chain id | chains a scan couldn't read |
| `scan.upstream_calls` | — | JSON-RPC calls scans made (they spend the upstream quota too) |
| `credited` | `payments\|credits` | payments credited, and the credits they bought |
| `unavailable` | `redis\|billing` | 503s served |
| `failed`, `errors`, `error.repeated` | where | background failures; unexpected errors (bugs, details in the log) |

Upstream usage per hour ≈ the sum of `rpc.calls.*` plus `scan.upstream_calls`.

**For a CLI or dashboard built on it:** poll every 30–60 s (nothing changes faster), show `health`, the last minute's calls and status classes, `freeCallsToday` against its `limit`, and the hourly trends. Keep no history on disk finer than hourly, or the client rebuilds the timeline the server refuses to keep. It needs no account secret or API key; the endpoint has no authentication beyond tailnet membership.

### The ops CLI: `zxrpc` (`cli/`)

`cli/` is the operator's client for this view, built with incur and Ink 8: a live dashboard in a terminal (`zxrpc`), and `status`, `load` and `check` for scripts and agents (`--json`, MCP). It's its own package (own `package.json` and lockfile, not in the image) and talks to the server only through `/stats`. Install and commands: [cli/README.md](cli/README.md).

```bash
cd cli && bun install && bun run build && cp dist/zxrpc ~/.local/bin/
zxrpc check || echo "zxstim-rpc needs a look"    # exit 1: unreachable, Redis or Postgres down (--strict: warnings too)
```

## Deployment note — client IPs behind nginx

The app sits behind nginx (TLS) and Docker, so its TCP peer is never the real client. With `TRUST_PROXY=1` (set in `deploy/compose.yaml`) the rate limiter keys on the `X-Real-IP` header that nginx overwrites with `$remote_addr`. That is only safe because the container port is bound to `127.0.0.1`, so clients can't reach the app directly and forge the header. If a CDN proxy is ever added in front of nginx, nginx must restore the real client IP first (e.g. `real_ip_header CF-Connecting-IP` plus the CDN's ranges), or every client collapses into the CDN's addresses.

## Deployment (CI/CD)

`.github/workflows/ci-cd.yml` — push to deploy, nothing manual:

| Event | Jobs | Target |
|---|---|---|
| PR into `main` / `develop` | test | — |
| push `develop` | test → build → deploy → **smoke test on the server → tear down** | GitHub env **develop** → stack `zxstim-rpc-dev` on `127.0.0.1:8002`. Throwaway: tested in place of a laptop, then removed with its `.env`, `db.env` and database |
| push `main` | test → build → deploy | GitHub env **production** → stack `zxstim-rpc` on `127.0.0.1:8001` (nginx: `rpc.zxstim.com`, `api.unitmetal.com`) |

- **Image:** `ghcr.io/zxstimlabs/eth-rpc:<commit-sha>` (+ `:<branch>`), built from the `Dockerfile` `runtime` target (binary + SQL migrations). It contains no secrets.
- **Stack:** app + Redis 8.12 + Postgres 19 (`deploy/compose.yaml`), on a private network; only the app's ports are published, on `127.0.0.1` (the public app, and the ops view on port + 100).
- **Secrets** (the six `*_RPC_URL`) live in the GitHub environment and only reach the server at deploy time, as `/opt/<stack>/.env` (mode 600). The **Postgres password** is generated on the server by `deploy.sh` into `/opt/<stack>/db.env` (mode 600) once per stack and never leaves it. Don't delete production's `db.env`: the data volume was initialised with it.
- **Access:** the runner joins Tailscale with a per-environment OIDC credential (no stored secret) as `tag:ci`, which the tailnet policy lets reach only `tag:server`'s SSH, as user `deploy`. The server has no public SSH.
- **develop smoke test** (`deploy/smoke-test.sh`, refuses non-dev stacks): `/health`; every chain returns its correct chain id (catches wrong or swapped secrets); CORS preflight; per-client rate-limit counting in Redis (no raw IPs, 60s expiry, persistence off); billing end to end (an unpaid account's balance read scans RpcPay on Ethereum, Base and Arbitrum and finds nothing, its key gets 402; the public test account gets credits written into Postgres (a real payment to a public account would be credits for anyone), spends them, reads its balance; no IPs, secrets, keys, view keys or looked-up memos in Postgres; Postgres logging off); the free allowance counts calls and refuses `debug_*`; a Redis outage → 503 + `Retry-After`, then recovery with the lost lease refunded; the ops view only on its own `127.0.0.1` port (the public port 404s `/stats`), counting this test's calls in a completed minute, with no IP, secret, key, account id, memo or URL in it; every app log line is a safe JSON event (startup first, no errors) with no client IP, key, memo or URL in it.
- **On the server:** `deploy/deploy.sh` swaps in the new `.env`, pulls, restarts, checks `/health` for 30s, and **rolls back** to the previous image and `.env` if unhealthy.
- **Rollback by hand:** re-run the workflow for an earlier commit (Actions → CI/CD → Run workflow on that branch), or on the server: `IMAGE=<old ref> HOST_PORT=<port> OPS_HOST_PORT=<port + 100> docker compose -p <stack> -f /opt/<stack>/compose.yaml up -d`. Migrations only move forward, so keep schema changes backward-compatible with the previous image.
- Workflow logs are public (public repo): nothing in the pipeline prints secrets or container logs.

## Testing

```bash
docker compose -f deploy/compose.test.yaml run --rm --build test   # its own Redis + Postgres
docker compose -f deploy/compose.test.yaml down
```

- `rpc.test.ts` — keyless proxy: headers stripped, fixed `User-Agent`, byte-for-byte body, CORS, preflights never proxied, per-chain routing, rate limiting, the free allowance (calls counted, 400/405/429, per client and per /64) and fail-closed 503.
- `free-quota.test.ts` — the free allowance's counters against real Redis: all-or-nothing, minute window, daily allowance and total resetting at UTC midnight, expiries.
- `client-id.test.ts` — which IP the limiters key on, IPv6 /64 and IPv4-mapped buckets, salted digests.
- `rpc-keyed.test.ts` — billed route: per-call charging, batches, refunds on upstream failure, 400/401/402/404/405/503, CORS-exposed balance header.
- `billing-leases.test.ts` — the lease engine against real Redis + Postgres: refills, drains, concurrency (never overspends), refunds, idle returns, Redis-restart refund.
- `billing-accounts.test.ts`, `account-api.test.ts` — keys (register, conflict, revoke, cap, cache, sealed view keys), crediting (once only, races, ETH priced at payment time, unreadable chains → 503, no account link stored), the /v1 API end to end with no claim call.
- `billing-scanner.test.ts` — scans: unsealing with the presented key, crediting the right account, rationing (per-account gaps, per-IP and daily budgets), fail-closed.
- `payments-chain.test.ts` — scanning RpcPay `paymentsBatch` over JSON-RPC (gap limit, confirmation by age, decoding, failing chains) and Chainlink ETH/USD at a past time (round search, stalled feeds, phase starts).
- `log.test.ts` — the operational log: error messages never written, codes and labels filtered, once-per-window errors, hourly counts, the bare 500.
- `stats.test.ts`, `ops.test.ts` — the ops view: completed buckets only, RPC load per minute and the rest per hour, status classes per minute, labels filtered, responses counted by route template (never the key in the path), latency and in-flight peaks; `GET /stats` shape, the free total read at most once a minute and billing sums once an hour, no account ids.
- `keccak-calls.test.ts` — Ethereum keccak vectors (view key, memos, sealing; shared with the smoke test and the contract repo) and call counting.

## Linting

[Oxlint](https://oxc.rs) with type-aware rules (`.oxlintrc.json`): the `correctness` and `suspicious` categories plus the unsafe-`any`, promise and exhaustiveness rules are errors, and nothing is a warning. Import boundaries between `src/config`, `src/db`, `src/lib` and the modules are lint errors whose messages name the fix. Our own rules live in `tools/lint/agent-rules.js` (rules are added only for mistakes that actually happened twice). CI runs `bun run lint` and `bun run test:lint-rules`; Claude Code's hooks (`.claude/settings.json`) lint every file it edits and run the full lint before it finishes.

Tests need a disposable Redis (`REDIS_URL`) and Postgres (`DATABASE_URL`): they reset counters, pause Redis writes and write accounts. No test hits a real upstream, but all six `*_RPC_URL` must be set; give them distinct values or the routing test can't catch a route pointing at the wrong chain.
