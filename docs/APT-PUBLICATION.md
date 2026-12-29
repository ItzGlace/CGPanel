# APT publication and recovery

## One-time migration

The old archive at `apt` is frozen at 0.7.2. Its private key was unavailable for subsequent releases. The new `apt-2026` archive starts with the original 0.7.5 release package. This change is a new trust decision. No signature from the former key authenticates the new key. Verify the full fingerprint independently with the maintainer before proceeding. These instructions apply to Ubuntu 24.04 amd64 package installations using the standard source filename.

| Archive | Fingerprint |
| --- | --- |
| Legacy | `A1CFE2796A8924B3D02562BA81BA83CC10B12E2F` |
| Current | `E3E2321D9DDC01B16A83BC5E0479ACA028E592B6` |

Back up the existing source and key first. For a package installation with a missing source, skip only the missing backup files. Check for duplicate sources. Run as root and stop if any verification fails. The uniquely named key remains scoped to this source. Recheck the signed candidate and simulated changes before installation.

```bash
set -euo pipefail
work=$(mktemp -d /root/cgpanel-source.XXXXXXXX)
src=/etc/apt/sources.list.d/cgpanel.list
key=/usr/share/keyrings/cgpanel-archive-keyring.gpg
for f in "$src" "$key"; do if test -f "$f"; then cp -p "$f" "$work/"; fi; done
url=https://raw.githubusercontent.com/ItzGlace/CGPanel/apt-2026
curl --proto '=https' --fail --show-error --silent "$url/cgpanel-archive-keyring.gpg" -o "$work/new.gpg"
test "$(gpg --batch --with-colons --show-keys "$work/new.gpg" | awk -F: '$1=="fpr"{print $10}')" = E3E2321D9DDC01B16A83BC5E0479ACA028E592B6
curl --proto '=https' --fail --show-error --silent "$url/InRelease" -o "$work/InRelease"
gpgv --keyring "$work/new.gpg" "$work/InRelease"
install -m 0644 "$work/new.gpg" "$key"
printf 'deb [arch=amd64 signed-by=%s] %s ./\n' "$key" "$url" > "$src"
apt-get -o APT::Update::Error-Mode=any update
apt-cache policy cgpanel
apt-get --simulate install --only-upgrade --no-remove cgpanel
```

Retain the backup directory for rollback. Restore the matching source and public key together. Restoring a source does not downgrade the installed package.

## Restore the 2026 signing identity

Only the archive owner should perform these steps. Use a protected backup of the 2026 signing key on a trusted machine. The public key in Git cannot sign packages.

1. Review the release and APT workflows on `main`. Protect `main` and release tags from untrusted writes. Ensure GitHub Actions may write repository contents, including a fast-forward push to `apt-2026`. Use a trusted terminal without session recording and authenticate the GitHub CLI as the repository owner.
2. Check the secret key fingerprint locally. Verify it matches `E3E2321D9DDC01B16A83BC5E0479ACA028E592B6` and that the signing key is usable. Stop if it differs, is missing or is marked unavailable.

   ```bash
   set +x
   set -euo pipefail
   keydir=/path/to/2026-keyring
   fingerprint=E3E2321D9DDC01B16A83BC5E0479ACA028E592B6
   gpg --homedir "$keydir" --list-secret-keys --fingerprint "$fingerprint"
   ```

3. Pipe the armored export directly into the repository Actions secret. Keep the whole pipeline together. Never print the export, upload it as a file, paste it in chat or put it in Git. An environment-only secret is unavailable to this workflow.

   ```bash
   gpg --homedir "$keydir" --armor --export-secret-keys "$fingerprint" |
     gh secret set APT_SIGNING_KEY --repo ItzGlace/CGPanel
   ```

4. For an encrypted export, run `gh secret set APT_SIGNING_PASSPHRASE --repo ItzGlace/CGPanel` and enter the passphrase at its hidden prompt. The runner imports the key into a temporary GnuPG home and removes it on exit.
5. Back up the key securely offline. Plan an authenticated renewal well before the current key expires on December 28, 2029. If no valid secret key survives, stop signed publication until a separately reviewed trust migration can reach every installation. Do not substitute a new key in the workflow or disable verification.

## Repair an existing GitHub release

After the workflow changes are on `main`, open **Actions → Publish signed APT repository → Run workflow** on **main**. Alternatively run `gh workflow run apt.yml --ref main --repo ItzGlace/CGPanel`. Manual repair selects the current public stable Latest release. It checks the manifest digest reported by GitHub, both assets, package control fields, signed index and version order. A previous run that skipped signing cannot be repaired by rerunning its old workflow definition.

Confirm the new run finishes its public APT download check. On a disposable Ubuntu 24.04 amd64 machine with the CGPanel source already configured, run the following checks.

```bash
sudo apt-get -o APT::Update::Error-Mode=any update
apt-cache policy cgpanel
sudo apt-get --simulate install --only-upgrade cgpanel
```

The candidate must match GitHub Latest without the leading `v`. Check the repository URL and `signed-by` setting against the [installation guide](INSTALLATION.md). Keep package installations on APT.

## Publish a new stable version

Tag a reviewed commit on `main` only after release testing. **Publish release** runs CI, builds and verifies the optimized artifacts and stages a draft. Its required APT job pins the staged manifest digest, checks the current public key and both signatures, refuses downgrades or changed bytes for an existing package and fast-forwards `apt-2026`. Before promoting Latest it checks public metadata against the signed files, refreshes isolated APT lists, checks the candidate, downloads the package and compares its digest. It retries transient CDN discrepancies up to 21 attempts within the job timeout.

For a failed signing, push, public verification or promotion step, fix the reported condition and use **Re-run failed jobs** on the original **Publish release** run. Preserve the draft, its assets and the tag. If the push succeeded, APT may already serve the new version while GitHub still shows the previous Latest. Resume the failed release job to reconcile them. A manual repair of the older Latest would be rejected. Investigate any unexpected hash change, divergent branch or newer version before proceeding. Never force-push the archive or manually promote an unverified draft.
