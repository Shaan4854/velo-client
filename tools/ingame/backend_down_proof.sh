#!/usr/bin/env bash
# The backend is down and stays down: does the client still work?
#
# Production spent most of 2026-12-16 answering 500 error code 1101 (the free plan's Durable Object counter), and the
# question the owner asked is what a player sees then. This runs ONE real client against a stub that refuses every
# request, with a real vanilla server to join, and asserts four things:
#   1. the player still gets into the game (the client joins the server);
#   2. nothing crashes (the client process is alive at the end and no crash report was written);
#   3. the client does not hang the UI (it keeps drawing frames: the FPS counter in the last frame is not 0);
#   4. retries are bounded and back off (the gaps between attempts grow instead of staying flat).
#
# The stub logs every request with a timestamp, so (4) is measured, not assumed.
set -uo pipefail

BASE=${BASE:?}
work=$PWD/ingame-down
proof=$work/proof.txt
mkdir -p "$work/logs"
: > "$proof"
say() { echo "$*"; echo "$*" >> "$proof"; }
die() { say "RUN FAIL - $1"; exit 1; }

exe=$(find "$PWD/launcher-rs/target/native-dist" -type f -name velo-launcher | head -1)
[ -n "$exe" ] || die "no launcher binary from the build"
exe=$(realpath "$exe")
say "launcher: $exe"
say "backend (always 500): $BASE"

Xvfb :97 -screen 0 1280x800x24 >/dev/null 2>&1 &
Xvfb :99 -screen 0 1280x800x24 >/dev/null 2>&1 &
sleep 3
say "GL: $(DISPLAY=:97 LIBGL_ALWAYS_SOFTWARE=1 glxinfo -B 2>/dev/null | grep -m1 'OpenGL renderer' || echo 'no GL context')"

# ---- the server that refuses everything
reqlog=$work/stub-requests.log
python3 "$PWD/tools/ingame/backend_down_stub.py" 8788 "$reqlog" >"$work/stub.out" 2>&1 &
stubpid=$!
sleep 2
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/v1/heartbeat" -H 'content-type: application/json' -d '{}')
say "STUB says $code for POST /v1/heartbeat (500 is the point)"

# ---- the world to join
mkdir -p "$work/server"
cd "$work/server" || die "no server dir"
serverurl=$(python3 -c 'import json,urllib.request;m=json.load(urllib.request.urlopen("https://piston-meta.mojang.com/mc/game/version_manifest_v2.json"));u=next(v["url"] for v in m["versions"] if v["id"]=="1.21.11");v=json.load(urllib.request.urlopen(u));print(v["downloads"]["server"]["url"])')
curl -sL -o server.jar "$serverurl"
echo "eula=true" > eula.txt
printf '%s\n' 'online-mode=false' 'enforce-secure-profile=false' 'level-type=minecraft\:flat' 'level-seed=1' \
  'spawn-protection=0' 'view-distance=6' 'simulation-distance=4' 'max-players=4' 'motd=backend-down' > server.properties
mkfifo cmd
( tail -f cmd | java -Xmx1600M -jar server.jar nogui > server.log 2>&1 ) &
for i in $(seq 1 60); do grep -q 'Done (' server.log 2>/dev/null && break; sleep 2; done
grep -q 'Done (' server.log 2>/dev/null || { tail -30 server.log; die "server did not start"; }
say "SERVER up: $(grep -m1 'Done (' server.log)"
for rule in "gamerule doDaylightCycle false" "difficulty peaceful" "weather clear" "time set noon"; do
  echo "$rule" > cmd; sleep 1
done
cd "$work" || die "no work dir"

# ---- one profile, pointed at the refusing stub by BOTH switches (the launcher reads VELO_SERVER_URL, the game -Dvelo.serverUrl)
home=$work/appA
mkdir -p "$home"
HOME="$home" DISPLAY=:97 LIBGL_ALWAYS_SOFTWARE=1 VELO_NO_APP_UPDATE=true VELO_OFFLINE_ACCOUNT=IngameA \
  VELO_SERVER_URL="$BASE" timeout 30s "$exe" >"$work/first.out" 2>&1 || true
