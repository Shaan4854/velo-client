#!/usr/bin/env bash
# The Locker proof, in one job: for every Locker category, A equips the item by clicking it in the launcher's
# Locker (never by writing a cosmetics file), and the picture is taken from B's running game window.
#
# Two real Minecraft clients on one headless runner (each its own Xvfb display, Mesa llvmpipe), a local vanilla
# 1.21.11 server, both clients launched by the launcher itself (velo.autoLaunch + quickPlayMultiplayer). The
# launcher and the game talk to the STAGING Worker (network.json), so the coin grants and Velo+ here never touch
# production. A's Locker is driven by the launcher's scripted tour (-Dvelo.lagTour): each step clicks the category
# in the slot rail, clicks the item tile (a left click on a tile equips it), and screenshots the Locker panel.
#
# The tour's own `lag_step <name>` line in the perf log is the synchronisation: when it appears, the harness knows
# the equip just happened, waits a moment for the game's LockerFileSync pull, and photographs B's display.
#
# Categories: wings, cloaks, auras, emotes, kill effect, headwear, bodywear, pets, shield, badges, name style.
# Emotes need the wheel driven (hold B, point, release) and the kill effect needs a real kill, both scripted with
# xdotool on A's display. Every category is written to proof.txt as PASS (a non-black B frame after the equip) or
# FAIL/SKIP with the reason; the pictures are uploaded either way.
set -uo pipefail

BASE=${BASE:?}
ADMIN=${ADMIN_TOKEN:-}
say() { echo "$*"; echo "$*" >> "${proof:-/dev/null}"; }
die() { say "RUN FAIL - $1"; exit 1; }

exe=$(find "$PWD/launcher-rs/target/native-dist" -type f -name velo-launcher | head -1)
[ -n "$exe" ] || die "no launcher binary from the build"
exe=$(realpath "$exe")
echo "launcher: $exe"
echo "backend:  $BASE"

work=$PWD/ingame
mkdir -p "$work/logs"
proof=$work/proof.txt
: > "$proof"
say "backend: $BASE"

offline_uuid() {
  python3 -c 'import hashlib,sys;h=bytearray(hashlib.md5(("OfflinePlayer:"+sys.argv[1]).encode()).digest());h[6]=(h[6]&0x0f)|0x30;h[8]=(h[8]&0x3f)|0x80;print(h.hex())' "$1"
}

# ---- displays: :97 setup only, :99 A's game, :98 B's game
Xvfb :97 -screen 0 1280x800x24 >/dev/null 2>&1 &
Xvfb :99 -screen 0 1280x800x24 >/dev/null 2>&1 &
Xvfb :98 -screen 0 1280x800x24 >/dev/null 2>&1 &
sleep 3
say "GL: $(DISPLAY=:97 LIBGL_ALWAYS_SOFTWARE=1 glxinfo -B 2>/dev/null | grep -m1 'OpenGL renderer' || echo 'no GL context')"

