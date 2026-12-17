#!/usr/bin/env python3
"""The one place that knows every file name of a launcher release / tester build, for both engines (Java, native), and what
the updaters parse. Used by the CI workflows (collect, select), by go.sh (check) and by tools/release/native-dry-run.sh.

Why one place: the two builds produce files with the SAME name (Velo-Client-Setup-<v>.exe, velo-client-launcher-<v>-linux-x64.tar.gz,
...-macos-<cpu>.dmg), and the updaters pick installers by suffix and keep the LAST match (UpdateService.check / update_service.rs), the
tester server's newestInstaller the first - so a release that carries both engines' installers would pick one at random, and GitHub's
--clobber / the tester server's putFile would overwrite one with the other. The rules this enforces (mode = launcher-engine.json):
  java    Java zips + Java installers                                   (today)
  both    Java zips + native zips + Java installers                     (native installers are NOT release assets: dl/native/ and CI artifacts)
  native  Java zips + native zips + native installers                   (Java installers are NOT release assets: dl/java/ and CI artifacts)
Tester builds hold both engines at all times: every native file has "-native" in its name, the Java ones never do.

usage:
  release_assets.py names   --version V [--tester]
  release_assets.py expected --version V --mode M                             every file name the mode promises
  release_assets.py collect --version V --src DIR --dst DIR [--tester]        copies one runner's native files to their final names
  release_assets.py select  --version V --mode M --dir DIR [--part zips|installers]   the files that go onto the GitHub release
  release_assets.py alias   --version V --dir DIR                             copies each app zip to the tag-form name a dash-form tag needs
  release_assets.py check   --version V --mode M (--dir DIR | --json FILE) [--tester] [--manifests]
  release_assets.py check-app-aliases --version V (--dir DIR | --json FILE)   both names of every app zip (or neither)
  release_assets.py check-java-manifests --version V --dir DIR [--platform P] [--java-feature N]
"""
import argparse, hashlib, json, os, re, shutil, sys, zipfile

PLATFORMS = ["windows-x64", "linux-x64", "macos-arm64", "macos-x64"]
MODES = ["java", "both", "native"]


def prefix(tester):
    return "velo-client-tester" if tester else "velo-client-launcher"


def zips(v, tester=False):
    p = prefix(tester)
    return {"java": {pl: f"{p}-{v}-app-{pl}.zip" for pl in PLATFORMS}, "native": {pl: f"{p}-{v}-native-{pl}.zip" for pl in PLATFORMS}}


def dotted(v):
    """The app version a dash-form tag is built as (1.6.7-5 -> 1.6.7.5); None when the tag is already dotted."""
    return v.replace("-", ".") if re.fullmatch(r"[\d.]+-\d+", v) else None


def app_version(v):
    """The version launcher/build.gradle builds as (launcherAppVersion): the dotted form of a dash-form tag."""
    return dotted(v) or v


def installer_version(v):
    """jpackage's version for the Windows/macOS installer: at most three numbers (build.gradle: packageVersion)."""
    return ".".join(app_version(v).split(".")[:3])


def app_zip_aliases(v, tester=False):
    """tag form -> the name the build writes (dotted), for a dash-form tag. Empty for a dotted tag.

    The launcher looks for the app zip under the release's own version string (AppUpdate.pick / app_update::pick build it
    from the tag), while launcher/build.gradle names the file after the app version it built (dotted). On a dash-form tag
    the two disagree, the app zip is never found, and every player falls back to the installer - which is how 1.6.7.2
    players got stuck (2026-12-13/16). Both names must be on the release.
    """
    d = dotted(v)
    if d is None:
        return {}
    p = prefix(tester)
    return {f"{p}-{v}-app-{pl}.zip": f"{p}-{d}-app-{pl}.zip" for pl in PLATFORMS}


def check_app_aliases(names, v, tester=False):
    """Every app zip of a dash-form tag is on the release under BOTH names (or under neither: an older release)."""
    errors = []
    for tag_name, dotted_name in app_zip_aliases(v, tester).items():
        have_tag, have_dot = tag_name in names, dotted_name in names
        if have_dot and not have_tag:
            errors.append(f"{dotted_name}: no {tag_name} alias - a launcher older than this release asks for the tag form, finds nothing and falls back to the installer")
        if have_tag and not have_dot:
            errors.append(f"{tag_name}: the dotted {dotted_name} is missing (that is the name the build writes)")
    return errors


