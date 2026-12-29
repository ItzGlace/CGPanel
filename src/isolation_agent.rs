//! Enforce workload budgets at the non-delegated user slice, above every
//! rootless Podman scope. Never touch user.slice, SSH or system services.
use super::*;
use std::collections::BTreeSet;
use std::path::PathBuf;

const MIB: u64 = 1 << 20;
const CG: &str = "/sys/fs/cgroup";

fn capacity(total: u64, reserve: Option<u64>) -> Result<(u64, u64)> {
    let reserve = reserve.unwrap_or_else(|| (total / 4).max(1024));
    ensure!(reserve>=512 && total.saturating_sub(reserve)>=64,
        "Insufficient RAM for a safe tenant slice. Check CGPANEL_RESERVE_MB (minimum 512 MiB) and physical RAM");
    Ok((total - reserve, reserve))
}

fn available() -> Result<(u64, u64)> {
    let info = std::fs::read_to_string("/proc/meminfo")?;
    let ram = info
        .lines()
        .find_map(|l| {
            l.strip_prefix("MemTotal:")?
                .split_whitespace()
                .next()?
                .parse::<u64>()
                .ok()
        })
        .context("Cannot determine physical RAM")?
        / 1024;
    let ceiling = read_n(Path::new(CG), "memory.max")
        .map(|n| n / MIB)
        .unwrap_or(ram);
    let reserve = std::env::var("CGPANEL_RESERVE_MB")
        .ok()
        .map(|s| s.parse::<u64>())
        .transpose()
        .context("CGPANEL_RESERVE_MB must be an integer")?;
    capacity(ram.min(ceiling), reserve)
}

pub fn default_budget() -> Value {
    let usable = available().map(|(n, _)| n).unwrap_or(2048);
    let memory = (usable / 4).clamp(1024, 2048).min(usable);
    let cores = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1)
        .min(2);
    json!({"memory_mb":memory,"cpu_millis":cores*1000,"disk_mb":4096,"pids_max":1024,"memory_high_pct":85,"swap_mb":0})
}

fn tenants(reg: &Registry) -> BTreeSet<&str> {
    reg.items
        .values()
        .filter(|i| matches!(i.kind.as_str(), "apps" | "tenant_limits"))
        .map(|i| i.tenant.as_str())
        .collect()
}

// Existing overcommitted installations get a proportional effective ceiling.
// New commitments cannot displace another account's reserved memory.
fn cap(usable: u64, others: u64, wanted: u64, admission: bool) -> Result<u64> {
    if others.saturating_add(wanted) <= usable {
        return Ok(wanted);
    }
    ensure!(!admission,"Server RAM budget exhausted: {} MiB available after host reserve and other accounts. Reduce account budgets",usable.saturating_sub(others));
    let reduced = wanted.saturating_mul(usable) / others.saturating_add(wanted);
    ensure!(
        reduced >= 64,
        "Overcommitted server RAM; reduce account budgets before starting workloads"
    );
    Ok(reduced)
}

fn target(reg: &Registry, tenant: &str, requested: &Value, admission: bool) -> Result<Value> {
    let (usable, _) = available()?;
    let others = tenants(reg)
        .into_iter()
        .filter(|t| *t != tenant)
        .map(|t| {
            reg.items
                .get(t)
                .filter(|i| i.kind == "tenant_limits" && i.tenant == t)
                .and_then(|i| i.data["memory_mb"].as_u64())
                .unwrap_or(2048)
        })
        .fold(0u64, u64::saturating_add);
    let mut target = requested.clone();
    target["memory_mb"] = json!(cap(
        usable,
        others,
        requested["memory_mb"]
            .as_u64()
            .context("Missing account memory limit")?,
        admission
    )?);
    Ok(target)
}

fn checked_uid(passwd: &str, tenant: &str) -> Result<u32> {
    ensure!(
        tenant.len() == 32 && identifier(tenant),
        "Invalid tenant ID"
    );
    let username = user(tenant);
    let mut matches = passwd
        .lines()
        .map(|line| line.split(':').collect::<Vec<_>>())
        .filter(|f| f.len() == 7 && f[0] == username);
    let entry = matches
        .next()
        .context("Tenant Linux account not provisioned")?;
    let uid = entry[2].parse::<u32>()?;
    ensure!(
        uid >= 1000
            && entry[5] == home(tenant)
            && matches.next().is_none()
            && passwd
                .lines()
                .filter(
                    |line| line.split(':').nth(2).and_then(|s| s.parse::<u32>().ok()) == Some(uid)
                )
                .count()
                == 1,
        "Refusing to modify an unverified or shared Linux account"
    );
    Ok(uid)
}

