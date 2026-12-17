#!/usr/bin/env python3
"""Tests for release_assets.py, the one place that knows a launcher release's file names.

The rule that matters most here: on a dash-form tag (v1.6.7-5) the build writes the app zips under the dotted app version
(1.6.7.5) while every launcher asks for the name built from the tag (1.6.7-5). A release that carries only one of the two
leaves older launchers with no app zip at all, so they fall back to the installer - and the installer cannot move a
1.6.7.x install to another 1.6.7.x (same MSI version). That is what stranded 1.6.7.2 players on 2026-12-13/16.

Run: python3 -m unittest discover -s tools/release -p "test_*.py"
"""
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import release_assets as ra

SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "release_assets.py")
DASH = "1.6.7-5"
DOTTED = "1.6.7.6"


def release_names(v, mode="java"):
    return sorted(ra.expected(v, mode))


class TagForms(unittest.TestCase):
    def test_a_dash_tag_maps_to_the_dotted_app_version(self):
        self.assertEqual(ra.dotted(DASH), "1.6.7.5")
        self.assertIsNone(ra.dotted(DOTTED), "a dotted tag is already the app version")

    def test_a_dash_tag_needs_the_tag_form_of_every_app_zip(self):
        aliases = ra.app_zip_aliases(DASH)
        self.assertEqual(len(aliases), 4)
        for pl in ra.PLATFORMS:
            self.assertEqual(aliases[f"velo-client-launcher-{DASH}-app-{pl}.zip"], f"velo-client-launcher-1.6.7.5-app-{pl}.zip")

    def test_a_dotted_tag_needs_no_alias(self):
        self.assertEqual(ra.app_zip_aliases(DOTTED), {})
        self.assertFalse([n for n in release_names(DOTTED) if f"-{DOTTED}-app-" in n and n != f"velo-client-launcher-{DOTTED}-app-" + n.split("-app-")[-1]])

    def test_expected_names_carry_both_forms(self):
        names = release_names(DASH)
        self.assertIn(f"velo-client-launcher-{DASH}-app-windows-x64.zip", names)
        self.assertIn("velo-client-launcher-1.6.7.5-app-windows-x64.zip", names)


class TheReleaseGuard(unittest.TestCase):
    def test_a_release_with_only_the_dotted_name_fails(self):
        names = [n for n in release_names(DASH) if n != f"velo-client-launcher-{DASH}-app-windows-x64.zip"]
        errors = ra.check(names, DASH, "java")
        self.assertTrue(any("alias" in e for e in errors), errors)

    def test_a_release_with_only_the_tag_name_fails(self):
        names = [n for n in release_names(DASH) if n != "velo-client-launcher-1.6.7.5-app-windows-x64.zip"]
        errors = ra.check(names, DASH, "java")
        self.assertTrue(any("dotted" in e for e in errors), errors)

    def test_a_release_with_both_names_passes(self):
        errors = ra.check(release_names(DASH), DASH, "java")
        self.assertFalse([e for e in errors if "alias" in e or "dotted" in e], errors)

    def test_every_platform_is_checked_not_only_windows(self):
        names = [n for n in release_names(DASH) if n != f"velo-client-launcher-{DASH}-app-macos-arm64.zip"]
        errors = ra.check_app_aliases(names, DASH)
        self.assertEqual(len(errors), 1, errors)
        self.assertIn("macos-arm64", errors[0])

    def test_the_real_1_6_7_5_release_shape_passes(self):
        """The asset list v1.6.7-5 was left in on 2026-12-16, after the four aliases went up."""
        names = release_names(DASH)
        self.assertEqual(ra.check_app_aliases(names, DASH), [])


class Aliasing(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)

    def make_dotted_zips(self):
        for pl in ra.PLATFORMS:
            with open(os.path.join(self.dir, f"velo-client-launcher-1.6.7.5-app-{pl}.zip"), "wb") as f:
                f.write(b"PK\x05\x06" + pl.encode() + b"\0" * 18)

    def test_alias_copies_each_app_zip_to_its_tag_form_byte_for_byte(self):
        self.make_dotted_zips()
        made = ra.write_aliases(self.dir, DASH)
        self.assertEqual(len(made), 4)
        for pl in ra.PLATFORMS:
            dotted = os.path.join(self.dir, f"velo-client-launcher-1.6.7.5-app-{pl}.zip")
            tag = os.path.join(self.dir, f"velo-client-launcher-{DASH}-app-{pl}.zip")
            self.assertTrue(os.path.isfile(tag), tag)
            with open(dotted, "rb") as a, open(tag, "rb") as b:
                self.assertEqual(a.read(), b.read())
        self.assertEqual(ra.check_app_aliases(ra.listing(self.dir), DASH), [])

    def test_alias_is_idempotent(self):
        self.make_dotted_zips()
        ra.write_aliases(self.dir, DASH)
        before = {n: os.stat(os.path.join(self.dir, n)).st_mtime_ns for n in ra.listing(self.dir)}
        ra.write_aliases(self.dir, DASH)
        after = {n: os.stat(os.path.join(self.dir, n)).st_mtime_ns for n in ra.listing(self.dir)}
        self.assertEqual(before, after)

    def test_alias_does_nothing_for_a_dotted_tag(self):
        self.make_dotted_zips()
        self.assertEqual(ra.write_aliases(self.dir, DOTTED), [])
        self.assertEqual(len(ra.listing(self.dir)), 4)

    def test_the_command_line_aliases_and_then_guards(self):
        self.make_dotted_zips()
        run = lambda *a: subprocess.run([sys.executable, SCRIPT, *a], capture_output=True, text=True)
        fail = run("check-app-aliases", "--version", DASH, "--dir", self.dir)
        self.assertEqual(fail.returncode, 1, fail.stdout + fail.stderr)
        self.assertIn("no velo-client-launcher-1.6.7-5-app-windows-x64.zip alias", fail.stdout)
        alias = run("alias", "--version", DASH, "--dir", self.dir)
        self.assertEqual(alias.returncode, 0, alias.stderr)
        self.assertIn("velo-client-launcher-1.6.7.5-app-windows-x64.zip -> velo-client-launcher-1.6.7-5-app-windows-x64.zip", alias.stdout)
        ok = run("check-app-aliases", "--version", DASH, "--dir", self.dir)
        self.assertEqual(ok.returncode, 0, ok.stdout + ok.stderr)


