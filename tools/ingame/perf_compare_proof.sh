#!/usr/bin/env bash
# Our client against upstream Velo, back to back on one runner: startup, average FPS, memory.
#
# Shaan asked whether our client performs the same as upstream and it had never been measured. Both builds are the same
# project lineage and both carry the same instrument (PerfTelemetry), so the comparison uses the build's own numbers
# rather than an outside probe: -Dvelo.perfReportTest=60 makes the client log
#   [Velo] test report: {"launchMs":..., "fpsAvg":..., "fpsLow":..., "heapMb":...}
# after 120 counted seconds of real play, in a world, focused.
#
# Same runner, same vanilla server, same spot, same JVM arguments, one after the other. Our build points at the local
# Worker (nothing is sent to a deployed one); upstream keeps its own default server.
set -uo pipefail

BASE=${BASE:?}
OURJAR=${OURJAR:?}
UPJAR=${UPJAR:?}
work=$PWD/ingame-perf
proof=$work/proof.txt
mkdir -p "$work/logs"
: > "$proof"
say() { echo "$*"; echo "$*" >> "$proof"; }
die() { say "RUN FAIL - $1"; exit 1; }

exe=$(find "$PWD/launcher-rs/target/native-dist" -type f -name velo-launcher | head -1)
[ -n "$exe" ] || die "no launcher binary from the build"
exe=$(realpath "$exe")
say "launcher: $exe (the same launcher runs both jars, so the launcher is not part of the comparison)"
say "our jar: $OURJAR md5=$(md5sum "$OURJAR" | cut -d' ' -f1)"
say "upstream jar: $UPJAR md5=$(md5sum "$UPJAR" | cut -d' ' -f1)"

Xvfb :97 -screen 0 1280x800x24 >/dev/null 2>&1 &
Xvfb :99 -screen 0 1280x800x24 >/dev/null 2>&1 &
sleep 3
say "GL: $(DISPLAY=:97 LIBGL_ALWAYS_SOFTWARE=1 glxinfo -B 2>/dev/null | grep -m1 'OpenGL renderer' || echo 'no GL context')"

# ---- the world both builds join, same seed, same spot
mkdir -p "$work/server"
cd "$work/server" || die "no server dir"
serverurl=$(python3 -c 'import json,urllib.request;m=json.load(urllib.request.urlopen("https://piston-meta.mojang.com/mc/game/version_manifest_v2.json"));u=next(v["url"] for v in m["versions"] if v["id"]=="1.21.11");v=json.load(urllib.request.urlopen(u));print(v["downloads"]["server"]["url"])')
curl -sL -o server.jar "$serverurl"
echo "eula=true" > eula.txt
printf '%s\n' 'online-mode=false' 'enforce-secure-profile=false' 'level-type=minecraft\:flat' 'level-seed=1' \
  'spawn-protection=0' 'view-distance=6' 'simulation-distance=4' 'max-players=4' 'motd=perf' > server.properties
mkfifo cmd
( tail -f cmd | java -Xmx1600M -jar server.jar nogui > server.log 2>&1 ) &
for i in $(seq 1 60); do grep -q 'Done (' server.log 2>/dev/null && break; sleep 2; done
grep -q 'Done (' server.log 2>/dev/null || { tail -30 server.log; die "server did not start"; }
say "SERVER up: $(grep -m1 'Done (' server.log)"
for rule in "gamerule doDaylightCycle false" "gamerule doWeatherCycle false" "difficulty peaceful" "weather clear" "time set noon"; do
  echo "$rule" > cmd; sleep 1
done
cd "$work" || die "no work dir"

# ---- one profile, used by both phases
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
mkdir -p "$inst/velo" "$home/.velo-client/config" "$inst/config" "$inst/mods"
printf '{"serverUrl":"%s"}' "$BASE" > "$home/.velo-client/config/network.json"
printf '{"serverUrl":"%s"}' "$BASE" > "$inst/config/network.json"
keydir="$inst/config/velo-client"; mkdir -p "$keydir"
secret=$(python3 -c 'import uuid; print(uuid.uuid4().hex + uuid.uuid4().hex)')
printf '%s' "$secret" > "$keydir/offline-identity.key"
printf '%s' "$secret" > "$home/offline-identity.key"

