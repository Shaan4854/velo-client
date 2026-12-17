import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile

import release_assets as ra


class JavaAppManifests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def write(self, version="1.6.7.8", platform="windows-x64", **override):
        path = self.root / ra.zips(ra.app_version(version))["java"][platform]
        manifest = dict(version=ra.app_version(version), platform=platform, javaFeature=25,
                        files=["launcher.jar", "javafx-base.jar"])
        manifest.update(override)
        with zipfile.ZipFile(path, "w") as zip:
            zip.writestr("velo-launcher-app.json", json.dumps(manifest))
            zip.writestr("launcher.jar", "fixture")
            zip.writestr("javafx-base.jar", "fixture")
        return path

    def check(self, version="1.6.7.8", platform="windows-x64"):
        return ra.check_java_manifests(self.root, version, platform=platform, java_feature=25)

    def test_valid_dotted(self):
        self.write()
        self.assertEqual(self.check(), [])

    def test_dash_form_still_uses_dotted_manifest(self):
        self.write("1.6.7-8")
        self.assertEqual(self.check("1.6.7-8"), [])

    def test_wrong_identity_fails_even_with_right_filename(self):
        p = self.write()
        with zipfile.ZipFile(p, "w") as zip:
            zip.writestr("velo-launcher-app.json", json.dumps(
                dict(version="1.6.7.7", platform="linux-x64", javaFeature=25, files=["launcher.jar"])))
            zip.writestr("launcher.jar", "fixture")
        errors = self.check()
        self.assertEqual(len(errors), 1, errors)
        self.assertIn("expected 1.6.7.8/windows-x64", errors[0])

    def test_wrong_runtime_and_wrong_file_list_fail(self):
        self.write(javaFeature=21, files=["launcher.jar", "missing.jar"])
        errors = self.check()
        self.assertTrue(any("javaFeature 21; expected 25" in e for e in errors), errors)
        self.assertTrue(any("files do not match" in e for e in errors), errors)

    def test_missing_or_malformed_archive_fails(self):
        self.assertIn("missing ", self.check()[0])
        path = self.write()
        path.write_bytes(b'not a ZIP')
        self.assertIn("cannot read", self.check()[0])
        with zipfile.ZipFile(path, "w") as zip:
            zip.writestr("velo-launcher-app.json", b'not JSON')
        self.assertIn("cannot read", self.check()[0])

    def test_aggregate_requires_all_four_platforms(self):
        self.write()
        self.assertEqual(len(self.check(platform=None)), 3)
        for platform in ra.PLATFORMS:
            self.write(platform=platform)
        self.assertEqual(self.check(platform=None), [])

    def test_cli_returns_failure_for_unverified_payload(self):
        run = subprocess.run([sys.executable, str(Path(ra.__file__).resolve()), "check-java-manifests",
                              "--version", "1.6.7.8", "--dir", os.fspath(self.root),
                              "--platform", "windows-x64"], capture_output=True, text=True)
        self.assertEqual(run.returncode, 1, run.stdout + run.stderr)
        self.assertIn("missing velo-client-launcher-1.6.7.8-app-windows-x64.zip", run.stdout)
