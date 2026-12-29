#!/usr/bin/env python3
"""Publication guards, including the missing-key and missing-checksum failure modes."""
from pathlib import Path
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import verify_apt_publication as apt


class PublicationTests(unittest.TestCase):
    def test_cleartext_delimiter(self):
        release = b"Suite: stable\nSHA256:\n 1234 5 Packages\n"
        for data in (release, release[:-1], release + b"\n"):
            apt.match_release(data, release)
        for data in (release + b"\n\n", release + b"other", release.replace(b"1234", b"4321"),
                     release.replace(b"\n", b"\r\n"), b"\n" + release):
            with self.assertRaises(ValueError):
                apt.match_release(data, release)

    def test_release_order(self):
        apt.guard("v0.10.0", "v0.9.9", "v0.9.8", "a", "b")
        apt.guard("v0.8.0", "v0.8.0", "v0.8.0", "a", "a")
        for latest, current in (("v0.9.0", "v0.7.9"), ("v0.7.9", "v0.9.0"), ("v0.8.0", "v0.8.0")):
            with self.assertRaises(ValueError):
                apt.guard("v0.8.0", latest, current, "a", "b")
        for tag in ("v1.2", "v0.8.0-alpha", "v0.8.0\n", "v00.8.0", "../../v0.8.0"):
            with self.assertRaises(ValueError):
                apt.version(tag)

    def test_asset_binding(self):
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            deb = folder / "cgpanel_0.8.0_amd64.deb"
            bundle = folder / "CGPanel-v0.8.0-linux-x86_64.tar.gz"
            sums = folder / "SHA256SUMS"
            deb.write_bytes(b"test-deb")
            bundle.write_bytes(b"test-bundle")
            lines = [f"{apt.digest(file)}  {file.name}\n" for file in (bundle, deb)]
            for manifest in (lines[0], "".join(lines) + lines[1], lines[0] + lines[1].replace("0.8", "0.7")):
                sums.write_text(manifest)
                with self.assertRaises(ValueError):
                    apt.assets(folder, "v0.8.0", apt.digest(sums))
            sums.write_text("".join(lines))
            with self.assertRaises(ValueError):
                apt.assets(folder, "v0.8.0", "0" * 64)
            with patch.object(subprocess, "check_output", side_effect=["cgpanel", "0.8.0", "amd64"]):
                self.assertEqual(apt.assets(folder, "v0.8.0", apt.digest(sums)), deb)
            with patch.object(subprocess, "check_output", side_effect=["cgpanel", "0.7.2"]):
                with self.assertRaises(ValueError):
                    apt.assets(folder, "v0.8.0", apt.digest(sums))
            deb.write_bytes(b"wrong")
            with self.assertRaises(ValueError):
                apt.assets(folder, "v0.8.0", apt.digest(sums))

    def test_propagation(self):
        with patch.object(apt.time, "sleep") as pause:
            with patch.object(apt, "verify_public", side_effect=[ValueError("stale"), None]):
                apt.wait_public(None, "v0.8.0", attempts=2)
            pause.assert_called_once()
            with patch.object(apt, "verify_public", side_effect=ValueError("stale")):
                with self.assertRaises(ValueError):
                    apt.wait_public(None, "v0.8.0", attempts=2)

    def test_workflow_gate(self):
        bash = shutil.which("bash")
        self.assertIsNotNone(bash)
        for name in ("apt", "release"):
            yaml = (ROOT / f".github/workflows/{name}.yml").read_text()
            runs = re.findall(r"^        run: \|\n((?:          .*\n)+)", yaml, re.M)
            self.assertGreaterEqual(len(runs), 5)
            for script in runs:
                script = "\n".join(line[10:] for line in script.splitlines())
                subprocess.run([bash, "-n"], input=script, text=True, check=True)
            if name == "apt":
                self.assertNotIn("steps.signing.outputs.enabled", yaml)
                result = subprocess.run([bash], input=runs[0], text=True, capture_output=True,
                                        env={**os.environ, "ARCHIVE_KEY": ""})
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("APT_SIGNING_KEY is missing", result.stdout)
                self.assertLess(yaml.index("verify_apt_publication.py public"), yaml.index("gh release edit"))
            else:
                self.assertIn("--verify-tag --draft", yaml)
                self.assertIn("uses: ./.github/workflows/apt.yml", yaml)


if __name__ == "__main__":
    unittest.main()
