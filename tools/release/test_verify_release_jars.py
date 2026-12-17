import json
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

import verify_release_jars as verify

TAG = "v1.6.7.8"


class ReleaseJarTests(unittest.TestCase):
    def fixtures(self):
        return [{"name": name, "size": 200_000, "state": "uploaded"} for name in verify.expected_jars(TAG)]

    def test_all_eight_exact_names(self):
        chosen, errors = verify.select_assets(TAG, self.fixtures(), 100_000)
        self.assertEqual(len(chosen), 8)
        self.assertFalse(errors)

    def test_stale_asset_with_same_minecraft_suffix_is_rejected(self):
        assets = self.fixtures()
        assets[0]["name"] = assets[0]["name"].replace("1.6.7.8", "1.6.7.7")
        self.assertEqual(len(verify.select_assets(TAG, assets, 100_000)[1]), 1)

    def test_duplicate_name_is_rejected(self):
        assets = self.fixtures()
        self.assertEqual(len(verify.select_assets(TAG, assets + [assets[0]], 100_000)[1]), 1)

    def test_small_and_incomplete_upload_are_rejected(self):
        assets = self.fixtures()
        assets[0]["size"] = 50
        assets[1]["state"] = "new"
        self.assertEqual(len(verify.select_assets(TAG, assets, 100_000)[1]), 2)

    def metadata_result(self, mod_id, version, minecraft):
        with tempfile.TemporaryDirectory() as directory:
            p = Path(directory) / "fixture.jar"
            with zipfile.ZipFile(p, "w") as archive:
                archive.writestr("fabric.mod.json", json.dumps(
                    {"id": mod_id, "version": version, "depends": {"minecraft": minecraft}}))
            return verify.jar_integrity(p, "26.2", "1.6.7.8+26.2")

    def test_matching_metadata(self):
        self.assertIsNone(self.metadata_result("velo-client", "1.6.7.8+26.2", "~26.2"))

    def test_wrong_mod_or_build_or_game_is_rejected(self):
        for invalid in [("other", "1.6.7.8+26.2", "~26.2"),
                        ("velo-client", "1.6.7.7+26.2", "~26.2"),
                        ("velo-client", "1.6.7.8+26.2", "~26.1")]:
            with self.subTest(invalid=invalid):
                self.assertIsNotNone(self.metadata_result(*invalid))

    def test_corrupt_archive_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            p = Path(directory) / "fixture.jar"
            p.write_bytes(b"not a ZIP")
            self.assertIsNotNone(verify.jar_integrity(p, "26.2", "1.6.7.8+26.2"))

    def test_draft_works_via_release_id(self):
        release = [[{"tag_name": TAG, "draft": True, "id": 123}]]
        with mock.patch.object(verify.subprocess, "check_output",
                               side_effect=[json.dumps(release), json.dumps([self.fixtures()])]) as api:
            self.assertEqual(verify.release_assets(TAG, verify.REPO, None), self.fixtures())
        self.assertIn("/releases/123/assets?", api.call_args_list[1].args[0][2])

    def test_unrelated_tags_are_rejected(self):
        with self.assertRaises(ValueError):
            verify.expected_jars("updatetest-1.6.7.8")


if __name__ == "__main__":
    unittest.main()
