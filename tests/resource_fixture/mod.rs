//! Runs through the candidate broker without applying unrelated host firewall or SQL policy.
use super::*;

// Only allocate after the host has inspected the worker's *effective* cgroup.
// The fixed ceiling is 192 MiB even if the kernel limits stop working.
const WORKER: &str = r#"exec python -u -c '
import pathlib, time
request = pathlib.Path(".request")
if request.exists():
    request.unlink()
    pathlib.Path(".recovered").touch()
else:
    pathlib.Path(".ready").touch()
    while not request.exists():
        time.sleep(0.1)
    chunks = []
    for _ in range(24):
        chunks.append(bytearray(8 * 1024 * 1024))
        time.sleep(0.3)
    pathlib.Path(".overrun").touch()
time.sleep(900)
'"#;

#[tokio::test]
#[ignore = "requires a pristine, disposable GitHub-hosted Ubuntu 24.04 VM"]
async fn isolated_memory_pressure() -> Result<()> {
    ensure!(
        std::env::var("CGPANEL_DISPOSABLE_TEST").as_deref() == Ok("1")
            && std::env::var("RUNNER_ENVIRONMENT").as_deref() == Ok("github-hosted")
            && std::env::var("GITHUB_ACTIONS").as_deref() == Ok("true")
            && !Path::new(ROOT).exists()
            && !Path::new("/etc/cgpanel").exists()
            && !Path::new("/var/lib/cgpanel").exists()
            && !Path::new("/var/lib/cgpanel-volumes").exists(),
        "Run via tests/resource_exhaustion.sh on a fresh GitHub-hosted VM"
    );
    let mut reg = Registry::default();
    let id = || uuid::Uuid::new_v4().simple().to_string();
    let tenant = id();
    let worker = id();
    let sibling = id();
    let op = |action: &str, id: &str, data: Value| Operation {
        action: action.to_owned(),
        tenant: tenant.clone(),
        id: id.to_owned(),
        data,
    };
    execute(&mut reg, op("create_tenant", &tenant, json!({}))).await?;
    let budget = json!({
        "administrator": true, "memory_mb": 1024, "cpu_millis": 1500,
        "disk_mb": 512, "memory_high_pct": 85, "swap_mb": 0, "pids_max": 512
    });
    execute(&mut reg, op("budget_configure", &tenant, budget)).await?;
    let mut web = json!({
        "name": "sibling", "runtime": "python", "mode": "web",
        "memory_mb": 128, "cpu_millis": 500, "disk_mb": 128
    });
    let site = execute(&mut reg, op("create_app", &sibling, web.clone())).await?;
    web["name"] = json!("pressure");
    web["mode"] = json!("worker");
    web["command"] = json!(WORKER);
    execute(&mut reg, op("create_app", &worker, web)).await?;

    // Verify reconciliation also works with the persisted registry representation.
    let restored: Registry = serde_json::from_slice(&serde_json::to_vec(&reg)?)?;
    isolation_agent::reconcile(&restored).await?;
    let status = execute(&mut reg, op("budget_status", &tenant, json!({}))).await?;
    ensure!(status["isolation"]["enforced"] == true, "{status}");
    let result = Command::new("python3")
        .arg("tests/resource_fixture/probe.py")
        .args([&tenant, &worker, &sibling])
        .arg(site["port"].as_u64().context("Missing port")?.to_string())
        .status()
        .await?;
    ensure!(result.success(), "Resource checks failed: {result}");
    Ok(())
}
