//! Podman handles bounded fast retries. The broker restores explicit run intent
//! once per host boot and watches older Podman containers with unlimited policies.
use super::*;
use std::{sync::LazyLock, time::Instant};

pub fn boot_id() -> &'static str {
    static BOOT: LazyLock<String> = LazyLock::new(|| {
        std::fs::read_to_string("/proc/sys/kernel/random/boot_id")
            .unwrap_or_default()
            .trim()
            .to_owned()
    });
    BOOT.as_str()
}

pub fn intent(data: &mut Value, running: bool) {
    data["run_on_boot"] = json!(running);
    data["recovery_boot_id"] = json!(boot_id());
    // Invalidate in-flight observations even if the requested state didn't change.
    data["recovery_generation"] = json!(uuid::Uuid::new_v4().to_string());
    data["recovery_error"] = Value::Null;
}

// Deliberately exclude container arguments, environment, logs and secrets.
const FIELDS: &str = "{{.Name}} {{.ID}} {{.State.Pid}} {{.RestartCount}} {{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}} {{.HostConfig.RestartPolicy.Name}}";

#[derive(Debug)]
struct Observation<'a> {
    name: &'a str,
    id: &'a str,
    pid: u32,
    restarts: u32,
    status: &'a str,
    exit: i32,
    oom: bool,
    unbounded: bool,
}

fn parse(line: &str) -> Option<Observation<'_>> {
    let mut parts = line.split_whitespace();
    let name = parts.next()?.trim_start_matches('/');
    let id = parts.next()?;
    if id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some(Observation {
        name,
        id,
        pid: parts.next()?.parse().ok()?,
        restarts: parts.next()?.parse().ok()?,
        status: parts.next()?,
        exit: parts.next()?.parse().ok()?,
        oom: parts.next()?.parse().ok()?,
        unbounded: matches!(parts.next(), Some("always" | "unless-stopped")),
    })
}

#[derive(Debug, PartialEq)]
enum Decision {
    None,
    RecordRunning,
    Start,
    StopLoop,
    Completed,
    Failed,
}

fn decide(data: &Value, boot: &str, state: &Observation<'_>, burst: bool) -> Decision {
    let wanted = data["run_on_boot"].as_bool();
    let previous = s(data, "recovery_boot_id");
    // A crashing container may spend almost all of its time between launches.
    // Podman stop records a user stop even while cleanup is queuing a restart.
    if burst
        && state.unbounded
        && wanted != Some(false)
        && matches!(state.status, "running" | "stopped" | "exited")
    {
        return Decision::StopLoop;
    }
    if state.status == "running" {
        // Adopt only running legacy containers. Never infer intent from an old exit.
        if wanted.is_none() || (wanted == Some(true) && boot != previous) {
            return Decision::RecordRunning;
        }
        return Decision::None;
    }
    if !matches!(
        state.status,
        "exited" | "stopped" | "configured" | "created"
    ) || wanted != Some(true)
    {
        return Decision::None;
    }
    if state.exit == 0 && !state.oom && data["mode"] == "worker" && state.status == "exited" {
        return Decision::Completed;
    }
    if !boot.is_empty() && !previous.is_empty() && previous != boot {
        return Decision::Start;
    }
    if !state.unbounded && state.status == "exited" {
        if state.exit == 0 && !state.oom {
            return Decision::Completed;
        }
        if state.restarts >= 3 {
            return Decision::Failed;
        }
    }
    Decision::None
}

// The Podman counter is cumulative. Compare samples from the same immutable
// container ID; a lifetime total or an operator restart must never trip the guard.
#[derive(Default)]
struct Guard(BTreeMap<String, (Instant, u32)>);
impl Guard {
    fn burst(&mut self, state: &Observation<'_>, now: Instant) -> bool {
        if !state.unbounded {
            return false;
        }
        let old = self
            .0
            .entry(state.id.into())
            .or_insert((now, state.restarts));
        if now.duration_since(old.0) > Duration::from_secs(90) || state.restarts < old.1 {
            *old = (now, state.restarts);
        }
        state.restarts.saturating_sub(old.1) >= 5
    }
}

