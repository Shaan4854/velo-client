import os
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("go.sh").resolve()
FORK = "https://github.com/Shaan4854/velo-client.git"
UPSTREAM = "https://github.com/velo345/velo-client.git"


class ForkReleaseGuardTests(unittest.TestCase):
    def run_script(self, mode, fetch=FORK, push=FORK):
        with tempfile.TemporaryDirectory() as work:
            fake_git = Path(work) / "git"
            fake_git.write_text(
                '#!/bin/sh\n'
                'case "$*" in\n'
                '  "remote get-url --all origin") printf "%s\\n" "$FETCH_FIXTURE";;\n'
                '  "remote get-url --push --all origin") printf "%s\\n" "$PUSH_FIXTURE";;\n'
                '  *) echo "unexpected action $*" >&2; exit 99;;\n'
                'esac\n'
            )
            fake_git.chmod(0o755)
            env = dict(os.environ, PATH=work + os.pathsep + os.environ["PATH"], FETCH_FIXTURE=fetch, PUSH_FIXTURE=push)
            return subprocess.run(["bash", str(SCRIPT), mode], env=env, text=True, capture_output=True)

    def test_upstream_push_url_blocks_release_before_tagging(self):
        r = self.run_script("release", push=UPSTREAM)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("Refusing non-fork origin", r.stderr)
        self.assertNotIn("unexpected action", r.stderr)

    def test_upstream_fetch_url_blocks_release_before_tagging(self):
        r = self.run_script("release", fetch=UPSTREAM)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("Refusing non-fork origin", r.stderr)
        self.assertNotIn("unexpected action", r.stderr)

    def test_mixed_push_urls_block_release(self):
        r = self.run_script("release", push=FORK+"\n"+UPSTREAM)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("Refusing non-fork origin", r.stderr)

    def test_upstream_only_commands_are_disabled(self):
        for mode in ("mirror", "site", "park", "addons"):
            with self.subTest(mode=mode):
                r = self.run_script(mode)
                self.assertEqual(r.returncode, 2)
                self.assertIn("Not configured for fork Shaan4854/velo-client", r.stderr)


if __name__ == "__main__":
    unittest.main()
