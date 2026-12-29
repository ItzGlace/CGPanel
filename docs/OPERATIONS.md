# Administrator operations

## Install and upgrade

Use a dedicated Ubuntu 24.04 amd64 server with systemd and unified cgroups v2. Follow the [installation guide](https://github.com/ItzGlace/CGPanel/blob/main/docs/INSTALLATION.md) for a fresh host. For existing installations, review the [0.8.0 upgrade checks](https://github.com/ItzGlace/CGPanel/blob/main/docs/RELEASE-v0.8.0.md). For legacy v0.2 source installations, review the [original source upgrade procedure](https://github.com/ItzGlace/CGPanel/blob/main/docs/V0.2-GUIDE.md) separately. Arrange a maintenance window and verify off-server backups, available space, a separate SSH session and host console access before any upgrade.

In **Panel updates**, verify the installed version, channel and last successful check. Package installations use signed APT. Source and bundle installations follow stable GitHub releases. A manual check leaves the automatic installation preference unchanged. Review queued and running jobs before installing. Panel access pauses while the installer snapshots state, activates the update and checks the panel and broker.

## Accounts and domains

Create tenants in **User manager**. The quota counts resources of each type. Use **Resource budget** to configure aggregate CPU, memory, pressure threshold, swap, task and workspace limits. Assign domains explicitly to their owners, then attach only applications belonging to the same owner. Tenants may create subdomains under their assignments. Suspending an account revokes panel sessions. Stop its applications separately when required.

Panel login rules and remote database access support IP addresses and CIDRs. Keep host SSH access limited to server administrators. Panel terminals run inside application containers.

## Protect host capacity

Set aside RAM for the OS, panel, SSH, databases and other shared services. The default reserve is 1,024 MiB or 25% of RAM, whichever is larger. Review **User manager → Resource budget** for every account, including the administrator, and verify individual limits in **Applications**. A saved budget alone cannot prove kernel enforcement.

For an unenforced limit or an overcommitted host, check the broker journal, active usage, cgroup controllers and systemd overrides. Reduce demand before lowering a memory ceiling. Review the [isolation guide](https://github.com/ItzGlace/CGPanel/blob/main/docs/ISOLATION.md) before changing `CGPANEL_RESERVE_MB` or restarting services. After a memory-related exit, inspect the application logs and usage before increasing a budget or resuming a paused application.

## Service checks

```bash
systemctl status cgpanel cgpanel-agent nginx bind9
systemctl status cgpanel-certbot.timer cgpanel-auto-update.timer
journalctl -u cgpanel -u cgpanel-agent --since '1 hour ago'
systemctl list-timers cgpanel-certbot.timer cgpanel-auto-update.timer
```

`GET /healthz` reports the HTTP process is serving; it is not a complete dependency check. **Overview** and `GET /api/admin/system` report resource counts and broker host health. An `agent: unavailable` result means the broker check failed even if HTTP health is OK.

On **Overview**, **Periodic** means the browser is using HTTP fallback. **Offline** warns that displayed samples may be stale. Check the public origin, port, TLS and WebSocket forwarding for `/api/live` using the [live data guide](https://github.com/ItzGlace/CGPanel/blob/main/docs/LIVE.md). Check website and database availability separately.

The unprivileged HTTP service and privileged Rust broker communicate through `/run/cgpanel/agent.sock`. Application commands run in rootless Podman containers. Host operations are fixed broker operations; there is no general root shell API.

## Administrator API access

Open **Admin API → Create token** in a browser session. Choose read-only for reporting or full administrator access for provisioning. Set a 1–90 day lifetime and, when possible, the script's source CIDRs. Save the one-time secret; CGPanel stores only its SHA-256 hash and a display prefix. At most 20 active tokens are allowed per administrator.

Revoke unused tokens from the same page. Changing the administrator password revokes all that account's tokens and sessions. Account enablement and panel IP rules are rechecked on every bearer request. Token management requires a browser/login session with CSRF protection; tokens cannot create more tokens or change the administrator password. Full-admin tokens can provision, execute tenant commands, restore and delete resources. Read-only tokens still expose sensitive readable data and backup downloads; they are not public monitoring keys.

The [API guide](https://github.com/ItzGlace/CGPanel/blob/main/docs/API.md) includes curl and Python examples. The bundled OpenAPI file can be imported into API tools using the real panel HTTPS origin as the server URL.

## Backups and restore boundaries

Keep off-server backups of both `/var/lib/cgpanel/panel.db` and `/var/lib/cgpanel-agent/registry.json`, plus `/etc/cgpanel`, tenant workspaces, database data/dumps and required service configuration. Use SQLite's backup API instead of copying a live WAL database file alone. A per-website `.cgp` does not capture the complete host, panel accounts or certificate private keys.

After an update failure, check the rollback outcome in **Panel updates** and the root-only logs in `/var/lib/cgpanel-updates/`. Inspect `sudo dpkg --audit` on package hosts. A restored running panel can still have a pending package configuration. Preserve the matching `/var/backups/cgpanel-*` snapshot and diagnose the original error before retrying.

Before manual rollback, stop both panel services and preserve post-upgrade tenant changes. Restore matching SQLite, registry and binaries from one recovery snapshot. Restoring only a binary does not undo later provisioning changes. Validate database and domain ownership before any manual recovery.

## TLS, DNS and CDN

Public HTTP verification needs DNS pointing to the server and incoming port 80. Local DNS verification needs registrar delegation and public UDP/TCP 53. Cloudflare verification uses a scoped DNS token. The administrator can request a short-lived panel-IP certificate; IP validation uses HTTP, not DNS. The renewal timer runs every six hours. Review certificate expiry and renewal results in **Certificates & CDN** and `/var/log/letsencrypt/letsencrypt.log`.

A zone export is a point-in-time BIND file for provider import. Registrar changes and CDN activation happen at the provider; later DNS edits do not automatically synchronize. Cloudflare visitor headers are trusted only from the configured Cloudflare networks. Review those ranges as the provider updates them.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| API 401 | Token spelling, expiry or revocation; account enablement; eight-hour session expiry. |
| API 403 | Account/token IP filters, role, read-only token attempting POST, or missing session CSRF header. |
| Job queued for a long time | Broker/panel service health, pending jobs and whether its owner is enabled. |
| Job interrupted | The panel restarted while it ran. Inspect the target before retrying; restore/TLS/egress need a fresh reviewed request. |
| Domain returns 502 | Application health, startup logs and binding to `0.0.0.0:8080`. |
| Certificate validation fails | Public DNS, firewall, challenge path or delegated authoritative DNS, provider token scope. |
| SOCKS app cannot resolve DNS | Proxy availability and permission for TCP to `1.1.1.1:53`. Other UDP and IPv6 are intentionally blocked. |
| Backup delivery fails | Destination credentials, SSH host key, remote permissions, proxy connectivity and local disk space. The local archive remains available. |

Monitor free disk space and inodes. Bounded workspace volumes include retained workspaces. Check disk enforcement on older applications, and budget separately for databases, images, mail, logs and backups. Nginx/firewall controls cannot absorb upstream bandwidth saturation. Review [security boundaries](https://github.com/ItzGlace/CGPanel/blob/main/SECURITY.md) before production use.
