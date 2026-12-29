#!/usr/bin/env python3
"""Check both locally built distribution formats before staging any public assets."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import tomllib


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def verify(dist):
    version = tomllib.loads(Path("Cargo.toml").read_text())["package"]["version"]
    deb = dist / f"cgpanel_{version}_amd64.deb"
    bundle = dist / f"CGPanel-v{version}-linux-x86_64.tar.gz"
    sums = (dist / "SHA256SUMS").read_text().splitlines()
    expected = [f"{digest(asset)}  {asset.name}" for asset in (bundle, deb)]
    if sorted(sums) != sorted(expected):
        raise ValueError("Checksum list does not match both versioned artifacts")
    for field, value in (("Package", "cgpanel"), ("Version", version), ("Architecture", "amd64")):
        actual = subprocess.check_output(["dpkg-deb", "-f", deb, field], text=True)
        if actual.strip() != value:
            raise ValueError(f"Wrong Debian {field}")
    if bundle.stat().st_size > 128 * 1024 * 1024:
        raise ValueError("Bundle exceeds the size accepted by earlier updaters")

    with tempfile.TemporaryDirectory(prefix="cgpanel-verify-") as staging:
        root = Path(staging)
        subprocess.run(["dpkg-deb", "-x", deb, root / "package"], check=True)
        payload = root / "package/usr/share/cgpanel/payload"
        with tarfile.open(bundle) as archive:
            names = set()
            for member in archive:
                path = Path(member.name)
                if (not member.isfile() or path.is_absolute() or ".." in path.parts
                        or path in names or path.parts[0] not in {"deploy", "bin", "tools", "manifest.json"}):
                    raise ValueError(f"Invalid archive entry {member.name}")
                names.add(path)
            archive.extractall(root / "bundle", filter="data")

        manifest = {"version": version, "platform": "ubuntu-24.04-x86_64"}
        if json.loads((payload / "manifest.json").read_text()) != manifest:
            raise ValueError("Package manifest mismatch")
        # Check every Python deployment helper in both channels. New installer
        # imports otherwise work in a source checkout but fail after extraction.
        required = {Path("manifest.json"), Path("deploy/reload-nginx")}
        required.update(Path("deploy").glob("*.py"))
        required.update(Path("tools") / asset for asset in (
            "rclone-v1.75.1-linux-amd64.zip",
            json.loads(Path("deploy/certbot-wheels.json").read_text())["archive"],
        ))
        if missing := required - names:
            raise ValueError(f"Missing files in release bundle: {missing}")
        for path in names:
            if path.parts[0] != "bin" and digest(payload / path) != digest(root / "bundle" / path):
                raise ValueError(f"Package and bundle disagree on {path}")

        for binary in ("cgpanel", "cgpanel-agent", "cgpanel-workspace", "cgpanel-egress", "cgpanel-acme-hook"):
            source = root / "bundle/bin" / binary
            target = payload / "bin" / binary
            if not (source.stat().st_mode & target.stat().st_mode & 0o111):
                raise ValueError(f"Missing executable bit on {binary}")
            if (payload / "target/release" / binary).resolve(strict=True) != target:
                raise ValueError(f"Incorrect release link for {binary}")
            # The Debian packager strips debug sections after copying the file.
            subprocess.run(["strip", "--strip-debug", source], check=True)
            if digest(source) != digest(target):
                raise ValueError(f"Binary mismatch for {binary}")
    print("Checked manifest, deployment files and five executables in each artifact")
    print(*expected, sep="\n")


if __name__ == "__main__":
    verify(Path(sys.argv[1]))
