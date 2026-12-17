#!/usr/bin/env bash
# One-command stages of a normal release (written for 1.6.0, works for any version in stonecutter.properties.toml).
# Everything that can be prepared is already prepared: production jars, server jar, release notes (news/posts/<v>/),
# trailer upload. Then, on "go":
#
#   tools/release/go.sh check      verify that everything is in place (touches nothing)
#   tools/release/go.sh release    tag v<v>, push the tag (CI builds the installers) and create the GitHub release with
#                                  the jars + server jar + legacy mod (the CI attaches .exe/.deb/.tar.gz/.dmg later)
#   tools/release/go.sh ci         wait for the installer CI, list what it attached and check it against the engine mode
#   tools/release/go.sh engine [java|both|native] [release|tester]
#                                  show / flip THE launcher switch (tools/release/launcher-engine.json; docs/rust-launcher-switch.md)
#   tools/release/go.sh policy     show what the server tells launchers now (minimum / message / engine / testerEngine); the flip itself
#                                  is the staff panel (Updates > Launcher engine) - docs/rust-launcher-release-checklist.md
#
# Owner posts: news/posts/<v>/ (import in the launcher's News editor) and news/posts/<v>/discord.md.
# NEVER attach velo-addons jars to the public release. No Co-Authored-By in commits (see memory).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
V=$(grep -E '^mod\.version' stonecutter.properties.toml | sed -E 's/.*"([^"]+)".*/\1/')
REPO=Shaan4854/velo-client
FORK_BACKEND=https://velo-fork.shaaanansari786.workers.dev
TAG="v$V"
NOTES="news/posts/$V/github-release.md"
LEGACY=${VELO_LEGACY_JAR:-legacy/build/libs/velo-client-1.2.0+mc1.8.9.jar}
SERVER_JAR=$(ls server/build/libs/*.jar 2>/dev/null | grep -v -- "-plain" | head -1 || true)
VERSIONS=(1.21.1 1.21.4 1.21.10 1.21.11 26.1 26.2 26.3)

# THE switch: java | both | native (tools/release/launcher-engine.json), read by the CI decide jobs and by this script
ENGINE_FILE=tools/release/launcher-engine.json
engine_of() { python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$ENGINE_FILE" "${1:-release}"; }
MODE=$(engine_of release)
ASSETS="python3 tools/release/release_assets.py"

jars() { for v in "${VERSIONS[@]}"; do echo "versions/$v/build/libs/velo-client-$V+$v.jar"; done; }

fork_origin_ok() {
	local mode url resolved
	for mode in fetch push; do
		if [[ "$mode" == push ]]; then
			resolved=$(git remote get-url --push --all origin) || return 1
		else
			resolved=$(git remote get-url --all origin) || return 1
		fi
		while IFS= read -r url; do
			case "$url" in
				"https://github.com/$REPO"|"https://github.com/$REPO.git"|"git@github.com:$REPO"|"git@github.com:$REPO.git"|"ssh://git@github.com/$REPO"|"ssh://git@github.com/$REPO.git") ;;
				*) printf 'Refusing non-fork origin; expected %s\n' "$REPO" >&2; return 1 ;;
			esac
		done <<< "$resolved"
	done
}

check() {
	fork_origin_ok || return 1
	local bad=0 tag_status
	for j in $(jars); do [[ -f "$j" ]] || { echo "MISSING $j"; bad=1; }; done
	[[ -f "$LEGACY" ]] || { echo "MISSING legacy mod $LEGACY"; bad=1; }
	[[ -n "$SERVER_JAR" && -f "$SERVER_JAR" ]] || { echo "MISSING server jar (./gradlew :server:shadowJar)"; bad=1; }
	[[ -f "$NOTES" ]] || { echo "MISSING $NOTES"; bad=1; }
	[[ -f "news/posts/$V/post.json" && -f "news/posts/$V/discord.md" ]] || { echo "MISSING news bundle"; bad=1; }
	if git ls-remote --exit-code --tags origin "refs/tags/$TAG" >/dev/null; then
		echo "TAG $TAG already exists on origin"; bad=1
	else
		tag_status=$?
		[[ "$tag_status" == 2 ]] || { echo "Could not confirm that $TAG is unused"; return 1; }
	fi
	git fetch -q origin
	[[ "$(git rev-parse HEAD)" == "$(git rev-parse origin/main)" ]] || { echo "HEAD is not origin/main (push first)"; bad=1; }
	[[ -z "$(git status --porcelain --untracked-files=no)" ]] || { echo "tracked files have uncommitted changes:"; git status --short --untracked-files=no; bad=1; }
	# art that left the jars (wings, pets, emotes, title, skyboxes): manifests current, nothing bundled, all on the live server
	python3 tools/assets/remote_assets.py --check || bad=1
	python3 tools/assets/remote_assets.py --live "$FORK_BACKEND" || bad=1
	curl -sf "$FORK_BACKEND/v1/update-policy" > /dev/null || { echo "Fork update policy is unavailable"; bad=1; }
	# the Java zips are named after launcher/build.gradle's launcherAppVersion, the native ones after the tag. A dash-form
	# tag (v1.6.7-5) builds as 1.6.7.5, so the app zips come out dotted while the launchers ask for the tag form:
	# package-launcher.yml now uploads both names of every app zip (release_assets.py alias), so the two forms may differ.
	LV=$(grep -E '^def launcherAppVersion' launcher/build.gradle | sed -E 's/.*\?: "([^"]+)".*/\1/')
	[[ "$LV" == "$V" || "$LV" == "${V/-/.}" ]] || { echo "launcher/build.gradle launcherAppVersion is '$LV', the release is $V (bump it: the Java and native zips would get different names)"; bad=1; }
	case "$MODE" in java|both|native) echo "launcher engine mode: $MODE (tester: $(engine_of tester))" ;; *) echo "bad engine mode '$MODE' in $ENGINE_FILE"; bad=1 ;; esac
	[[ $bad == 0 ]] && echo "all in place for $TAG" || { echo "NOT READY"; return 1; }
}