def write_aliases(directory, v, tester=False):
    """Copies each app zip of a dash-form tag to its tag-form name in directory (byte-identical); returns the pairs made."""
    made = []
    for tag_name, dotted_name in app_zip_aliases(v, tester).items():
        src, dst = os.path.join(directory, dotted_name), os.path.join(directory, tag_name)
        if not os.path.isfile(src):
            continue
        if not os.path.isfile(dst):
            shutil.copy2(src, dst)
        made.append((dotted_name, tag_name))
    return made


def native_installers(v, tester=False, appimage=False):
    """Native installers by their FINAL names. Release: the Java build's names (so the website, AUR, old updaters need no change).
    Tester: always with "-native" (the Java tester files share the folder)."""
    p = prefix(tester)
    if tester:
        return {"windows": f"{p}-{v}-native-windows-x64-setup.exe", "linux-deb": f"{p}-{v}-native-amd64.deb", "linux-tar": f"{p}-{v}-native-linux-x64.tar.gz",
                "macos-arm64": f"{p}-{v}-native-macos-arm64.dmg", "macos-x64": f"{p}-{v}-native-macos-x64.dmg"}
    out = {"windows": f"Velo-Client-Setup-{v}.exe", "linux-deb": f"{p}_{v}_amd64.deb", "linux-tar": f"{p}-{v}-linux-x64.tar.gz",
           "macos-arm64": f"{p}-{v}-macos-arm64.dmg", "macos-x64": f"{p}-{v}-macos-x64.dmg"}
    if appimage:
        out["linux-appimage"] = f"Velo-Client-{v}-x86_64.AppImage"
    return out


def java_installer_names(v):
    """Every name a Java build's installer can have for this release, by slot. A slot can accept two names.

    Two things drifted from the tag here (fixed 2026-12-16): every name carries the app version launcher/build.gradle
    built (1.6.7.5), not the tag (1.6.7-5); and jpackage's own .exe carries the three-number installer version, so it is
    Velo.Client.Launcher-1.6.7.exe for every 1.6.7.x build - except v1.6.7-2, which went out as
    Velo.Client.Launcher-1.6.7.2.exe. The updaters pick by suffix and prefix, so either is the same installer.
    """
    p = prefix(False)
    av, iv = app_version(v), installer_version(v)
    wix = [f"Velo.Client.Launcher-{iv}.exe"]
    if av != iv:
        wix.append(f"Velo.Client.Launcher-{av}.exe")
    return {"windows-wix": wix, "windows": [f"Velo-Client-Setup-{av}.exe"], "linux-deb": [f"{p}_{av}_amd64.deb"],
            "linux-tar": [f"{p}-{av}-linux-x64.tar.gz"], "macos-arm64": [f"{p}-{av}-macos-arm64.dmg"], "macos-x64": [f"{p}-{av}-macos-x64.dmg"]}


def java_installers(v):
    """What package-launcher.yml attaches: the canonical name per slot (java_installer_names lists the alternatives)."""
    return {slot: names[0] for slot, names in java_installer_names(v).items()}


def expected(v, mode, appimage=False):
    z = zips(v)
    # zips() names the app zips after the tag; the build writes them after the app version (dotted), so a dash-form
    # tag needs both names on the release
    out = set(z["java"].values()) | set(app_zip_aliases(v).values())
    if mode in ("both", "native"):
        out |= set(z["native"].values())
    out |= set((native_installers(v, appimage=appimage) if mode == "native" else java_installers(v)).values())
    return out


# ---- what the updaters parse (kept in step with AppUpdate.pick / NativeHop.pick / app_update::pick / UpdateService.check) ----
def java_pick(names, v, platform):
    return next((n for n in names if n == f"velo-client-launcher-{v}-app-{platform}.zip"), None)


def native_pick(names, v, platform):
    return next((n for n in names if n == f"velo-client-launcher-{v}-native-{platform}.zip"), None)