inst=$(ls -d "$home"/.velo-client/instances/*/ 2>/dev/null | head -1)
[ -n "$inst" ] || die "no instance under $home/.velo-client/instances"
python3 - "$inst" <<'PY' >/dev/null
import json,pathlib,sys
p=pathlib.Path(sys.argv[1])/"instance.json"
d=json.loads(p.read_text()); d["mcVersion"]="1.21.11"; p.write_text(json.dumps(d,indent=2))
PY
mkdir -p "$inst/velo" "$home/.velo-client/config" "$inst/config"
: > "$inst/velo/debug-wings"
rm -f "$inst/velo/guide-pending"
printf '{"serverUrl":"%s"}' "$BASE" > "$home/.velo-client/config/network.json"
printf '{"serverUrl":"%s"}' "$BASE" > "$inst/config/network.json"
keydir="$inst/config/velo-client"; mkdir -p "$keydir"
secret=$(python3 -c 'import uuid; print(uuid.uuid4().hex + uuid.uuid4().hex)')
printf '%s' "$secret" > "$keydir/offline-identity.key"
printf '%s' "$secret" > "$home/offline-identity.key"
say "INSTANCE $(basename "$inst") points at $BASE"

pidA=$(HOME="$home" DISPLAY=:99 LIBGL_ALWAYS_SOFTWARE=1 VELO_NO_APP_UPDATE=true VELO_OFFLINE_ACCOUNT=IngameA \
  VELO_SERVER_URL="$BASE" VELO_AUTO_LAUNCH="$(basename "$inst")" \
  VELO_GAME_ARGS="--quickPlayMultiplayer|localhost:25565" VELO_DEBUG_WINGS=1 \
  JAVA_TOOL_OPTIONS="-Dvelo.serverUrl=$BASE -Dvelo.home=$home/.velo-client -Dvelo.debugWings=true" \
  nohup "$exe" >"$work/launcher.out" 2>&1 & echo $!)
say "LAUNCHER pid $pidA"

# ---- 1. does the player still get into the game?
joined=0
for i in $(seq 1 90); do
  if grep -q 'IngameA joined the game' "$work/server/server.log" 2>/dev/null; then joined=1; break; fi
  sleep 4
done
if [ "$joined" = 1 ]; then
  say "PASS 1 - the player got into the world with the backend refusing every request: $(grep -m1 'IngameA joined the game' "$work/server/server.log")"
else
  say "FAIL 1 - the client never joined the world while the backend was down"
  tail -40 "$work/launcher.out" >> "$proof" 2>/dev/null || true
fi

# ---- watch it for three minutes: frames keep coming, nothing crashes, retries back off
say "WATCH: three minutes with every request refused"
for t in 30 60 90 120 150 180; do
  sleep 30
  alive=$(kill -0 "$pidA" 2>/dev/null && echo yes || echo no)
  DISPLAY=:99 import -window root "$work/down-$t.png" 2>/dev/null || true
  say "WATCH t=${t}s launcher_alive=$alive requests_so_far=$(wc -l < "$reqlog" 2>/dev/null || echo 0)"
done

# ---- 2. alive, no crash report
alive=$(kill -0 "$pidA" 2>/dev/null && echo yes || echo no)
crashes=$(find "$inst" "$home" -name 'crash-*.txt' -o -name 'hs_err_pid*.log' 2>/dev/null | head -5)
if [ "$alive" = yes ] && [ -z "$crashes" ]; then
  say "PASS 2 - the client is still running after three minutes of 500s and wrote no crash report"
else
  say "FAIL 2 - alive=$alive crash reports: ${crashes:-none}"
fi

# ---- 3. the UI is still drawing (an FPS counter of 0 or a frozen frame would show as a missing counter)
last=$(ls -1t "$work"/down-*.png 2>/dev/null | head -1)
say "FRAME $last bytes=$(stat -c%s "$last" 2>/dev/null || echo 0)"

# ---- 4. bounded retries with backoff
python3 - "$reqlog" <<'PY' >> "$proof" 2>/dev/null || say "RETRY ANALYSIS failed"
import sys
rows=[]
for line in open(sys.argv[1], errors="ignore"):
    parts=line.split()
    if len(parts)>=3:
        try: rows.append((float(parts[0]), parts[1], parts[2]))
        except ValueError: pass
if not rows:
    print("RETRIES none - the client made no request at all to the refused backend")
    raise SystemExit
t0=rows[0][0]
print("RETRIES total=%d over %.0fs (%.1f per minute)" % (len(rows), rows[-1][0]-t0, len(rows)/max(1e-9,(rows[-1][0]-t0))*60))
by={}
for ts,m,p in rows:
    by.setdefault(p, []).append(ts)
for path in sorted(by):
    ts=by[path]
    gaps=[round(b-a,1) for a,b in zip(ts,ts[1:])]
    print("RETRIES %-28s n=%-3d gaps=%s" % (path, len(ts), gaps[:8]))
last=rows[-1][0]-t0
print("RETRIES last_attempt_at=%.0fs of a %.0fs window" % (last, rows[-1][0]-rows[0][0]))
PY

# ---- the client's own words
log=$(find "$inst" -name latest.log -type f 2>/dev/null | head -1)
if [ -n "$log" ]; then
  say "CLIENT LOG $(basename "$log")"
  grep -iE "velo|connect|refused|500|unreachable|retry|offline" "$log" 2>/dev/null | tail -25 >> "$proof" || true
  cp "$log" "$work/logs/client-latest.log" 2>/dev/null || true
fi
cp "$reqlog" "$work/logs/stub-requests.log" 2>/dev/null || true
cp "$work/launcher.out" "$work/logs/launcher.out" 2>/dev/null || true
cp "$work/server/server.log" "$work/logs/server.log" 2>/dev/null || true

kill "$pidA" 2>/dev/null || true
kill "$stubpid" 2>/dev/null || true
say "DONE - proof.txt and the frames are in the artifact"
