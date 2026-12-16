#!/usr/bin/env python3
"""Every release must carry a velo-client jar for every supported Minecraft version.

The launcher's `ensure()` downloads a version's jar from the release itself (launcher-rs/velo-system/src/
game_jars.rs:24), so a release missing one is a Minecraft version nobody can launch. This is the check that
decides whether a draft release may be published - it is run by the `verify-jars` job in
.github/workflows/package-launcher.yml, and by hand with `python3 tools/release/verify_release_jars.py --tag v1.6.7-5`.

Two things are checked, not one:
  * the name: one jar per supported version (1.8.9 is its own build with its own version, +mc1.8.9.jar)
  * the size: a jar below --min-bytes is empty or truncated - a name check alone would publish it and the
    launcher would only find out when a player's download fails its size/SHA-256 check.

Exit 0 when every jar is present and big enough; exit 1 with one ::error:: line per problem otherwise.
"""

import argparse
import json
import os
import subprocess
import sys
import tempfile
import zipfile

# launcher/build.gradle:75 gameVersions, plus the legacy 1.8.9 build (update_service.rs:666 for its name).
VERSIONS = ["1.21.1", "1.21.4", "1.21.10", "1.21.11", "26.1", "26.2", "26.3"]
LEGACY_SUFFIX = "+mc1.8.9.jar"
# A real velo-client jar is megabytes. Anything under this is a failed upload, an empty file or a truncated
# transfer, and it must not be published.
MIN_JAR_BYTES = 100_000
# What makes a file a Velo mod jar rather than a file with the right name: a zip that declares its mod metadata.
# Both loaders are supported (fabric.mod.json for the modern jars, META-INF/mods.toml for the legacy 1.8.9 build).
MOD_METADATA = ("fabric.mod.json", "META-INF/mods.toml")


def suffixes() -> list[str]:
    return [f"+{v}.jar" for v in VERSIONS] + [LEGACY_SUFFIX]


def release_assets(tag: str, repo: str | None, assets_file: str | None) -> list[dict]:
    if assets_file:
        with open(assets_file, encoding="utf-8") as handle:
            data = json.load(handle)
        return data["assets"] if isinstance(data, dict) else data
    cmd = ["gh", "release", "view", tag, "--json", "assets,isDraft,tagName"]
    if repo:
        cmd += ["--repo", repo]
    out = subprocess.run(cmd, check=True, capture_output=True, text=True).stdout
    data = json.loads(out)
    print(f"release {data.get('tagName', tag)} (draft: {data.get('isDraft')})")
    return data["assets"]


def jar_integrity(path: str) -> str | None:
    """None when the file is a readable jar that declares mod metadata, else what is wrong with it."""
    try:
        with zipfile.ZipFile(path) as jar:
            names = jar.namelist()
            if jar.testzip() is not None:
                return "the zip is corrupt"
    except zipfile.BadZipFile:
        return "not a zip file at all"
    except OSError as error:
        return f"could not be read ({error})"
    if not any(name in names for name in MOD_METADATA):
        return f"no {' or '.join(MOD_METADATA)} inside"
    return None


def download(tag: str, repo: str | None, name: str, into: str) -> str | None:
    cmd = ["gh", "release", "download", tag, "--pattern", name, "--dir", into, "--clobber"]
    if repo:
        cmd += ["--repo", repo]
    done = subprocess.run(cmd, capture_output=True, text=True)
    if done.returncode != 0:
        return None
    path = os.path.join(into, name)
    return path if os.path.exists(path) else None


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--tag", required=True)
    ap.add_argument("--repo")
    ap.add_argument("--assets-file", help="a `gh release view --json assets` body, instead of calling gh")
    ap.add_argument("--min-bytes", type=int, default=MIN_JAR_BYTES)
    args = ap.parse_args()

    try:
        assets = release_assets(args.tag, args.repo, args.assets_file)
    except subprocess.CalledProcessError as error:
        print(f"::error::could not read the release {args.tag}: {error.stderr.strip() or error}")
        return 1

    jars = [a for a in assets if str(a.get("name", "")).startswith("velo-client-")]
    problems = []
    for suffix in suffixes():
        found = [a for a in jars if str(a["name"]).endswith(suffix)]
        if not found:
            problems.append(f"no velo-client jar for {suffix[1:-4]}")
            continue
        # A version can have a stale jar beside the new one; any of them being publishable is what matters, so the
        # biggest one is the one the launcher would pick.
        best = max(found, key=lambda a: int(a.get("size", 0)))
        if int(best.get("size", 0)) < args.min_bytes:
            problems.append(
                f"the jar for {suffix[1:-4]} is only {int(best.get('size', 0))} bytes "
                f"({best['name']}) - empty or truncated, not publishable"
            )

    for asset in sorted(jars, key=lambda a: str(a["name"])):
        print(f"  {int(asset.get('size', 0)):>10}  {asset['name']}")

    # Size alone cannot tell a jar from a large file with a jar's name, so each jar is fetched and opened: a zip
    # that declares fabric.mod.json or META-INF/mods.toml, or it is not publishable.
    with tempfile.TemporaryDirectory() as work:
        for suffix in suffixes():
            found = [a for a in jars if str(a["name"]).endswith(suffix)]
            if not found:
                continue
            best = max(found, key=lambda a: int(a.get("size", 0)))
            if int(best.get("size", 0)) < args.min_bytes:
                continue
            path = download(args.tag, args.repo, str(best["name"]), work)
            if path is None:
                problems.append(f"the jar for {suffix[1:-4]} ({best['name']}) could not be downloaded to check it")
                continue
            wrong = jar_integrity(path)
            if wrong:
                problems.append(f"the jar for {suffix[1:-4]} ({best['name']}) is not a mod jar: {wrong}")
            os.remove(path)

    if problems:
        for problem in problems:
            print(f"::error::release {args.tag}: {problem}")
        print(f"NOT PUBLISHABLE: {len(problems)} problem(s)")
        return 1
    print(f"ok: every supported Minecraft version has a jar on {args.tag}, none is under {args.min_bytes} bytes, and each one opens as a mod jar")
    return 0


if __name__ == "__main__":
    sys.exit(main())