async fn restore(tenant: &str, id: &str, item: &Item, target: &str) -> Result<()> {
    if !s(&item.data, "egress_proxy_id").is_empty() {
        pod(
            tenant,
            args(&["start", &egress_agent::gateway(id)]),
            None,
            30,
        )
        .await?;
    }
    pod(tenant, args(&["start", target]), None, 40).await?;
    if let Err(e) = isolation_agent::apply_app(tenant, id, &item.data).await {
        pod(tenant, args(&["stop", "--time", "10", target]), None, 30).await?;
        return Err(e);
    }
    Ok(())
}

async fn reconcile(
    registry: &Arc<Mutex<Registry>>,
    tenant: &str,
    id: &str,
    generation: &Value,
    state: Observation<'_>,
    guard: &mut Guard,
) -> Result<()> {
    // Inspections happen outside the writer lock. Re-check ownership and intent
    // under the lock, as a deployment or manual stop may have just completed.
    let mut reg = registry.lock().await;
    let Some(item) = reg.items.get(id).filter(|item| {
        item.kind == "apps"
            && item.tenant == tenant
            && &item.data["recovery_generation"] == generation
    }) else {
        return Ok(());
    };
    if state.status == "running" && state.pid > 0 {
        if let Err(e) = isolation_agent::refresh_high(tenant, &item.data, state.pid, state.id) {
            tracing::warn!(app_id=%id,error=%e,"Unable to maintain application memory pressure threshold");
        }
    }
    let boot = boot_id();
    let action = decide(
        &item.data,
        boot,
        &state,
        guard.burst(&state, Instant::now()),
    );
    let ide = item.data["ide_enabled"] == true
        && !boot.is_empty()
        && s(&item.data, "ide_boot_id") != boot;
    if action == Decision::None && !ide {
        return Ok(());
    }
    let mut data = item.data.clone();
    match action {
        Decision::None => (),
        Decision::RecordRunning => intent(&mut data, true),
        Decision::Start => {
            isolation_agent::require_account(&reg, tenant)?;
            let result = restore(tenant, id, item, state.id).await;
            intent(&mut data, result.is_ok());
            if let Err(e) = result {
                tracing::warn!(app_id=%id,error=%e,"Boot restore failed");
                data["recovery_error"] = json!(
                    "Boot restore failed. Check limits and logs, then start the application."
                );
            }
        }
        Decision::StopLoop => {
            pod(tenant, args(&["stop", "--time", "10", state.id]), None, 30).await?;
            intent(&mut data, false);
            data["recovery_error"] =
                json!("Restart loop stopped. Check startup logs and limits before starting again.");
        }
        Decision::Completed => intent(&mut data, false),
        Decision::Failed => {
            intent(&mut data, false);
            data["recovery_error"] = json!(if state.oom {
                "Out of memory after three retries. Lower memory use or raise the limit before restarting."
            } else {
                "Startup failed after three retries. Review the application logs before restarting."
            });
        }
    }
    if let Some(reason) = data["recovery_error"].as_str() {
        tracing::warn!(app_id=%id,reason,"Application recovery paused");
    }
    if ide && isolation_agent::require_account(&reg, tenant).is_ok() {
        if let Err(e) = pod(tenant, args(&["start", &format!("cgp_ide_{id}")]), None, 40).await {
            tracing::warn!(app_id=%id,error=%e,"IDE boot restore failed");
        }
        data["ide_boot_id"] = json!(boot);
    }
    reg.items.get_mut(id).unwrap().data = data;
    save(&reg).await
}

async fn inspect(tenant: &str, batch: &[(String, Value)]) -> Result<String> {
    let verified = isolation_agent::local_uid(tenant)?;
    let uid = uid(tenant).await?;
    ensure!(uid.parse::<u32>()? == verified, "Tenant identity mismatch");
    let mut cmd = args(&["container", "inspect", "--format", FIELDS]);
    cmd.extend(batch.iter().map(|(id, _)| container(id)));
    // Podman produces usable rows even if one container was concurrently
    // removed. Only parse stdout; diagnostics are never container identities.
    let output = exec_output("runuser", pod_command(tenant, &uid, cmd), None, 15).await?;
    ensure!(
        output.stdout.lines().any(|row| parse(row).is_some()),
        "Missing Podman recovery status"
    );
    Ok(output.stdout)
}

