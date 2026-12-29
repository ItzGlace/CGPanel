//! Read-only telemetry. Match the HTTP service's authorized IDs against the
//! broker registry before inspecting any container or consulting the cache.
use super::*;
use futures_util::{stream, StreamExt};
use std::{
    collections::BTreeSet,
    hash::{BuildHasher, RandomState},
    path::PathBuf,
    sync::LazyLock,
    time::Instant,
};

mod host;
const CACHE_TTL: Duration = Duration::from_secs(2);
const MAX_INTERVAL: Duration = Duration::from_secs(60);
const MIB: u64 = 1 << 20;
const MAX_APPS: usize = 64;

pub async fn host() -> Result<Value> {
    host::sample().await
}

fn counter(text: &str, key: &str) -> Option<u64> {
    text.lines().find_map(|line| {
        let mut fields = line.split_whitespace();
        if fields.next()? != key {
            return None;
        }
        fields.next()?.parse().ok()
    })
}

// Never accept a cgroup path from Podman, the caller or the registry. Check the
// kernel's view against the expected unprivileged UID and full container ID,
// including when the container's init has moved into a nested cgroup.
fn scope(uid: u32, id: &str, proc_cgroup: &str) -> Option<PathBuf> {
    if uid == 0 || id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let prefix = format!("/user.slice/user-{uid}.slice/");
    let suffix = proc_cgroup
        .lines()
        .find_map(|line| line.strip_prefix("0::"))?
        .strip_prefix(&prefix)?;
    let expected = format!("libpod-{id}.scope");
    let mut path = PathBuf::from(format!("/sys/fs/cgroup{prefix}"));
    for segment in suffix.split('/') {
        if matches!(segment, "" | "." | "..")
            || !segment
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"@._-".contains(&b))
        {
            return None;
        }
        path.push(segment);
        if segment == expected {
            return Some(path);
        }
    }
    None
}

pub fn app_cgroup(uid: u32, pid: u32, id: &str) -> Option<PathBuf> {
    let text = std::fs::read_to_string(format!("/proc/{pid}/cgroup")).ok()?;
    scope(uid, id, &text)
}

#[derive(PartialEq)]
struct App {
    owner: String,
    id: String,
    name: String,
    memory: u64,
    high: u64,
    swap: u64,
    cpu: u64,
    pids: u64,
    recovery_error: bool,
}

fn groups(reg: &Registry, op: &Operation) -> Result<BTreeMap<String, Vec<App>>> {
    let apps = op.data["apps"]
        .as_array()
        .context("Missing application list")?;
    ensure!(apps.len() <= MAX_APPS, "Too many applications");
    let mut seen = BTreeSet::new();
    let mut groups: BTreeMap<String, Vec<App>> = BTreeMap::new();
    for requested in apps {
        let owner = s(requested, "owner");
        let id = s(requested, "id");
        ensure!(
            identifier(owner)
                && owner.len() == 32
                && identifier(id)
                && id.len() == 32
                && seen.insert(id),
            "Invalid or duplicate application"
        );
        let data = &reference(reg, id, owner, "apps")?.data;
        let limit = |key: &str, default: u64| data[key].as_u64().unwrap_or(default);
        let memory_mb = limit("memory_mb", 512);
        let high_mb = memory_mb.saturating_mul(limit("memory_high_pct", 85)) / 100;
        groups.entry(owner.to_owned()).or_default().push(App {
            owner: owner.into(),
            id: id.into(),
            name: s(data, "name").into(),
            memory: memory_mb.saturating_mul(MIB),
            high: high_mb.saturating_mul(MIB),
            swap: limit("swap_mb", 0).saturating_mul(MIB),
            cpu: limit("cpu_millis", 1000),
            pids: limit("pids_max", 128),
            recovery_error: !s(data, "recovery_error").is_empty(),
        });
    }
    Ok(groups)
}

struct Container {
    id: String,
    pid: u32,
    status: String,
    oom: bool,
}
fn parse_container(line: &str) -> Option<(String, Container)> {
    let mut fields = line.split_whitespace();
    let app = fields
        .next()?
        .trim_start_matches('/')
        .strip_prefix("cgp_")?;
    let id = fields.next()?;
    let pid = fields.next()?.parse().ok()?;
    let status = fields.next()?;
    let oom = fields.next()?.parse().ok()?;
    if fields.next().is_some()
        || !identifier(app)
        || app.len() != 32
        || id.len() != 64
        || !id.bytes().all(|b| b.is_ascii_hexdigit())
        || !matches!(
            status,
            "running"
                | "paused"
                | "exited"
                | "stopped"
                | "created"
                | "configured"
                | "restarting"
                | "unknown"
        )
    {
        return None;
    }
    Some((
        app.into(),
        Container {
            id: id.into(),
            pid,
            status: status.into(),
            oom,
        },
    ))
}

