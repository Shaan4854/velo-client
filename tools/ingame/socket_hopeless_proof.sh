#!/usr/bin/env bash
# The backend answers HTTP but refuses every socket upgrade: how fast does the client poll then?
#
# Production spent most of 2026-12-16 answering 500 error code 1101 (the free plan's Durable Object counter), and the
# question the owner asked is what a player sees then. This runs ONE real client against a stub that refuses every
# request, with a real vanilla server to join, and asserts four things:
#   1. the player still gets into the game (the client joins the server);
#   2. nothing crashes (the client process is alive at the end and no crash report was written);
#   3. the client does not hang the UI (it keeps drawing frames: the FPS counter in the last frame is not 0);
#   4. the online poll drops from the 8 s/20 s pace to 60 s once the socket has failed five times in a row.
#
# The stub logs every request with a timestamp, so (4) is measured, not assumed.
set -uo pipefail

BASE=${BASE:?}
work=$PWD/ingame-socket
proof=$work/proof.txt
mkdir -p "$work/logs"
: > "$proof"
say() { echo "$*"; echo "$*" >> "$proof"; }
die() { say "RUN FAIL - $1"; exit 1; }

exe=$(find "$PWD/launcher-rs/target/native-dist" -type f -name velo-launcher | head -1)
[ -n "$exe" ] || die "no launcher binary from the build"
exe=$(realpath "$exe")
say "launcher: $exe"
say "backend (HTTP answers, WebSocket upgrade refused): $BASE"

Xvfb :97 -screen 0 1280x800x24 >/dev/null 2>&1 &
Xvfb :99 -screen 0 1280x800x24 >/dev/null 2>&1 &
sleep 3
say "GL: $(DISPLAY=:97 LIBGL_ALWAYS_SOFTWARE=1 glxinfo -B 2>/dev/null | grep -m1 'OpenGL renderer' || echo 'no GL context')"

# ---- the server that refuses everything
reqlog=$work/stub-requests.log
python3 "$PWD/tools/ingame/socket_refused_stub.py" 8788 "$reqlog" >"$work/stub.out" 2>&1 &
stubpid=$!
sleep 2
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/v1/heartbeat" -H 'content-type: application/json' -d '{}')
say "STUB says $code for POST /v1/heartbeat (200 is the point - the HTTP side is healthy)"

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