pub fn start(registry: Arc<Mutex<Registry>>) {
    tokio::spawn(async move {
        let mut guard = Guard::default();
        loop {
            guard
                .0
                .retain(|_, (t, _)| t.elapsed() <= Duration::from_secs(90));
            let mut groups: BTreeMap<String, Vec<(String, Value)>> = BTreeMap::new();
            {
                let reg = registry.lock().await;
                for (id, item) in &reg.items {
                    if item.kind == "apps"
                        && identifier(id)
                        && identifier(&item.tenant)
                        && item.tenant.len() == 32
                    {
                        groups
                            .entry(item.tenant.clone())
                            .or_default()
                            .push((id.clone(), item.data["recovery_generation"].clone()));
                    }
                }
            }
            for (tenant, apps) in groups {
                for batch in apps.chunks(64) {
                    match inspect(&tenant, batch).await {
                        Ok(output) => {
                            for state in output.lines().filter_map(parse) {
                                let Some((id, generation)) =
                                    batch.iter().find(|(id, _)| container(id) == state.name)
                                else {
                                    continue;
                                };
                                if let Err(e) =
                                    reconcile(&registry, &tenant, id, generation, state, &mut guard)
                                        .await
                                {
                                    tracing::warn!(app_id=%id,error=%e,"Recovery check failed");
                                }
                            }
                        }
                        Err(e) => {
                            tracing::warn!(error=%e,"Unable to inspect container restart state")
                        }
                    }
                }
            }
            tokio::time::sleep(Duration::from_secs(20)).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state() -> Observation<'static> {
        parse("/cgp_app abcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd 0 3 exited 137 true on-failure").unwrap()
    }

    #[test]
    fn reject_untrusted_inspect_identifiers_and_incomplete_output() {
        assert_eq!(state().name, "cgp_app");
        assert!(parse("cgp_app --all 0 3 exited 137 true on-failure").is_none());
        assert!(parse(
            "cgp_app abcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd 0"
        )
        .is_none());
    }

    #[test]
    fn boot_restore_requires_explicit_intent_and_a_new_boot() {
        let state = state();
        let mut data = json!({"run_on_boot":true,"recovery_boot_id":"before"});
        assert_eq!(decide(&data, "after", &state, false), Decision::Start);
        assert_eq!(decide(&data, "before", &state, false), Decision::Failed);
        assert_eq!(decide(&data, "", &state, false), Decision::Failed);
        data["run_on_boot"] = json!(false);
        assert_eq!(decide(&data, "after", &state, false), Decision::None);
        assert_eq!(decide(&json!({}), "after", &state, false), Decision::None);
    }

    #[test]
    fn completed_workers_and_transient_failures_do_not_get_relaunched() {
        let data = json!({"mode":"worker","run_on_boot":true,"recovery_boot_id":"before"});
        let mut state = state();
        state.restarts = 2;
        assert_eq!(decide(&data, "before", &state, false), Decision::None);
        state.exit = 0;
        state.oom = false;
        assert_eq!(decide(&data, "after", &state, false), Decision::Completed);
    }

    #[test]
    fn legacy_storm_guard_is_per_container_and_time_bounded() {
        let mut guard = Guard::default();
        let mut state = state();
        state.status = "running";
        state.unbounded = true;
        state.restarts = 100;
        let t = Instant::now();
        assert!(!guard.burst(&state, t));
        state.restarts += 5;
        assert!(guard.burst(&state, t + Duration::from_secs(45)));
        assert_eq!(decide(&json!({}), "boot", &state, true), Decision::StopLoop);
        state.status = "exited";
        assert_eq!(decide(&json!({}), "boot", &state, true), Decision::StopLoop);
        assert_eq!(
            decide(&json!({"run_on_boot":false}), "boot", &state, true),
            Decision::None
        );
        state.status = "running";
        assert!(!guard.burst(&state, t + Duration::from_secs(91)));
        state.id = "other";
        state.restarts += 10;
        assert!(!guard.burst(&state, t + Duration::from_secs(95)));
        state.unbounded = false;
        assert_eq!(
            decide(&json!({}), "boot", &state, true),
            Decision::RecordRunning
        );
    }

    #[test]
    fn manual_stop_invalidates_stale_observations() {
        let mut data = json!({"recovery_error":"prior failure"});
        intent(&mut data, true);
        let previous = data["recovery_generation"].clone();
        intent(&mut data, false);
        assert_ne!(previous, data["recovery_generation"]);
        assert_eq!(data["run_on_boot"], false);
        assert!(data["recovery_error"].is_null());
    }
}
