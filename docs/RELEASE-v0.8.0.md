# CGPanel 0.8.0

This development alpha targets dedicated Ubuntu 24.04 amd64 servers with systemd, unified cgroups v2 and rootless Podman. Rehearse on a disposable copy of your installation. Verify off-server backups and arrange a second administrative connection before upgrading.

## Changes

- **Overview and navigation.** Follow CPU, memory, disk, network, uptime, application state and service health in light and dark themes. Responsive controls, keyboard navigation, loading states and error recovery extend to hosting, account and administration pages.
- **Live data.** A shared same-origin WebSocket delivers scoped metrics, application log tails, deployment stages, jobs, alerts, update status and console output. HTTP fallback handles interruptions. The console remains a bounded command runner. See the [live guide](LIVE.md) for proxy configuration and measurement units.
- **Workload isolation.** Configure account and application memory, CPU, swap, task limits and pressure thresholds. Verify kernel enforcement in the panel. A host RAM reserve, bounded retries and restart-loop detection protect shared capacity. Review the [isolation guide](ISOLATION.md) before migration.
- **Database Studio.** Late requests stay scoped to the selected database. Fixes cover literal percent signs in identifiers, PostgreSQL key detection, read-only views and stale SQL output.
- **Updates.** Package installations use signed APT. Bundle installations check stable GitHub releases. The updater reports stages and failures, waits for locks, honors the automatic setting and checks disk and job state. Stable publication requires a verified public APT candidate before promotion to GitHub Latest.

## Before upgrading an existing server

1. Plan a maintenance window. For manual scheduling, record the automatic update setting and temporarily disable it in **Panel updates** before publication. Wait for active updates, backups, deployments and package operations to finish. Coordinate external package automation separately. Keep an SSH session and provider console available.
2. Verify a restorable, consistent off-server backup of the panel database, broker registry, credentials and configuration, tenant files, mail, DNS, TLS and database dumps. A VM snapshot is useful in addition. The installer snapshot covers panel recovery and selected host configuration. It does not capture all tenant data.
3. Inspect the host and installed version. Compare aggregate account budgets with physical RAM less the larger of 1 GiB or 25% of RAM, unless you configured a different reserve. Review previously overcommitted accounts first. Confirm CPU, memory and PID controllers are available. Leave room for staging, the recovery snapshot, database copies and at least 1 GiB of additional headroom on each affected filesystem.

```bash
cat /etc/os-release
dpkg --print-architecture
cat /sys/fs/cgroup/cgroup.controllers
free -h
df -h / /var /var/backups /usr /etc
df -i / /var /usr /etc
sudo cat /etc/cgpanel/version
sudo cat /etc/cgpanel/package-channel
dpkg-query -W -f='${Status} ${Version}\n' cgpanel
sudo dpkg --audit
systemctl list-jobs
```

For APT, require the marker `apt`, a fully configured package matching the active version, and an empty audit. A genuine source or bundle installation normally lacks both the marker and the installed package. If records disagree, stop and resolve the discrepancy. Never edit the marker to force another channel. Never run the fresh-host setup on an existing installation.

## Signed APT installations, including 0.7.2

The archive signing key changed in December 2026. Follow the [one-time migration](APT-PUBLICATION.md#one-time-migration) before checking for updates. The previous channel remains available at its last signed version.

Proceed only when [v0.8.0](https://github.com/ItzGlace/CGPanel/releases/tag/v0.8.0) is published and the repository serves it. These commands target **0.8.0** specifically. Stop on any error, hold, unexpected origin or version mismatch. If the archive is behind, the maintainer must [repair publication](APT-PUBLICATION.md).

```bash
cat /etc/apt/sources.list.d/cgpanel.list
gpg --show-keys --fingerprint /usr/share/keyrings/cgpanel-archive-keyring.gpg
apt-mark showhold
sudo apt-get -o APT::Update::Error-Mode=any update
apt-cache policy cgpanel
sudo apt-get --simulate install --only-upgrade --no-remove cgpanel=0.8.0
```

Require the key fingerprint `E3E2321D9DDC01B16A83BC5E0479ACA028E592B6`. Check the source uses `signed-by=/usr/share/keyrings/cgpanel-archive-keyring.gpg` and `https://raw.githubusercontent.com/ItzGlace/CGPanel/apt-2026 ./`. Confirm the candidate is 0.8.0 from that source and the simulation contains only expected changes. Keep signature verification enabled. In the maintenance window, run the following command once and review the confirmation.

```bash
sudo apt-get -o DPkg::Lock::Timeout=120 install --only-upgrade --no-remove cgpanel=0.8.0
```

The package configuration step invokes the snapshot and health-check installer on existing configured hosts. Allow it to finish even if the web interface reconnects. Do not start another installation from the panel.

## Source or release bundle installations

After GitHub Latest is v0.8.0, use **Panel updates → Check for updates**, confirm the GitHub channel and version, then **Install update**. The installer resolves Latest again when invoked. If the published version changes, review its release notes first. For a systemd-managed installation with the standard updater units, the equivalent manual actions are `sudo systemctl start cgpanel-update-check.service`, inspection of `sudo cat /var/lib/cgpanel-updates/status.json`, then `sudo systemctl start cgpanel-update.service`. Choose one route. Stay on the existing channel.

## Verify and recover

```bash
sudo cat /etc/cgpanel/version
curl --noproxy '*' -fsS http://127.0.0.1:2082/healthz
for unit in cgpanel cgpanel-agent nginx ssh cgpanel-auto-update.timer; do
  systemctl is-active "$unit" || break
done
sudo nginx -t
systemctl list-timers cgpanel-auto-update.timer
sudo journalctl -u cgpanel -u cgpanel-agent --since '30 minutes ago' --no-pager
sudo dpkg --audit
```

Require `0.8.0` in the version file and health response, an active broker, working SSH and a clean audit. For APT also repeat the package query. Sign in again, verify the expected channel and check time, and inspect each account and application for enforcement warnings. Test real sites, worker logs, database queries, DNS, mail and any custom proxies. Confirm WebSocket upgrade status 101 on `/api/live` or investigate fallback. Restore your preferred automatic update setting.

If activation fails, let the installer attempt rollback. Preserve the matching `/var/backups/cgpanel-*` directory and review `/var/lib/cgpanel-updates/last-install.log`, `last-update.log`, service journals and `sudo dpkg --audit`. A restored panel can coexist with an unconfigured package. Resolve the logged failure before retrying `sudo dpkg --configure cgpanel` for a pending package. Never delete locks. If recovery is incomplete, use the provider console and restore a consistent verified backup, preserving later tenant changes first. Recheck application cgroups and service health after recovery.
