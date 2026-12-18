#!/usr/bin/env bash
set -euo pipefail
version="$1"
case "$version" in
 1.21.11) velo_hash=2c91dcc95255413aea6ff106d0af69cf471133fe4c0a73a533e891ec9b16250b; fabric_api=0.141.7+1.21.11 ;;
 26.2) velo_hash=c18562e6d2e789185d0dfc1790de4fbbaec583db38935d583aaa0ded240f6ab1; fabric_api=0.161.2+26.2 ;;
 *) exit 2 ;;
esac
mkdir -p "$version"
get(){ curl -fsSL --retry 3 --max-time 120 "$1" -o "$2"; }
get 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json' mojang_versions.json
meta=$(python3 -c 'import json,sys; print(next(x["url"] for x in json.load(open("mojang_versions.json"))["versions"] if x["id"]==sys.argv[1]))' "$version")
get "$meta" "$version/meta.json"
readarray -t sources < <(python3 -c 'import json,sys; d=json.load(open(sys.argv[1]))["downloads"]; print(d["client"]["url"],d["client"]["sha1"],d["server"]["url"],d["server"]["sha1"],sep="\n")' "$version/meta.json")
get "${sources[0]}" "$version/client.jar"
echo "${sources[1]}  $version/client.jar" | sha1sum -c
get "${sources[2]}" "$version/server.jar"
echo "${sources[3]}  $version/server.jar" | sha1sum -c
get "https://github.com/Shaan4854/velo-client/releases/download/v1.6.8/velo-client-1.6.8%2B$version.jar" "$version/velo.jar"
echo "$velo_hash  $version/velo.jar" | sha256sum -c
get "https://meta.fabricmc.net/v2/versions/loader/$version/0.19.5/profile/json" "$version/fabric.json"
mvn="https://maven.fabricmc.net/net/fabricmc/fabric-api/fabric-api/$fabric_api/fabric-api-$fabric_api.jar"
get "$mvn.sha1" "$version/fabric-api.sha1"
get "$mvn" "$version/fabric-api.jar"
echo "$(head -c 40 "$version/fabric-api.sha1")  $version/fabric-api.jar" | sha1sum -c
python3 -u prepare_game.py "$version"
python3 -u build_hosted_probe.py "$version"