pub fn local_uid(tenant: &str) -> Result<u32> {
    checked_uid(&std::fs::read_to_string("/etc/passwd")?, tenant)
}

fn slice(uid: u32) -> PathBuf {
    PathBuf::from(format!("{CG}/user.slice/user-{uid}.slice"))
}

fn read_n(path: &Path, key: &str) -> Option<u64> {
    std::fs::read_to_string(path.join(key))
        .ok()?
        .trim()
        .parse()
        .ok()
}

fn supported() -> Result<()> {
    let list = std::fs::read_to_string(format!("{CG}/cgroup.controllers"))
        .context("Isolation unavailable: unified cgroups v2 required")?;
    for c in ["cpu", "memory", "pids"] {
        ensure!(
            list.split_whitespace().any(|v| v == c),
            "Isolation unavailable: cgroup v2 {c} controller missing"
        );
    }
    ensure!(
        Path::new("/run/systemd/system").is_dir(),
        "Isolation requires systemd and delegated rootless Podman"
    );
    Ok(())
}

fn high(limits: &Value) -> u64 {
    limits["memory_mb"].as_u64().unwrap_or(512) * limits["memory_high_pct"].as_u64().unwrap_or(85)
        / 100
        * MIB
}

fn cpu_ok(text: &str, millis: u64) -> bool {
    let mut parts = text.split_whitespace().map(|s| s.parse::<u64>());
    let (Some(Ok(quota)), Some(Ok(period))) = (parts.next(), parts.next()) else {
        return false;
    };
    quota > 0 && period > 0 && quota.saturating_mul(1000) == period.saturating_mul(millis)
}

fn verify(path: &Path, limits: &Value) -> Result<()> {
    let mem = limits["memory_mb"]
        .as_u64()
        .context("Missing memory limit")?;
    let swap = limits["swap_mb"].as_u64().unwrap_or(0);
    for (key, want) in [
        ("memory.max", mem * MIB),
        ("memory.high", high(limits)),
        ("pids.max", limits["pids_max"].as_u64().unwrap_or(128)),
        ("memory.swap.max", swap * MIB),
    ] {
        if key == "memory.swap.max" && !path.join(key).exists() && swap == 0 {
            continue;
        }
        let actual = read_n(path, key);
        ensure!(actual == Some(want),
            "Isolation not enforced: expected {key}={want}, got {actual:?}. Check systemd delegation and cgroups v2");
    }
    let cpu =
        std::fs::read_to_string(path.join("cpu.max")).context("Missing cgroup CPU controller")?;
    let cpu_limit = limits["cpu_millis"].as_u64().context("Missing CPU limit")?;
    let expected = if path.extension().is_some_and(|ext| ext == "slice") {
        cpu_limit / 10 * 10
    } else {
        cpu_limit
    };
    ensure!(
        cpu_ok(&cpu, expected),
        "Isolation not enforced: CPU quota differs from the requested value"
    );
    Ok(())
}

fn slice_config(tenant: &str, limits: &Value, swap: bool) -> String {
    let memory = limits["memory_mb"].as_u64().unwrap();
    let cpu = limits["cpu_millis"].as_u64().unwrap();
    // systemd rounds CPUQuota to whole percentages; round down, never up.
    let mut content=format!("# CGPanel tenant {tenant}\n[Slice]\nMemoryAccounting=yes\nCPUAccounting=yes\nTasksAccounting=yes\nMemoryHigh={}\nMemoryMax={}M\nCPUQuota={}%\nTasksMax={}\n",high(limits),memory,cpu/10,limits["pids_max"]);
    if swap {
        content.push_str(&format!("MemorySwapMax={}M\n", limits["swap_mb"]));
    }
    content
}

fn safe_to_lower(path: &Path, limits: &Value) -> Result<()> {
    if let Some(current) = read_n(path, "memory.current") {
        let max = limits["memory_mb"]
            .as_u64()
            .context("Invalid memory limit")?
            * MIB;
        ensure!(read_n(path,"memory.max")==Some(max)||current<=max,
            "Current usage exceeds proposed memory limit. Stop or reduce this tenant's workloads first");
    }
    Ok(())
}

