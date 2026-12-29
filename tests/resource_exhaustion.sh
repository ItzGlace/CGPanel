#!/usr/bin/env bash
# Only for a fresh, single-use GitHub-hosted VM. Never target an installed panel.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ ${GITHUB_ACTIONS:-} != true || ${RUNNER_ENVIRONMENT:-} != github-hosted ||
      ${CGPANEL_DISPOSABLE_TEST:-} != 1 || ${RUNNER_OS:-} != Linux ||
      ${ImageOS:-} != ubuntu24 || $EUID == 0 ]]; then
  echo 'Requires a fresh GitHub-hosted Ubuntu 24.04 VM and CGPANEL_DISPOSABLE_TEST=1' >&2
  exit 1
fi
[[ $(cat /proc/1/comm) == systemd && -f /sys/fs/cgroup/cgroup.controllers ]]
for path in /etc/cgpanel /var/lib/cgpanel /var/lib/cgpanel-agent /var/lib/cgpanel-volumes /srv/cgpanel /usr/local/lib/cgpanel; do
  if sudo test -e "$path" || sudo test -L "$path"; then
    echo "Refusing existing hosting state at $path" >&2
    exit 1
  fi
done
test -x target/debug/cgpanel
fixture=$(cargo test --locked --bin cgpanel-agent --no-run --message-format=json |
  python3 -c '
import json, sys
binary, = [msg["executable"] for msg in map(json.loads, sys.stdin)
           if msg["reason"] == "compiler-artifact" and msg.get("executable")
           and msg["target"]["name"] == "cgpanel-agent" and msg["profile"]["test"]]
print(binary)')
test -x "$fixture"
"$fixture" --ignored --list | grep -Fx 'resource_fixture::isolated_memory_pressure: test'

sudo apt-get update -qq
sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
  podman uidmap slirp4netns fuse-overlayfs dbus-user-session crun openssh-server
sudo install -d /srv/cgpanel/tenants /run/sshd /usr/local/lib/cgpanel
sudo install -m 0755 deploy/workspace-volume.py /usr/local/lib/cgpanel/
sudo env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/root CGPANEL_DISPOSABLE_TEST=1 RUNNER_ENVIRONMENT=github-hosted GITHUB_ACTIONS=true \
  timeout 600 "$fixture" --ignored --exact resource_fixture::isolated_memory_pressure --nocapture
