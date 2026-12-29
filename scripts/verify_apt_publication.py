#!/usr/bin/env python3
"""Verify the trust chain before and after pushing to the flat APT repository."""
import gzip
import hashlib
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time

FINGERPRINT = "E3E2321D9DDC01B16A83BC5E0479ACA028E592B6"
KEY = Path(__file__).resolve().parents[1] / "deploy/cgpanel-archive-keyring.gpg"
PUBLIC = "https://raw.githubusercontent.com/ItzGlace/CGPanel/apt-2026"


def require(ok, message):
    if not ok:
        raise ValueError(message)


def version(tag):
    require(re.fullmatch(r"v(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}", tag, re.ASCII),
            "Expected a stable vX.Y.Z tag")
    return tuple(map(int, tag[1:].split(".")))


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def assets(folder, tag, checksum):
    version(tag)
    deb = folder / f"cgpanel_{tag[1:]}_amd64.deb"
    bundle = folder / f"CGPanel-{tag}-linux-x86_64.tar.gz"
    sums = folder / "SHA256SUMS"
    require(digest(sums) == checksum, "Release checksum manifest changed")
    expected = sorted(f"{digest(file)}  {file.name}" for file in (deb, bundle))
    require(sorted(sums.read_text().splitlines()) == expected,
            "Missing, duplicate or invalid package or archive checksum")
    for field, value in (("Package", "cgpanel"), ("Version", tag[1:]), ("Architecture", "amd64")):
        actual = subprocess.check_output(["dpkg-deb", "-f", deb, field], text=True).strip()
        require(actual == value, f"Unexpected .deb {field}")
    return deb


def match_release(signed, release):
    # gpgv can preserve the delimiter newline that Windows GnuPG adds
    # before the cleartext signature. Require byte equality everywhere else.
    require(signed in (release, release.removesuffix(b"\n"), release + b"\n"),
            "Conflicting signed Release files")


def check_signed(repo):
    """Verify both signatures with the bootstrap key and follow the hash chain."""
    require((repo / "cgpanel-archive-keyring.gpg").read_bytes() == KEY.read_bytes(), "Archive public key changed")
    fields = subprocess.check_output(
        ["gpg", "--batch", "--with-colons", "--show-keys", KEY], text=True).splitlines()
    require([line.split(":")[9] for line in fields if line.startswith("fpr:")] == [FINGERPRINT],
            "Unexpected signing fingerprint")
    verify = ["gpgv", "--keyring", KEY]
    signed = subprocess.check_output([*verify, "--output", "-", repo / "InRelease"])
    subprocess.run([*verify, repo / "Release.gpg", repo / "Release"], check=True)
    match_release(signed, (repo / "Release").read_bytes())
    hashes = signed.decode().split("\nSHA256:\n", 1)
    require(len(hashes) == 2, "Release has no SHA256 section")
    for file in (repo / "Packages", repo / "Packages.gz"):
        require(f" {digest(file)} {file.stat().st_size} {file.name}" in hashes[1].splitlines(),
                f"Invalid Release hash for {file.name}")
    index = (repo / "Packages").read_bytes()
    require(gzip.decompress((repo / "Packages.gz").read_bytes()) == index, "Index disagreement")

    def field(name):
        values = re.findall(rf"^{name}: (.+)$", index.decode(), re.MULTILINE)
        require(len(values) == 1, f"Expected one {name} in Packages")
        return values[0]

    tag = "v" + field("Version")
    version(tag)
    deb = repo / f"cgpanel_{tag[1:]}_amd64.deb"
    require(field("Package") == "cgpanel" and field("Architecture") == "amd64"
            and field("Filename") == "./" + deb.name, "Unexpected indexed package")
    require(field("Size") == str(deb.stat().st_size) and field("SHA256") == digest(deb),
            "Indexed package checksum mismatch")
    return tag, field("SHA256")


def guard(tag, latest, current, new_hash, current_hash):
    require(version(tag) >= max(version(latest), version(current)),
            "Refusing to downgrade GitHub Latest or signed APT")
    require(tag != current or new_hash == current_hash,
            "Refusing to overwrite a published package with different bytes")


def verify_public(repo, tag):
    """Exercise the actual installer URL and signed-by setting with isolated APT lists."""
    for name in (KEY.name, "InRelease", "Release", "Release.gpg", "Packages", "Packages.gz"):
        data = subprocess.check_output(
            ["curl", "-fsS", "--max-time", "30", "--max-filesize", "1048576", f"{PUBLIC}/{name}"])
        require(data == (repo / name).read_bytes(), f"Public {name} is stale or corrupt")

    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        (work / "lists/partial").mkdir(parents=True)
        (work / "status").touch()
        (work / "sources.list").write_text(f"deb [arch=amd64 signed-by={KEY}] {PUBLIC} ./\n")
        options = [
            "-o", f"Dir::Etc::sourcelist={work}/sources.list", "-o", "Dir::Etc::sourceparts=-",
            "-o", f"Dir::State::lists={work}/lists", "-o", f"Dir::State::status={work}/status",
            "-o", "Dir::Cache::pkgcache=", "-o", "Dir::Cache::srcpkgcache=",
            "-o", "APT::Update::Error-Mode=any", "-o", "Acquire::https::Timeout=30",
        ]
        subprocess.run(["apt-get", *options, "update"], cwd=work, check=True, timeout=120)
        policy = subprocess.check_output(["apt-cache", *options, "policy", "cgpanel"],
                                         env={**os.environ, "LC_ALL": "C"}, text=True)
        require(f"Candidate: {tag[1:]}" in [line.strip() for line in policy.splitlines()],
                "Public APT candidate is stale")
        subprocess.run(["apt-get", *options, "download", f"cgpanel={tag[1:]}"],
                       cwd=work, check=True, timeout=180)
        name = f"cgpanel_{tag[1:]}_amd64.deb"
        require(digest(work / name) == digest(repo / name), "Public package checksum mismatch")


def wait_public(repo, tag, attempts=21):
    for i in range(attempts):
        try:
            verify_public(repo, tag)
            return
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            if i + 1 == attempts:
                raise
            print(f"Public APT check {i+1} failed ({error}). Retrying in 20s.", flush=True)
            time.sleep(20)


def main(mode, path, tag, *args):
    repo = Path(path)
    version(tag)
    if mode == "prepare":
        latest, checksum = args
        deb = assets(Path("package"), tag, checksum)
        require(not any(file.is_symlink() for file in repo.iterdir()), "Unexpected repository symlink")
        current, old_hash = check_signed(repo)
        guard(tag, latest, current, digest(deb), old_hash)
        require(not (repo / deb.name).exists() or digest(repo / deb.name) == digest(deb),
                "Refusing to replace an existing package")
    elif mode == "signed":
        deb = Path("package") / f"cgpanel_{tag[1:]}_amd64.deb"
        require(check_signed(repo) == (tag, digest(deb)), "Signed candidate differs from release")
    elif mode == "public":
        wait_public(repo, tag)
    else:
        raise ValueError("Unknown publication phase")
    print(f"Verified {mode} for {tag}")


if __name__ == "__main__":
    main(*sys.argv[1:])
