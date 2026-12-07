# zxrpc: the ops CLI

The operator's view of zxstim-rpc's health and load, for people (a live dashboard) and agents (structured output). It reads only the server's ops view, `GET /stats` on the tailnet (see the main README, "Monitoring — the ops view"). It needs no account secret or API key and writes nothing to disk.

Built with [incur](https://github.com/wevm/incur) (commands, `--json`/`--format`, `--llms`, MCP) and [Ink](https://github.com/vadimdemedes/ink) 8 (the dashboard), like ethnym-cli.

## Install

```bash
cd cli
bun install
bun run build                   # → dist/zxrpc, one executable
cp dist/zxrpc ~/.local/bin/     # or anywhere on your PATH
```

Or run it from the tree with `bun run dev -- <args>` (that is, `bun src/index.ts <args>`).

The device needs to be on the tailnet. By default zxrpc reads production at `http://zxstim-rpc.tail2e11cd.ts.net:8101`. Use `--url` or `ZXRPC_OPS_URL` to point it elsewhere, for example `http://127.0.0.1:8101` on the server itself.

## Commands

| Command | What |
|---|---|
| `zxrpc` | In a terminal: the live dashboard (same as `zxrpc watch`) |
| `zxrpc watch [--interval 30]` | The dashboard. Polls every 30 s (the server changes once a minute). `r` refreshes now, `q`/Esc quits |
| `zxrpc status` | Health, problems, the last minute (per chain: calls, keyless/billed, upstream failures, p50/p95), the last hour (account operations, scans, credits, 402s/503s, errors), today against the budgets, billing totals |
| `zxrpc load [-w minutes\|hours] [-n 15] [-c base]` | Load per minute (last 60) or per hour (last 24), one row per bucket |
| `zxrpc check [--strict]` | Exit 1 if the service is unreachable or Redis/Postgres is down. `--strict` fails on warnings too. Meant for cron and agents |

`status` and `check` take `--budget <calls/day>`, the upstream plan's daily allowance. The default is 40,000, about Alchemy Free's 30M CU a month at ~25 CU a call. Production and develop share that allowance, and so does anything else using the same key.

**Problems** (shown in `status`, the dashboard and `check`):

- **Errors:** Redis or Postgres is down.
- **Warnings:**
  - the free tier or upstream calls today are at 90% or more of their budget;
  - a chain's upstream failures are over 5% in the last 5 minutes (once that chain has at least 20 calls);
  - unexpected errors or 503s in the last hour.

Every command takes incur's global flags: `--json`, `--format toon|json|yaml|md|jsonl`, `--filter-output`, `--help`, `--llms` and `--schema`. An agent can also run it as an MCP server (`zxrpc --mcp`, or register it with `zxrpc mcp add`). `watch` isn't offered there.

## Limits, on purpose

What zxrpc can show is what the server keeps:

- RPC load per minute; everything else per hour.
- Only completed buckets.
- Counts reset on every restart and deploy (`up` in the header says how far back they go).

zxrpc keeps only the latest snapshot in memory. Don't add a local history finer than hourly: it would rebuild the timeline the server refuses to keep. The same goes for per-client, per-key or per-account views, which the server doesn't have.

## Develop

```bash
bun test          # cli/test: summaries, decoding, commands through incur, the dashboard (ink-testing-library)
bun run build
```

The root `bun run lint` covers `cli/` too, using `cli/tsconfig.json` and `cli/node_modules`, so run `bun install` here first. The CLI doesn't import server code: the lint blocks it. Its only contract with the server is the `/stats` JSON, decoded in `src/snapshot.ts`. A new field there is fine. If the server changes a field's meaning or removes one, it bumps `schema`, and zxrpc says to update.