def installer_pick(names, platform, inno=False):
    """UpdateService.check / update_service.rs: the LAST asset whose name fits the OS (Windows: Setup-prefixed .exe for Inno installs,
    any other .exe for the WiX one; Linux .deb; Mac -macos-<cpu>.dmg)."""
    pick = None
    for n in names:
        if platform == "windows-x64" and n.endswith(".exe") and n.startswith("Velo-Client-Setup") == inno:
            pick = n
        elif platform == "linux-x64" and n.endswith(".deb"):
            pick = n
        elif platform.startswith("macos-") and n.endswith(f"-{platform}.dmg"):
            pick = n
    return pick


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def check(names, v, mode, tester=False, appimage=False, allow_pending_arm64=False):
    errors = []
    if len(set(names)) != len(names):
        errors.append("a file name twice: " + ", ".join(sorted(n for n in set(names) if names.count(n) > 1)))
    names = list(names)
    if tester:
        z = zips(v, True)
        native_files = set(z["native"].values()) | set(native_installers(v, True).values())
        for engine in ("java", "native"):
            for n in z[engine].values():
                if n not in names and (engine == "java" or mode != "java"):
                    errors.append(f"missing {n}")
        for n in names:
            if ("-native" in n) != (n in native_files) and n.endswith((".zip", ".deb", ".dmg", ".gz", ".exe")):
                errors.append(f"{n}: a native tester file must have -native in its name (and only those): the Java files share the folder")
        return errors + check_app_aliases(names, v, tester)
    want = expected(v, mode, appimage)
    have = set(names)
    pending_arm = False
    if allow_pending_arm64:
        # Explicit exception for the authorized v1.6.8 Java rollout only.
        # If any ARM asset is present, require the complete pair.
        if v != "1.6.8" or mode != "java" or tester:
            return errors + ["--allow-pending-arm64 is only for the stable 1.6.8 Java rollout"]
        arm_zip = zips(v)["java"]["macos-arm64"]
        arm_installers = set(java_installer_names(v)["macos-arm64"])
        pending_arm = not (arm_installers & have or arm_zip in have)
        if pending_arm:
            want -= {arm_zip} | arm_installers
    # the Java installers: a slot is satisfied by any of its names, so a build that named jpackage's .exe the other way
    # is not reported missing (see java_installer_names)
    java_names = {n for slot_names in java_installer_names(v).values() for n in slot_names} if mode != "native" else set()
    if mode != "native":
        for slot, slot_names in java_installer_names(v).items():
            if pending_arm and slot == "macos-arm64":
                continue
            if not any(n in have for n in slot_names):
                errors.append(f"missing {slot_names[0]}")
        want = want - set(java_installers(v).values())
    for n in sorted(want - have):
        if not n.endswith(".AppImage"):
            errors.append(f"missing {n}")
    for n in sorted(have - want):
        if re.search(r"velo-client-\d|\.jar$|\.json$|\.sig$|\.txt$|\.md$|-sources", n) or n in java_names:
            continue
        errors.append(f"unexpected {n} in a {mode} release")
    # exactly what the updaters would pick, per platform: one installer, of the right engine
    for pl in PLATFORMS:
        if pending_arm and pl == "macos-arm64":
            continue
        for engine, pick in (("java", java_pick), ("native", native_pick)):
            if (engine == "native" and mode == "java"):
                continue
            if pick(names, v, pl) is None:
                errors.append(f"no {engine} zip for {pl}")
        for inno in (False, True) if pl == "windows-x64" else (False,):
            got = installer_pick(names, pl, inno)
            fits = set(native_installers(v, appimage=appimage).values()) if mode == "native" else java_names
            if got is not None and got not in fits:
                errors.append(f"{pl}{' (Inno)' if inno else ''}: an old launcher would take {got}, which is not a {'native' if mode == 'native' else 'Java'} installer")
            if got is None and not (pl == "windows-x64" and mode == "native" and not inno):
                errors.append(f"{pl}{' (Inno)' if inno else ''}: no installer an updater would pick")
    return errors + check_app_aliases(names, v, tester)


