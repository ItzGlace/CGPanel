# Workload isolation and recovery

Use Ubuntu 24.04 with systemd, unified cgroups v2, CPU, memory and PID controllers, and rootless Podman with its systemd cgroup manager. The privileged broker checks the tenant's Linux name, numeric UID, home and exclusive local UID before managing that account's slice. It never sets an aggregate limit on `user.slice`. The panel, SSH and shared database services run outside tenant workload slices.

## Plan the host reserve

The broker holds back the larger of **1,024 MiB or one quarter of RAM** from tenant budgets. Set `CGPANEL_RESERVE_MB` in `/etc/cgpanel/agent.env` to override the reserve. Use an integer of at least 512 and leave at least 64 MiB for tenant workloads. Allow more than the minimum on hosts running databases, mail, monitoring or many simultaneous backups. Budget for peak demand from those services. The reserve limits how much RAM CGPanel tenant slices can claim. It cannot stop an unrelated system service from exhausting its own resources.

Before changing this setting, add up every account RAM budget, including unused allocations and the administrator's hosting account. The total plus the reserve should fit in RAM. Apply changes during a maintenance window with `sudo systemctl restart cgpanel-agent cgpanel`, then check budgets and workload health. New budgets that exceed available capacity fail with the remaining MiB in the error.

| Setting | Application default | New account default |
| --- | --- | --- |
| Hard memory limit | 512 MiB | One quarter of usable RAM, clamped to 1,024–2,048 MiB and at most usable RAM |
| Memory pressure threshold | 85% of hard limit | 85% of hard limit |
| Additional swap | 0 MiB | 0 MiB |
| CPU quota | 1,000 millicores | Available CPUs, up to 2,000 millicores |
| Tasks, including threads | 128 | 1,024 |
| Workspace volume allocation | 1,024 MiB | 4,096 MiB |

Administrators can edit account budgets and application limits in the panel. A locked application denies tenant allocation changes. An unlocked application lets its tenant redistribute memory, CPU and disk within the account budget. Only administrators can change swap, task counts, pressure thresholds and the lock. CPU is expressed in thousandths of a core. Account quotas round down to whole percentage points. Pressure thresholds round down to whole MiB. Swap is extra space above the RAM ceiling, and requires kernel swap accounting.

The broker includes a running IDE's 384 MiB, 750 millicores and 192 tasks in reservations. A SOCKS gateway adds 192 MiB, 500 millicores and 64 tasks. Leave headroom within the account for the user manager, container monitors, builds and runtime overhead. PHP image builds and image pulls/loads run with a 768 MiB, single-CPU, 128-task scope for the client process. PHP build steps have a separate memory and CPU ceiling inside the account. Worker apps, deployment commands, terminals and scheduled commands share their target container's limits. File storage, shared SQL engines and external services have separate accounting.

## What happens on an upgrade

The broker restores policies from its root-owned registry and writes marked drop-ins under `/etc/systemd/system/user-UID.slice.d/` and `user@UID.service.d/`. Account deletion removes only that tenant's marked files. Existing applications use the saved allocation or the default above for missing fields. The broker reconciles running containers and leaves stopped applications stopped. Stopped application changes take effect on the next authorized start.

Podman 4.9 can revert live changes when it restarts a container. The broker checks all limits on managed starts and repairs drift on its next observation of a Podman-initiated restart. During this interval the original container limits and the persistent account ceiling apply. Monitor the account and application enforcement indicators, especially after reducing a limit.

When old budgets exceed usable memory, reconciliation computes proportional effective account limits. A proposed limit below live usage is refused to avoid a forced OOM. Review the warning, reduce demand, lower allocations and budgets, then restart the broker during maintenance. Until verification succeeds, treat the workload as **unprotected**. Administrative and recovery APIs remain available even when a host lacks required controllers. New deployments and explicit starts require verified account limits.

The account cap is the upper bound for all scopes below that user slice. `memory.high` induces reclaim and throttling. At `memory.max` the kernel can kill processes within the affected cgroup. New applications use Podman's bounded `on-failure:3`. The broker tracks explicit run intent across boots, leaves manually stopped apps and completed workers alone, and checks legacy unlimited restart policies at roughly 20-second intervals. A burst of five observed retries within 90 seconds pauses that container. Check logs, fix the startup error or adjust the budget before explicitly starting it again.

## Verify an installation

Review the application page and the account budget. `GET /api/v5/users/{id}/budget` reports `isolation.enforced`, `error`, `swap_supported`, `effective_memory_mb`, `memory_mb`, `pids` and `oom_kills`. Missing measurements are null. Account enforcement and individual container enforcement are checked separately.

For a read-only host check, replace the example account ID with the actual 32-character tenant ID.

```bash
tenant=0123456789abcdef0123456789abcdef
uid=$(id -u "cg_${tenant:0:20}") || exit 1
group=/sys/fs/cgroup/user.slice/user-$uid.slice
systemctl status "user-$uid.slice" "user@$uid.service"
for f in memory.current memory.high memory.max memory.swap.max memory.events cpu.max pids.current pids.max; do
  printf '%s\n' "$f"
  cat "$group/$f"
done
sudo journalctl -u cgpanel-agent --since '1 hour ago'
```

Missing controllers, an unexpected cgroup path, a shared UID, an existing conflicting drop-in or a limit below live usage require administrator attention. Check for stale UID mappings and systemd overrides before any retry. Avoid restarting the shared user manager while tenant workloads are active.

Use the isolated `tests/resource_exhaustion.sh` workflow for pressure testing. It requires a fresh GitHub-hosted Ubuntu 24.04 VM and explicitly refuses an installed panel. Never run memory exhaustion tests against customer workloads.