release() {
	check
	git tag "$TAG"
	git push origin "$TAG"
	local assets=($(jars) "$LEGACY" "$SERVER_JAR")
	# A DRAFT, never a live release: CI's verify-jars job checks every supported version's jar (and rejects an empty or
	# truncated one) and only then publishes it with `gh release edit --draft=false --latest`. That job is the only
	# publisher, so a tag that is missing a jar stays a draft instead of becoming a release players can update to.
	gh release create "$TAG" --repo "$REPO" --draft --title "Velo Client $V" --notes-file "$NOTES" "${assets[@]}"
	echo "draft created with the jars; CI is attaching the installers and will publish it after the jar check (10-20 min): tools/release/go.sh ci"
}

ci() {
	local id
	id=$(gh run list --repo "$REPO" --workflow "Package Launcher" --branch "$TAG" --limit 1 --json databaseId -q '.[0].databaseId // empty')
	[[ -n "$id" ]] || { echo "No Package Launcher run for $TAG"; return 1; }
	gh run watch "$id" --repo "$REPO" --exit-status
	gh release view "$TAG" --repo "$REPO" --json assets -q '.assets[] | "\(.size)\t\(.name)"'
	# every file the mode promises is there, no installer an updater could mistake for the other engine's
	gh release view "$TAG" --repo "$REPO" --json assets > "${TMPDIR:-/tmp}/release-assets-$V.json"
	$ASSETS check --version "$V" --mode "$MODE" --json "${TMPDIR:-/tmp}/release-assets-$V.json"
}

# THE switch. go.sh engine -> shows it; go.sh engine native [tester] -> sets it (a commit and a tag decide, nothing else).
engine() {
	if [[ $# -eq 0 ]]; then cat "$ENGINE_FILE"; return; fi
	local value=$1 which=${2:-release}
	[[ "$value" =~ ^(java|both|native)$ && "$which" =~ ^(release|tester)$ ]] || { echo "usage: go.sh engine [java|both|native] [release|tester]"; return 1; }
	python3 - "$ENGINE_FILE" "$which" "$value" <<'PY'
import json, sys
path, which, value = sys.argv[1:]
d = json.load(open(path)); d[which] = value
json.dump(d, open(path, "w"), indent=2); open(path, "a").write("\n")
PY
	echo "$which engine -> $value (commit $ENGINE_FILE, then tag as usual)"
}

policy() { curl -sf "$FORK_BACKEND/v1/update-policy" | python3 -m json.tool; }

case "${1:-check}" in
	check) check ;;
	release) release ;;
	ci) ci ;;
	engine) shift; engine "$@" ;;
	park|mirror|addons|site) printf "Not configured for fork %s: %s\n" "$REPO" "$1" >&2; exit 2 ;;
	policy) policy ;;
	*) sed -n 2,16p "$0"; exit 1 ;;
esac