async fn inspect(
    owner: &str,
    apps: &[App],
    start_by: tokio::time::Instant,
) -> Result<(u32, BTreeMap<String, Container>)> {
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
    let _permit = tokio::time::timeout_at(start_by, SLOTS.acquire()).await??;
    ensure!(
        tokio::time::Instant::now() < start_by,
        "Sampling deadline exceeded"
    );
    let uid = isolation_agent::local_uid(owner)?;
    // One invocation per owner. Request only safe state fields, never env or
    // command lines, and keep usable rows when one container was removed.
    let mut command = args(&[
        "container",
        "inspect",
        "--format",
        "{{.Name}} {{.ID}} {{.State.Pid}} {{.State.Status}} {{.State.OOMKilled}}",
    ]);
    command.extend(apps.iter().map(|a| container(&a.id)));
    let output = exec_output(
        "runuser",
        pod_command(owner, &uid.to_string(), command),
        None,
        2,
    )
    .await?;
    Ok((
        uid,
        output.stdout.lines().filter_map(parse_container).collect(),
    ))
}

#[derive(Default)]
struct Usage {
    memory: Option<u64>,
    memory_max: Option<u64>,
    high: Option<u64>,
    swap_max: Option<u64>,
    swap_supported: bool,
    cpu_usec: Option<u64>,
    cpu_max: Option<u64>,
    pids: Option<u64>,
    pids_max: Option<u64>,
    oom: Option<u64>,
}

impl Usage {
    fn read(path: &Path) -> Self {
        let read = |file: &str| std::fs::read_to_string(path.join(file)).unwrap_or_default();
        let number = |file: &str| read(file).trim().parse::<u64>().ok();
        let quota = read("cpu.max");
        let mut fields = quota.split_whitespace();
        let cpu_max = fields
            .next()
            .and_then(|n| n.parse::<u64>().ok())
            .and_then(|q| {
                q.checked_mul(1000)?
                    .checked_div(fields.next()?.parse().ok()?)
            });
        Self {
            memory: number("memory.current"),
            memory_max: number("memory.max"),
            high: number("memory.high"),
            swap_max: number("memory.swap.max"),
            swap_supported: path.join("memory.swap.max").exists(),
            cpu_usec: counter(&read("cpu.stat"), "usage_usec"),
            cpu_max,
            pids: number("pids.current"),
            pids_max: number("pids.max"),
            oom: counter(&read("memory.events"), "oom_kill"),
        }
    }
    fn enforced(&self, app: &App) -> bool {
        self.memory_max == Some(app.memory)
            && self.high == Some(app.high)
            && self.cpu_max == Some(app.cpu)
            && self.pids_max == Some(app.pids)
            && if self.swap_supported {
                self.swap_max == Some(app.swap)
            } else {
                app.swap == 0
            }
    }
}

struct Sample {
    at: Instant,
    app: App,
    process: Option<(String, u32)>,
    cpu_usec: Option<u64>,
    value: Value,
}