async fn write_unit(unit: &str, tenant: &str, contents: &str) -> Result<bool> {
    let dir = format!("/etc/systemd/system/{unit}.d");
    tokio::fs::create_dir_all(&dir).await?;
    let path = format!("{dir}/90-cgpanel.conf");
    match tokio::fs::read_to_string(&path).await {
        Ok(prev) => {
            ensure!(
                prev.starts_with(&format!("# CGPanel tenant {tenant}\n")),
                "UID has stale isolation configuration. Review {path}"
            );
            if prev == contents {
                return Ok(false);
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
        Err(e) => return Err(e.into()),
    }
    atomic(&path, contents, 0o644).await?;
    Ok(true)
}

async fn provision(tenant: &str, limits: &Value) -> Result<()> {
    supported()?;
    let id = local_uid(tenant)?;
    ensure!(
        uid(tenant).await?.parse::<u32>()? == id,
        "Tenant identity mismatch"
    );
    let path = slice(id);
    safe_to_lower(&path, limits)?;
    let swap = Path::new(CG).join("user.slice/memory.swap.max").exists()
        || Path::new(CG).join("system.slice/memory.swap.max").exists();
    ensure!(
        swap || limits["swap_mb"] == 0,
        "This kernel lacks cgroup swap accounting"
    );
    let unit = format!("user-{id}.slice");
    let manager = format!("user@{id}.service");
    let changed = write_unit(&unit, tenant, &slice_config(tenant, limits, swap)).await?;
    let delegate = write_unit(
        &manager,
        tenant,
        &format!("# CGPanel tenant {tenant}\n[Service]\nDelegate=cpu memory pids\n"),
    )
    .await?;
    if changed || delegate || verify(&path, limits).is_err() {
        run("systemctl", &["daemon-reload"]).await?;
    }
    run("loginctl", &["enable-linger", &user(tenant)]).await?;
    run("systemctl", &["start", &manager]).await?;
    // Reload is asynchronous with respect to kernel cgroup realization.
    for _ in 0..20 {
        if verify(&path, limits).is_ok() {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    verify(&path, limits)
}

pub fn admit(reg: &Registry, tenant: &str, limits: &Value) -> Result<()> {
    supported()?;
    target(reg, tenant, limits, true)?;
    Ok(())
}

pub async fn restore(reg: &Registry, tenant: &str, limits: &Value) -> Result<()> {
    let configured = target(reg, tenant, limits, false)?;
    provision(tenant, &configured).await
}

pub async fn setup(reg: &Registry, tenant: &str, limits: &Value) -> Result<()> {
    let previous = resources_agent::budget(reg, tenant);
    let reduction = tenants(reg).contains(tenant)
        && limits["memory_mb"].as_u64() < previous["memory_mb"].as_u64();
    let configured = target(reg, tenant, limits, !reduction)?;
    provision(tenant, &configured).await
}

pub fn require_account(reg: &Registry, tenant: &str) -> Result<()> {
    let requested = resources_agent::budget(reg, tenant);
    let mut target = target(reg, tenant, &requested, false)?;
    let path = slice(local_uid(tenant)?);
    // An administrator may have lowered a different account's budget since
    // reconciliation. Retain the stricter existing ceiling until next reload.
    if let Some(current) = read_n(&path, "memory.max").map(|n| n / MIB) {
        if current >= 64 && current < target["memory_mb"].as_u64().unwrap() {
            target["memory_mb"] = json!(current);
        }
    }
    verify(&path, &target)
}

pub fn status(reg: &Registry, tenant: &str, limits: &Value) -> Value {
    let path = local_uid(tenant).map(slice);
    let current = |k: &str| path.as_ref().ok().and_then(|p| read_n(p, k));
    let events = path
        .as_ref()
        .ok()
        .and_then(|p| std::fs::read_to_string(p.join("memory.events")).ok());
    let oom = events.as_ref().and_then(|s| {
        s.lines()
            .find_map(|l| l.strip_prefix("oom_kill ")?.parse::<u64>().ok())
    });
    let effective = current("memory.max").map(|n| n / MIB);
    let result = require_account(reg, tenant);
    let mut error = result
        .as_ref()
        .err()
        .map(ToString::to_string)
        .unwrap_or_default();
    if result.is_ok() && effective.is_some_and(|v| v < limits["memory_mb"].as_u64().unwrap_or(0)) {
        error="Host reserve reduces this overcommitted account's effective RAM. Reduce account budgets.".into();
    }
    let swap = path
        .as_ref()
        .is_ok_and(|p| p.join("memory.swap.max").exists());
    json!({"enforced":result.is_ok(),"error":error,"swap_supported":swap,"effective_memory_mb":effective,
        "memory_mb":current("memory.current").map(|n|n/MIB),"pids":current("pids.current"),"oom_kills":oom})
}

pub fn app_args(tenant: &str, limits: &Value, create: bool) -> Result<Vec<String>> {
    let memory = limits["memory_mb"]
        .as_u64()
        .context("Missing memory limit")?;
    let cpu = limits["cpu_millis"].as_u64().context("Missing CPU limit")?;
    let mut options = args(&[
        "--memory",
        &format!("{memory}m"),
        "--cpus",
        &format!("{:.3}", cpu as f64 / 1000.0),
        "--pids-limit",
        &limits["pids_max"].to_string(),
    ]);
    let swap = limits["swap_mb"].as_u64().unwrap_or(0);
    if slice(local_uid(tenant)?).join("memory.swap.max").exists() {
        options.extend(args(&["--memory-swap", &format!("{}m", memory + swap)]));
    } else {
        ensure!(swap == 0, "Swap accounting unavailable");
    }
    if create {
        options.extend(args(&[
            "--cgroup-conf",
            &format!("memory.high={}", high(limits)),
            "--cgroup-conf",
            &format!("pids.max={}", limits["pids_max"]),
        ]));
    }
    Ok(options)
}

fn app_path(tenant: &str, pid: u32, id: &str) -> Result<PathBuf> {
    metrics_agent::app_cgroup(local_uid(tenant)?, pid, id).context(
        "Application is outside its dedicated tenant slice. Check Podman's systemd cgroup manager",
    )
}

fn soft_limit(path: &Path, limits: &Value) -> Result<()> {
    let value = high(limits);
    if read_n(path, "memory.high") != Some(value) {
        std::fs::write(path.join("memory.high"), value.to_string())
            .context("Cannot set memory.high")?;
    }
    verify(path, limits)
}

pub fn refresh_high(tenant: &str, data: &Value, pid: u32, id: &str) -> Result<()> {
    let path = app_path(tenant, pid, id)?;
    repair_scope(&path, &resources_agent::allocation(data))
}

// Podman 4.9 updates the running OCI instance. A spontaneous restart can
// restore the old spec, including old CPU, swap, memory and task limits.
// Repair only the inspected container's verified scope, never its ancestors.
fn repair_scope(path: &Path, limits: &Value) -> Result<()> {
    if soft_limit(path, limits).is_ok() {
        return Ok(());
    }
    safe_to_lower(path, limits)?;
    let cpu = limits["cpu_millis"].as_u64().context("Missing CPU limit")?;
    let memory = limits["memory_mb"]
        .as_u64()
        .context("Missing memory limit")?;
    let swap = limits["swap_mb"].as_u64().unwrap_or(0);
    let tasks = limits["pids_max"].as_u64().context("Missing task limit")?;
    for (key, value) in [
        ("memory.max", memory * MIB),
        ("memory.swap.max", swap * MIB),
        ("pids.max", tasks),
    ] {
        if key == "memory.swap.max" && !path.join(key).exists() && swap == 0 {
            continue;
        }
        if read_n(path, key) != Some(value) {
            std::fs::write(path.join(key), value.to_string())
                .with_context(|| format!("Cannot restore {key}"))?;
        }
    }
    if !cpu_ok(&std::fs::read_to_string(path.join("cpu.max"))?, cpu) {
        std::fs::write(path.join("cpu.max"), format!("{} 100000", cpu * 100))
            .context("Cannot restore CPU quota")?;
    }
    verify(path, limits)
}

// Reapply the persisted policy immediately on each broker-managed start.
pub async fn apply_app(tenant: &str, id: &str, data: &Value) -> Result<()> {
    let limits = resources_agent::allocation(data);
    let name = container(id);
    let info = pod(
        tenant,
        args(&["inspect", "--format", "{{.State.Pid}} {{.ID}}", &name]),
        None,
        20,
    )
    .await?;
    let mut fields = info.split_whitespace();
    let pid = fields
        .next()
        .context("Missing application PID")?
        .parse::<u32>()?;
    if pid == 0 {
        return Ok(());
    } // never start a stopped app during reconciliation
    let path = app_path(tenant, pid, fields.next().context("Missing Podman ID")?)?;
    if verify(&path, &limits).is_ok() {
        return Ok(());
    }
    safe_to_lower(&path, &limits)?;
    if soft_limit(&path, &limits).is_ok() {
        return Ok(());
    }
    let mut update = args(&["update"]);
    update.extend(app_args(tenant, &limits, false)?);
    update.push(name);
    pod(tenant, update, None, 30).await?;
    // Some crun/systemd combinations accept --pids-limit but leave the
    // delegated scope at TasksMax=infinity. Verify every kernel file.
    repair_scope(&path, &limits)
}

pub async fn reconcile(reg: &Registry) -> Result<()> {
    let mut failures = 0usize;
    for tenant in tenants(reg) {
        let result = async {
            let budget = resources_agent::budget(reg, tenant);
            let limits = target(reg, tenant, &budget, false)?;
            provision(tenant, &limits).await
        }
        .await;
        if let Err(e) = result {
            tracing::warn!(%tenant,error=%e,"Cannot enforce tenant resource limits");
            failures += 1;
            continue;
        }
        for (id, item) in reg
            .items
            .iter()
            .filter(|(_, i)| i.kind == "apps" && i.tenant == tenant)
        {
            if let Err(e) = apply_app(tenant, id, &item.data).await {
                tracing::warn!(app_id=%id,error=%e,"Check application cgroup enforcement");
                failures += 1;
            }
        }
    }
    ensure!(
        failures == 0,
        "{failures} resource policies need administrator attention"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn restores_old_oci_settings_but_refuses_unsafe_memory_reduction() -> Result<()> {
        let path =
            std::env::temp_dir().join(format!("cgpanel-test-{}.scope", uuid::Uuid::new_v4()));
        std::fs::create_dir(&path)?;
        let limits = resources_agent::allocation(&json!({"memory_mb":128,"cpu_millis":500}));
        for key in [
            "memory.max",
            "memory.high",
            "memory.swap.max",
            "pids.max",
            "cpu.max",
        ] {
            std::fs::write(path.join(key), "max")?;
        }
        std::fs::write(path.join("memory.current"), (200 * MIB).to_string())?;
        assert!(repair_scope(&path, &limits).is_err());
        assert_eq!(std::fs::read_to_string(path.join("memory.max"))?, "max");
        std::fs::write(path.join("memory.current"), "0")?;
        repair_scope(&path, &limits)?;
        assert_eq!(read_n(&path, "memory.max"), Some(128 * MIB));
        assert_eq!(read_n(&path, "memory.high"), Some(108 * MIB));
        assert_eq!(read_n(&path, "pids.max"), Some(128));
        assert_eq!(read_n(&path, "memory.swap.max"), Some(0));
        assert!(cpu_ok(&std::fs::read_to_string(path.join("cpu.max"))?, 500));
        std::fs::remove_dir_all(path)?;
        Ok(())
    }
    #[test]
    fn never_claim_host_reserve() {
        assert_eq!(capacity(8192, None).unwrap(), (6144, 2048));
        assert_eq!(capacity(2048, None).unwrap(), (1024, 1024));
        assert!(capacity(1024, Some(1024)).is_err());
        assert!(capacity(8192, Some(0)).is_err());
        assert!(cap(6144, 4096, 2049, true).is_err());
        assert_eq!(cap(6144, 4096, 2048, true).unwrap(), 2048);
        assert_eq!(cap(6144, 4096, 4096, false).unwrap(), 3072);
    }
    #[test]
    fn account_identity_cannot_alias_other_users() {
        let tenant = "a".repeat(32);
        let line = format!(
            "{}:x:1001:1001::{}:/usr/sbin/nologin",
            user(&tenant),
            home(&tenant)
        );
        assert_eq!(checked_uid(&line, &tenant).unwrap(), 1001);
        assert!(checked_uid(
            &format!("{line}\nalias:x:1001:1001::/home/other:/bin/sh"),
            &tenant
        )
        .is_err());
        assert!(checked_uid(&line.replace("1001", "0"), &tenant).is_err());
        assert!(checked_uid(&line.replace(&home(&tenant), "/home/other"), &tenant).is_err());
    }
    #[test]
    fn systemd_never_rounds_above_quota() {
        let data = json!({"memory_mb":1024,"memory_high_pct":85,"cpu_millis":755,"pids_max":1024,"swap_mb":0});
        let line = slice_config("tenant", &data, true);
        assert!(line.contains(
            "MemoryHigh=912261120\nMemoryMax=1024M\nCPUQuota=75%\nTasksMax=1024\nMemorySwapMax=0M"
        ));
        assert!(cpu_ok("75000 100000", 750));
        assert!(!cpu_ok("76000 100000", 755));
        assert!(!cpu_ok("max 100000", 755));
    }
}
