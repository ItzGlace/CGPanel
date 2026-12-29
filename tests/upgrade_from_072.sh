#!/usr/bin/env bash
# Run after the signed candidate and cgpanel-package-test image have been built.
set -euo pipefail
cd "$(dirname "$0")/.."
version=${1:?expected candidate version}
revision=897f1de54512d7d86ffb8eb9249ca9aa7939d6fc
archive=$(mktemp -d)
trap 'rm -rf -- "$archive"' EXIT
deb=cgpanel_0.7.2_amd64.deb
for file in cgpanel-archive-keyring.gpg InRelease Release Release.gpg Packages Packages.gz "$deb"; do
  if git cat-file -e "$revision:$file" 2>/dev/null; then
    git show "$revision:$file" > "$archive/$file"
  else
    curl --proto '=https' --fail --retry 3 --max-time 180 -sS \
      "https://raw.githubusercontent.com/ItzGlace/CGPanel/$revision/$file" -o "$archive/$file"
  fi
done
# Check the immutable baseline independently. Native APT re-verifies InRelease,
# the index and package hashes before installing by name inside the container.
gpgv --keyring "$PWD/tests/fixtures/legacy-cgpanel.gpg" --status-fd=1 "$archive/InRelease" \
  | grep '^\[GNUPG:\] VALIDSIG A1CFE2796A8924B3D02562BA81BA83CC10B12E2F '
echo "8fb1bd3ba4ee239055c1b35de0de28139726407f37a9ff726d7e29d5466e8a55  $archive/$deb" | sha256sum --check -
python3 - "$archive" <<'PY'
from pathlib import Path
import sys
from scripts import verify_apt_publication as apt
# The fixed legacy package is the only test input trusted with the retired key.
apt.KEY = Path("tests/fixtures/legacy-cgpanel.gpg").resolve()
apt.FINGERPRINT = "A1CFE2796A8924B3D02562BA81BA83CC10B12E2F"
from scripts.verify_apt_publication import check_signed, require
require(check_signed(Path(sys.argv[1])) == (
    "v0.7.2", "8fb1bd3ba4ee239055c1b35de0de28139726407f37a9ff726d7e29d5466e8a55"
), "Unexpected archive baseline")
PY
for mode in packaged candidate; do
  docker run --rm --network none -e "CGPANEL_UPDATER_MODE=$mode" -v "$PWD:/project:ro" -v "$archive:/baseline:ro" \
  -e CGPANEL_DISPOSABLE_TEST=1 -e "CGPANEL_UPGRADE_NEW_VERSION=$version" \
  cgpanel-package-test python3 tests/upgrade_from_072.py
done