fn sample(
    app: App,
    state: Option<&Container>,
    usage: Usage,
    previous: Option<&Sample>,
    at: Instant,
) -> Sample {
    let process = state.map(|c| (c.id.clone(), c.pid));
    let status = state.map_or("unknown", |c| c.status.as_str());
    let active = matches!(status, "running" | "paused");
    let cpu_percent = previous.and_then(|prev| {
        let dt = at.duration_since(prev.at);
        if prev.process != process
            || prev.app != app
            || dt.is_zero()
            || dt > MAX_INTERVAL
            || app.cpu == 0
        {
            return None;
        }
        let used = usage.cpu_usec?.checked_sub(prev.cpu_usec?)?;
        Some(used as f64 / (dt.as_secs_f64() * 10.0 * app.cpu as f64))
    });
    let enforced = active.then(|| usage.enforced(&app));
    let mut alerts = Vec::new();
    if app.recovery_error {
        alerts.push("Automatic recovery stopped. Inspect the application logs before restarting.");
    }
    if status == "unknown" {
        alerts.push("Container status unavailable. Check Podman.");
    }
    if state.is_some_and(|c| c.oom) || usage.oom.unwrap_or(0) > 0 {
        alerts.push("Out of memory. Check the logs and memory allocation.");
    }
    if enforced == Some(false) {
        alerts.push("Unable to verify all application limits. Check cgroup v2 enforcement.");
    }
    if active && usage.memory.is_some() && !usage.swap_supported {
        alerts.push("Swap controls are unavailable.");
    }
    if usage.memory.is_some_and(|n| n >= app.high) {
        alerts.push("Memory usage reached the pressure threshold.");
    }
    if usage.pids.is_some_and(|n| n >= app.pids - app.pids / 10) {
        alerts.push("Process usage is at least 90% of the limit.");
    }
    if cpu_percent.is_some_and(|n| n >= 95.0) {
        alerts.push("CPU usage is at least 95% of the quota.");
    }
    let value = json!({
        "id":app.id,"name":app.name,"status":status,
        "memory_bytes":usage.memory,"memory_limit_bytes":app.memory,
        "memory_max_bytes":usage.memory_max,"memory_high_bytes":usage.high,"swap_max_bytes":usage.swap_max,
        "cpu_percent":cpu_percent,"cpu_millis":app.cpu,"cpu_quota_millis":usage.cpu_max,
        "pids":usage.pids,"pids_limit":app.pids,"pids_max":usage.pids_max,
        "oom_kills":usage.oom,"oom_killed":state.map(|c|c.oom),
        "limits_enforced":enforced,"alerts":alerts,
    });
    Sample {
        at,
        app,
        process,
        cpu_usec: usage.cpu_usec,
        value,
    }
}

// Sharded single-flight cache, bounded to 4096 entries. Concurrent viewers
// reuse the same inspection; resource allocation changes invalidate it.
async fn owner_samples(
    owner: String,
    apps: Vec<App>,
    start_by: tokio::time::Instant,
) -> Vec<Value> {
    static HASH: LazyLock<RandomState> = LazyLock::new(RandomState::new);
    static CACHE: [Mutex<BTreeMap<String, Sample>>; 64] =
        [const { Mutex::const_new(BTreeMap::new()) }; 64];
    let shard = &CACHE[HASH.hash_one(&owner) as usize % CACHE.len()];
    let Ok(mut cache) = tokio::time::timeout_at(start_by, shard.lock()).await else {
        return Vec::new();
    };
    cache.retain(|_, entry| entry.at.elapsed() <= MAX_INTERVAL);
    let mut values = Vec::new();
    let mut pending = Vec::new();
    for app in apps {
        if let Some(hit) = cache
            .get(&app.id)
            .filter(|s| s.app == app && s.at.elapsed() < CACHE_TTL)
        {
            values.push(hit.value.clone());
        } else {
            pending.push(app);
        }
    }
    if pending.is_empty() {
        return values;
    }
    let (uid, states) = match inspect(&owner, &pending, start_by).await {
        Ok(result) => result,
        Err(_) if tokio::time::Instant::now() >= start_by => return values,
        Err(_) => Default::default(),
    };
    for app in pending {
        let state = states.get(&app.id);
        let usage = state
            .and_then(|c| app_cgroup(uid, c.pid, &c.id))
            .map(|path| Usage::read(&path))
            .unwrap_or_default();
        let previous = cache.remove(&app.id);
        let entry = sample(app, state, usage, previous.as_ref(), Instant::now());
        if cache.len() >= MAX_APPS {
            cache.pop_first();
        }
        values.push(entry.value.clone());
        cache.insert(entry.app.id.clone(), entry);
    }
    values
}

