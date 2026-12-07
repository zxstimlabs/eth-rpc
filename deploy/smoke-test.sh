#!/usr/bin/env bash
#
# Post-deploy smoke test. Runs ON THE SERVER as `deploy`, against a stack
# that deploy.sh just started:
#
#   smoke-test.sh <stack> <host-port>
#
# For the throwaway "develop" stack only. It stops Redis on purpose (to
# prove the service fails closed) and writes test accounts and credits into
# Postgres, so never point it at production.
#
# Output goes to the public workflow log, so it prints only status codes,
# chain ids and pass/fail lines — never URLs, headers with secrets, Redis
# keys, or container logs. Exits non-zero if any check fails.

set -uo pipefail

stack=$1 port=$2
dir=/opt/$stack
base=http://127.0.0.1:$port
fails=0

case "$stack" in
  *-dev) ;;
  *) echo "smoke-test: refusing to run against '$stack' (develop stacks only)" >&2; exit 2 ;;
esac

compose() { docker compose -p "$stack" -f "$dir/compose.yaml" "$@"; }
pass() { echo "  ✓ $*"; }
fail() { echo "  ✗ $*"; fails=$((fails + 1)); }
check() { if [ "$1" = "$2" ]; then pass "$3 ($1)"; else fail "$3 (got '$1', want '$2')"; fi; }
call='{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}'
batch="[$call,$call,$call]"