if __name__ == "__main__":
    unittest.main()


# The real v1.6.7-5 asset list, read from the GitHub API on 2026-12-16: 21 files, both names of every app zip.
V1675_HEALTHY = """
Velo-Client-Setup-1.6.7.5.exe
Velo.Client.Launcher-1.6.7.exe
velo-client-1.6.7-5+1.21.1.jar
velo-client-1.6.7-5+1.21.10.jar
velo-client-1.6.7-5+1.21.11.jar
velo-client-1.6.7-5+1.21.4.jar
velo-client-1.6.7-5+26.1.jar
velo-client-1.6.7-5+26.2.jar
velo-client-1.6.7-5+26.3.jar
velo-client-launcher-1.6.7-5-app-linux-x64.zip
velo-client-launcher-1.6.7-5-app-macos-arm64.zip
velo-client-launcher-1.6.7-5-app-macos-x64.zip
velo-client-launcher-1.6.7-5-app-windows-x64.zip
velo-client-launcher-1.6.7.5-app-linux-x64.zip
velo-client-launcher-1.6.7.5-app-macos-arm64.zip
velo-client-launcher-1.6.7.5-app-macos-x64.zip
velo-client-launcher-1.6.7.5-app-windows-x64.zip
velo-client-launcher-1.6.7.5-linux-x64.tar.gz
velo-client-launcher-1.6.7.5-macos-arm64.dmg
velo-client-launcher-1.6.7.5-macos-x64.dmg
velo-client-launcher_1.6.7.5_amd64.deb
""".split()


class InstallerNames(unittest.TestCase):
    """The names package-launcher.yml actually uploads: the app version the build used, not the tag."""

    def test_installer_names_are_the_ones_the_build_writes(self):
        self.assertEqual(ra.java_installers(DASH), {
            "windows-wix": "Velo.Client.Launcher-1.6.7.exe",  # jpackage: three numbers
            "windows": "Velo-Client-Setup-1.6.7.5.exe",
            "linux-deb": "velo-client-launcher_1.6.7.5_amd64.deb",
            "linux-tar": "velo-client-launcher-1.6.7.5-linux-x64.tar.gz",
            "macos-arm64": "velo-client-launcher-1.6.7.5-macos-arm64.dmg",
            "macos-x64": "velo-client-launcher-1.6.7.5-macos-x64.dmg",
        })

    def test_a_dotted_tag_keeps_its_own_version(self):
        self.assertEqual(ra.java_installers(DOTTED)["windows"], f"Velo-Client-Setup-{DOTTED}.exe")
        self.assertEqual(ra.java_installers(DOTTED)["windows-wix"], "Velo.Client.Launcher-1.6.7.exe")

    def test_the_older_jpackage_exe_name_is_accepted(self):
        """v1.6.7-2 went out as Velo.Client.Launcher-1.6.7.2.exe: the same installer to every updater."""
        names = [n for n in V1675_HEALTHY if n != "Velo.Client.Launcher-1.6.7.exe"] + ["Velo.Client.Launcher-1.6.7.5.exe"]
        self.assertEqual(ra.check(names, DASH, "java"), [])

    def test_a_release_missing_an_installer_still_fails(self):
        names = [n for n in V1675_HEALTHY if not n.endswith("-macos-x64.dmg")]
        errors = ra.check(names, DASH, "java")
        self.assertTrue(any("missing velo-client-launcher-1.6.7.5-macos-x64.dmg" in e for e in errors), errors)

    def test_the_healthy_live_release_passes_clean(self):
        """The publish gate has to be silent on a good release, or nobody reads it."""
        self.assertEqual(ra.check(V1675_HEALTHY, DASH, "java"), [])

    def test_the_release_before_the_aliases_fails_on_the_app_zips(self):
        """v1.6.7-5 as it was published: every other file right, and four app zips a launcher cannot find."""
        names = [n for n in V1675_HEALTHY if not n.startswith(f"velo-client-launcher-{DASH}-app-")]
        errors = ra.check(names, DASH, "java")
        missing = [e for e in errors if e.startswith(f"missing velo-client-launcher-{DASH}-app-")]
        no_zip = [e for e in errors if e.startswith("no java zip for ")]
        aliases = [e for e in errors if " alias - " in e]
        self.assertEqual((len(missing), len(no_zip), len(aliases)), (4, 4, 4), errors)
        self.assertEqual(len(errors), 12, errors)