run_phase() {
  local name="$1" jar="$2" secs="$3"
  say "=== PHASE $name ($(basename "$jar"))"
  if [ "$name" = ours ]; then
    printf '{"serverUrl":"%s"}' "$BASE" > "$home/.velo-client/config/network.json"
    printf '{"serverUrl":"%s"}' "$BASE" > "$inst/config/network.json"
    say "network.json -> $BASE (local Worker)"
  else
    rm -f "$home/.velo-client/config/network.json" "$inst/config/network.json"
    say "network.json removed - upstream uses its own default server"
  fi
  cp "$jar" "$inst/mods/velo-client-1.21.11.jar"
  say "installed $(md5sum "$inst/mods/velo-client-1.21.11.jar" | cut -d' ' -f1) as the instance jar"
  local started=$(date +%s)
  HOME="$home" DISPLAY=:99 LIBGL_ALWAYS_SOFTWARE=1 VELO_NO_APP_UPDATE=true VELO_OFFLINE_ACCOUNT=IngameA \
    VELO_SERVER_URL="$BASE" VELO_AUTO_LAUNCH="$(basename "$inst")" \
    VELO_GAME_ARGS="--quickPlayMultiplayer|localhost:25565" \
    JAVA_TOOL_OPTIONS="$([ "$name" = ours ] && echo "-Dvelo.serverUrl=$BASE ") -Dvelo.home=$home/.velo-client -Dvelo.perfReportTest=60" \
    VELO_GAME_JVM_ARGS="-Dvelo.perfReportTest=60" \
    VELO_PERF_REPORT_TEST=60 \
    nohup "$exe" >"$work/launcher-$name.out" 2>&1 &
  local pid=$!
  local joined=0
  for i in $(seq 1 90); do
    if grep -q 'IngameA joined the game' "$work/server/server.log" 2>/dev/null; then joined=1; break; fi
    sleep 4
  done
  say "$name joined=$joined after $(( $(date +%s) - started ))s of launcher time"
  # Frames only count while the window is focused, and Xvfb has no window manager to focus anything. The Locker proof
  # does this too; without it the client plays for ten minutes and never reports.
  for i in $(seq 1 20); do
    win=$(DISPLAY=:99 xdotool search --name 'Minecraft' 2>/dev/null | head -1)
    if [ -n "$win" ]; then
      DISPLAY=:99 xdotool windowactivate --sync "$win" 2>/dev/null || true
      DISPLAY=:99 xdotool windowfocus "$win" 2>/dev/null && break
    fi
    sleep 2
  done
  say "$name launcher flag VELO_GAME_JVM_ARGS=-Dvelo.perfReportTest=60"
  for idir in "$home"/.velo-client/instances/*/; do
    [ -d "$idir" ] || continue
    mkdir -p "$idir/velo" "$idir/config/velo-client"
    printf '60' > "$idir/velo/perf-report-seconds.txt"
    printf '60' > "$idir/config/velo-client/perf-report-seconds.txt"
  done
  printf '60' > "$home/.velo-client/perf-report-seconds.txt"
  say "$name knob written to $(ls -d "$home"/.velo-client/instances/*/ 2>/dev/null | wc -l) instance(s)"
  say "$name focused window: ${win:-none} focus-now=$(DISPLAY=:99 xdotool getwindowfocus 2>/dev/null) name=$(DISPLAY=:99 xdotool getwindowname "$win" 2>/dev/null)"
  local log=""
  for i in $(seq 1 60); do
    log=$(find "$inst" -name latest.log -type f 2>/dev/null | head -1)
    [ -n "$log" ] && grep -q 'test report:' "$log" 2>/dev/null && break
    sleep 10
  done
  if [ -n "$log" ]; then
    cp "$log" "$work/logs/$name-latest.log" 2>/dev/null || true
    local line
    line=$(grep -o '\[Velo\] test report: .*' "$log" 2>/dev/null | tail -1)
    if [ -n "$line" ]; then
      say "$name REPORT $line"
      printf '%s\n' "${line#\[Velo\] test report: }" > "$work/$name-report.json"
    else
      say "$name REPORT MISSING - the client never logged a test report"
    fi
    grep -E 'Velo startup: game ready|Velo paths' "$log" 2>/dev/null | tail -2 >> "$proof"
  else
    say "$name REPORT MISSING - no latest.log found"
  fi
  pkill -f 'velo-launcher' 2>/dev/null || true
  pkill -f 'fabric-loader' 2>/dev/null || true
  sleep 8
}

run_phase ours "$OURJAR" 260
run_phase upstream "$UPJAR" 260

say "=== SIDE BY SIDE"
python3 - "$work" <<'PY' >> "$proof" 2>/dev/null || say "COMPARISON failed"
import json, sys, pathlib
w = pathlib.Path(sys.argv[1])
out = {}
for name in ("ours", "upstream"):
    p = w / (name + "-report.json")
    if not p.exists():
        out[name] = None
        continue
    try:
        out[name] = json.loads(p.read_text())
    except Exception:
        out[name] = None
fields = ("launchMs", "fpsAvg", "fpsLow", "heapMb", "mc", "mods")
print("%-10s %14s %14s" % ("metric", "ours", "upstream"))
for f in fields:
    a = out["ours"].get(f) if out["ours"] else "n/a"
    b = out["upstream"].get(f) if out["upstream"] else "n/a"
    print("%-10s %14s %14s" % (f, a, b))
PY
say "DONE - proof.txt and both logs are in the artifact"
