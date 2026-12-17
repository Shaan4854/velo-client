import unittest

import release_assets as assets

V = "1.6.8"


class TestStagedVelo168(unittest.TestCase):
    def setUp(self):
        self.full = set(assets.expected(V, "java"))
        self.arm = {assets.zips(V)["java"]["macos-arm64"], *assets.java_installer_names(V)["macos-arm64"]}
        self.initial = self.full - self.arm

    def test_flag_only_skips_complete_absence(self):
        self.assertTrue(assets.check(self.initial, V, "java"))
        self.assertEqual(assets.check(self.initial, V, "java", allow_pending_arm64=True), [])
        self.assertEqual(assets.check(self.full, V, "java"), [])
        for f in self.full & self.arm:
            with self.subTest(f=f):
                self.assertTrue(assets.check(self.initial | {f}, V, "java", allow_pending_arm64=True))

    def test_does_not_skip_intel(self):
        intel = assets.zips(V)["java"]["macos-x64"]
        self.assertTrue(assets.check(self.initial - {intel}, V, "java", allow_pending_arm64=True))

    def test_other_stable_version_cannot_use_exception(self):
        self.assertTrue(assets.check(assets.expected("1.6.9", "java"), "1.6.9", "java", allow_pending_arm64=True))