def check_java_manifests(directory, v, tester=False, platform=None, java_feature=None):
    """Check the actual Java app archive(s) before release upload, without expanding launcher jars."""
    version = app_version(v)
    if not re.fullmatch(r"\d+(?:\.\d+)+", version):
        return [f"invalid Java app version: {v}"]
    metadata = "velo-launcher-app.json"
    errors = []
    for pl in ([platform] if platform else PLATFORMS):
        name = zips(version, tester)["java"][pl]
        try:
            with zipfile.ZipFile(os.path.join(directory, name)) as z:
                entries = z.namelist()
                names = set(entries)
                if len(entries) != len(names):
                    errors.append(f"{name}: duplicate ZIP entry")
                    continue
                if metadata not in names:
                    errors.append(f"{name}: no {metadata}")
                    continue
                if z.getinfo(metadata).file_size > 64 * 1024:
                    errors.append(f"{name}: {metadata} is too large")
                    continue
                m = json.loads(z.read(metadata))
                if not isinstance(m, dict):
                    errors.append(f"{name}: manifest must be a JSON object")
                    continue
                if m.get("version") != version or m.get("platform") != pl:
                    errors.append(f"{name}: manifest identifies {m.get('version')!r}/{m.get('platform')!r}; expected {version}/{pl}")
                feature = m.get("javaFeature")
                if type(feature) is not int or feature <= 0:
                    errors.append(f"{name}: javaFeature must be a positive integer")
                elif java_feature is not None and feature != java_feature:
                    errors.append(f"{name}: javaFeature {feature}; expected {java_feature}")
                files = m.get("files")
                if not isinstance(files, list) or not all(
                    isinstance(f, str) and f and "/" not in f and "\\" not in f and ".." not in f
                    for f in files
                ):
                    errors.append(f"{name}: manifest files must be flat filenames")
                elif len(set(files)) != len(files) or set(files) != names - {metadata}:
                    errors.append(f"{name}: manifest files do not match the package")
                if "launcher.jar" not in names or z.getinfo("launcher.jar").file_size == 0:
                    errors.append(f"{name}: missing or empty launcher.jar")
        except FileNotFoundError:
            errors.append(f"missing {name}")
        except (OSError, RuntimeError, ValueError, zipfile.BadZipFile) as error:
            errors.append(f"{name}: cannot read app ZIP or manifest ({error})")
    return errors


def check_manifests(directory, v, tester=False):
    """The native zips' own manifests: version, kind, platform, javaFeature, binary and files must agree with the name and the content."""
    errors = []
    for pl, name in zips(v, tester)["native"].items():
        path = os.path.join(directory, name)
        if not os.path.isfile(path):
            continue
        with zipfile.ZipFile(path) as z:
            names = z.namelist()
            if "velo-launcher-app.json" not in names:
                errors.append(f"{name}: no velo-launcher-app.json")
                continue
            m = json.loads(z.read("velo-launcher-app.json"))
            if m.get("kind") != "native" or m.get("platform") != pl or m.get("version") != v:
                errors.append(f"{name}: manifest says {m.get('kind')}/{m.get('platform')}/{m.get('version')}")
            if not isinstance(m.get("javaFeature"), int):
                errors.append(f"{name}: javaFeature is not a number")
            if m.get("binary") not in names:
                errors.append(f"{name}: the binary {m.get('binary')} is not in the zip")
            for f in m.get("files", []):
                if f not in names:
                    errors.append(f"{name}: lists {f}, which is not in the zip")
            if pl.startswith("macos") and ".app/Contents/MacOS/" not in m.get("binary", ""):
                errors.append(f"{name}: a Mac build must be a whole .app")
    return errors


