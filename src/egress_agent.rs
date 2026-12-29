use super::*;

pub fn gateway(id: &str) -> String {
    format!("cgpx_{id}")
}
pub async fn cleanup(tenant: &str, id: &str) {
    let _ = pod(
        tenant,
        args(&["rm", "-f", "--ignore", &gateway(id)]),
        None,
        30,
    )
    .await;
    let _ = pod(tenant, args(&["secret", "rm", &gateway(id)]), None, 20).await;
}
pub async fn prepare(reg: &Registry, op: &Operation, port: u16) -> Result<String> {
    let proxy_id = s(&op.data, "egress_proxy_id");
    if proxy_id.is_empty() {
        return Ok(String::new());
    }
    isolation_agent::require_account(reg, &op.tenant)?;
    let item = super::integrations_agent::connection(reg, &op.tenant, proxy_id, "proxy")?;
    let proxy = cgpanel::outbound::proxy_url(s(&item.data, "url")).await?;
    ensure!(
        reqwest::Url::parse(&proxy)?
            .host_str()
            .is_some_and(|host| host.parse::<std::net::Ipv4Addr>().is_ok()),
        "Application egress requires an IPv4 SOCKS endpoint"
    );
    let image = "localhost/cgpanel-egress:0.2.0";
    if pod(&op.tenant, args(&["image", "exists", image]), None, 20)
        .await
        .is_err()
    {
        ensure!(
            Path::new("/usr/local/lib/cgpanel/egress-image.tar").exists(),
            "The administrator must install the CGPanel egress image first"
        );
        pod(
            &op.tenant,
            args(&["load", "--input", "/usr/local/lib/cgpanel/egress-image.tar"]),
            None,
            180,
        )
        .await?;
    }
    cleanup(&op.tenant, &op.id).await;
    pod(
        &op.tenant,
        args(&["secret", "create", &gateway(&op.id), "-"]),
        Some(json!({"url":proxy}).to_string()),
        20,
    )
    .await?;
    let mut options = args(&[
        "run",
        "-d",
        "--name",
        &gateway(&op.id),
        "--restart",
        "on-failure:3",
        "--userns=keep-id:uid=1000,gid=1000",
        "--user",
        "0:0",
        "--cap-drop=ALL",
        "--cap-add=NET_ADMIN",
        "--cap-add=NET_BIND_SERVICE",
        "--security-opt=no-new-privileges",
        "--read-only",
        "--tmpfs",
        "/tmp:rw,nosuid,noexec,size=4m",
        "--network",
        "slirp4netns:allow_host_loopback=false",
        "--dns",
        "127.0.0.1",
        "--secret",
        &format!("{},target=proxy.json", gateway(&op.id)),
        "--log-opt",
        "max-size=1mb",
    ]);
    options.extend(isolation_agent::app_args(
        &op.tenant,
        &json!({"memory_mb":192,"cpu_millis":500,"pids_max":64}),
        true,
    )?);
    if s(&op.data, "mode") == "web" {
        options.extend(args(&[
            "-p",
            &format!(
                "127.0.0.1:{port}:{}",
                op.data["container_port"].as_u64().unwrap_or(8080)
            ),
        ]));
    }
    options.push(image.into());
    pod(&op.tenant, options, None, 60).await?;
    for _ in 0..20 {
        if pod(
            &op.tenant,
            args(&["exec", &gateway(&op.id), "test", "-f", "/tmp/ready"]),
            None,
            10,
        )
        .await
        .is_ok()
        {
            return Ok(format!("container:{}", gateway(&op.id)));
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    bail!("The egress gateway did not become ready; the application remains stopped")
}
pub async fn configure(reg: &mut Registry, op: &Operation) -> Result<Value> {
    let app = owned(reg, op, "apps")?.clone();
    isolation_agent::require_account(reg, &op.tenant)?;
    let admin = op.data["administrator"] == true;
    ensure!(
        app.data["egress_locked"] != true || admin,
        "An administrator controls this application's proxy"
    );
    let proxy_id = s(&op.data, "proxy_id");
    if !proxy_id.is_empty() {
        super::integrations_agent::connection(reg, &op.tenant, proxy_id, "proxy")?;
    }
    let was_running = pod(
        &op.tenant,
        args(&[
            "inspect",
            "--format",
            "{{.State.Running}}",
            &container(&op.id),
        ]),
        None,
        20,
    )
    .await?
    .trim()
        == "true";
    let environment = pod(
        &op.tenant,
        args(&[
            "inspect",
            "--format",
            "{{json .Config.Env}}",
            &container(&op.id),
        ]),
        None,
        20,
    )
    .await?;
    let values: Vec<String> = serde_json::from_str(environment.trim())?;
    let mut data = app.data.clone();
    let mut env = serde_json::Map::new();
    for value in values {
        if let Some((key, value)) = value.split_once('=') {
            if ![
                "HOME",
                "PATH",
                "LD_PRELOAD",
                "LD_LIBRARY_PATH",
                "CARGO_HOME",
                "RUSTUP_HOME",
            ]
            .contains(&key)
            {
                env.insert(key.into(), json!(value));
            }
        }
    }
    data["env"] = json!(env);
    data["egress_proxy_id"] = json!(proxy_id);
    if admin {
        data["egress_locked"] = json!(op.data["locked"] == true);
    }
    // Account for the new gateway before removing a working application.
    // create_app repeats the check when committing the replacement.
    let replacement = Operation {
        action: "egress_configure".into(),
        tenant: op.tenant.clone(),
        id: op.id.clone(),
        data,
    };
    resources_agent::check(reg, &replacement, false)?;
    // Recreate only the container. The workspace, application port, and environment are retained.
    pod(
        &op.tenant,
        args(&["rm", "-f", &container(&op.id)]),
        None,
        40,
    )
    .await?;
    cleanup(&op.tenant, &op.id).await;
    let result = create_app(reg, &replacement).await?;
    if !was_running {
        pod(
            &op.tenant,
            args(&["stop", "--time", "15", &container(&op.id)]),
            None,
            30,
        )
        .await?;
        recovery_agent::intent(&mut reg.items.get_mut(&op.id).unwrap().data, false);
    }
    Ok(
        json!({"configured":true,"proxy_enabled":!proxy_id.is_empty(),"locked":reg.items[&op.id].data["egress_locked"],"state":if was_running { result["state"].clone() } else { json!("stopped") },"protocols":"TCP and DNS through SOCKS5; other UDP and IPv6 blocked"}),
    )
}
