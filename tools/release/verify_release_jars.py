#!/usr/bin/env python3
"""Validate the exact fork game JAR assets selected by supported launchers."""
import argparse
import json
import re
import subprocess
import tempfile
import zipfile
from pathlib import Path

REPO = "Shaan4854/velo-client"
VERSIONS = ("1.21.1", "1.21.4", "1.21.10", "1.21.11", "26.1", "26.2", "26.3")
LEGACY = "velo-client-1.2.0+mc1.8.9.jar"
MIN_JAR_BYTES = 100_000


def expected_jars(tag):
    if not re.fullmatch(r"v[0-9]+(?:\.[0-9]+)+(?:-[0-9]+)?", tag):
        raise ValueError(f"invalid release tag: {tag}")
    version = tag[1:]
    return {f"velo-client-{version}+{mc}.jar": (mc, f"{version}+{mc}") for mc in VERSIONS} | {
        LEGACY: ("1.8.9", "1.2.0+mc1.8.9")
    }


def select_assets(tag, assets, min_bytes):
    by_name = {}
    for item in assets:
        by_name.setdefault(item.get("name"), []).append(item)
    selected, errors = [], []
    for name, (mc, version) in expected_jars(tag).items():
        hits = by_name.get(name, [])
        if len(hits) != 1:
            errors.append(f"expected exactly one {name}, found {len(hits)}")
        elif int(hits[0].get("size", 0)) < min_bytes or hits[0].get("state", "uploaded") != "uploaded":
            errors.append(f"{name} is not fully uploaded or smaller than {min_bytes} bytes")
        else:
            selected.append((hits[0], mc, version))
    return selected, errors


def jar_integrity(path, mc, version):
    try:
        with zipfile.ZipFile(path) as jar:
            bad = jar.testzip()
            if bad is not None:
                return "corrupt ZIP entry"
            if jar.namelist().count("fabric.mod.json") != 1:
                return "expected one fabric.mod.json"
            mod = json.loads(jar.read("fabric.mod.json"))
        if mod.get("id") != "velo-client":
            return "fabric.mod.json has the wrong mod ID"
        if mod.get("version") != version:
            return f"fabric.mod.json does not declare version {version}"
        if mod.get("depends", {}).get("minecraft") not in (mc, f"~{mc}", f"={mc}"):
            return f"fabric.mod.json does not pin Minecraft {mc}"
    except (OSError, ValueError, KeyError, TypeError, AttributeError, RuntimeError, zipfile.BadZipFile) as exc:
        return f"could not read Velo Fabric metadata: {exc}"
    return None


def release_assets(tag, repo, assets_file):
    if assets_file is not None:
        data = json.loads(assets_file.read_text(encoding="utf-8"))
        return data["assets"] if isinstance(data, dict) else data

    def pages(endpoint):
        return json.loads(subprocess.check_output(["gh", "api", endpoint, "--paginate", "--slurp"], text=True))

    # The authenticated list includes drafts; draft lookup by tag may fail.
    matches = [r for page in pages(f"repos/{repo}/releases?per_page=100") for r in page if r.get("tag_name") == tag]
    if len(matches) != 1:
        raise ValueError(f"expected exactly one release matching {tag}, found {len(matches)}")
    rid = int(matches[0]["id"])
    return [item for page in pages(f"repos/{repo}/releases/{rid}/assets?per_page=100") for item in page]


def download(repo, asset, target):
    aid = int(asset["id"])
    if aid <= 0:
        raise ValueError("invalid release asset ID")
    with target.open("wb") as handle:
        subprocess.run(["gh", "api", "-H", "Accept: application/octet-stream",
                        f"repos/{repo}/releases/assets/{aid}"], check=True, stdout=handle)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tag", required=True)
    parser.add_argument("--repo", choices=[REPO], default=REPO)
    parser.add_argument("--assets-file", type=Path)
    parser.add_argument("--asset-dir", type=Path, help="local JARs for offline validation with --assets-file")
    parser.add_argument("--min-bytes", type=int, default=MIN_JAR_BYTES)
    args = parser.parse_args()
    if args.asset_dir is not None and args.assets_file is None:
        parser.error("--asset-dir requires --assets-file")
    try:
        selected, errors = select_assets(args.tag, release_assets(args.tag, args.repo, args.assets_file), args.min_bytes)
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.CalledProcessError) as exc:
        print(f"::error::could not read {args.tag}: {exc}")
        return 1
    if not errors:
        with tempfile.TemporaryDirectory() as work:
            for asset, mc, version in selected:
                name = asset["name"]
                path = (args.asset_dir if args.asset_dir is not None else Path(work)) / name
                try:
                    if args.asset_dir is None:
                        download(args.repo, asset, path)
                    if path.stat().st_size != int(asset["size"]):
                        errors.append(f"{name}: downloaded size does not equal GitHub metadata")
                        continue
                    issue = jar_integrity(path, mc, version)
                    if issue:
                        errors.append(f"{name}: {issue}")
                except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError) as exc:
                    errors.append(f"{name}: could not validate ({exc})")
    for error in errors:
        print(f"::error::{args.tag}: {error}")
    if errors:
        return 1
    print(f"ok: {len(selected)} updater-compatible jars verified on {args.tag}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