def listing(directory):
    return sorted(n for n in os.listdir(directory) if os.path.isfile(os.path.join(directory, n)))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["names", "expected", "collect", "select", "alias", "check", "check-app-aliases", "check-java-manifests"])
    ap.add_argument("--version", required=True)
    ap.add_argument("--mode", choices=MODES, default="java")
    ap.add_argument("--tester", action="store_true")
    ap.add_argument("--appimage", action="store_true")
    ap.add_argument("--allow-pending-arm64", action="store_true",
                    help="only for the stable 1.6.8 Java rollout: allow both ARM assets to be absent")
    ap.add_argument("--src")
    ap.add_argument("--dst")
    ap.add_argument("--dir")
    ap.add_argument("--json")
    ap.add_argument("--part", choices=["all", "zips", "installers"], default="all")
    ap.add_argument("--manifests", action="store_true")
    ap.add_argument("--manifests-only", action="store_true", help="check only the native zips' manifests (one runner's folder)")
    ap.add_argument("--platform", choices=PLATFORMS)
    ap.add_argument("--java-feature", type=int)
    a = ap.parse_args()
    v = a.version
    if a.allow_pending_arm64 and (a.cmd != "check" or a.tester or a.manifests or a.manifests_only or a.mode != "java" or v != "1.6.8"):
        ap.error("--allow-pending-arm64 only applies to the stable 1.6.8 Java release assets check")
    if a.cmd == "names":
        print(json.dumps({"zips": zips(v, a.tester), "native_installers": native_installers(v, a.tester, True), "java_installers": java_installers(v)}, indent=1))
        return 0
    if a.cmd == "expected":
        print("\n".join(sorted(expected(v, a.mode))))
        return 0
    if a.cmd == "collect":
        # one runner's output (package-native.sh, package-native-linux.sh, the workflow's Inno / dmg steps) -> final names
        p = prefix(a.tester)
        os.makedirs(a.dst, exist_ok=True)
        found = {}
        for n in listing(a.src):
            for pl in PLATFORMS:
                if n == f"{p}-{v}-native-{pl}.zip":
                    found[n] = n
            ni = native_installers(v, a.tester, True)
            mapping = {f"Velo-Client-Setup-{v}.exe": "windows", f"{p}_{v}_amd64.deb": "linux-deb", f"{p}-{v}-linux-x64.tar.gz": "linux-tar",
                       f"Velo-Client-{v}-macos-arm64.dmg": "macos-arm64", f"Velo-Client-{v}-macos-x64.dmg": "macos-x64",
                       f"Velo-Client-{v}-x86_64.AppImage": "linux-appimage", f"Velo-Tester-{v}-x86_64.AppImage": None,
                       f"{p}-{v}-macos-arm64.dmg": "macos-arm64", f"{p}-{v}-macos-x64.dmg": "macos-x64",
                       f"{p}-{v}-native-windows-x64-setup.exe": "windows"}
            if n in mapping and mapping[n] in ni:
                found[n] = ni[mapping[n]]
        if not found:
            print(f"nothing to collect in {a.src}", file=sys.stderr)
            return 1
        for src, dst in found.items():
            shutil.copy2(os.path.join(a.src, src), os.path.join(a.dst, dst))
            print(f"{src} -> {dst}")
        return 0
    if a.cmd == "select":
        z = zips(v)
        java_zips, native_zips = set(z["java"].values()), set(z["native"].values())
        installers = set(native_installers(v, appimage=True).values()) if a.mode == "native" else set(java_installers(v).values())
        zip_part = java_zips | (native_zips if a.mode != "java" else set())
        chosen = {"all": zip_part | installers, "zips": zip_part, "installers": installers}[a.part]
        for n in listing(a.dir):
            if n in chosen:
                print(os.path.join(a.dir, n))
        return 0
    if a.cmd == "alias":
        # a dash-form tag: the build writes the app zips under the dotted app version, the launchers ask for the tag form
        if not a.dir:
            print("alias needs --dir", file=sys.stderr)
            return 2
        made = write_aliases(a.dir, v, a.tester)
        for src, dst in made:
            print(f"{src} -> {dst}")
        if not made:
            print(f"no app zip to alias for {v} in {a.dir} (dotted tag, or nothing built there)", file=sys.stderr)
        return 0
    if a.cmd == "check-app-aliases":
        if a.json:
            data = json.load(open(a.json))
            assets = data.get("assets", data) if isinstance(data, dict) else data
            names = [x["name"] for x in assets]
        else:
            names = listing(a.dir)
        errors = check_app_aliases(names, v, a.tester)
        for e in errors:
            print("FAIL", e)
        print(f"{'FAIL' if errors else 'ok'}: app zip names for {v}")
        return 1 if errors else 0
    if a.cmd == "check-java-manifests":
        if not a.dir:
            ap.error("check-java-manifests needs --dir")
        errors = check_java_manifests(a.dir, v, a.tester, a.platform, a.java_feature)
        for error in errors:
            print("FAIL", error)
        print(f"{'FAIL' if errors else 'ok'}: Java app manifests for {v}")
        return 1 if errors else 0
    # check
    if a.manifests_only:
        errors = check_manifests(a.dir, v, a.tester)
        for e in errors:
            print("FAIL", e)
        print("FAIL" if errors else "ok", "manifests")
        return 1 if errors else 0
    if a.json:
        data = json.load(open(a.json))
        assets = data.get("assets", data) if isinstance(data, dict) else data
        names = [x["name"] for x in assets]
    else:
        names = listing(a.dir)
    errors = check(names, v, a.mode, a.tester, a.appimage, a.allow_pending_arm64)
    if a.manifests and a.dir:
        errors += check_manifests(a.dir, v, a.tester)
    for e in errors:
        print("FAIL", e)
    print(f"{'FAIL' if errors else 'ok'}: {len(names)} files, mode {a.mode}{' (tester)' if a.tester else ''}")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
