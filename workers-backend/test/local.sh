#!/bin/sh
# Runs every suite against local workerd, and nothing else. A FRESH worker per suite, because suites share per-ip rate
# limit buckets and an online list built by one suite is state the next one did not ask for: a board with red lines from
# someone else's traffic is a board nobody reads.
#
# Never point this at a deployed Worker. The Durable Objects meters are account-wide, and a staging run has already spent
# them and taken production down once (2026-12-16). test/guard.mjs refuses a non-local BASE as a backstop.
set -u
BASE_PORT=${BASE_PORT:-8799}
TOKEN=${ADMIN_TOKEN:-review-admin-token-0123456789}
cd "$(dirname "$0")/.."

mk() { # $1 = out file, $2 = extra [vars] line
  sed -e 's/^name = "velo-staging"/name = "velo-local-test"/' wrangler.staging.toml > "$1"
  python3 - "$1" "$2" <<'PY'
import sys
p, extra = sys.argv[1], sys.argv[2]
s = open(p).read()
s = s.replace('TEST_HOOKS = "1"', 'TEST_HOOKS = "1"\nREPORTS_KEY = "local-test-key"\n' + (extra + "\n" if extra else ""), 1)
open(p, "w").write(s)
PY
}

wait_health() { # $1 = port
  i=0
  until [ "$(curl -s -o /dev/null -w '%{http_code}' "http://localhost:$1/v1/health")" = "200" ]; do
    i=$((i + 1))
    if [ "$i" -gt 45 ]; then echo "worker on :$1 did not start"; tail -5 /tmp/dev-$1.log; return 1; fi
    sleep 2
  done
}

boot() { # $1 = port, $2 = admin token ("" for none)
  mk "wrangler.local-$1.toml" "$([ -n "$2" ] && echo "ADMIN_TOKEN = \"$2\"")
  # REPORTS_KEY is a harness constant for local workerd, never a real key and never read from anything deployed.
  npx wrangler dev --config "wrangler.local-$1.toml" --port "$1" --inspector-port "$(( $1 + 1000 ))" \
    --local --persist-to "/tmp/wstate-$1-$$-$(date +%s%N)" >"/tmp/dev-$1.log" 2>&1 &
  eval "pid_$1=$!"
  wait_health "$1"
}

stop() { # $1 = port
  eval "p=\${pid_$1:-}"
  [ -n "${p:-}" ] && kill "$p" 2>/dev/null
  rm -f "wrangler.local-$1.toml"
}

SUITES="test/rows-budget.mjs test/store-abuse.mjs test/hardening.mjs test/degraded.mjs test/smoke.mjs test/wallet.mjs
test/plus.mjs test/social.mjs test/notes.mjs test/realtime.mjs test/admin.mjs test/reports.mjs
test/discounts/run.mjs test/coins/run.mjs"
NEEDS_B="test/coins/run.mjs"

fail=0
n=0
for suite in $SUITES; do
  [ -f "$suite" ] || continue
  # A port per suite: a killed wrangler can leave workerd holding the port for a moment, and a new worker that cannot
  # bind leaves the old one answering, which is how one suite's rate-limit buckets and sessions leak into the next.
  n=$((n + 1))
  PORT=$((BASE_PORT + n * 2))
  PORT2=$((BASE_PORT + n * 2 + 1))
  echo "== $suite"
  boot "$PORT" "$TOKEN" || { fail=1; continue; }
  case " $NEEDS_B " in
    *" $suite "*)
      boot "$PORT2" "" || { stop "$PORT"; fail=1; continue; }
      ;;
  esac
  BASE="http://localhost:$PORT" BASE2="http://localhost:$PORT2" ADMIN_TOKEN="$TOKEN" node "$suite" || fail=1
  stop "$PORT2"
  stop "$PORT"
  sleep 1
done
exit $fail