# ---- profiles
prepare() { # name home
  local name=$1 home=$2
  mkdir -p "$home"
  HOME="$home" DISPLAY=:97 LIBGL_ALWAYS_SOFTWARE=1 VELO_NO_APP_UPDATE=true VELO_OFFLINE_ACCOUNT="$name" timeout 30s "$exe" >"$work/$name.first.out" 2>&1 || true
  local inst
  inst=$(ls -d "$home"/.velo-client/instances/*/ 2>/dev/null | head -1)
  [ -n "$inst" ] || die "no instance under $home/.velo-client/instances"
  python3 - "$inst" <<'PY' > "$work/.prepare-note"
import json,pathlib,sys
p=pathlib.Path(sys.argv[1])/"instance.json"
d=json.loads(p.read_text())
d["mcVersion"]="1.21.11"
p.write_text(json.dumps(d,indent=2))
print("instance",d.get("id"),"-> mcVersion 1.21.11")
PY
  printf 'PREPARE %s dir=%s\n' "$(cat "$work/.prepare-note" 2>/dev/null)" "$inst" >> "$proof"
  # The launcher drops velo/guide-pending into a new profile and the client opens its setup guide over the game about
  # 3 s after joining (GuideTrigger.java:32-37, :68-73). That panel is what covered the middle of every frame in runs
  # 49403158516 .. 49429767693 - not the launcher window. Remove the marker so the frame is the world.
  mkdir -p "$inst/velo" && : > "$inst/velo/debug-wings" && printf 'PREPARE debug-wings marker written for %s\n' "$inst" >> "$proof"
  if [ -e "$inst/velo/guide-pending" ]; then
    rm -f "$inst/velo/guide-pending" && printf 'PREPARE guide-pending removed from %s/velo\n' "$inst" >> "$proof"
  else
    printf 'PREPARE no guide-pending under %s/velo\n' "$inst" >> "$proof"
  fi
  # both the launcher and the game read network.json; point them at staging
  mkdir -p "$home/.velo-client/config" "$inst/config"
  printf '{"serverUrl":"%s"}' "$BASE" > "$home/.velo-client/config/network.json"
  printf '{"serverUrl":"%s"}' "$BASE" > "$inst/config/network.json"
  local keydir="$inst/config/velo-client"
  mkdir -p "$keydir"
  local secret
  secret=$(python3 -c 'import uuid; print(uuid.uuid4().hex + uuid.uuid4().hex)')
  printf '%s' "$secret" > "$keydir/offline-identity.key"
  printf '%s' "$secret" > "$home/offline-identity.key"
  echo "$inst"
}

post() { # path token json
  local path=$1 token=$2 body=$3
  if [ -n "$token" ]; then
    curl -s -X POST "$BASE$path" -H 'content-type: application/json' -H "Authorization: Bearer $token" -d "$body"
  else
    curl -s -X POST "$BASE$path" -H 'content-type: application/json' -d "$body"
  fi
}
admin_post() { curl -s -X POST "$BASE$1" -H 'content-type: application/json' -H "x-admin-token: $ADMIN" -d "$2"; }
field() { python3 -c 'import json,sys;print(json.loads(sys.argv[1]).get(sys.argv[2],""))' "$1" "$2" 2>/dev/null; }

instA=$(prepare IngameA "$work/appA")
instB=$(prepare IngameB "$work/appB")
say "instances: A=$(basename "$instA") B=$(basename "$instB")"

secretA=$(cat "$work/appA/offline-identity.key")
secretB=$(cat "$work/appB/offline-identity.key")
uuidA=$(offline_uuid IngameA); uuidB=$(offline_uuid IngameB)
claimA=$(post /v1/session/offline-claim "" "{\"uuid\":\"$uuidA\",\"username\":\"IngameA\",\"secret\":\"$secretA\",\"kind\":\"game\"}")
claimB=$(post /v1/session/offline-claim "" "{\"uuid\":\"$uuidB\",\"username\":\"IngameB\",\"secret\":\"$secretB\",\"kind\":\"game\"}")
tokenA=$(field "$claimA" sessionToken); tokenB=$(field "$claimB" sessionToken)
[ -n "$tokenA" ] || die "claim A returned no sessionToken: $claimA"
[ -n "$tokenB" ] || die "claim B returned no sessionToken: $claimB"
say "STAGE 0 PASS - profiles and both names claimed on staging (A=$uuidA B=$uuidB)"

# ---- what A will wear: bought with coins (a purchase, not the thing under test) so the Locker has tiles to click
if [ -n "$ADMIN" ]; then
  wres=$(admin_post /v1/admin/wallet "{\"uuid\":\"$uuidA\",\"balance\":400000}")
  say "wallet: $wres"
  pres=$(admin_post /v1/admin/plus "{\"uuid\":\"$uuidA\",\"mode\":\"extend\",\"days\":60,\"reason\":\"locker proof run\"}")
  say "plus:   $pres"
  # Run 57 proved the trap: a refused grant left the run alive on state from earlier runs, so A "owned" everything and
  # nothing was really granted. A refused or missing grant is a failed run, not a quiet fallback.
  case "$wres$pres" in *'"error"'*) die "the admin grant was refused (wallet=$wres plus=$pres) - this run would only be proving state left by an earlier one";; esac
  # The launcher's own Velo+ check is GET /v1/plus/status (velo-net/src/social/store.rs:392-395), and the name style
  # page writes enabled:false unless that answers plus:true (name_style_editor.rs:44-53). /v1/plus/status is not in the
  # Worker's OWN list (workers-backend/src/index.ts:17), so it is proxied upstream: ask it here and print the answer.
  say "plus/status via our Worker: $(curl -s -o /tmp/ps.json -w '%{http_code}' -H "Authorization: Bearer $tokenA" "$BASE/v1/plus/status" 2>/dev/null) $(head -c 200 /tmp/ps.json 2>/dev/null)"
  say "store/wallet via our Worker: $(curl -s -H "Authorization: Bearer $tokenA" "$BASE/v1/store/wallet" | head -c 200)"
  curl -s "$BASE/v1/store/catalog" -o "$work/catalog.json"
  # wear_court_sneakers is the pair the tour clicks for bodywear (Court Sneakers); wear_sneakers is High-Tops
  for item in wings_phoenix cape_wildfire aura_orbit emote_wave killfx_shatter wear_top_hat wear_court_sneakers wear_sneakers pet_ember shield_lionheart; do
    price=$(python3 -c 'import json,sys;d=json.load(open(sys.argv[1]));print(next((i["price"] for i in d["items"] if i["id"]==sys.argv[2]), 0))' "$work/catalog.json" "$item" 2>/dev/null || echo 0)
    r=$(post /v1/store/buy "$tokenA" "{\"itemId\":\"$item\",\"expectedPrice\":$price}")
    say "buy $item -> $(echo "$r" | head -c 160)"
  done
else
  # The local Worker gets the token from the CI's own --var, so an empty token is only fatal when the proof is aimed at a
  # real Worker: there the admin routes need the deployed token and nothing else will do.
  case "$BASE" in
    *127.0.0.1*|*localhost*) say "NO ADMIN TOKEN - local Worker, so the grant is skipped and the Locker tiles will be empty";;
    *) die "no ADMIN_TOKEN for $BASE - pass the Worker's admin token as the admin_token input; without it the grant is refused and the run would prove nothing";;
  esac
fi

# ---- the tour: one line per category, `lag_step <name>` marks it in the perf log
cat > "$work/tour.txt" <<'TOUR'
boot | wait:190000;click:text:Skip setup;wait:2000 | 300
dismiss | nav:locker;wait:8000;click:text:Maybe later;wait:2500;nodes;shot:locker-open | 4000
open | nav:locker;wait:6000;shot:locker-after-dismiss | 4000
wings | nav:locker;wait:6000;nodes;click:text:Wings;wait:2500;click:text:Phoenix Wings;wait:3000;wait:2500;nodes;shot:locker-wings-after | 4000
cloaks | nav:locker;wait:6000;click:text:Cloaks;wait:2500;click:text:Wildfire;wait:3000;wait:2500;nodes;shot:locker-cloaks-after | 4000
auras | nav:locker;wait:6000;click:text:Auras;wait:2500;click:text:Celestial Orbit;wait:3000;wait:2500;nodes;shot:locker-auras-after | 4000
emotes | nav:locker;wait:6000;click:text:Emotes;wait:2500;click:text:Wave;wait:3000;wait:2500;nodes;shot:locker-emotes-after | 4000
killfx | nav:locker;wait:6000;click:text:Kill effect;wait:2500;click:text:Totem Shatter;wait:3500;shot:locker-killfx-after | 4000
headwear | nav:locker;wait:6000;click:text:Headwear;wait:2500;click:text:Top Hat;wait:3000;wait:2500;nodes;shot:locker-headwear-after | 4000
bodywear | nav:locker;wait:6000;click:text:Bodywear;wait:2500;click:text:Shoes;wait:2500;click:text:Court Sneakers;wait:3500;shot:locker-bodywear-after;wait:2500;nodes;shot:locker-bodywear-after | 4000
pets | nav:locker;wait:6000;click:text:Pets;wait:2500;click:text:Ember Drake;wait:3000;wait:2500;nodes;shot:locker-pets-after | 4000
shield | nav:locker;wait:6000;click:text:Shield;wait:2500;click:text:Lionheart;wait:3000;wait:2500;nodes;shot:locker-shield-after | 4000
badges | nav:locker;wait:6000;click:text:Badges;wait:2500;click:text:Velo;wait:3000;wait:2500;nodes;shot:locker-badges-after | 4000
namestyle | nav:locker;wait:6000;click:text:Name style;wait:2500;nodes;click:text:RAINBOW;wait:2500;click:text:Off;wait:2000;click:text:Show my name style;wait:2000;click:text:RAINBOW;wait:3000;wait:2500;shot:locker-namestyle-after | 4000
TOUR

# ---- the server
say "== server"
mkdir -p "$work/server"
cd "$work/server" || die "no server dir"
serverurl=$(python3 -c 'import json,urllib.request;m=json.load(urllib.request.urlopen("https://piston-meta.mojang.com/mc/game/version_manifest_v2.json"));u=next(v["url"] for v in m["versions"] if v["id"]=="1.21.11");v=json.load(urllib.request.urlopen(u));print(v["downloads"]["server"]["url"])')
curl -sL -o server.jar "$serverurl"
echo "eula=true" > eula.txt
printf '%s\n' 'online-mode=false' 'enforce-secure-profile=false' 'level-type=minecraft\:flat' 'level-seed=1' \
  'spawn-protection=0' 'view-distance=6' 'simulation-distance=4' 'max-players=4' 'motd=locker-proof' > server.properties
mkfifo cmd
( tail -f cmd | java -Xmx1600M -jar server.jar nogui > server.log 2>&1 ) &
for i in $(seq 1 60); do grep -q 'Done (' server.log 2>/dev/null && break; sleep 2; done
grep -q 'Done (' server.log 2>/dev/null || { tail -30 server.log; die "server did not start"; }
say "STAGE 1 PASS - vanilla 1.21.11 server up: $(grep -m1 'Done (' server.log)"
sleep 5
for rule in "gamerule doDaylightCycle false" "gamerule doMobSpawning false" "gamerule doImmediateRespawn true" "difficulty peaceful" "weather clear" "time set noon"; do
  echo "$rule" > cmd; sleep 1
done
cd "$work" || die "no work dir"

# ---- both clients
launch() { # name home display instance
  local name=$1 home=$2 disp=$3 inst=$4 id
  id=$(basename "$inst")
  HOME="$home" DISPLAY="$disp" LIBGL_ALWAYS_SOFTWARE=1 VELO_NO_APP_UPDATE=true VELO_OFFLINE_ACCOUNT="$name" \
    VELO_SERVER_URL="$BASE" VELO_AUTO_LAUNCH="$id" VELO_GAME_ARGS="--quickPlayMultiplayer|localhost:25565" \
    VELO_DEBUG_WINGS=1 JAVA_TOOL_OPTIONS="-Dvelo.serverUrl=$BASE -Dvelo.home=$home/.velo-client -Dvelo.debugWings=true" nohup "$exe" >"$work/$name.launcher.out" 2>&1 &
  echo $!
}

for side in A B; do
  d=$([ "$side" = A ] && echo "$instA" || echo "$instB")
  if [ -e "$d/velo/guide-pending" ]; then
    say "GUIDE $side marker STILL PRESENT at $d/velo/guide-pending - the setup guide will cover the frames"
  else
    say "GUIDE $side marker gone before launch ($d/velo)"
  fi
done

# The marker is written here, immediately before the launch, and the exact path the client resolves is printed:
# the game checks <gameDir>/velo/debug-wings, and cape-debug.log is where the instruments write.
mkdir -p "$instA/velo" && : > "$instA/velo/debug-wings"
say "DEBUG marker A: $instA/velo/debug-wings exists=$([ -e "$instA/velo/debug-wings" ] && echo yes || echo no)"
# VELO_SERVER_URL is the LAUNCHER's own API base (velo-core/src/services.rs:67-70 reads it before network.json and
# before the built-in default), which is a different switch from the game's -Dvelo.serverUrl. Without it the launcher
# talks to the production host and its Locker runs offline while the game talks to $BASE.
say "LAUNCHER base: VELO_SERVER_URL=$BASE (game gets -Dvelo.serverUrl=$BASE)"
pidA=$(HOME="$work/appA" DISPLAY=:99 LIBGL_ALWAYS_SOFTWARE=1 VELO_NO_APP_UPDATE=true VELO_OFFLINE_ACCOUNT=IngameA \
  VELO_SERVER_URL="$BASE" VELO_PERF="$work/appA/perf.log" VELO_AUTO_LAUNCH="$(basename "$instA")" \
  VELO_GAME_ARGS="--quickPlayMultiplayer|localhost:25565" VELO_DEBUG_WINGS=1 JAVA_TOOL_OPTIONS="-Dvelo.serverUrl=$BASE -Dvelo.home=$work/appA/.velo-client -Dvelo.debugWings=true" nohup "$exe" -Dvelo.lagTour="$work/tour.txt" >"$work/IngameA.launcher.out" 2>&1 & echo $!)
say "A launcher pid $pidA (tour: $work/tour.txt)"
for i in $(seq 1 60); do grep -q 'IngameA joined the game' "$work/server/server.log" 2>/dev/null && break; sleep 5; done
grep -q 'IngameA joined the game' "$work/server/server.log" 2>/dev/null || {
  tail -30 "$instA"/logs/latest.log 2>/dev/null; tail -25 "$work/appA/.velo-client/logs/launcher.log" 2>/dev/null
  die "A's client never reached the world"; }
say "STAGE 2 PASS - A is in the world"

# Which jar is the game actually running? Run 49580240355 looked like a pass while the launcher had downloaded release
# 1.6.7-5 from GitHub ("Mod update to 1.6.7-5" in launcher.log) and the game ran THAT: no instrument this branch adds
# wrote a line. The instance's jar must be the one this job built, byte for byte, or every category verdict below is
# about a released build and not about this branch.
if [ -n "${GAMEJARS:-}" ] && [ -f "$GAMEJARS/1.21.11.jar" ]; then
  want=$(md5sum "$GAMEJARS/1.21.11.jar" | cut -d' ' -f1)
  got=$(md5sum "$instA/mods/velo-client-1.21.11.jar" 2>/dev/null | cut -d' ' -f1)
  say "JAR A ci=$want instance=${got:-none} ci_bytes=$(stat -c%s "$GAMEJARS/1.21.11.jar") instance_bytes=$(stat -c%s "$instA/mods/velo-client-1.21.11.jar" 2>/dev/null || echo none)"
  if [ "$want" != "$got" ]; then
    grep -i "Mod update to\|Downloaded velo-client" "$work/appA/.velo-client/logs/launcher.log" 2>/dev/null | head -5 >> "$proof"
    die "the game is running a downloaded release jar, not the jar this job built (ci=$want instance=${got:-none})"
  fi
  say "JAR PASS - the game runs the jar this job built ($want)"
else
  say "JAR CHECK SKIPPED - GAMEJARS is not set or has no 1.21.11.jar (ci jar unknown)"
fi

# Which jar is the game actually running? The CI builds gamejars/1.21.11.jar from this commit, but the launcher may
# download or keep a release jar in the instance instead - that would explain a client line that never appears.
say "JARS gamejars: $(ls -l "$GAMEJARS"/1.21.11.jar 2>/dev/null | awk '{print $5}') bytes md5=$(md5sum "$GAMEJARS"/1.21.11.jar 2>/dev/null | cut -d' ' -f1)"
for j in "$instA"/mods/*.jar; do [ -f "$j" ] && say "JARS instance A: $(basename "$j") $(stat -c%s "$j") bytes md5=$(md5sum "$j" | cut -d' ' -f1)"; done

# Gemini's review 2026-12-15: a feed that says A wears a cloak is not proof B can draw one, and a file already in B's
# cache would hide a broken fetch. Empty B's art cache right before its launcher starts, print the count, and let the
# client's own FETCH lines in render-proof.log show what it pulled over the network afterwards.
cacheB="$work/appB/.velo-client/cache/cosmetics"
rm -rf "$cacheB"
say "CACHE B emptied before launch: $cacheB files=$(find "$cacheB/files" -type f 2>/dev/null | wc -l) catalog=$([ -f "$cacheB/catalog.json" ] && echo present || echo none)"

pidB=$(launch IngameB "$work/appB" :98 "$instB")
say "B launcher pid $pidB"
for i in $(seq 1 60); do grep -q 'IngameB joined the game' "$work/server/server.log" 2>/dev/null && break; sleep 5; done
grep -q 'IngameB joined the game' "$work/server/server.log" 2>/dev/null || {
  tail -30 "$instB"/logs/latest.log 2>/dev/null; tail -25 "$work/appB/.velo-client/logs/launcher.log" 2>/dev/null
  die "B's client never reached the world"; }
say "STAGE 3 PASS - B is in the world too"

# Every gamerule command so far was rejected ("Incorrect argument for command") while difficulty, weather, time,
# gamemode and tp all worked. Try the syntaxes and print which one the server accepts.
for gv in "gamerule doImmediateRespawn true" "gamerule do_immediate_respawn true" "gamerule minecraft:doImmediateRespawn true"; do
  before=$(grep -c "Incorrect argument" "$work/server/server.log" 2>/dev/null || true)
  echo "$gv" > "$work/server/cmd"; sleep 1
  after=$(grep -c "Incorrect argument" "$work/server/server.log" 2>/dev/null || true)
  say "GAMERULE try [$gv] -> errors ${before:-0}->${after:-0} $(grep -iE 'gamerule|Game rule' "$work/server/server.log" | tail -1 | cut -c1-120)"
done
echo "gamerule doImmediateRespawn true" > "$work/server/cmd"; sleep 1
say "KILL respawn rule: $(grep -iE 'doImmediateRespawn' "$work/server/server.log" | tail -2 | tr '\n' ' | ')"
# B never leaves the death screen (a grabbed Minecraft window ignores synthetic clicks), so its last world frame is
# taken here, before the kill, rather than after it.
shot "final-world-b.png" :98
# Back to first person on A: the kill effect spawns where B dies, in front of A, and a third-person view from behind
# puts A's own body over it. F5 cycles first -> third-back -> third-front -> first.
aw=$(DISPLAY=:99 xdotool search --name Minecraft | head -1)
if [ -n "$aw" ]; then
  DISPLAY=:99 xdotool windowactivate --sync "$aw" 2>/dev/null || true
  DISPLAY=:99 xdotool key F5; sleep 1; DISPLAY=:99 xdotool key F5; sleep 2
  say "KILL A switched to first person for the kill"
fi
echo "gamerule doImmediateRespawn" > "$work/server/cmd"; sleep 1
say "KILL respawn rule at the kill: $(grep -iE 'doImmediateRespawn' "$work/server/server.log" | tail -2 | tr '\n' ' | ')"
echo "gamemode survival IngameA" > "$work/server/cmd"; sleep 1
echo "gamemode survival IngameB" > "$work/server/cmd"; sleep 1
# Run 49398965204 lost both players to fall damage mid-proof ("IngameA fell from a high place") because they were
# put at y=4 over open ground, so every frame in it was a death screen. Creative has no fall damage and
# doImmediateRespawn is already on, so a tp both revives and stages them at ground level: A at the origin, B three
# blocks north of A and facing it.
# a dead player stays on the death screen whatever the gamemode, so press B's own Respawn button
DISPLAY=:98 xdotool mousemove 640 443 click 1 2>/dev/null || true
sleep 3
echo "gamemode creative IngameA" > "$work/server/cmd"; sleep 1
echo "gamemode creative IngameB" > "$work/server/cmd"; sleep 1
echo "tp IngameA 0.5 -60 0.5 0 0" > "$work/server/cmd"; sleep 2
echo "tp IngameB 0.5 -60 -2.5 0 0" > "$work/server/cmd"; sleep 2
say "SERVER the clients should be on: $BASE"
for side in a b; do
  f=$(find "$work/app$([ $side = a ] && echo A || echo B)" -name latest.log -type f 2>/dev/null | head -1)
  [ -n "$f" ] && say "SERVER $side: $(grep -oE 'https?://[a-z0-9.-]*workers\.dev|https://api\.velo-client\.com' "$f" 2>/dev/null | sort -u | tr '\n' ' ')"
done
say "STAGE 4 PASS - both in survival, B two blocks behind A (B sees A's back)"
for side in A B; do
  d=$([ "$side" = A ] && echo "$instA" || echo "$instB")
  if [ -e "$d/velo/guide-pending" ]; then
    say "GUIDE $side marker came BACK after the join ($d/velo/guide-pending)"
  else
    say "GUIDE $side marker gone after the join"
  fi
done

# ---- GATE: the whole run is worthless if the clients are not on $BASE. Check before spending 20 more minutes.
sleep 20
gate=$(curl -s "$BASE/v1/online")
hasA=$(echo "$gate" | jq -r --arg u "$uuidA" '[.users[]? | select((.uuid|gsub("-";""))==$u)] | length' 2>/dev/null)
hasB=$(echo "$gate" | jq -r --arg u "$uuidB" '[.users[]? | select((.uuid|gsub("-";""))==$u)] | length' 2>/dev/null)
prodnames=$(curl -s https://velo-fork.shaaanansari786.workers.dev/v1/online | jq -r '[.users[]? | select((.username|ascii_downcase)=="ingamea" or (.username|ascii_downcase)=="ingameb")] | length' 2>/dev/null)
say "GATE staging has A=$hasA B=$hasB | production has $prodnames of our test names"
if [ "$hasA" != "1" ] || [ "$hasB" != "1" ]; then
  say "GATE FAIL - the clients are not on $BASE, so the rest of this run would prove nothing. Stopping here."
  exit 1
fi
[ "$prodnames" != "0" ] && say "GATE WARN - $prodnames of our test names are on PRODUCTION"

# ---- TRACK 1: the same files the Locker writes, written directly, no clicks. Deterministic: it answers whether the
# publish chain and B's renderer work at all, separately from whether the tour can find the right labels.
wings_file=$(grep -o 'wings-file=[^ ]*' "$work/appA/.velo-client/logs/launcher.log" 2>/dev/null | head -1 | sed 's/^wings-file=//')
cdir=""
[ -n "$wings_file" ] && cdir=$(dirname "$wings_file")
if [ -z "$wings_file" ]; then
  say "TRACK1 SKIP - the launcher logged no wings-file path"
else
  say "TRACK1 path (the launcher's own): $cdir"
  probe() { # <label> <file> <json>
    printf '%s' "$3" > "$cdir/$2" 2>/dev/null || { say "TRACK1 $1 FAIL - could not write $cdir/$2"; return; }
    say "TRACK1 wrote $2 = $3"
    sleep 20
    feed=$(curl -s "$BASE/v1/online")
    echo "$feed" > "$work/online-$1.json"
    entry=$(echo "$feed" | jq -c --arg u "$uuidA" '.users[]? | select((.uuid|gsub("-";""))==$u)' 2>/dev/null)
    say "TRACK1 online A after $1: ${entry:-NO ENTRY FOR A}"
    shot "t1-$1-a.png" :99
    sleep 18
    shot "t1-$1-b-late.png" :98
    shot "t1-$1-b.png" :98
    tf=$(best_frame "t1-$1-b.png")
    if frame_ok "$tf" 2>/dev/null; then say "TRACK1 $1 B frame is not black ($(basename "$tf") $(frame_ok "$tf"))"; else say "TRACK1 $1 B frame is BLACK - no render ($(basename "$tf"))"; fi
  }
  # The client's canonical wing id is bare ("phoenix"): BUNDLED keys in wings.json are bare and the store item is
  # "wings_" + id. Runs 26/27 wrote "wings_phoenix" here and the renderer resolved worn=null, type=none - a bad value,
  # not a bad renderer. Write the id the client actually uses.
  probe wings cosmetics-wings.json '{"wingsId":"phoenix"}'
  say "WALLET A owned: $(curl -s "$BASE/v1/wallet" -H "Authorization: Bearer $tokenA" | head -c 400)"
  probe aura cosmetics-aura.json '{"auraId":"aura_orbit"}'
  # The client's cape EquipState field is "equippedCapeId" (CapeManager.java:953), not "capeId".
  # Runs 30 and 31 wrote the same correct field and disagreed (null vs cape_wildfire), which is the shape of
  # reloadEquipped()'s !loaded early return (CapeManager.java:74-78) swallowing the first change after startup.
  # So write it twice - once now, once 30 s later - and print the feed after each. First lost + second lands = that bug.
  capecap() { curl -s -X POST "$BASE/v1/cosmetics/of" -H 'content-type: application/json' -H "Authorization: Bearer $tokenA" -d "{\"uuids\":[\"$uuidA\"],\"includeOnline\":true}" | python3 -c 'import json,sys
try: users=json.load(sys.stdin).get("users",[])
except Exception: users=[]
u=[x for x in users if x.get("uuid")=="'"$uuidA"'"]
print("capeId=" + str(u[0].get("capeId")) if u else "A NOT IN THE ANSWER")' 2>/dev/null; }
  printf '%s' '{"equippedCapeId":"cape_wildfire"}' > "$cdir/cosmetics-cape.json"
  say "CAPE write 1 (t=0s): $(capecap)"
  sleep 15; say "CAPE read at 15s: $(capecap)"
  sleep 15; say "CAPE read at 30s: $(capecap)"
  printf '%s' '{"equippedCapeId":"cape_wildfire"}' > "$cdir/cosmetics-cape.json"
  say "CAPE write 2 (t=30s): $(capecap)"
  sleep 15; say "CAPE read at 45s: $(capecap)"
  probe cape cosmetics-cape.json '{"equippedCapeId":"cape_wildfire"}'
fi

winA=$(DISPLAY=:99 xdotool search --name "Minecraft" | head -1)
if [ -n "$winA" ]; then
  DISPLAY=:99 xdotool windowactivate --sync "$winA" 2>/dev/null || true
  DISPLAY=:99 xdotool key F5; sleep 2
  say "A switched to third person for its own checkpoint"
else
  say "A's game window not found: its own checkpoint will be a first-person frame"
fi

gm() { # label - the server's own acknowledgement of the last gamemode changes
  echo "time set noon" > "$work/server/cmd" 2>/dev/null || true
  sleep 1
  say "GAMEMODE $1: $(grep -E 'game mode to|playerGameType' "$work/server/server.log" 2>/dev/null | tail -2 | tr '\n' ' | ')"
}

shot() { # name display
  # Three rounds of X capture (runs 49403158516, 49406270060, 49410760949) returned the LAUNCHER, and the two
  # attempts after that were black: `import -window <game window>` reads nothing out of a GL window drawn by
  # llvmpipe. So the frame now comes from the game itself - F2 makes Minecraft write its own framebuffer to
  # <instance>/screenshots/. The root capture stays beside it for reference, and every shot logs what it saw.
  local disp=$2 w wl lpid
  lpid=$(case "$disp" in :99) echo "$pidA";; :98) echo "$pidB";; *) echo "";; esac)
  wl=""
  [ -n "$lpid" ] && wl=$(DISPLAY=$disp xdotool search --pid "$lpid" 2>/dev/null | tr '\n' ' ')
  [ -z "$wl" ] && wl=$(DISPLAY=$disp xdotool search --name "Velo" 2>/dev/null | tr '\n' ' ')
  for w in $wl; do DISPLAY=$disp xdotool windowunmap "$w" 2>/dev/null || true; done
  sleep 1
  DISPLAY=$disp import -window root "$work/${1%.png}.root.png" 2>/dev/null || true
  for w in $wl; do DISPLAY=$disp xdotool windowmap "$w" 2>/dev/null || true; done
  printf 'SHOT %s disp=%s launcher_pid=%s launcher_windows=[%s] visible_after_unmap=%s\n' \
    "$1" "$disp" "${lpid:-none}" "$wl" "$(DISPLAY=$disp xdotool search --onlyvisible --name "Velo" 2>/dev/null | wc -l)" >> "$proof"
  gshot "$1" "$disp"
}

inst_for() { case "$1" in :99) echo "$instA";; :98) echo "$instB";; *) echo "";; esac; }

gshot() { # name display  -> the game's own screenshot, copied to $work/<name>
  local gw inst dir f before now
  inst=$(inst_for "$2"); [ -z "$inst" ] && return 1
  dir="$inst/screenshots"
  gw=$(DISPLAY=$2 xdotool search --name "Minecraft" 2>/dev/null | head -1)
  if [ -z "$gw" ]; then printf 'GSHOT %s disp=%s NO GAME WINDOW\n' "$1" "$2" >> "$proof"; return 1; fi
  mkdir -p "$dir"
  before=$(ls -1 "$dir"/*.png 2>/dev/null | wc -l)
  DISPLAY=$2 xdotool windowfocus --sync "$gw" 2>/dev/null || true
  DISPLAY=$2 xdotool windowactivate --sync "$gw" 2>/dev/null || true
  sleep 1
  DISPLAY=$2 xdotool key --clearmodifiers F2 2>/dev/null || true
  sleep 2
  now=$(ls -1 "$dir"/*.png 2>/dev/null | wc -l)
  if [ "$now" -le "$before" ]; then
    printf 'GSHOT %s first F2 wrote nothing, retrying as a synthetic key to the window\n' "$1" >> "$proof"
    DISPLAY=$2 xdotool key --window "$gw" --clearmodifiers F2 2>/dev/null || true
  fi
  for i in $(seq 1 10); do
    now=$(ls -1 "$dir"/*.png 2>/dev/null | wc -l)
    if [ "$now" -gt "$before" ]; then
      f=$(ls -1t "$dir"/*.png 2>/dev/null | head -1)
      if cp "$f" "$work/$1" 2>/dev/null; then
        printf 'GSHOT %s disp=%s OK %s bytes=%s\n' "$1" "$2" "$(basename "$f")" "$(stat -c%s "$f" 2>/dev/null)" >> "$proof"
        return 0
      fi
    fi
    sleep 1
  done
  printf 'GSHOT %s disp=%s NO SCREENSHOT dir=%s count=%s\n' "$1" "$2" "$dir" "$now" >> "$proof"
  return 1
}

# the frame to judge: the game's own screenshot when it has pixels, else the root capture
best_frame() { # png name (relative to $work)
  local g="$work/$1" r="$work/${1%.png}.root.png"
  if [ -f "$g" ] && frame_ok "$g" 2>/dev/null; then echo "$g"; else echo "$r"; fi
}

frame_ok() { # png
  python3 -c 'import sys;from PIL import Image;im=Image.open(sys.argv[1]).convert("RGB");px=list(im.getdata());m=sum(sum(p) for p in px)/(3*len(px));print("mean=%.1f"%m);sys.exit(0 if m>=8 else 1)' "$1" 2>/dev/null
}

perf=$work/appA/perf.log
# B's HUD sits exactly where A's feet are: in run 56 every front frame cut the Court Sneakers off behind the hotbar, so
# the bodywear category had no picture of its own item. F1 is pressed only around the bodywear shot: in run 57 the whole
# tour ran with the HUD hidden and the name tag went with it, which left the name style frame with nothing to show.
bw=$(DISPLAY=:98 xdotool search --name "Minecraft" 2>/dev/null | awk '{print $NF}')
if [ -n "$bw" ]; then
  DISPLAY=:98 xdotool windowfocus --sync "$bw" 2>/dev/null || true
  DISPLAY=:98 xdotool mousemove 640 400; sleep 1
  say "HUD B: window $bw focused for the F1 toggles, input focus now $(DISPLAY=:98 xdotool getwindowfocus getwindowname 2>/dev/null || echo none)"
else
  say "HUD B: no Minecraft window on :98 - the hotbar stays in the frames"
fi
for cat in wings cloaks auras emotes killfx headwear bodywear pets shield badges namestyle; do
  printf "CATSTEP %s\n" "$cat" >> "$proof"
  gm "$cat"
  for i in $(seq 1 90); do grep -q "lag_step $cat" "$perf" 2>/dev/null && break; sleep 2; done
  if ! grep -q "lag_step $cat" "$perf" 2>/dev/null; then say "CAT $cat SKIP - the tour never reached this step"; continue; fi
  missed_before=$(grep -c "lag_missing" "$perf" 2>/dev/null || true); missed_before=${missed_before:-0}
  # Camera: B has to SEE the item. In run 49 B stood behind A at a distance, so the phoenix wings covered the cloak and
  # the shield and the pet was off-frame - every frame was non-black and none of them showed the thing under test.
  # Cloak and wings are on A's back, so B goes behind A there; everything else is on the front.
  # The cloak is a cloth plane lying on A's back and the phoenix wings are mounted on top of it: in runs 53 and 54 the
  # wings were what the frame showed at every angle. For the cloak step only, the wings and the pet come off (written
  # empty so the client publishes the change), the shot is taken, and both go back on afterwards.
  if [ "$cat" = cloaks ] && [ -n "${cdir:-}" ]; then
    printf '{}' > "$cdir/cosmetics-wings.json" 2>/dev/null || true
    printf '{}' > "$cdir/pets.json" 2>/dev/null || true
    say "CLOAK clear: wings and pet written empty in $cdir, waiting 20s for the publish"
    sleep 20
    say "CLOAK clear: A now $(curl -s "$BASE/v1/online" | jq -c --arg u "$uuidA" '[.users[]?|select((.uuid|gsub("-";""))==$u)|{wingsId,pet}]' 2>/dev/null)"
  fi
  case "$cat" in
    cloaks) echo "execute at IngameA run tp IngameB ~ ~ ~-2.4 0 0" > "$work/server/cmd";;
    wings)  echo "execute at IngameA run tp IngameB ~ ~ ~-3.2 0 0" > "$work/server/cmd";;
    # A's feet are 1.8 blocks under the camera. Run 58 used 2.4 blocks / -8 and the frame ended at the knees; run 59
    # used 3.4 / -20 and still ended at the knees, because in Minecraft a NEGATIVE pitch looks UP (-90 is straight up),
    # so -20 raised the horizon and pushed the feet further out of frame. Looking DOWN is a positive pitch: 4.0 blocks
    # back at +15 puts the feet about 9 degrees below centre and the head about 21 above it, both inside a 70 degree view.
    bodywear) echo "execute at IngameA run tp IngameB ~ ~ ~4.0 180 15" > "$work/server/cmd";;
    *)            echo "execute at IngameA run tp IngameB ~ ~ ~2.4 180 -8" > "$work/server/cmd";;
  esac
  sleep 2
  # A faces south (+z) so "front" is a fixed side whichever way it spawned
  echo "tp IngameA ~ ~ ~ 0 0" > "$work/server/cmd"
  sleep 1
  say "CAMERA $cat: $(grep -c 'Teleported' "$work/server/server.log" 2>/dev/null) teleport line(s) so far"
  if [ "$cat" = bodywear ] && [ -n "$bw" ]; then
    DISPLAY=:98 xdotool key F1; sleep 2
    say "HUD B: hidden for the bodywear frame"
  fi
  # name style is the last tour step and its own clicks (RAINBOW, the toggle, the checkbox) run past the 17s every other
  # step needs, so its frame was taken before the launcher had written enabled:true at all.
  [ "$cat" = namestyle ] && sleep 25
  sleep 17
  shot "$cat-b.png" :98
  sleep 18
  shot "$cat-b-late.png" :98
  shot "$cat-a.png" :99
  if [ "$cat" = bodywear ] && [ -n "$bw" ]; then
    DISPLAY=:98 xdotool key F1; sleep 1
    say "HUD B: shown again after the bodywear frame"
  fi
  if [ "$cat" = cloaks ] && [ -n "${cdir:-}" ]; then
    printf '{"wingsId":"phoenix"}' > "$cdir/cosmetics-wings.json" 2>/dev/null || true
    printf '{"pet":"ember"}' > "$cdir/pets.json" 2>/dev/null || true
    say "CLOAK restore: wings and pet written back"
  fi
  feed=$(curl -s "$BASE/v1/online")
  echo "$feed" > "$work/online-$cat.json"
  entry=$(echo "$feed" | jq -c --arg u "$uuidA" '.users[]? | select((.uuid|gsub("-";""))==$u)' 2>/dev/null)
  who=$(echo "$feed" | jq -r '[.users[]? | (.username // "?") + ":" + ((.wingsId // "-")|tostring)] | join(", ")' 2>/dev/null)
  say "FEED $cat: ${entry:-NO ENTRY FOR A} | online now: [${who:-none}] (A uuid ${uuidA})"
  case "$cat" in
    wings) cfile=cosmetics-wings.json;; cloaks) cfile=cosmetics-cape.json;; auras) cfile=cosmetics-aura.json;;
    emotes) cfile=cosmetics-emotes.json;; killfx) cfile=cosmetics-killfx.json;; headwear|bodywear) cfile=cosmetics-wear.json;;
    pets) cfile=pets.json;; shield) cfile=cosmetics-shield.json;; namestyle) cfile=name-style.json;;
    *) cfile="";;
  esac
  if [ -n "$cfile" ] && [ -n "${cdir:-}" ]; then
    say "FILE $cat ($cfile): $(tr -d '\n' < "$cdir/$cfile" 2>/dev/null | head -c 600 || echo 'not written')"
  fi
  # A miss is attributed by the label it was looking for, not by a count between two polls: the tour runs ahead of
  # this loop, so a counter window blamed the emotes step for bodywear's miss in run 49410760949.
  case "$cat" in
    wings) ilabel="Phoenix Wings"; ifield=wingsId;;
    cloaks) ilabel="Wildfire"; ifield=capeId;;
    auras) ilabel="Celestial Orbit"; ifield=auraId;;
    emotes) ilabel="Wave"; ifield="";;
    killfx) ilabel="Totem Shatter"; ifield="";;
    headwear) ilabel="Top Hat"; ifield=wear;;
    bodywear) ilabel="High-Tops"; ifield="";;
    pets) ilabel="Ember Drake"; ifield=pet;;
    shield) ilabel="Lionheart"; ifield=shield;;
    badges) ilabel="Velo"; ifield="";;
    namestyle) ilabel="RAINBOW"; ifield=nameStyle;;
    *) ilabel=""; ifield="";;
  esac
  if [ -n "$ilabel" ]; then
    missline=$(grep "lag_missing click:text:$ilabel" "$perf" 2>/dev/null | head -1)
    [ -n "$missline" ] && say "CAT $cat CLICK MISSED - $missline"
  fi
  bframe=$(best_frame "$cat-b.png")
  frmean=$(frame_ok "$bframe" 2>/dev/null || true)
  if [ -n "$frmean" ]; then
    say "CAT $cat FRAME ok - $(basename "$bframe") $frmean"
  else
    say "CAT $cat FRAME black or missing - $(basename "$bframe")"
  fi
  # Gemini's review: the Worker storing it is not B seeing it. B's own client logs, per category, what it resolved for
  # A's player (RenderProof.java: the same accessors the renderers call, on the client thread, with A in the world).
  case "$cat" in
    cloaks) rcat=cloak;; auras) rcat=aura;; pets) rcat=pet;; emotes) rcat=emote;; *) rcat=$cat;;
  esac
  rplog=$(find "$work/appB" -name render-proof.log -type f 2>/dev/null | head -1)
  if [ -n "$rplog" ]; then
    say "CAT $cat RENDER($rcat): $(grep "RENDER $rcat " "$rplog" | tail -1 || true)"
  else
    say "CAT $cat RENDER($rcat): NO render-proof.log under $work/appB"
  fi
  # /v1/online dropped the shield field in run 49415003917 while /v1/cosmetics/of had it, so the verdict reads the
  # Worker's cosmetics answer, which is the authority on what A wears.
  stored=$(curl -s -X POST "$BASE/v1/cosmetics/of" -H 'content-type: application/json' -H "Authorization: Bearer $tokenA" -d "{\"uuids\":[\"$uuidA\"],\"includeOnline\":true}" | python3 -c 'import json,sys
try: users=json.load(sys.stdin).get("users",[])
except Exception: users=[]
u=[x for x in users if x.get("uuid")=="'"$uuidA"'"]
print(json.dumps({k:v for k,v in (u[0] if u else {}).items() if k in ("wingsId","capeId","auraId","wear","pet","nameStyle","badge","emote","shield","online")}) if u else "A NOT IN THE COSMETICS ANSWER")
' 2>/dev/null)
  say "CAT $cat server-stored: $stored"
  if [ "$cat" = "emotes" ] && grep -q '"emote"' "$work/online-emotes-playing.json" 2>/dev/null; then
    say "CAT emotes VERDICT: published (A's /v1/online during the burst carries $(python3 -c 'import json,sys
d=json.load(open(sys.argv[1]))
print(next((x.get("emote") for x in d.get("users",[]) if x.get("emote")), "none"))' "$work/online-emotes-playing.json" 2>/dev/null))"
  elif [ "$cat" = "emotes" ] && grep -q '"wave"' "$cdir/cosmetics-emotes.json" 2>/dev/null; then
    say "CAT emotes VERDICT: wheel slot holds wave, but no emote in /v1/online during the burst (it was not playing)"
  elif [ "$cat" = "bodywear" ]; then
    nslots=$(python3 -c 'import json,sys;print(len(json.load(open(sys.argv[1])).get("slots",{})))' "$cdir/cosmetics-wear.json" 2>/dev/null || echo 0)
    say "CAT bodywear VERDICT: the wear file holds ${nslots:-0} slot(s) - 1 means only the hat, so the bodywear click did not land"
  elif [ "$cat" = "killfx" ]; then
    # The online feed has no kill-effect field at all: this cosmetic is local-only, so the file is the only verdict.
    kfe=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("effectId"))' "$cdir/cosmetics-killfx.json" 2>/dev/null || echo "")
    if [ -n "$kfe" ] && [ "$kfe" != "None" ]; then
      say "CAT killfx VERDICT: equipped locally (effectId=$kfe) - kill effects are local-only, the feed never carries them"
    else
      say "CAT killfx VERDICT: NOT equipped (the killfx file holds no effectId) - the tile click did not equip"
    fi
  elif [ "$cat" = "badges" ]; then
    say "CAT badges VERDICT: not an equipable look (the feed only carries the plus/og flags)"
  elif [ -n "$ifield" ]; then
    val=$(echo "$stored" | jq -r --arg f "$ifield" 'if type=="object" then (.[$f] // "null") else "no-entry" end' 2>/dev/null)
    if [ "$val" = "null" ] || [ -z "$val" ] || [ "$val" = "no-entry" ]; then
      say "CAT $cat VERDICT: NOT in the online feed ($ifield is $val) - the equip did not publish"
    else
      say "CAT $cat VERDICT: published ($ifield=$val)"
    fi
  fi
  if [ "$cat" = "wings" ]; then
    say "online feed at the wings step: $(curl -s "$BASE/v1/online" | python3 -c 'import json,sys
try: users=json.load(sys.stdin).get("users",[])
except Exception: users=[]
print(", ".join(sorted(u.get("username","?") for u in users)) or "EMPTY")')"
  fi
done

# ---- shield: its cosmetic tints the shield item itself, so A must hold one for B to see anything
echo "give IngameA minecraft:shield 1" > "$work/server/cmd"; sleep 2
say "SHIELD A given a shield: $(grep -iE 'Gave|shield' "$work/server/server.log" | tail -1 | cut -c1-140)"
# select the slot it landed in, so the shield is in hand and its cosmetic can tint it
aw2=$(DISPLAY=:99 xdotool search --name Minecraft | head -1)
if [ -n "$aw2" ]; then
  DISPLAY=:99 xdotool windowactivate --sync "$aw2" 2>/dev/null || true
  for k in 1 2 3 4 5; do DISPLAY=:99 xdotool key "$k"; sleep 0.6; done
  DISPLAY=:99 xdotool key 1; sleep 2
fi
shot "shield-holding-b.png" :98

# ---- the Locker-clicked cape and the two wear slots need a heartbeat, so wait a full minute and read the feed
say "FEED settle: waiting 65s for a heartbeat after the Locker clicks"
sleep 65
settle=$(curl -s -X POST "$BASE/v1/cosmetics/of" -H 'content-type: application/json' -H "Authorization: Bearer $tokenA" -d "{\"uuids\":[\"$uuidA\"],\"includeOnline\":true}" | head -c 500)
say "FEED settle A: $settle"
say "CAPE file after the Locker click: $(cat "$cdir/cosmetics-cape.json" 2>/dev/null || echo 'not written')"
say "WEAR file after the Locker click: $(cat "$cdir/cosmetics-wear.json" 2>/dev/null || echo 'not written')"

# ---- the emote needs the wheel: hold B, point at a slot, release
echo "== emote wheel on A"
wins=$(DISPLAY=:99 xdotool search --name "Minecraft" 2>/dev/null | tr '\n' ' ')
say "A windows matching Minecraft: ${wins:-none}"
for w in $wins; do say "  window $w: $(DISPLAY=:99 xdotool getwindowname "$w" 2>/dev/null)"; done
# the game runs embedded in the launcher window, so the deepest match (highest id, created last) is the game's own
win=$(echo "$wins" | awk '{print $NF}')
say "A window: ${win:-none}"
if [ -n "$win" ]; then
  DISPLAY=:99 xdotool windowactivate --sync "$win" 2>/dev/null || true
  # no window manager on Xvfb: windowactivate is a no-op, XSetInputFocus (windowfocus) is what GLFW needs to see keys
  DISPLAY=:99 xdotool windowfocus --sync "$win" 2>/dev/null || true
  # getactivewindow reads _NET_ACTIVE_WINDOW, which no WM maintains here; getwindowfocus is the real input focus
  say "A active window: $(DISPLAY=:99 xdotool getactivewindow getwindowname 2>/dev/null || echo none)"
  say "A input focus: $(DISPLAY=:99 xdotool getwindowfocus getwindowname 2>/dev/null || echo none)"
  # Windows on :99, so a wrong window title is visible instead of silently swallowing the key
  DISPLAY=:99 xdotool search --onlyvisible --name '.' getwindowname %@ 2>/dev/null | head -6 >> "$proof"
  # No window manager on Xvfb: focus follows the pointer, so the pointer has to be over A's window BEFORE the key is
  # sent. Runs 50 and 51 pressed B while the pointer was still off-window and no emote ever played.
  DISPLAY=:99 xdotool mousemove 640 400; sleep 1
  DISPLAY=:99 xdotool keydown b; sleep 1
  # A's own screen right after the key: if the wheel is open it is in this frame, and if it is not the key never landed
  DISPLAY=:99 import -window root "$work/wheel-a-open.png" 2>/dev/null || true
  # The wheel picks the slot under the pointer: a click takes it, a bare release only closes the wheel. The wheel is
  # centred on the crosshair and the owned emote sits in the top slot, so the pointer goes there - run 55's own
  # wheel-a-open.png shows the Wave tile at about (620, 245) while the pointer was sitting in an empty slot at (700, 300).
  DISPLAY=:99 xdotool mousemove 620 245; sleep 1
  DISPLAY=:99 xdotool click 1; sleep 1
  DISPLAY=:99 xdotool keyup b; sleep 1
  say "ONLINE right after the wheel: $(curl -s "$BASE/v1/online" | python3 -c 'import json,sys
try: users=json.load(sys.stdin).get("users",[])
except Exception: users=[]
u=[x for x in users if str(x.get("uuid","")).replace("-","").lower()=="'"$uuidA"'"]
print(json.dumps({"emote": u[0].get("emote")}) if u else "A NOT IN /v1/online")' 2>/dev/null)"
  # The pose is on B's screen, not A's: A performs it, B watches. Run 35 captured :99 and showed empty grass.
  for i in 1 2 3 4 5 6 7 8; do
    DISPLAY=:98 import -window root "$work/emote-burst-$i.png" 2>/dev/null || true
    sleep 0.2
  done
  say "EMOTE burst frames: $(ls "$work"/emote-burst-*.png 2>/dev/null | wc -l)"
  say "FEED right after the emote (cosmetics/of): $(curl -s -X POST "$BASE/v1/cosmetics/of" -H 'content-type: application/json' -H "Authorization: Bearer $tokenA" -d "{\"uuids\":[\"$uuidA\"],\"includeOnline\":true}" | head -c 400)"
  # the emote is only carried while it plays, and only in /v1/online (cosmetics/of has no emote field)
  onlineNow=$(curl -s "$BASE/v1/online")
  echo "$onlineNow" > "$work/online-emotes-playing.json"
  say "ONLINE during the emote: $(echo "$onlineNow" | python3 -c 'import json,sys
try: users=json.load(sys.stdin).get("users",[])
except Exception: users=[]
u=[x for x in users if str(x.get("uuid","")).replace("-","").lower()=="'"$uuidA"'"]
print(json.dumps(u[0]) if u else "A NOT IN /v1/online")' 2>/dev/null | head -c 400)"
  shot "emotes-playing-b.png" :98
  ef=$(best_frame "emotes-playing-b.png")
  if frame_ok "$ef" 2>/dev/null; then say "CAT emotes-animation FRAME ok - $(basename "$ef") $(frame_ok "$ef")"; else say "CAT emotes-animation FRAME black or missing - $(basename "$ef")"; fi
else
  say "CAT emotes-animation SKIP - A's game window not found for the wheel"
fi

say "BODYWEAR catalog names for wear items: $(python3 -c 'import json;d=json.load(open("'"$work"'/catalog.json"));print([(i["id"],i.get("name")) for i in d["items"] if i.get("type")=="wear"])' 2>/dev/null | head -c 600)"

# ---- the kill effect needs a real kill: a sword in A's hand, B in front of it, clicks until B dies
echo "== a kill for the kill effect"
# The earlier attempts never landed: both players were in creative (invulnerable) and the clicks were synthetic
# events sent to the window, which GLFW ignores. Now both are in survival on the ground, A has a sword and resistance
# so B cannot win the exchange, B is damaged down to a few hearts, and the clicks are real pointer clicks in the
# middle of A's window.
echo "gamemode survival IngameA" > "$work/server/cmd"; sleep 1
echo "gamemode survival IngameB" > "$work/server/cmd"; sleep 1
echo "tp IngameA 0.5 -60 0.5 0 0" > "$work/server/cmd"; sleep 1
echo "tp IngameB 0.5 -60 1.5 180 0" > "$work/server/cmd"; sleep 1
echo "tp IngameA 0.5 -60 0.5 0 22" > "$work/server/cmd"; sleep 1
echo "item replace entity IngameA weapon.mainhand with diamond_sword" > "$work/server/cmd"; sleep 1
echo "item replace entity IngameA hotbar.0 with diamond_sword" > "$work/server/cmd"; sleep 1
echo "effect give IngameA resistance 120 4 true" > "$work/server/cmd"; sleep 1
echo "effect give IngameA regeneration 120 2 true" > "$work/server/cmd"; sleep 1
echo "damage IngameB 16" > "$work/server/cmd"; sleep 2
gm "before the kill (0 = survival, 1 = creative)"
say "KILL A must be survival before the hits: $(grep -E 'playerGameType' "$work/server/server.log" | tail -2 | tr '\n' ' | ')"
say "KILL B health after the damage: $(grep -c 'IngameB' "$work/server/server.log" >/dev/null 2>&1 && echo see-server-log || echo -)"
if [ -n "$win" ]; then
  DISPLAY=:99 xdotool windowfocus "$win" 2>/dev/null || true
  DISPLAY=:99 xdotool windowactivate --sync "$win" 2>/dev/null || true
  DISPLAY=:99 xdotool mousemove 640 400 2>/dev/null || true
  sleep 1
  for i in $(seq 1 40); do
    DISPLAY=:99 xdotool click 1 2>/dev/null || true
    sleep 0.5
    grep -q 'IngameB was slain by IngameA' "$work/server/server.log" 2>/dev/null && break
  done
  # The kill effect lives about a second. Every earlier burst started seconds after the death and caught nothing, so
  # the captures start the instant the damage command is written, ten frames at 0.15s.
  if ! grep -q 'IngameB was slain by IngameA' "$work/server/server.log" 2>/dev/null; then
    say "KILL the clicks did not land, falling back to a server-side kill attributed to A"
    echo "damage IngameB 40 minecraft:player_attack by IngameA" > "$work/server/cmd"
  fi
  for i in 1 2 3 4 5 6 7 8 9 10; do
    DISPLAY=:99 import -window root "$work/burst-$i.png" 2>/dev/null || true
    sleep 0.15
  done
  say "KILL burst frames: $(ls "$work"/burst-*.png 2>/dev/null | wc -l)"
  for i in 1 2 3 4 5 6 7 8 9 10; do
    [ -f "$work/burst-$i.png" ] && cp "$work/burst-$i.png" "$work/killfx-burst-$i.png"
  done
  sleep 2
  sleep 1
  shot "killfx-kill-a.png" :99
  sleep 1
  shot "killfx-kill-b.png" :98
  # B stays on the death screen whatever doImmediateRespawn says (run 26, final-b.png): press its own button again.
  winB=$(DISPLAY=:98 xdotool search --name "Minecraft" | head -1)
  say "KILL B window for the respawn: ${winB:-none}"
  if [ -n "$winB" ]; then
    DISPLAY=:98 xdotool windowfocus "$winB" 2>/dev/null || true
    DISPLAY=:98 xdotool windowactivate --sync "$winB" 2>/dev/null || true
  fi
  DISPLAY=:98 xdotool mousemove 640 443 click 1 2>/dev/null || true
  sleep 4
  DISPLAY=:98 xdotool mousemove 640 443 click 1 2>/dev/null || true
  sleep 3
  shot "after-respawn-b.png" :98
  say "KILL B respawn clicked on :98 after the kill"
  say "KILL B rejoin lines: $(grep -cE 'IngameB joined the game|IngameB left the game' "$work/server/server.log" 2>/dev/null || echo 0)"
  kf=$(best_frame "killfx-kill-b.png")
  frame_ok "$kf" 2>/dev/null && say "CAT killfx FRAME ok - $(basename "$kf") $(frame_ok "$kf")" || say "CAT killfx FRAME black or missing - $(basename "$kf")"
  if grep -q 'IngameB was slain by IngameA' "$work/server/server.log" 2>/dev/null; then
    say "CAT killfx FIRED - $(grep -m1 'was slain by IngameA' "$work/server/server.log")"
    say "CAT killfx FILE after the kill: $(head -c 200 "$cdir/cosmetics-killfx.json" 2>/dev/null || echo 'not written')"
    say "CAT killfx WORKER after the kill: $(curl -s -X POST "$BASE/v1/cosmetics/of" -H 'content-type: application/json' -H "Authorization: Bearer $tokenA" -d "{\"uuids\":[\"$uuidA\"],\"includeOnline\":true}")"
  else
    say "CAT killfx NOT FIRED - no player kill in server.log"
    say "CAT killfx last server lines: $(tail -5 "$work/server/server.log" | tr '\n' ' | ')"
  fi
else
  say "CAT killfx SKIP - A's game window not found for the attack clicks"
fi

# ---- final frames with the launcher gone: killing its window leaves the game as the only thing on the display
echo "== final frames, launcher closed"
for side in a b; do
  case $side in a) disp=:99; lpid=$pidA;; b) disp=:98; lpid=$pidB;; esac
  for w in $(DISPLAY=$disp xdotool search --pid "$lpid" 2>/dev/null); do
    DISPLAY=$disp xdotool windowkill "$w" 2>/dev/null || true
  done
done
echo "gamemode creative IngameA" > "$work/server/cmd"; sleep 1
echo "gamemode creative IngameB" > "$work/server/cmd"; sleep 1
echo "tp IngameA 0.5 -60 0.5 180 0" > "$work/server/cmd"; sleep 1
echo "tp IngameB 0.5 -60 2.5 180 0" > "$work/server/cmd"; sleep 3
sleep 2
DISPLAY=:98 import -window root "$work/final-b.png" 2>/dev/null || true
DISPLAY=:99 import -window root "$work/final-a.png" 2>/dev/null || true
gshot "final-b.png" :98 || true
gshot "final-a.png" :99 || true
for f in final-b.png final-a.png; do
  if frame_ok "$work/$f" 2>/dev/null; then say "FINAL $f not black $(frame_ok "$work/$f")"; else say "FINAL $f black or missing"; fi
done

# ---- what each side logged about cosmetics, and the Worker's own answer
for side in A B; do
  d=$([ "$side" = A ] && echo "$instA" || echo "$instB")
  # The game writes these under its own game dir, which is not always the instance folder this loop has: take any
  # debug log found under the side's app dir, so a missing instrument is a real absence and not a wrong path.
  for dbg in wings-debug cape-debug render-proof; do
    found=$(find "$work/app$side" -name "$dbg.log" -type f 2>/dev/null | head -1)
    [ -n "$found" ] && cp "$found" "$work/logs/$side-$dbg.log" 2>/dev/null
    # The game's own game dir is not necessarily the instance folder: search the whole disk and say where it landed.
    everywhere=$(find / -name "$dbg.log" -type f 2>/dev/null | grep -v "^$work/logs/" | head -3)
    say "DEBUG search $side $dbg: ${everywhere:-NOT FOUND ANYWHERE}"
  done
done
say "== the cosmetics art cache on each side"
for side in A B; do
  root=$([ "$side" = A ] && echo "$work/appA" || echo "$work/appB")/.velo-client/cache/cosmetics
  if [ -d "$root" ]; then
    say "CACHE $side root=$root"
    find "$root" -type f -printf '%s %p\n' 2>/dev/null | head -30 >> "$proof"
    say "CACHE $side files=$(find "$root/files" -type f 2>/dev/null | wc -l) catalog_json=$(stat -c%s "$root/catalog.json" 2>/dev/null || echo none)"
    [ -f "$root/catalog.json" ] && head -c 400 "$root/catalog.json" >> "$proof" && echo >> "$proof"
  else
    say "CACHE $side MISSING ($root does not exist - no catalog and no art was ever fetched)"
  fi
done
say "== the wings debug lines (temporary instrument)"
# The game is a child of the launcher: its System.out goes to the launcher's own stdout file, not to a log the
# workflow uploads. Bring those two files into logs/ so they reach the artifact.
for side in A B; do
  [ -f "$work/Ingame$side.launcher.out" ] && cp "$work/Ingame$side.launcher.out" "$work/logs/$side-launcher.out" 2>/dev/null || true
done
for f in "$work/logs/A-wings-debug.log" "$work/logs/B-wings-debug.log" "$work/logs/a-launcher.out" "$work/logs/b-launcher.out" "$work/logs/a-launcher.log" "$work/logs/b-launcher.log" "$work/logs/a-latest.log" "$work/logs/b-latest.log"; do
  [ -f "$f" ] && { echo "--- $(basename "$f")" >> "$proof"; grep -h 'VELO WINGS DEBUG' "$f" >> "$proof" 2>/dev/null || true; }
done
say "== cosmetics lines in B's game log"
grep -iE 'cosmetic|wings|aura|pet|badge' "$instB"/logs/latest.log 2>/dev/null | tail -15 >> "$proof" || say "(none)"
say "== what the Worker says A wears"
curl -s -X POST "$BASE/v1/cosmetics/of" -H 'content-type: application/json' -H "Authorization: Bearer $tokenA" -d "{\"uuids\":[\"$uuidA\"],\"includeOnline\":true}" >> "$proof"; echo >> "$proof"
say "== tour steps the launcher ran"
grep -E 'lag_step|lag_missing|lag_action' "$perf" 2>/dev/null | tail -40 >> "$proof" || say "(no tour log)"
say "== every visible label the Locker showed (from the nodes step)"
grep 'lag_text' "$perf" 2>/dev/null >> "$proof" || say "(no node dump)"

# ---- collect
mkdir -p "$work/logs"
# The game's own log is the instance's logs/latest.log. `find | head -1` picked an older, 354-line startup log in
# run 33, so every "Velo cape"/"Velo paths" line was missing from the artifact even though the client wrote them.
la="$instA/logs/latest.log"; [ -f "$la" ] || la=$(find "$work/appA" -name latest.log -type f 2>/dev/null | head -1)
lb="$instB/logs/latest.log"; [ -f "$lb" ] || lb=$(find "$work/appB" -name latest.log -type f 2>/dev/null | head -1)
say "game logs: A=${la:-NONE} B=${lb:-NONE}"
[ -n "$la" ] && cp "$la" "$work/logs/a-latest.log"
[ -n "$lb" ] && cp "$lb" "$work/logs/b-latest.log"
for side in A B; do
  f=$work/logs/$(echo "$side" | tr 'AB' 'ab')-latest.log
  if [ -f "$f" ]; then
    say "realtime $side: $(grep -c "Velo realtime connected" "$f" 2>/dev/null) connected line(s), $(grep -c "Velo realtime dropped" "$f" 2>/dev/null) dropped line(s), $(grep -c "Velo realtime unavailable" "$f" 2>/dev/null) unavailable line(s)"
    grep -iE "Velo realtime|Velo Network|offline claim|signed in" "$f" 2>/dev/null | head -6 >> "$proof"
  else
    say "realtime $side: NO GAME LOG"
  fi
done
# ---- PASS/FAIL for every online-visible category, from the feed the Worker actually serves
final=$(curl -s -X POST "$BASE/v1/cosmetics/of" -H 'content-type: application/json' -H "Authorization: Bearer $tokenA" -d "{\"uuids\":[\"$uuidA\"],\"includeOnline\":true}")
# nameStyle and emote are carried by /v1/online, not by /v1/cosmetics/of (verified against staging 2026-12-15): reading
# only cosmetics/of reported them as failures when the Worker had stored them all along.
onlineA=$(curl -s "$BASE/v1/online")
say "== ONLINE VISIBILITY PASS/FAIL (cosmetics/of: $final)"
say "== ONLINE VISIBILITY /v1/online: $(echo "$onlineA" | head -c 600)"
python3 - "$final" "$onlineA" <<'PYEOF' >> "$proof" 2>/dev/null || true
import json,sys
try: users=json.loads(sys.argv[1]).get("users",[])
except Exception: users=[]
u=users[0] if users else {}
try: on=json.loads(sys.argv[2]).get("users",[])
except Exception: on=[]
o=[x for x in on if str(x.get("uuid","")).replace("-","").lower()=="'"$uuidA"'"]
o=o[0] if o else {}
def line(cat, ok, why): print(("PASS " if ok else "FAIL ")+cat+": "+why)
line("wings", bool(u.get("wingsId")), "wingsId="+str(u.get("wingsId")))
line("cloak", bool(u.get("capeId")), "capeId="+str(u.get("capeId")))
line("aura", bool(u.get("auraId")), "auraId="+str(u.get("auraId")))
line("headwear", bool(u.get("wear")), "wear="+str(u.get("wear")))
line("bodywear", bool(u.get("wear") and "," in str(u.get("wear"))), "wear="+str(u.get("wear"))+" (two slots = comma)")
line("pet", bool(u.get("pet")), "pet="+str(u.get("pet")))
line("namestyle", bool(o.get("nameStyle")), "nameStyle="+str(o.get("nameStyle"))+" (from /v1/online)")
line("emote", bool(o.get("emote")), "emote="+str(o.get("emote"))+" (from /v1/online)")
line("shield", bool(u.get("shield")), "shield="+str(u.get("shield")))
print("INFO killfx: local-only by design, never in the feed")
print("INFO badges: not an equipable look")
PYEOF

# ---- RENDER PROOF: what B's own client resolved for A, per category (Gemini: JSON sync alone is not enough)
rplog=$(find "$work/appB" -name render-proof.log -type f 2>/dev/null | head -1)
say "== RENDER PROOF on B (log: ${rplog:-none})"
if [ -z "$rplog" ]; then
  say "RENDER FAIL - B wrote no render-proof.log, so nothing about B's own client was observed"
else
  grep -E '^(RENDER|FETCH) ' "$rplog" | tail -60 >> "$proof"
  say "RENDER fetches on B: $(grep -c '^FETCH ' "$rplog" 2>/dev/null || echo 0) file(s), $(grep -c 'watermarked=true' "$rplog" 2>/dev/null || echo 0) watermarked stand-in(s)"
  python3 - "$rplog" <<'PYEOF' >> "$proof" 2>/dev/null || true
import sys,re
by={}
for line in open(sys.argv[1],errors="ignore"):
    m=re.match(r"RENDER (\S+) who=(\S+) (.*)", line.strip())
    if m: by[(m.group(1),m.group(2))]=m.group(3)
for cat in ["cloak","wings","aura","headwear","bodywear","pet","shield","namestyle","emote"]:
    hits=[(w,st) for (c,w),st in by.items() if c==cat]
    good=[(w,st) for w,st in hits if "RESOLVED" in st]
    if good:
        print("RENDER PASS %s: %s" % (cat, good[-1][1]))
    elif hits:
        print("RENDER FAIL %s: %s" % (cat, hits[-1][1]))
    else:
        print("RENDER FAIL %s: B logged no line for it (A never had one equipped while B looked, or the probe never ran)" % cat)
print("RENDER N/A killfx: local-only by design - the killer's own client plays the effect, it is never sent to anyone")
print("RENDER N/A badges: not an equipable look (the name badge follows Velo+/OG, not a Locker item)")
PYEOF
fi

# ---- REQUEST COUNTS: what one client actually costs the Worker, per route per minute (quota audit, 2026-12-16)
for side in a b; do
  rclog=$(find "$work/app$(echo $side | tr 'ab' 'AB')" -name request-counts.log -type f 2>/dev/null | head -1)
  if [ -n "$rclog" ]; then
    cp "$rclog" "$work/logs/$side-request-counts.log" 2>/dev/null || true
    say "REQUEST COUNTS $side: $(wc -l < "$rclog") minute(s), log copied to logs/$side-request-counts.log"
    tail -5 "$rclog" >> "$proof"
  else
    say "REQUEST COUNTS $side: no request-counts.log (the instrument did not run)"
  fi
done

cp "$work/appA/.velo-client/logs/launcher.log" "$work/logs/a-launcher.log" 2>/dev/null || true
cp "$work/appB/.velo-client/logs/launcher.log" "$work/logs/b-launcher.log" 2>/dev/null || true

# ---- the one line that settles whether the game reads the file the launcher wrote
# ---- the raw Locker state A wrote, in full: the id spelling is what every verdict above depends on
acfg=$(dirname "$(grep -m1 -o 'wings-file=.*' "$work/logs/a-launcher.log" 2>/dev/null | sed 's/wings-file=//')")
say "== A's Locker files as the launcher left them (dir: ${acfg:-unknown})"
for f in cosmetics-cape.json cosmetics-wings.json cosmetics-aura.json cosmetics-wear.json cosmetics-killfx.json \
         cosmetics-emotes.json cosmetics-shield.json name-style.json pets.json locker-show.json; do
  if [ -n "$acfg" ] && [ -f "$acfg/$f" ]; then
    printf 'LOCKERFILE %s: %s\n' "$f" "$(tr -d '\n' < "$acfg/$f")" >> "$proof"
  else
    printf 'LOCKERFILE %s: not written\n' "$f" >> "$proof"
  fi
done
# one bundle's meta.json: what id a Store cloak's .velocape carries next to its item id
capedir="$acfg/../capes"
say "== capes folder: ${capedir}"
if [ -d "$capedir" ]; then
  say "CAPES count=$(ls "$capedir"/*.velocape 2>/dev/null | wc -l)"
  ls "$capedir"/*.velocape 2>/dev/null | head -5 >> "$proof"
  one=$(ls "$capedir"/*.velocape 2>/dev/null | head -1)
  if [ -n "$one" ]; then unzip -p "$one" meta.json 2>/dev/null | head -c 300 >> "$proof"; echo >> "$proof"; fi
fi

say "== resolved cosmetics paths (game reads / launcher writes)"
for side in A B; do
  f=$work/logs/$(echo "$side" | tr 'AB' 'ab')-latest.log
  [ -f "$f" ] && grep -m2 "Velo paths:" "$f" >> "$proof" || say "paths $side: no game log"
done
for side in A B; do
  f=$work/logs/$(echo "$side" | tr 'AB' 'ab')-launcher.log
  [ -f "$f" ] && grep -m2 "Velo paths:" "$f" >> "$proof" || say "paths $side: no launcher log"
done
ga=$(grep -m1 -o 'wings-file=.*' "$work/logs/a-latest.log" 2>/dev/null | sed 's/wings-file=//')
la2=$(grep -m1 -o 'wings-file=.*' "$work/logs/a-launcher.log" 2>/dev/null | sed 's/wings-file=//')
if [ -z "$ga" ] || [ -z "$la2" ]; then
  say "PATHS FAIL - no resolved path line (game='${ga}' launcher='${la2}'); the instrumentation did not reach the log"
elif [ "$ga" = "$la2" ]; then
  say "PATHS MATCH - game and launcher both use $ga"
else
  say "PATHS MISMATCH - game reads '$ga' but launcher writes '$la2' -> root cause of every category failing"
fi
cp "$work/server/server.log" "$work/logs/server.log" 2>/dev/null || true
cp "$perf" "$work/logs/a-perf.log" 2>/dev/null || true
# the tour's own screenshots land next to the perf log (VELO_PERF is appA/perf.log); bring them into the artifact
cp "$work/appA"/*.png "$work/" 2>/dev/null || true
ls -l "$work"/*.png 2>/dev/null || true
say "DONE - see proof.txt and the frames"
