#!/bin/sh
# Runs every suite against local workerd, and nothing else. Two workers: the normal one on $PORT with TEST_HOOKS and
# ADMIN_TOKEN, and a second on $PORT2 with the same hooks but NO ADMIN_TOKEN, which the admin tests need (BASE2).
# Never point this at a deployed Worker: the Durable Objects meters are account-wide, and a staging run has already
# spent them and taken production down once (2026-12-16). test/guard.mjs refuses non-local targets as a backstop.
set -e
PORT=${PORT:-8799}
PORT2=${PORT2:-8800}
TOKEN=${ADMIN_TOKEN:-review-admin-token-0123456789}
cd "$(dirname "$0")/.."

mk() { # $1 = name, $2 = extra [vars] line, $3 = out file
  sed -e "s/^name = \"velo-staging\"/name = \"velo-local-test\"/" wrangler.staging.toml > "$3"
  python3 - "$3" "$2" <<'PY'
import sys
p, extra = sys.argv[1], sys.argv[2]
s = open(p).read()
line = 'TEST_HOOKS = "1"\n' + (extra + "\n" if extra else "")
s = s.replace('TEST_HOOKS = "1"', line, 1)
open(p, "w").write(s)
PY
}
mk a "ADMIN_TOKEN = \"$TOKEN\"" wrangler.local-a.toml
mk b "" wrangler.local-b.toml

npx wrangler dev --config wrangler.local-a.toml --port "$PORT" --inspector-port "$((PORT + 1000))" --local --persist-to "/tmp/wstate-a-$$" >/tmp/dev-a.log 2>&1 &
npx wrangler dev --config wrangler.local-b.toml --port "$PORT2" --inspector-port "$((PORT2 + 1000))" --local --persist-to "/tmp/wstate-b-$$" >/tmp/dev-b.log 2>&1 &
cleanup() { kill %1 %2 2>/dev/null; rm -f wrangler.local-a.toml wrangler.local-b.toml; }
trap cleanup EXIT

for p in "$PORT" "$PORT2"; do
  i=0
  until [ "$(curl -s -o /dev/null -w '%{http_code}' "http://localhost:$p/v1/health")" = "200" ]; do
    i=$((i+1)); [ "$i" -gt 45 ] && { echo "worker on :$p did not start"; tail -5 /tmp/dev-a.log; exit 1; }
    sleep 2
  done
done

export BASE="http://localhost:$PORT" BASE2="http://localhost:$PORT2" ADMIN_TOKEN="$TOKEN"
fail=0
for suite in test/rows-budget.mjs test/store-abuse.mjs test/hardening.mjs test/degraded.mjs test/smoke.mjs \
             test/wallet.mjs test/plus.mjs test/social.mjs test/notes.mjs test/realtime.mjs test/admin.mjs \
             test/reports.mjs test/discounts/run.mjs test/coins/run.mjs; do
  [ -f "$suite" ] || continue
  echo "== $suite"
  node "$suite" || fail=1
done
exit $fail