# POST eth_chainId to /rpc/<chain> as client <ip>; prints "<http-code> <result>".
chain_id() {
  local body code
  body=$(curl -s -m 20 -w '\n%{http_code}' -H 'content-type: application/json' -H "x-real-ip: $2" \
    -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' "$base/rpc/$1")
  code=${body##*$'\n'}
  echo "$code $(printf '%s' "${body%$'\n'*}" | sed -n 's/.*"result":"\(0x[0-9a-fA-F]*\)".*/\1/p')"
}
remaining() { # RateLimit-Remaining after one request as client <ip>
  curl -s -m 20 -o /dev/null -D - -H 'content-type: application/json' -H "x-real-ip: $1" \
    -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' "$base/rpc/sepolia" \
    | tr -d '\r' | awk -F': ' 'tolower($1)=="ratelimit-remaining"{print $2}'
}

echo "== health"
check "$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$base/health")" 200 "GET /health"

echo "== every chain reaches the right network (validates this environment's secrets)"
for pair in ethereum:0x1 arbitrum:0xa4b1 base:0x2105 sepolia:0xaa36a7 arbitrum-sepolia:0x66eee base-sepolia:0x14a34; do
  chain=${pair%%:*} want=${pair#*:}
  read -r code got <<<"$(chain_id "$chain" 198.51.100.1)"
  if [ "$code" = 200 ] && [ "$got" = "$want" ]; then pass "/rpc/$chain → chain $got"; else fail "/rpc/$chain → HTTP $code chain '${got:-none}' (want $want)"; fi
done

echo "== CORS preflight answered locally"
pre=$(curl -s -m 5 -o /dev/null -D - -X OPTIONS -H 'origin: https://app.example.com' -H 'access-control-request-method: POST' "$base/rpc/ethereum" | tr -d '\r')
check "$(printf '%s' "$pre" | awk 'NR==1{print $2}')" 204 "OPTIONS /rpc/ethereum"
printf '%s' "$pre" | grep -qi '^access-control-allow-origin:' && pass "Access-Control-Allow-Origin present" || fail "Access-Control-Allow-Origin missing"

echo "== rate limit counts per client (X-Real-IP), in Redis"
max=200
r=""; for _ in 1 2 3; do r=$(remaining 203.0.113.1); done
check "$r" $((max - 3)) "client A after 3 requests: remaining"
check "$(remaining 203.0.113.2)" $((max - 1)) "client B after 1 request: remaining (separate bucket)"
keys=$(compose exec -T redis redis-cli --scan --pattern 'zxstim-rpc:rl:rpc:*' | grep -c .)
[ "$keys" -ge 3 ] && pass "Redis holds $keys per-client keys" || fail "expected ≥3 per-client keys in Redis, found $keys"
compose exec -T redis redis-cli --scan | grep -qE '203\.0\.113|198\.51\.100' && fail "a raw client IP appears in a Redis key" || pass "no raw IPs in Redis keys (salted hashes only)"
ttl_ok=1; for k in $(compose exec -T redis redis-cli --scan --pattern 'zxstim-rpc:rl:rpc:*'); do t=$(compose exec -T redis redis-cli ttl "$k"); { [ "$t" -gt 0 ] && [ "$t" -le 60 ]; } || ttl_ok=0; done
[ $ttl_ok = 1 ] && pass "every key expires within its 60s window" || fail "a key has no or a wrong expiry"
echo "== free allowance: counted in calls, checked before anything is forwarded"
# keyless <ip> <body> → HTTP code
keyless() { curl -s -m 20 -o /dev/null -w '%{http_code}' -H 'content-type: application/json' -H "x-real-ip: $1" -d "$2" "$base/rpc/sepolia"; }
free_total() { # calls served free, summed over the day counters (in case the UTC day just turned)
  compose exec -T redis redis-cli --raw eval \
    "local s = 0 for _, k in ipairs(redis.call('KEYS', ARGV[1])) do s = s + tonumber(redis.call('GET', k)) end return s" \
    0 'zxstim-rpc:free:total:*'
}
before=$(free_total)
check "$(keyless 203.0.113.3 "$batch")" 200 "keyless batch of 3"
check "$(( $(free_total) - before ))" 3 "the batch counted 3 calls"
fh=$(curl -s -m 20 -o /dev/null -D - -H 'content-type: application/json' -H 'x-real-ip: 203.0.113.4' -d "$batch" "$base/rpc/sepolia" | tr -d '\r')
check "$(printf '%s' "$fh" | awk -F': ' 'tolower($1)=="x-free-remaining"{print $2}')/$(printf '%s' "$fh" | awk -F': ' 'tolower($1)=="x-free-limit"{print $2}')" "9997/10000" "a fresh client's batch of 3: X-Free-Remaining/X-Free-Limit"
check "$(keyless 203.0.113.3 '{"jsonrpc":"2.0","id":1,"method":"debug_traceTransaction","params":["0x00"]}')" 400 "debug_* refused on the keyless route"
before=$(free_total)
check "$(keyless 203.0.113.3 '{"jsonrpc":"2.0","id":1,"method":"eth_getLogs","params":[{"fromBlock":"0x100","toBlock":"0x10a"}]}')" 400 "eth_getLogs over 10 blocks refused before it's forwarded"
check "$(keyless 203.0.113.3 '{"jsonrpc":"2.0","id":1,"method":"eth_getLogs","params":[{"fromBlock":"0x100","toBlock":"0x109"}]}')" 200 "eth_getLogs over exactly 10 blocks (inclusive) forwarded"
check "$(( $(free_total) - before ))" 1 "only the forwarded eth_getLogs counted"
check "$(curl -s -m 5 -o /dev/null -w '%{http_code}' -H 'x-real-ip: 203.0.113.3' "$base/rpc/sepolia")" 405 "GET /rpc/sepolia refused (JSON-RPC is POST)"
n=0 day_ok=1
for k in $(compose exec -T redis redis-cli --scan --pattern 'zxstim-rpc:free:day:*'); do
  n=$((n + 1)); t=$(compose exec -T redis redis-cli ttl "$k")
  { [ "$t" -gt 0 ] && [ "$t" -le 86460 ]; } || day_ok=0
done
[ "$n" -ge 4 ] && [ $day_ok = 1 ] && pass "$n per-client daily counters, each expiring by the end of the UTC day" || fail "per-client daily counters: found $n (want ≥4), expiries ok=$day_ok"
compose exec -T redis redis-cli --scan | grep -qE '203\.0\.113|198\.51\.100' && fail "a raw client IP appears in a Redis key" || pass "still no raw IPs in Redis keys"

echo "== Redis persistence off"
check "$(compose exec -T redis redis-cli config get save | sed -n 2p)" "" "Redis RDB snapshots off (save)"
check "$(compose exec -T redis redis-cli config get appendonly | sed -n 2p)" no "Redis AOF off (appendonly)"

echo "== billing: scans read the mainnet RpcPay contracts (no claim call); credits are spent"
# Fixed test vectors (bash can't compute keccak); src/test/keccak-calls.test.ts
# asserts them, so they can't drift. Test values only, safe to print.
S=0x$(printf '11%.0s' $(seq 32))   # account secret
K=$(printf '22%.0s' $(seq 32))     # API key, as it appears in a URL
ACCOUNT=0x0363c4eebeccc707e44b819fa9dfe2df56f4e9ed7b656c8580c0611c22a9df5f  # account id of S
VIEW=1cdf374baadd05bb90fcae2a504ad851382abcdfd94f5aaf1386c6c7471aef0a  # view key of S
# S's first memo on Ethereum, Base and Arbitrum (what its scans look up).
MEMOS='5e9642ccd51a3646fc92804d8dfb206c99fbbb89987aff9adeddf84f2b6f885b|54a73d6891420ecadbdea4efc913a009346bdd63106434bb5f0e691c8f2fafb7|903fb0a3dbac7fbebb4192145ba44151c649d808f0368055787ffa384cf3f1b5'
# Billing counts mainnet payments only, and S is public: a real payment to its
# memo would be credits for anyone. So S's credits are written into Postgres
# directly; crediting a found payment is covered by the unit tests.
psql() { compose exec -T postgres psql -U zxstim -d zxstim_rpc -v ON_ERROR_STOP=1 -qtAc "$1"; }
# POST to /rpc/<chain>/<key> (default $K); prints "<http-code> <x-credits-remaining> <result>".
billed() {
  local hdrs body code left
  hdrs=$(mktemp)
  body=$(curl -s -m 20 -D "$hdrs" -H 'content-type: application/json' -H 'x-real-ip: 198.51.100.7' -d "$2" "$base/rpc/$1/${3:-$K}")
  code=$(tr -d '\r' < "$hdrs" | awk 'NR==1{print $2}')
  left=$(tr -d '\r' < "$hdrs" | awk -F': ' 'tolower($1)=="x-credits-remaining"{print $2}')
  rm -f "$hdrs"
  echo "$code ${left:--} $(printf '%s' "$body" | sed -n 's/.*"result":"\(0x[0-9a-fA-F]*\)".*/\1/p' | head -1)"
}
v1() { # <method> <path> <auth> [json] → "<http-code> <body>"
  local out
  out=$(curl -s -m 20 -w '\n%{http_code}' -X "$1" -H "authorization: $3" -H 'content-type: application/json' -H 'x-real-ip: 198.51.100.7' ${4:+-d "$4"} "$base$2")
  echo "${out##*$'\n'} ${out%$'\n'*}"
}
rand32() { od -An -N32 -tx1 /dev/urandom | tr -d ' \n'; }

read -r code _ <<<"$(billed sepolia "$call")"
check "$code" 401 "unregistered key → 401"

# An account that never paid. Its balance read scans RpcPay on Ethereum, Base
# and Arbitrum through the real upstreams: 503 would mean a contract didn't
# answer (wrong address, not RpcPay, an upstream on the wrong chain or down).
U=0x$(rand32) UK=$(rand32)
read -r code _ <<<"$(v1 POST /v1/account/keys "Account $U" "{\"key\":\"$UK\"}")"
check "$code" 201 "register an unpaid account's key"
check "$(v1 GET /v1/account "Bearer 0x$UK")" '200 {"credits":0}' "unpaid account: RpcPay on Ethereum, Base and Arbitrum answered, nothing found"
read -r code _ <<<"$(billed sepolia "$call" "$UK")"
check "$code" 402 "unpaid account's key → 402"

# The credited account: register its key, give it credits.
read -r code _ <<<"$(v1 POST /v1/account/keys "Account $S" "{\"key\":\"$K\"}")"
check "$code" 201 "register the key with the account secret"
credits=1000
check "$(psql "with a as (update accounts set balance = $credits where id = '$ACCOUNT' returning 1) select count(*) from a")" 1 "give the account $credits credits"
check "$(v1 GET /v1/account "Bearer 0x$K")" "200 {\"credits\":$credits}" "its balance read scans and shows them"

check "$(billed sepolia "$call")" "200 $((credits - 1)) 0xaa36a7" "billed eth_chainId on sepolia (1 credit)"
read -r code left _ <<<"$(billed base-sepolia "$batch")"
check "$code $left" "200 $((credits - 4))" "billed batch of 3 on base-sepolia (3 credits)"
read -r code body <<<"$(v1 GET /v1/account "Bearer 0x$K")"
check "$code $body" "200 {\"credits\":$((credits - 4))}" "GET /v1/account balance"
check "$(psql 'select count(*) from payments')" 0 "no payments recorded (none were made)"
check "$(psql "select count(*) from information_schema.columns where table_name = 'payments' and column_name like '%account%'")" 0 "payments table has no account column"
dump=$(compose exec -T postgres pg_dump -U zxstim -d zxstim_rpc --data-only 2>/dev/null)
printf '%s' "$dump" | grep -qE '198\.51\.100|203\.0\.113' && fail "a client IP appears in Postgres" || pass "no client IPs in Postgres"
printf '%s' "$dump" | grep -qiE "${S#0x}|$K|$VIEW|${U#0x}|$UK" && fail "a secret, key or view key appears in Postgres" || pass "Postgres holds only hashes and sealed view keys (no secrets, keys or view keys)"
printf '%s' "$dump" | grep -qiE "$MEMOS" && fail "a memo the scans looked up appears in Postgres" || pass "no looked-up memos in Postgres"
check "$(psql 'show log_min_error_statement')" panic "Postgres never logs query text (log_min_error_statement)"
compose logs --no-color postgres 2>/dev/null | grep -qE '198\.51\.100|203\.0\.113|172\.[0-9]+\.[0-9]+\.[0-9]+' && fail "Postgres logged a client address" || pass "Postgres log has no client addresses"

echo "== Redis outage → fails closed, then recovers"
compose stop redis >/dev/null 2>&1
check "$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$base/health")" 503 "GET /health with Redis down"
hdr=$(curl -s -m 5 -o /dev/null -D - -H 'content-type: application/json' -d "$call" "$base/rpc/ethereum" | tr -d '\r')
check "$(printf '%s' "$hdr" | awk 'NR==1{print $2}')" 503 "POST /rpc/ethereum with Redis down"
check "$(printf '%s' "$hdr" | awk -F': ' 'tolower($1)=="retry-after"{print $2}')" 5 "Retry-After on the 503"
compose start redis >/dev/null 2>&1
recovered=""; for i in $(seq 1 40); do [ "$(curl -s -m 2 -o /dev/null -w '%{http_code}' "$base/health")" = 200 ] && { recovered=$i; break; }; sleep 0.5; done
[ -n "$recovered" ] && pass "recovered after Redis restart (~$((recovered / 2))s)" || fail "did not recover within 20s of Redis restarting"
read -r code got <<<"$(chain_id ethereum 198.51.100.2)"
check "$code $got" "200 0x1" "/rpc/ethereum after recovery"
# Redis lost the live lease. The next refill refunds all of it, so the
# customer is never short-changed (they got the 4 spent calls free).
read -r code left _ <<<"$(billed sepolia "$call")"
if [ "$code" = 200 ] && [ "${left:-0}" -ge $((credits - 5)) ]; then pass "billed route after Redis restart: lease refunded ($left left)"; else fail "billed route after Redis restart (HTTP $code, ${left:-none} left; want 200, ≥$((credits - 5)))"; fi

echo "== ops view: on its own localhost-only port, counts only"
ops=http://127.0.0.1:$((port + 100))
check "$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$base/stats")" 404 "the public port doesn't serve /stats"
check "$(compose port app 8100)" "127.0.0.1:$((port + 100))" "the ops port is published on the host's 127.0.0.1 only"
# Only completed minutes are shown: wait (≤75s) for one holding this test's calls.
stats="" seen=""
for i in $(seq 1 75); do
  stats=$(curl -s -m 5 "$ops/stats")
  printf '%s' "$stats" | grep -q '"rpc.calls.keyless.sepolia":' && { seen=$i; break; }
  sleep 1