pub async fn applications(reg: &Registry, op: &Operation) -> Result<Value> {
    // The panel has a five-second read timeout. Stop admitting new probes after
    // two seconds so in-flight probes can finish within their own two-second
    // deadline. Missing rows are flagged as partial by the session endpoint.
    static BATCHES: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(16);
    let _batch = BATCHES
        .try_acquire()
        .context("Application telemetry is busy")?;
    let start_by = tokio::time::Instant::now() + Duration::from_secs(2);
    let groups = groups(reg, op)?;
    let mut pending = stream::iter(groups)
        .map(|(owner, apps)| owner_samples(owner, apps, start_by))
        .buffer_unordered(4);
    let mut values = Vec::new();
    while let Some(group) = pending.next().await {
        values.extend(group);
    }
    values.sort_unstable_by(|a, b| s(a, "id").cmp(s(b, "id")));
    Ok(json!({"applications":values}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scope_requires_matching_user_slice_and_full_container_id() {
        let id = "a".repeat(64);
        let base = "/user.slice/user-1010.slice/user@1010.service/app.slice";
        let text = format!("0::{base}/libpod-{id}.scope/container\n");
        assert_eq!(
            scope(1010, &id, &text),
            Some(PathBuf::from(format!(
                "/sys/fs/cgroup{base}/libpod-{id}.scope"
            )))
        );
        assert!(scope(1011, &id, &text).is_none());
        assert!(scope(1010, &"b".repeat(64), &text).is_none());
        assert!(scope(1010, &id, &text.replace("app.slice", "..")).is_none());
        assert!(scope(1010, &id, &text.replace(".scope", ".scope.fake")).is_none());
        assert!(scope(1010, &id, &text.replace("0::", "1:memory:")).is_none());
    }

    fn registry_request() -> (Registry, Operation) {
        let owner = "a".repeat(32);
        let id = "b".repeat(32);
        let mut reg = Registry::default();
        reg.items.insert(
            id.clone(),
            Item {
                tenant: owner.clone(),
                kind: "apps".into(),
                data: json!({"name":"test","env":{"SECRET":"sensitive"},"cpu_millis":500}),
            },
        );
        let op = Operation {
            action: "app_metrics".into(),
            tenant: owner.clone(),
            id: "apps".into(),
            data: json!({"apps":[{"owner":owner,"id":id}]}),
        };
        (reg, op)
    }

    #[test]
    fn all_requested_owners_and_resource_types_are_checked_before_sampling() {
        let (mut reg, mut op) = registry_request();
        assert_eq!(groups(&reg, &op).unwrap().len(), 1);
        let app = op.data["apps"][0].clone();
        op.data["apps"] = json!([app, app]);
        assert!(groups(&reg, &op).is_err());
        op.data["apps"] = json!([{"owner":"c".repeat(32),"id":app["id"]}]);
        assert!(groups(&reg, &op).is_err());
        op.data["apps"] = json!([app]);
        reg.items.values_mut().next().unwrap().kind = "databases".into();
        assert!(groups(&reg, &op).is_err());
    }

    #[test]
    fn sample_calculates_quota_percent_detects_missing_limits_and_restarts() {
        let (reg, op) = registry_request();
        let app = || {
            groups(&reg, &op)
                .unwrap()
                .into_values()
                .flatten()
                .next()
                .unwrap()
        };
        let line = format!("cgp_{} {} 1234 running false", app().id, "f".repeat(64));
        let (_, mut state) = parse_container(&line).unwrap();
        let at = Instant::now();
        let usage = |cpu_usec| Usage {
            cpu_usec: Some(cpu_usec),
            memory: Some(443 * MIB),
            memory_max: Some(512 * MIB),
            high: Some(435 * MIB),
            swap_max: Some(0),
            swap_supported: true,
            cpu_max: Some(500),
            pids: Some(15),
            pids_max: Some(128),
            oom: Some(1),
        };
        let first = sample(app(), Some(&state), usage(100), None, at);
        assert!(first.value["cpu_percent"].is_null());
        assert_eq!(first.value["limits_enforced"], true);
        assert!(!first.value.to_string().contains("sensitive"));
        assert!(first.value["alerts"].to_string().contains("Out of memory"));
        assert!(first.value["alerts"].to_string().contains("pressure"));
        let next = at + Duration::from_secs(2);
        let second = sample(app(), Some(&state), usage(500100), Some(&first), next);
        assert_eq!(second.value["cpu_percent"], 50.0);
        state.pid += 1;
        let restarted = sample(
            app(),
            Some(&state),
            Usage {
                cpu_usec: Some(500100),
                ..Usage::default()
            },
            Some(&first),
            next,
        );
        assert!(restarted.value["cpu_percent"].is_null());
        assert_eq!(restarted.value["limits_enforced"], false);
        let unknown = sample(app(), None, Usage::default(), None, next);
        assert_eq!(unknown.value["status"], "unknown");
        assert!(unknown.value["memory_bytes"].is_null());
        assert!(unknown.value["limits_enforced"].is_null());
    }
}