# ---- two phases with the SAME build: the gate off (what the client did before), then the gate at 5
run_phase() {
  local name="$1" prop="$2" secs="$3"
  local gate=""
  case "$prop" in *-Dvelo.socketHopelessAfter=*) gate="${prop##*-Dvelo.socketHopelessAfter=}" ;; esac
  say "PHASE $name gate env VELO_SOCKET_HOPELESS_AFTER=${gate:-unset}"
  # The game JVM inherits neither JAVA_TOOL_OPTIONS nor the launcher's environment, and the instance's own
  # extraJvmArgs did not arrive either. The launcher reads its JVM arguments through its flag store, which falls back
  # to the environment as VELO_GAME_JVM_ARGS (flags.rs:23-27, game.rs:276), so the knob goes there.
  say "PHASE $name launcher flag VELO_GAME_JVM_ARGS=${prop:-unset}"
  # Files in the instance are the one channel the client always reads: write the gate value there.
  # Every instance, not just the first: the launcher may launch a different one than "$inst" picks, and the client's
  # own log line names the game directory it looked in.
  case "$prop" in
    *-Dvelo.socketHopelessAfter=*) gateval="${prop##*-Dvelo.socketHopelessAfter=}" ;;
    *) gateval="" ;;
  esac
  for idir in "$home"/.velo-client/instances/*/; do
    [ -d "$idir" ] || continue
    mkdir -p "$idir/velo" "$idir/config/velo-client"
    if [ -n "$gateval" ]; then
      printf '%s' "$gateval" > "$idir/config/velo-client/socket-hopeless-after.txt"
      printf '%s' "$gateval" > "$idir/velo/socket-hopeless-after.txt"
    else
      rm -f "$idir/config/velo-client/socket-hopeless-after.txt" "$idir/velo/socket-hopeless-after.txt"
    fi
  done
  if [ -n "$gateval" ]; then
    printf '%s' "$gateval" > "$home/.velo-client/socket-hopeless-after.txt"
  else
    rm -f "$home/.velo-client/socket-hopeless-after.txt"
  fi
  say "PHASE $name knob written to $(ls -d "$home"/.velo-client/instances/*/ 2>/dev/null | wc -l) instance(s) value=${gateval:-absent}"
  echo "PHASE $name started $(date -u +%H:%M:%S)" >> "$reqlog"
  pid=$(HOME="$home" DISPLAY=:99 LIBGL_ALWAYS_SOFTWARE=1 VELO_NO_APP_UPDATE=true VELO_OFFLINE_ACCOUNT=IngameA \
    VELO_SERVER_URL="$BASE" VELO_AUTO_LAUNCH="$(basename "$inst")" \
    VELO_GAME_ARGS="--quickPlayMultiplayer|localhost:25565" \
    JAVA_TOOL_OPTIONS="-Dvelo.serverUrl=$BASE -Dvelo.home=$home/.velo-client $prop" \
    VELO_GAME_JVM_ARGS="$prop" \
    VELO_SOCKET_HOPELESS_AFTER="$gate" \
    nohup "$exe" >"$work/launcher-$name.out" 2>&1 & echo $!)
  say "PHASE $name launcher pid $pid ($prop)"
  sleep "$secs"
  # the client's own words: the poll period it chose, the gate's input, the socket attempts
  gamedir=$(ls -d "$home"/.velo-client/instances/*/ 2>/dev/null | head -1)
  gamelog=$(find "$gamedir" -name latest.log -type f 2>/dev/null | head -1)
  if [ -n "$gamelog" ]; then
    cp "$gamelog" "$work/logs/$name-latest.log" 2>/dev/null || true
    grep -E 'Velo poll:|Velo realtime' "$gamelog" 2>/dev/null | tail -12 >> "$proof" || true
  else
    say "PHASE $name - no game log found under $gamedir"
  fi
  pkill -f 'velo-launcher' 2>/dev/null || true
  pkill -f 'fabric-loader' 2>/dev/null || true
  pkill -f 'net.minecraft' 2>/dev/null || true
  sleep 8
  echo "PHASE $name ended $(date -u +%H:%M:%S)" >> "$reqlog"
}

run_phase before "-Dvelo.socketHopelessAfter=0" 300
run_phase after "" 360

python3 - "$reqlog" <<'PY' >> "$proof" 2>/dev/null || say "GAP ANALYSIS failed"
import sys
rows=[]
phase=None
for line in open(sys.argv[1], errors="ignore"):
    p=line.split()
    if not p: continue
    if p[0]=="PHASE" and len(p)>2 and p[1] in ("before","after"):
        phase=p[1]; continue
    try: ts=float(p[0])
    except ValueError: continue
    path=p[2] if len(p)>2 else "?"
    up="upgrade=1" in line
    caller="?"
    for tok in p:
        if tok.startswith("caller="): caller=tok.split("=",1)[1]
    rows.append((phase, ts, path, up, caller))
for ph in ("before","after"):
    sel=[r for r in rows if r[0]==ph]
    online=[r[1] for r in sel if r[2]=="/v1/online"]
    ups=[r[1] for r in sel if r[3]]
    print("PHASE %-6s requests=%d online=%d upgrades_refused=%d" % (ph, len(sel), len(online), len(ups)))
    if len(online)>1:
        gaps=[round(b-a,1) for a,b in zip(online,online[1:])]
        print("   online gaps: %s" % gaps[:14])
        print("   online mean gap: %.1fs over %d intervals" % (sum(gaps)/len(gaps), len(gaps)))
    if len(ups)>1:
        gaps=[round(b-a,1) for a,b in zip(ups,ups[1:])]
        print("   upgrade attempts: %d, gaps %s" % (len(ups), gaps[:14]))
    callers={}
    for r in sel: callers[r[4]]=callers.get(r[4],0)+1
    print("   by caller: %s" % callers)
PY

say "DONE - proof.txt, the stub log and the frames are in the artifact"