done
check "$(printf '%s' "$stats" | grep -o '"schema":[0-9]*')" '"schema":1' "GET /stats answers (schema 1)"
check "$(printf '%s' "$stats" | grep -o '"health":{[^}]*}')" '"health":{"redis":true,"postgres":true}' "it reports Redis and Postgres up"
[ -n "$seen" ] && pass "this test's keyless calls show up per chain in a completed minute" || fail "no rpc.calls.keyless.sepolia in a completed minute after 75s"
accounts=$(printf '%s' "$stats" | grep -o '"accounts":[0-9]*' | cut -d: -f2)
[ "${accounts:-0}" -ge 2 ] && pass "billing totals count this test's accounts ($accounts)" || fail "billing totals: accounts '${accounts:-none}' (want ≥2)"
printf '%s' "$stats" | grep -qiE "203\.0\.113|198\.51\.100|${S#0x}|$K|$VIEW|${ACCOUNT#0x}|${U#0x}|$UK|$MEMOS|alchemy|https?:" \
  && fail "the ops view contains a client IP, secret, key, account id, memo or URL" || pass "no IPs, secrets, keys, account ids, memos or URLs in the ops view"

echo "== privacy: the app log is the safe operational log, and holds nothing about clients"
applog=$(compose logs --no-color --no-log-prefix app 2>/dev/null)
check "$(printf '%s\n' "$applog" | head -1)" '{"event":"started","port":8000}' "first line is the startup event"
total=$(printf '%s\n' "$applog" | grep -c . | tr -d ' '); good=$(printf '%s\n' "$applog" | grep -cE '^\{"event":"(started|error|summary)"' | tr -d ' ')
check "$good" "$total" "every line is a JSON started/error/summary event"
check "$(printf '%s\n' "$applog" | grep -c '"event":"error"' | tr -d ' ')" 0 "no unexpected errors (bugs) were logged"
printf '%s' "$applog" | grep -qiE "203\.0\.113|198\.51\.100|${S#0x}|$K|$VIEW|${U#0x}|$UK|$MEMOS|alchemy|https?:" \
  && fail "the app log contains a client IP, secret, key, memo or URL" || pass "no IPs, secrets, keys, memos or URLs in the app log"

echo
if [ $fails -eq 0 ]; then echo "smoke-test: all checks passed"; else echo "smoke-test: $fails check(s) FAILED"; fi
exit $(( fails > 0 ))
