//! Linux privileged broker. The HTTP process never runs as root.
mod backup_import;
mod backups_agent;
mod console_agent;
mod cron_agent;
mod database_agent;
mod deployment_agent;
mod egress_agent;
mod integrations_agent;
mod isolation_agent;
mod mail_agent;
mod metrics_agent;
mod performance_agent;
mod protection_agent;
mod recovery_agent;
#[cfg(test)]
#[path = "../tests/resource_fixture/mod.rs"]
mod resource_fixture;
mod resources_agent;
mod retirement_agent;
mod security_agent;
mod services_agent;
mod tls_agent;
mod transfers_agent;
mod update_agent;
mod workspace_agent;
use anyhow::{anyhow, bail, ensure, Context, Result};
use cgpanel::{identifier, Operation};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::os::unix::process::CommandExt;
use std::{
    collections::BTreeMap, os::unix::fs::PermissionsExt, path::Path, process::Stdio, sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::Mutex,
};
const ROOT: &str = "/var/lib/cgpanel-agent";
#[derive(Clone, Serialize, Deserialize)]
struct Item {
    tenant: String,
    kind: String,
    data: Value,
}
#[derive(Default, Serialize, Deserialize)]
struct Registry {
    items: BTreeMap<String, Item>,
    ports: u16,
}
fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or("")
}
fn user(t: &str) -> String {
    format!("cg_{}", &t[..20])
}
fn home(t: &str) -> String {
    format!("/srv/cgpanel/tenants/{t}")
}
fn appdir(t: &str, id: &str) -> String {
    format!("{}/apps/{id}", home(t))
}
async fn bounded<R: AsyncRead + Unpin>(mut r: R) -> Result<Vec<u8>> {
    let mut result = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        let n = r.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        let remaining = 2097152usize.saturating_sub(result.len());
        result.extend_from_slice(&buf[..n.min(remaining)]);
    }
    Ok(result)
}
struct ExecOutput {
    status: std::process::ExitStatus,
    stdout: String,
    stderr: String,
}

async fn exec_output(
    program: &str,
    args: Vec<String>,
    input: Option<String>,
    seconds: u64,
) -> Result<ExecOutput> {
    let mut cmd = Command::new(program);
    cmd.as_std_mut().process_group(0);
    cmd.args(args)
        .current_dir("/")
        .env(
            "PATH",
            "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        )
        .env("LC_ALL", "C")
        .kill_on_drop(true)
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .with_context(|| format!("Cannot start {program}"))?;
    let process_group = child.id().context("Missing child process ID")?;
    let out = child.stdout.take().unwrap();
    let err = child.stderr.take().unwrap();
    let mut stdin = child.stdin.take();
    let result = tokio::time::timeout(Duration::from_secs(seconds), async {
        let write = async {
            if let (Some(input), Some(mut stdin)) = (input, stdin.take()) {
                stdin.write_all(input.as_bytes()).await?;
            }
            Ok::<_, anyhow::Error>(())
        };
        let (status, out, err, write) =
            tokio::join!(child.wait(), bounded(out), bounded(err), write);
        write?;
        Ok::<_, anyhow::Error>((status?, out?, err?))
    })
    .await;
    let (status, out, err) = match result {
        Ok(r) => r?,
        Err(_) => {
            unsafe {
                libc::kill(-(process_group as i32), libc::SIGKILL);
            }
            let _ = child.kill().await;
            bail!("Operation timed out");
        }
    };
    Ok(ExecOutput {
        status,
        stdout: String::from_utf8_lossy(&out).into_owned(),
        stderr: String::from_utf8_lossy(&err).into_owned(),
    })
}
// Keep human-readable command behavior for existing non-database callers.
async fn exec(
    program: &str,
    args: Vec<String>,
    input: Option<String>,
    seconds: u64,
) -> Result<String> {
    let output = exec_output(program, args, input, seconds).await?;
    if !output.status.success() {
        bail!(
            "{program} failed ({}): {}",
            output.status.code().unwrap_or(-1),
            output.stderr.chars().take(1500).collect::<String>()
        );
    }
    Ok(if output.stderr.is_empty() {
        output.stdout
    } else {
        format!("{}\n{}", output.stdout, output.stderr)
    })
}
fn args(a: &[&str]) -> Vec<String> {
    a.iter().map(|s| s.to_string()).collect()
}
async fn run(p: &str, a: &[&str]) -> Result<String> {
    exec(p, args(a), None, 60).await
}
async fn atomic(path: &str, content: &str, mode: u32) -> Result<()> {
    let tmp = format!("{path}.tmp");
    tokio::fs::write(&tmp, content).await?;
    tokio::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(mode)).await?;
    tokio::fs::rename(tmp, path).await?;
    Ok(())
}
async fn uid(t: &str) -> Result<String> {
    Ok(run("id", &["-u", &user(t)]).await?.trim().into())
}
fn pod_command(t: &str, uid: &str, a: Vec<String>) -> Vec<String> {
    let mut cmd = args(&[
        "-u",
        &user(t),
        "--",
        "env",
        "-i",
        "PATH=/usr/local/bin:/usr/bin:/bin",
        "LC_ALL=C",
        &format!("USER={}", user(t)),
        &format!("LOGNAME={}", user(t)),
        &format!("XDG_CONFIG_HOME={}/.config", home(t)),
        &format!("XDG_DATA_HOME={}/.local/share", home(t)),
        &format!("XDG_RUNTIME_DIR=/run/user/{uid}"),
        &format!("DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/{uid}/bus"),
        &format!("HOME={}", home(t)),
        "podman",
    ]);
    cmd.extend(a);
    cmd
}
async fn pod(t: &str, a: Vec<String>, input: Option<String>, seconds: u64) -> Result<String> {
    let uid = uid(t).await?;
    if matches!(
        a.first().map(String::as_str),
        Some("pull" | "build" | "load")
    ) {
        let verified = isolation_agent::local_uid(t)?;
        ensure!(uid.parse::<u32>()? == verified, "Tenant identity mismatch");
        let mut command = args(&[
            "--quiet",
            "--scope",
            &format!("--slice=user-{verified}.slice"),
            "--property=MemoryMax=768M",
            "--property=MemoryHigh=640M",
            "--property=CPUQuota=100%",
            "--property=TasksMax=128",
            "--",
            "runuser",
        ]);
        command.extend(pod_command(t, &uid, a));
        exec("systemd-run", command, input, seconds).await
    } else {
        exec("runuser", pod_command(t, &uid, a), input, seconds).await
    }
}
async fn tenant(t: &str) -> Result<()> {
    if run("id", &["-u", &user(t)]).await.is_ok() {
        isolation_agent::local_uid(t)?;
        return Ok(());
    }
    run(
        "useradd",
        &[
            "--create-home",
            "--home-dir",
            &home(t),
            "--shell",
            "/usr/sbin/nologin",
            &user(t),
        ],
    )
    .await?;
    run("chmod", &["0700", &home(t)]).await?;
    tokio::fs::create_dir_all(format!("{}/apps", home(t))).await?;
    run(
        "chown",
        &[
            &format!("{}:{}", user(t), user(t)),
            &format!("{}/apps", home(t)),
        ],
    )
    .await?;
    Ok(())
}
fn owned<'a>(reg: &'a Registry, op: &Operation, kind: &str) -> Result<&'a Item> {
    let item = reg
        .items
        .get(&op.id)
        .context("Resource not found in agent")?;
    ensure!(
        item.tenant == op.tenant && item.kind == kind,
        "Resource ownership mismatch"
    );
    Ok(item)
}
fn reference<'a>(reg: &'a Registry, id: &str, t: &str, kind: &str) -> Result<&'a Item> {
    let item = reg.items.get(id).context("Referenced resource not found")?;
    ensure!(
        item.tenant == t && item.kind == kind,
        "Referenced resource ownership mismatch"
    );
    Ok(item)
}
fn container(id: &str) -> String {
    format!("cgp_{id}")
}
fn image(runtime: &str) -> Result<String> {
    let registry = std::env::var("CGPANEL_IMAGE_REGISTRY").unwrap_or("docker.io".into());
    ensure!(
        ["docker.io", "public.ecr.aws/docker"].contains(&registry.as_str()),
        "Unsupported image registry"
    );
    let image = match runtime {
        "python" | "static" => "python:3.13-slim-bookworm",
        "php" => "php:8.4-cli-bookworm",
        "node" => "node:22-bookworm-slim",
        "java" => "eclipse-temurin:21-jdk",
        "rust" => "rust:1-bookworm",
        _ => bail!("Unsupported runtime"),
    };
    Ok(format!("{registry}/library/{image}"))
}
fn coming_soon() -> String {
    include_str!("../web/comingsoon.html").replace("__STYLE__", include_str!("../web/style.css"))
}
fn starter(runtime: &str) -> (&'static str, &'static str, &'static str) {
    match runtime {
        "python" | "static" => (
            "index.html",
            "",
            "python -m http.server 8080 --bind 0.0.0.0",
        ),
        "php" => ("index.php", "", "php -S 0.0.0.0:8080 -t /workspace"),
        "node" => (
            "server.js",
            r#"require('http').createServer((q,s)=>{s.setHeader('Content-Type','text/html; charset=utf-8');s.end(require('fs').readFileSync('/workspace/index.html'))}).listen(8080,'0.0.0.0');"#,
            "node server.js",
        ),
        "java" => (
            "Main.java",
            r#"import com.sun.net.httpserver.HttpServer; import java.net.InetSocketAddress; import java.nio.file.*; class Main { public static void main(String[] a) throws Exception {var s=HttpServer.create(new InetSocketAddress(8080),0);s.createContext("/",e->{byte[] b=Files.readAllBytes(Path.of("/workspace/index.html"));e.getResponseHeaders().set("Content-Type","text/html; charset=utf-8");e.sendResponseHeaders(200,b.length);e.getResponseBody().write(b);e.close();});s.start();}}"#,
            "java Main.java",
        ),
        _ => (
            "main.rs",
            r#"use std::{net::TcpListener,io::{Read,Write}};fn main(){for s in TcpListener::bind("0.0.0.0:8080").unwrap().incoming(){if let Ok(mut s)=s{let mut request=[0;4096];let _=s.read(&mut request);let b=std::fs::read("/workspace/index.html").unwrap_or_default();let _=write!(s,"HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",b.len());let _=s.write_all(&b);}}}"#,
            "rustc main.rs -o /workspace/server && ./server",
        ),
    }
}
async fn ensure_tenant(reg: &mut Registry, t: &str) -> Result<()> {
    let budget = resources_agent::budget(reg, t);
    isolation_agent::admit(reg, t, &budget)?;
    tenant(t).await?;
    isolation_agent::setup(reg, t, &budget).await?;
    reg.items.entry(t.into()).or_insert(Item {
        tenant: t.into(),
        kind: "tenant_limits".into(),
        data: budget,
    });
    Ok(())
}
async fn create_app(reg: &mut Registry, op: &Operation) -> Result<Value> {
    let allocation = resources_agent::check(reg, op, false)?;
    ensure!(identifier(s(&op.data, "name")), "Invalid application name");
    let runtime = s(&op.data, "runtime");
    let image = if s(&op.data, "version").is_empty() {
        image(runtime)?
    } else {
        workspace_agent::image(runtime, s(&op.data, "version"))?
    };
    ensure!(
        ["web", "worker", "private"].contains(&s(&op.data, "mode")),
        "Invalid application mode"
    );
    let container_port = op.data["container_port"].as_u64().unwrap_or(8080);
    ensure!(
        (1..=65535).contains(&container_port),
        "Container port must be 1–65535"
    );
    deployment_agent::set(op, "Preparing the tenant account");
    ensure_tenant(reg, &op.tenant).await?;
    if op.action == "create_app" && !s(&op.data, "version").is_empty() {
        deployment_agent::preparing(op, runtime);
        workspace_agent::prepare(&op.tenant, runtime, s(&op.data, "version")).await?;
    }
    if pod(&op.tenant, args(&["image", "exists", &image]), None, 20)
        .await
        .is_err()
    {
        ensure!(
            !image.starts_with("localhost/"),
            "The selected local runtime is missing; rebuild it first"
        );
        deployment_agent::set(op, "Pulling the runtime image");
        pod(&op.tenant, args(&["pull", &image]), None, 600).await?;
    }
    deployment_agent::set(op, "Preparing the workspace");
    let dir = appdir(&op.tenant, &op.id);
    tokio::fs::create_dir_all(&dir).await?;
    if !["egress_configure", "runtime_configure", "runtime_activate"].contains(&op.action.as_str())
    {
        resources_agent::volume(op, allocation["disk_mb"].as_u64().unwrap()).await?;
    }
    let (file, content, default) = starter(runtime);
    if !["egress_configure", "runtime_configure", "runtime_activate"].contains(&op.action.as_str())
    {
        let page = coming_soon();
        tokio::fs::write(format!("{dir}/index.html"), &page).await?;
        if file != "index.html" {
            let starter_content = content.replace("8080", &container_port.to_string());
            tokio::fs::write(
                format!("{dir}/{file}"),
                if content.is_empty() {
                    page.as_str()
                } else {
                    &starter_content
                },
            )
            .await?;
        }
    }
    run(
        "chown",
        &[
            "-R",
            &format!("{}:{}", user(&op.tenant), user(&op.tenant)),
            &dir,
        ],
    )
    .await?;
    let port = if ["egress_configure", "runtime_configure", "runtime_activate"]
        .contains(&op.action.as_str())
    {
        reg.items
            .get(&op.id)
            .and_then(|i| i.data["port"].as_u64())
            .context("Missing application port")? as u16
    } else {
        reg.ports.max(20000) + 1
    };
    ensure!(port < 40000, "Application port range exhausted");
    reg.ports = reg.ports.max(port);
    deployment_agent::set(op, "Configuring the application network");
    let proxy_network = egress_agent::prepare(reg, op, port).await?;
    let user_namespace = if proxy_network.is_empty() {
        "keep-id:uid=1000,gid=1000".to_owned()
    } else {
        proxy_network.clone()
    };
    let private_network = format!("cgp_private_{}", op.tenant);
    if proxy_network.is_empty()
        && pod(
            &op.tenant,
            args(&["network", "exists", &private_network]),
            None,
            20,
        )
        .await
        .is_err()
    {
        pod(
            &op.tenant,
            args(&["network", "create", &private_network]),
            None,
            30,
        )
        .await?;
    }
    let network = if proxy_network.is_empty() {
        &private_network
    } else {
        &proxy_network
    };
    let custom = s(&op.data, "command");
    let starter_command = default.replace("8080", &container_port.to_string());
    let command = if custom.is_empty() {
        starter_command.as_str()
    } else {
        custom
    };
    ensure!(command.len() <= 2000, "Command too long");
    let mut a = args(&[
        "run",
        "-d",
        "--pull=never",
        "--name",
        &container(&op.id),
        "--restart",
        if op.action == "runtime_configure" { "no" } else { "on-failure:3" },
        "--userns",
        &user_namespace,
        "--user",
        "1000:1000",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--network",
        network,
        "--read-only",
        "--tmpfs",
        "/tmp:rw,noexec,nosuid,size=128m",
        "--volume",
        &format!("{dir}:/workspace:rw"),
        "--workdir",
        "/workspace",
        "--env",
        "HOME=/workspace",
        "--env",
        &format!("PORT={container_port}"),
        "--env",
        "PYTHONUSERBASE=/workspace/.local",
        "--env",
        "NPM_CONFIG_PREFIX=/workspace/.local",
        "--env",
        "CARGO_HOME=/workspace/.cargo",
        "--env",
        "PATH=/workspace/.local/bin:/workspace/.cargo/bin:/usr/local/cargo/bin:/opt/java/openjdk/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        "--log-opt",
        "max-size=10mb",
    ]);
    a.extend(isolation_agent::app_args(&op.tenant, &allocation, true)?);
    a.extend(args(&["--sysctl", "net.ipv4.ip_unprivileged_port_start=0"]));
    if s(&op.data, "mode") == "web" && proxy_network.is_empty() {
        a.extend(args(&["-p", &format!("127.0.0.1:{port}:{container_port}")]));
    }
    if let Some(env) = op.data["env"].as_object() {
        ensure!(env.len() <= 64, "Too many environment variables");
        for (k, v) in env {
            ensure!(
                !k.is_empty()
                    && k.len() < 64
                    && k.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_'),
                "Invalid environment key"
            );
            ensure!(
                ![
                    "HOME",
                    "PATH",
                    "LD_PRELOAD",
                    "LD_LIBRARY_PATH",
                    "CARGO_HOME",
                    "RUSTUP_HOME"
                ]
                .contains(&k.as_str()),
                "Reserved environment variable"
            );
            let value = v.as_str().context("Environment values must be strings")?;
            ensure!(
                value.len() < 8192 && !value.contains('\0'),
                "Invalid environment value"
            );
            a.extend(args(&["--env", &format!("{k}={value}")]));
        }
    }
    a.extend(args(&[&image, "sh", "-c", command]));
    deployment_agent::set(op, "Starting the application container");
    pod(&op.tenant, a, None, 300).await?;
    let mut d = op.data.clone();
    resources_agent::copy_limits(&mut d, &allocation);
    recovery_agent::intent(&mut d, true);
    if let Err(error) = isolation_agent::apply_app(&op.tenant, &op.id, &d).await {
        // A tenant must never gain an unbounded container on a degraded host.
        let _ = pod(
            &op.tenant,
            args(&["rm", "-f", &container(&op.id)]),
            None,
            40,
        )
        .await;
        egress_agent::cleanup(&op.tenant, &op.id).await;
        return Err(error);
    }
    d["port"] = json!(port);
    d["container_port"] = json!(container_port);
    if proxy_network.is_empty() {
        d["private_network"] = json!(private_network);
        d["private_host"] = json!(container(&op.id));
        if let Ok(ip) = pod(
            &op.tenant,
            args(&[
                "inspect",
                "--format",
                "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
                &container(&op.id),
            ]),
            None,
            20,
        )
        .await
        {
            d["private_ip"] = json!(ip.trim());
        }
    }
    d["image"] = json!(image);
    reg.items.insert(
        op.id.clone(),
        Item {
            tenant: op.tenant.clone(),
            kind: "apps".into(),
            data: d,
        },
    );
    let uid = uid(&op.tenant).await?;
    let _ = exec(
        "runuser",
        args(&[
            "-u",
            &user(&op.tenant),
            "--",
            "env",
            &format!("XDG_RUNTIME_DIR=/run/user/{uid}"),
            "systemctl",
            "--user",
            "enable",
            "podman-restart.service",
        ]),
        None,
        30,
    )
    .await;
    Ok(
        json!({"limits":allocation,"port":port,"image":image,"state":"created","container_port":container_port,"private_host":reg.items[&op.id].data["private_host"],"private_ip":reg.items[&op.id].data["private_ip"],"workspace":format!("/workspace/{file}")}),
    )
}
async fn create_domain(reg: &mut Registry, op: &Operation) -> Result<Value> {
    let name = s(&op.data, "name");
    ensure!(cgpanel::domain(name), "Invalid domain");
    ensure!(
        !reg.items
            .values()
            .any(|i| i.kind == "domains" && s(&i.data, "name") == name),
        "Domain already provisioned"
    );
    let app = s(&op.data, "app_id");
    let location = if app.is_empty() {
        let dir = format!("/srv/cgpanel/public/{}", op.id);
        tokio::fs::create_dir_all(&dir).await?;
        tokio::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).await?;
        atomic(&format!("{dir}/index.html"), &coming_soon(), 0o644).await?;
        format!("root {dir}; index index.html; location / {{ try_files $uri $uri/ =404; }}")
    } else {
        let item = reference(reg, app, &op.tenant, "apps")?;
        ensure!(
            s(&item.data, "mode") == "web",
            "Workers cannot receive web traffic"
        );
        let port = item.data["port"].as_u64().context("Missing app port")?;
        format!("location / {{ proxy_pass http://127.0.0.1:{port}; proxy_set_header Host $host; proxy_set_header X-Real-IP $remote_addr; proxy_set_header X-Forwarded-For $remote_addr; proxy_set_header X-Forwarded-Proto $scheme; proxy_http_version 1.1; proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection $cg_connection; proxy_read_timeout 60s; }}")
    };
    let conf=format!("server {{ listen 80; listen [::]:80; server_name {name}; limit_req zone=cgp_web burst=40 nodelay; limit_conn cgp_conn 30; client_max_body_size 32m; {location} }}\n");
    let path = format!("/etc/nginx/conf.d/cgp_{}.conf", op.id);
    atomic(&path, &conf, 0o644).await?;
    if let Err(e) = run("nginx", &["-t"]).await {
        let _ = tokio::fs::remove_file(&path).await;
        return Err(e);
    }
    run("systemctl", &["reload", "nginx"]).await?;
    reg.items.insert(
        op.id.clone(),
        Item {
            tenant: op.tenant.clone(),
            kind: "domains".into(),
            data: op.data.clone(),
        },
    );
    if let Err(e) = dns_sync(reg).await {
        reg.items.remove(&op.id);
        let _ = tokio::fs::remove_file(path).await;
        let _ = run("systemctl", &["reload", "nginx"]).await;
        return Err(e);
    }
    tls_agent::render_domain(reg, &op.id, &reg.items[&op.id]).await?;
    Ok(json!({"url":format!("http://{name}"),"tls":"not issued"}))
}
fn zone_root<'a>(reg: &'a Registry, id: &'a str) -> &'a str {
    let Some(item) = reg.items.get(id) else {
        return id;
    };
    reg.items
        .iter()
        .filter(|(_, i)| {
            i.kind == "domains"
                && i.tenant == item.tenant
                && cgpanel::within_domain(s(&item.data, "name"), s(&i.data, "name"))
        })
        .min_by_key(|(_, i)| s(&i.data, "name").len())
        .map(|(id, _)| id.as_str())
        .unwrap_or(id)
}
fn record_label(reg: &Registry, id: &str, zone: &str, record: &Item) -> Result<String> {
    let domain_id = s(&record.data, "domain_id");
    let source = reg.items.get(domain_id).context("DNS domain missing")?;
    let suffix = if domain_id == id {
        ""
    } else {
        s(&source.data, "name")
            .strip_suffix(&format!(".{zone}"))
            .context("Invalid DNS suffix")?
    };
    let label = s(&record.data, "name");
    Ok(if suffix.is_empty() {
        label.to_string()
    } else if label == "@" {
        suffix.to_string()
    } else {
        format!("{label}.{suffix}")
    })
}
async fn zone_content(
    reg: &Registry,
    id: &str,
    zone: &str,
    server_ip: &str,
    serial: i64,
) -> Result<String> {
    let records: Vec<_> = reg
        .items
        .values()
        .filter(|i| i.kind == "dns" && zone_root(reg, s(&i.data, "domain_id")) == id)
        .collect();
    let mut content=format!("$ORIGIN {zone}.\n$TTL 300\n@ IN SOA ns1.{zone}. hostmaster.{zone}. ({serial} 3600 900 1209600 300)\n@ IN NS ns1.{zone}.\nns1 IN A {server_ip}\n");
    if !records.iter().any(|i| {
        s(&i.data, "domain_id") == id && s(&i.data, "name") == "@" && s(&i.data, "type") == "A"
    }) {
        content.push_str(&format!("@ IN A {server_ip}\n"));
    }
    for (_child_id, child) in reg.items.iter().filter(|(child_id, i)| {
        i.kind == "domains" && *child_id != id && zone_root(reg, child_id) == id
    }) {
        let label = s(&child.data, "name")
            .strip_suffix(&format!(".{zone}"))
            .context("Invalid child zone")?;
        if !records.iter().any(|r| {
            ["A", "AAAA", "CNAME"].contains(&s(&r.data, "type"))
                && record_label(reg, id, zone, r).is_ok_and(|name| name == label)
        }) {
            content.push_str(&format!("{label} IN A {server_ip}\n"));
        }
    }
    for r in records {
        let qualified = record_label(reg, id, zone, r)?;
        let name = qualified.as_str();
        let kind = s(&r.data, "type");
        let val = s(&r.data, "value");
        ensure!(
            cgpanel::dns_record(kind, name, val, zone),
            "Invalid stored DNS record"
        );
        let ttl = r.data["ttl"].as_u64().unwrap_or(300).clamp(60, 86400);
        let value = match kind {
            "TXT" => cgpanel::dns_txt(val),
            "CNAME" | "NS" => format!("{}.", val.trim_end_matches('.')),
            "MX" => {
                let (p, h) = val.split_once(' ').unwrap();
                format!("{p} {}.", h.trim_end_matches('.'))
            }
            _ => val.into(),
        };
        content.push_str(&format!("{name} {ttl} IN {kind} {value}\n"));
    }
    for (challenge_id, challenge_domain) in reg
        .items
        .iter()
        .filter(|(cid, i)| i.kind == "domains" && zone_root(reg, cid) == id)
    {
        let challenge_label = if challenge_id == id {
            "_acme-challenge".to_owned()
        } else {
            format!(
                "_acme-challenge.{}",
                s(&challenge_domain.data, "name")
                    .strip_suffix(&format!(".{zone}"))
                    .context("Invalid challenge suffix")?
            )
        };
        if let Ok(challenges) =
            tokio::fs::read_to_string(format!("{ROOT}/challenges/{challenge_id}.json")).await
        {
            for value in serde_json::from_str::<Vec<String>>(&challenges)? {
                ensure!(
                    value.len() <= 128
                        && value
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b)),
                    "Invalid stored ACME token"
                );
                content.push_str(&format!("{challenge_label} 60 IN TXT \"{value}\"\n"));
            }
        }
    }
    Ok(content)
}
async fn dns_sync(reg: &Registry) -> Result<()> {
    use std::os::fd::AsRawFd;
    let _lock = tokio::task::spawn_blocking(|| -> Result<std::fs::File> {
        let file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open("/run/cgpanel/dns.lock")?;
        ensure!(
            unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX) } == 0,
            "Cannot lock DNS"
        );
        Ok(file)
    })
    .await??;
    let mut config = String::new();
    let serial = chrono::Utc::now().timestamp();
    let server_ip = std::env::var("CGPANEL_PUBLIC_IP").unwrap_or("127.0.0.1".into());
    ensure!(
        server_ip.parse::<std::net::Ipv4Addr>().is_ok(),
        "Invalid public IP"
    );
    for (id, item) in reg.items.iter().filter(|(_, i)| i.kind == "domains") {
        if zone_root(reg, id) != id {
            continue;
        }
        let zone = s(&item.data, "name");
        let file = format!("/etc/bind/cgpanel/{id}.zone");
        let old = tokio::fs::read_to_string(&file).await.unwrap_or_default();
        let previous = old
            .lines()
            .find(|l| l.contains(" IN SOA "))
            .and_then(|l| l.split_once('('))
            .and_then(|(_, r)| r.split_whitespace().next())
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(0);
        let serial = serial.max(previous + 1);
        let content = zone_content(reg, id, zone, &server_ip, serial).await?;
        atomic(&file, &content, 0o644).await?;
        run("named-checkzone", &[zone, &file]).await?;
        config.push_str(&format!(
            "zone \"{zone}\" {{ type master; file \"{file}\"; allow-transfer {{ none; }}; }};\n"
        ));
    }
    atomic("/etc/bind/cgpanel/zones.conf", &config, 0o644).await?;
    run("named-checkconf", &[]).await?;
    run("rndc", &["reconfig"]).await?;
    let _ = run("rndc", &["reload"]).await;
    Ok(())
}
fn db_name(id: &str) -> String {
    format!("cgp_{}", &id[..20])
}
fn random_secret() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}
fn exact_ips(v: &Value) -> Result<Vec<String>> {
    let a = v.as_array().cloned().unwrap_or_default();
    ensure!(a.len() <= 16, "Too many IP addresses");
    a.iter()
        .map(|v| {
            let s = v.as_str().context("Invalid IP")?;
            cgpanel::network::canonical(s)
        })
        .collect()
}
async fn mysql(sql: &str) -> Result<String> {
    exec(
        "mariadb",
        args(&["--batch", "--skip-column-names"]),
        Some(sql.into()),
        30,
    )
    .await
}
async fn pg(sql: &str) -> Result<String> {
    exec(
        "runuser",
        args(&[
            "-u",
            "postgres",
            "--",
            "psql",
            "-v",
            "ON_ERROR_STOP=1",
            "-q",
            "-X",
        ]),
        Some(sql.into()),
        30,
    )
    .await
}
fn aggregate_ips(values: Vec<String>) -> Result<Vec<String>> {
    let nets = values
        .iter()
        .map(|s| cgpanel::network::network(s))
        .collect::<Result<Vec<_>>>()?;
    Ok(ipnet::IpNet::aggregate(&nets)
        .iter()
        .map(ToString::to_string)
        .collect())
}
async fn block_access(reg: &Registry) -> Result<()> {
    let values = aggregate_ips(
        reg.items
            .values()
            .filter(|i| i.kind == "blocks")
            .map(|i| s(&i.data, "name").to_owned())
            .collect(),
    )?;
    let mut script =
        String::from("flush set inet cgpanel blocked4\nflush set inet cgpanel blocked6\n");
    for (set, ipv6) in [("blocked4", false), ("blocked6", true)] {
        let ips = values
            .iter()
            .filter(|ip| ip.contains(':') == ipv6)
            .cloned()
            .collect::<Vec<_>>();
        if !ips.is_empty() {
            script.push_str(&format!(
                "add element inet cgpanel {set} {{ {} }}\n",
                ips.join(", ")
            ));
        }
    }
    exec("nft", args(&["-f", "-"]), Some(script), 30).await?;
    Ok(())
}
async fn db_access(reg: &Registry) -> Result<()> {
    let mut hba=String::from("# Managed by CGPanel. Local OS admin uses peer authentication.\nlocal all postgres peer\nlocal all all scram-sha-256\n");
    let mut v4 = Vec::new();
    let mut v6 = Vec::new();
    for (id, i) in reg.items.iter().filter(|(_, i)| i.kind == "databases") {
        let name = db_name(id);
        for ip in exact_ips(&i.data["allowed_ips"])? {
            if ip.contains(':') {
                v6.push(ip.clone())
            } else {
                v4.push(ip.clone())
            }
            if s(&i.data, "engine") == "postgresql" {
                let network = cgpanel::network::network(&ip)?;
                hba.push_str(&format!("hostssl {name} {name} {network} scram-sha-256\n"));
            }
        }
        if s(&i.data, "engine") == "postgresql" {
            hba.push_str(&format!("hostssl {name} {name} 127.0.0.1/32 scram-sha-256\nhostssl {name} {name} ::1/128 scram-sha-256\n"));
        }
    }
    let pg_hba =
        std::env::var("CGPANEL_PG_HBA").unwrap_or("/etc/postgresql/16/main/pg_hba.conf".into());
    atomic(&pg_hba, &hba, 0o640).await?;
    run("chown", &["postgres:postgres", &pg_hba]).await?;
    pg("SELECT pg_reload_conf();").await?;
    let v4 = aggregate_ips(v4)?;
    let v6 = aggregate_ips(v6)?;
    let mut nft =
        String::from("flush set inet cgpanel database4\nflush set inet cgpanel database6\n");
    if !v4.is_empty() {
        nft.push_str(&format!(
            "add element inet cgpanel database4 {{ {} }}\n",
            v4.join(", ")
        ));
    }
    if !v6.is_empty() {
        nft.push_str(&format!(
            "add element inet cgpanel database6 {{ {} }}\n",
            v6.join(", ")
        ));
    }
    exec("nft", args(&["-f", "-"]), Some(nft), 30).await?;
    Ok(())
}
async fn create_database(reg: &mut Registry, op: &Operation) -> Result<Value> {
    let engine = s(&op.data, "engine");
    ensure!(
        ["mysql", "postgresql"].contains(&engine),
        "Invalid database engine"
    );
    ensure!(identifier(s(&op.data, "name")), "Invalid database name");
    let ips = exact_ips(&op.data["allowed_ips"])?;
    let name = db_name(&op.id);
    let password = random_secret();
    if engine == "mysql" {
        for ip in &ips {
            cgpanel::network::mysql_host(ip)?;
        }
        let mut sql=format!("CREATE DATABASE `{name}` CHARACTER SET utf8mb4;\nCREATE USER '{name}'@'localhost' IDENTIFIED BY '{password}';\nGRANT ALL PRIVILEGES ON `{name}`.* TO '{name}'@'localhost';\n");
        for ip in &ips {
            let ip = cgpanel::network::mysql_host(ip)?;
            sql.push_str(&format!("CREATE USER '{name}'@'{ip}' IDENTIFIED BY '{password}' REQUIRE SSL;\nGRANT ALL PRIVILEGES ON `{name}`.* TO '{name}'@'{ip}';\n"));
        }
        mysql(&sql).await?;
    } else {
        pg(&format!("CREATE ROLE {name} LOGIN PASSWORD '{password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION CONNECTION LIMIT 20;\nCREATE DATABASE {name} OWNER {name};\nREVOKE CONNECT ON DATABASE {name} FROM PUBLIC;\n")).await?;
    }
    let mut data = op.data.clone();
    data["password"] = json!(password);
    reg.items.insert(
        op.id.clone(),
        Item {
            tenant: op.tenant.clone(),
            kind: "databases".into(),
            data,
        },
    );
    db_access(reg).await?;
    Ok(
        json!({"database":name,"username":name,"password":password,"port":if engine=="mysql"{3306}else{5432},"local_host":"127.0.0.1","remote_tls_required":true}),
    )
}
async fn execute(reg: &mut Registry, mut op: Operation) -> Result<Value> {
    ensure!(
        !reg.items.contains_key(&format!("retire_{}", op.tenant))
            || op.action == "tenant_delete_preview",
        "This account is being permanently deleted"
    );
    if op.action == "create_app" {
        resources_agent::authorize(&op.data, false)?;
        op.data = cgpanel::application_input(&op.data);
    }
    ensure!(
        identifier(&op.tenant) && op.tenant.len() == 32,
        "Invalid tenant ID"
    );
    ensure!(identifier(&op.id), "Invalid resource ID");
    ensure!(op.data.is_object(), "Operation data must be an object");
    if op.action.starts_with("create_") {
        ensure!(op.id.len() == 32, "Invalid resource ID");
        ensure!(!reg.items.contains_key(&op.id), "Resource already exists");
    }
    match op.action.as_str() {
        "mail_status" | "mail_configure" | "mail_domain" | "mailbox_save" => {
            mail_agent::execute(reg, &op).await
        }
        "backup_import" => backup_import::execute(reg, &op).await,
        "budget_status" => resources_agent::status(reg, &op),
        "budget_configure" => resources_agent::set_budget(reg, &op).await,
        "performance_configure" => performance_agent::configure(reg, &op).await,
        "allocation_configure" => resources_agent::configure(reg, &op).await,
        "services_status" => services_agent::status(reg, &op).await,
        "services_configure" => services_agent::configure(reg, &op).await,
        "protection_configure" => protection_agent::configure(reg, &op).await,
        "tenant_delete_preview" => retirement_agent::preview(&op).await,
        "domain_analytics" => tls_agent::analytics_configure(reg, &op).await,
        "protection_stats" => protection_agent::stats(reg, &op).await,
        "workspace_files" => workspace_agent::files(reg, &op).await,
        "workspace_git" => workspace_agent::git(reg, &op).await,
        "runtime_catalog" => Ok(workspace_agent::catalog()),
        "runtime_status" => {
            let i = owned(reg, &op, "apps")?;
            Ok(
                json!({"runtime":i.data["runtime"],"version":i.data["version"],"image":i.data["image"],"command":i.data["command"]}),
            )
        }
        "runtime_configure" => workspace_agent::runtime(reg, &op).await,
        "ide_configure" => workspace_agent::ide(reg, &op).await,
        "ide_address" => workspace_agent::ide_address(reg, &op).await,
        "ide_status" => workspace_agent::ide_status(reg, &op).await,
        "ide_password" => {
            let i = owned(reg, &op, "apps")?;
            ensure!(i.data["ide_enabled"] == true, "IDE is not enabled");
            Ok(json!({"password":i.data["ide_password"]}))
        }
        "tenant_stop_ide" => {
            mail_agent::suspend(reg, &op.tenant).await?;
            let ids: Vec<_> = reg
                .items
                .iter()
                .filter(|(_, i)| {
                    i.tenant == op.tenant
                        && i.kind == "apps"
                        && (i.data["ide_enabled"] == true || i.data["transfer_user"].is_string())
                })
                .map(|(id, _)| id.clone())
                .collect();
            for id in ids {
                services_agent::disable(
                    reg,
                    &Operation {
                        action: "services_configure".into(),
                        tenant: op.tenant.clone(),
                        id: id.clone(),
                        data: json!({}),
                    },
                )
                .await?;
                workspace_agent::ide(
                    reg,
                    &Operation {
                        action: "ide_configure".into(),
                        tenant: op.tenant.clone(),
                        id,
                        data: json!({"enabled":false}),
                    },
                )
                .await?;
            }
            Ok(json!({"stopped":true}))
        }
        "update_status" => update_agent::status().await,
        "update_configure" => update_agent::configure(&op.data).await,
        "tls_issue" | "tls_status" | "tls_panel_ip" | "zone_export" | "cdn_configure" => {
            tls_agent::execute(reg, &op).await
        }
        "egress_configure" => egress_agent::configure(reg, &op).await,
        "egress_status" => {
            let item = owned(reg, &op, "apps")?;
            Ok(
                json!({"proxy_id":s(&item.data,"egress_proxy_id"),"locked":item.data["egress_locked"]==true}),
            )
        }
        "integration_test" => transfers_agent::test(reg, &op).await,
        action if action.starts_with("full_backup_") => backups_agent::execute(reg, &op).await,
        action if action.starts_with("integration_") || action == "telegram_send" => {
            integrations_agent::execute(reg, &op).await
        }
        "site_seo" => {
            let item = owned(reg, &op, "domains")?;
            let scheme = if s(&op.data, "scheme") == "http" {
                "http"
            } else {
                "https"
            };
            cgpanel::site::seo(&format!("{scheme}://{}/", s(&item.data, "name"))).await
        }
        "host_metrics" => metrics_agent::host().await,
        "app_metrics" => metrics_agent::applications(reg, &op).await,
        "health" => {
            let memory = tokio::fs::read_to_string("/proc/meminfo")
                .await
                .unwrap_or_default();
            let load = tokio::fs::read_to_string("/proc/loadavg")
                .await
                .unwrap_or_default();
            let disk = run("df", &["-h", "/srv/cgpanel"]).await.unwrap_or_default();
            Ok(
                json!({"agent":"online","memory":memory.lines().take(3).collect::<Vec<_>>(),"load":load.trim(),"disk":disk,"resources":reg.items.len()}),
            )
        }
        "create_tenant" => {
            tokio::fs::create_dir_all("/var/lib/cgpanel-volumes").await?;
            resources_agent::reserve(reg, &op.tenant, 4096)?;
            ensure_tenant(reg, &op.tenant).await?;
            Ok(json!({"user":user(&op.tenant)}))
        }
        "create_app" => create_app(reg, &op).await,
        "create_domain" => create_domain(reg, &op).await,
        "create_database" => create_database(reg, &op).await,
        "monitor_security" => security_agent::status(reg, &op).await,
        "monitor_email" => security_agent::send_email(reg, &op).await,
        "database_query" | "database_studio" => database_agent::query(reg, &op).await,
        "database_access" => {
            let item = owned(reg, &op, "databases")?.clone();
            let ips = exact_ips(&op.data["allowed_ips"])?;
            let name = db_name(&op.id);
            if s(&item.data, "engine") == "mysql" {
                for ip in &ips {
                    cgpanel::network::mysql_host(ip)?;
                }
                let old = exact_ips(&item.data["allowed_ips"])?;
                let pw = s(&item.data, "password");
                let mut sql = String::new();
                for ip in old.iter().filter(|ip| !ips.contains(ip)) {
                    let ip = cgpanel::network::mysql_host(ip)?;
                    sql.push_str(&format!("DROP USER IF EXISTS '{name}'@'{ip}';\n"));
                }
                for ip in ips.iter().filter(|ip| !old.contains(ip)) {
                    let ip = cgpanel::network::mysql_host(ip)?;
                    sql.push_str(&format!("CREATE USER '{name}'@'{ip}' IDENTIFIED BY '{pw}' REQUIRE SSL;\nGRANT ALL PRIVILEGES ON `{name}`.* TO '{name}'@'{ip}';\n"));
                }
                if !sql.is_empty() {
                    mysql(&sql).await?;
                }
            }
            reg.items.get_mut(&op.id).unwrap().data["allowed_ips"] = json!(ips);
            db_access(reg).await?;
            Ok(json!({"ok":true}))
        }
        "create_dns" => {
            let z = reference(reg, s(&op.data, "domain_id"), &op.tenant, "domains")?;
            ensure!(
                cgpanel::dns_record(
                    s(&op.data, "type"),
                    s(&op.data, "name"),
                    s(&op.data, "value"),
                    s(&z.data, "name")
                ),
                "Invalid DNS record"
            );
            reg.items.insert(
                op.id.clone(),
                Item {
                    tenant: op.tenant.clone(),
                    kind: "dns".into(),
                    data: op.data.clone(),
                },
            );
            if let Err(e) = dns_sync(reg).await {
                reg.items.remove(&op.id);
                let _ = dns_sync(reg).await;
                return Err(e);
            }
            Ok(json!({"published":true}))
        }
        "start_app" | "stop_app" | "restart_app" | "logs_app" | "inspect_app" => {
            owned(reg, &op, "apps")?;
            let verb = op.action.split('_').next().unwrap();
            let mut a = args(&[verb]);
            if verb == "logs" {
                a.extend(args(&["--tail", "200"]));
            }
            if verb == "inspect" {
                a.extend(args(&["--format", "{{.State.Status}}"]));
            }
            a.push(container(&op.id));
            let starts = matches!(verb, "start" | "restart");
            if starts {
                isolation_agent::require_account(reg, &op.tenant)?;
            }
            let output = pod(&op.tenant, a, None, 40).await?;
            if starts || verb == "stop" {
                let data = &mut reg.items.get_mut(&op.id).unwrap().data;
                if starts {
                    if let Err(error) = isolation_agent::apply_app(&op.tenant, &op.id, data).await {
                        let _ =
                            pod(&op.tenant, args(&["stop", &container(&op.id)]), None, 40).await;
                        recovery_agent::intent(data, false);
                        return Err(error);
                    }
                }
                recovery_agent::intent(data, starts);
            }
            Ok(json!({"output":output}))
        }
        "terminal" => {
            owned(reg, &op, "apps")?;
            let command = s(&op.data, "command");
            ensure!(
                !command.is_empty() && command.len() <= 4000,
                "Invalid terminal command"
            );
            let result = pod(
                &op.tenant,
                args(&[
                    "exec",
                    "--user",
                    "1000:1000",
                    "--workdir",
                    "/workspace",
                    &container(&op.id),
                    "timeout",
                    "--signal=KILL",
                    "25s",
                    "sh",
                    "-c",
                    "sh -c \"$1\"; code=$?; printf '\\n[exit %s]\\n' \"$code\"",
                    "cgpanel-command",
                    command,
                ]),
                None,
                35,
            )
            .await;
            Ok(json!({"output":match result{Ok(s)=>s,Err(e)=>e.to_string()}}))
        }
        "files" => {
            owned(reg, &op, "apps")?;
            Ok(
                json!({"output":pod(&op.tenant,args(&["exec","--user","1000:1000",&container(&op.id),"find","/workspace","-maxdepth","3","-type","f"]),None,30).await?}),
            )
        }
        "read_file" | "write_file" => {
            owned(reg, &op, "apps")?;
            let path = s(&op.data, "path");
            ensure!(cgpanel::relative_path(path), "Invalid path");
            let full = format!("/workspace/{path}");
            if op.action == "read_file" {
                Ok(
                    json!({"output":pod(&op.tenant,args(&["exec","--user","1000:1000",&container(&op.id),"head","-c","262144","--",&full]),None,30).await?}),
                )
            } else {
                let content = s(&op.data, "content");
                ensure!(content.len() <= 262144, "File exceeds 256 KiB");
                pod(
                    &op.tenant,
                    args(&[
                        "exec",
                        "-i",
                        "--user",
                        "1000:1000",
                        &container(&op.id),
                        "sh",
                        "-c",
                        "cat > \"$1\"",
                        "cgpanel",
                        &full,
                    ]),
                    Some(content.into()),
                    30,
                )
                .await?;
                Ok(json!({"saved":true}))
            }
        }
        "domain_tls" => tls_agent::issue(reg, &op).await,
        "create_schedule" => {
            reference(reg, s(&op.data, "app_id"), &op.tenant, "apps")?;
            let next = cgpanel::schedule::next(
                s(&op.data, "schedule"),
                s(&op.data, "timezone"),
                chrono::Utc::now().timestamp(),
            )?;
            ensure!(
                !s(&op.data, "command").is_empty() && s(&op.data, "command").len() <= 2000,
                "Invalid schedule command"
            );
            let mut d = op.data.clone();
            d["next"] = json!(next);
            reg.items.insert(
                op.id.clone(),
                Item {
                    tenant: op.tenant.clone(),
                    kind: "schedules".into(),
                    data: d,
                },
            );
            Ok(json!({"state":"scheduled"}))
        }
        "schedule_status" => Ok(owned(reg, &op, "schedules")?.data.clone()),
        "create_backup" => {
            let app = s(&op.data, "app_id");
            reference(reg, app, &op.tenant, "apps")?;
            let file = format!("{ROOT}/backups/{}.tar.gz", op.id);
            let dir = appdir(&op.tenant, app); // Stream archive bytes directly to a root-owned file.
            let output = std::fs::File::create(&file)?;
            let mut child = Command::new("runuser")
                .args([
                    "-u",
                    &user(&op.tenant),
                    "--",
                    "tar",
                    "-czf",
                    "-",
                    "--one-file-system",
                    "-C",
                    &dir,
                    ".",
                ])
                .stdout(Stdio::from(output))
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn()?;
            let status = tokio::time::timeout(Duration::from_secs(120), child.wait()).await??;
            ensure!(status.success(), "Backup failed");
            let size = tokio::fs::metadata(&file).await?.len();
            reg.items.insert(
                op.id.clone(),
                Item {
                    tenant: op.tenant.clone(),
                    kind: "backups".into(),
                    data: op.data.clone(),
                },
            );
            Ok(json!({"bytes":size,"scope":"application workspace"}))
        }
        "restore_backup" => {
            let item = owned(reg, &op, "backups")?;
            let app = s(&item.data, "app_id");
            reference(reg, app, &op.tenant, "apps")?;
            ensure!(
                op.data["confirm"] == "RESTORE",
                "Restore requires confirm=RESTORE"
            );
            let _ = pod(&op.tenant, args(&["stop", &container(app)]), None, 40).await;
            let input = std::fs::File::open(format!("{ROOT}/backups/{}.tar.gz", op.id))?;
            let mut child = Command::new("runuser")
                .args([
                    "-u",
                    &user(&op.tenant),
                    "--",
                    "tar",
                    "-xzf",
                    "-",
                    "--no-same-owner",
                    "--no-same-permissions",
                    "-C",
                    &appdir(&op.tenant, app),
                ])
                .stdin(Stdio::from(input))
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn()?;
            ensure!(
                tokio::time::timeout(Duration::from_secs(120), child.wait())
                    .await??
                    .success(),
                "Restore failed"
            );
            pod(&op.tenant, args(&["start", &container(app)]), None, 30).await?;
            Ok(json!({"restored":true}))
        }
        "create_block" => {
            let ip = s(&op.data, "name");
            ensure!(
                cgpanel::network::network(ip).is_ok(),
                "Invalid IP address or prefix"
            );
            reg.items.insert(
                op.id.clone(),
                Item {
                    tenant: op.tenant.clone(),
                    kind: "blocks".into(),
                    data: op.data.clone(),
                },
            );
            block_access(reg).await?;
            Ok(json!({"blocked":true}))
        }
        action if action.starts_with("delete_") => {
            let kind = match action {
                "delete_app" => "apps",
                "delete_domain" => "domains",
                "delete_database" => "databases",
                "delete_dns" => "dns",
                "delete_schedule" => "schedules",
                "delete_backup" => "backups",
                "delete_block" => "blocks",
                _ => bail!("Unknown deletion"),
            };
            let item = owned(reg, &op, kind)?.clone();
            if kind == "domains" {
                ensure!(
                    !reg.items.iter().any(|(id, i)| id != &op.id
                        && i.kind == "domains"
                        && cgpanel::within_domain(s(&i.data, "name"), s(&item.data, "name"))),
                    "Remove dependent subdomain mappings before deleting the parent domain"
                );
            }
            match kind {
                "apps" => {
                    services_agent::disable(reg, &op).await?;
                    if item.data["ide_installed"] == true {
                        workspace_agent::ide(
                            reg,
                            &Operation {
                                action: "ide_configure".into(),
                                tenant: op.tenant.clone(),
                                id: op.id.clone(),
                                data: json!({"enabled":false}),
                            },
                        )
                        .await?;
                    }
                    pod(
                        &op.tenant,
                        args(&["rm", "-f", "--ignore", &container(&op.id)]),
                        None,
                        40,
                    )
                    .await?;
                    egress_agent::cleanup(&op.tenant, &op.id).await;
                }
                "domains" => {
                    ensure!(
                        !reg.items.values().any(|i| i.kind == "mailboxes"
                            && i.data["domain_id"] == op.id
                            && i.data["enabled"] == true),
                        "Disable this domain's mailboxes before deleting it"
                    );
                    tokio::fs::remove_file(format!("/etc/nginx/conf.d/cgp_{}.conf", op.id)).await?;
                    run("nginx", &["-t"]).await?;
                    run("systemctl", &["reload", "nginx"]).await?;
                }
                "databases" => {
                    let name = db_name(&op.id);
                    if s(&item.data, "engine") == "mysql" {
                        let mut sql=format!("DROP DATABASE IF EXISTS `{name}`; DROP USER IF EXISTS '{name}'@'localhost';");
                        for ip in exact_ips(&item.data["allowed_ips"])? {
                            let ip = cgpanel::network::mysql_host(&ip)?;
                            sql.push_str(&format!("DROP USER IF EXISTS '{name}'@'{ip}';"));
                        }
                        mysql(&sql).await?;
                    } else {
                        pg(&format!("DROP DATABASE IF EXISTS {name} WITH (FORCE); DROP ROLE IF EXISTS {name};")).await?;
                    }
                }
                "backups" => {
                    tokio::fs::remove_file(format!("{ROOT}/backups/{}.tar.gz", op.id)).await?;
                }
                "blocks" => {}
                _ => {}
            }
            reg.items.remove(&op.id);
            if kind == "blocks" {
                block_access(reg).await?;
            }
            if ["domains", "dns"].contains(&kind) {
                dns_sync(reg).await?;
            }
            if kind == "domains" {
                mail_agent::refresh(reg).await?;
                let app = s(&item.data, "app_id");
                if !app.is_empty() {
                    workspace_agent::render_ide(
                        reg,
                        &Operation {
                            action: "ide_status".into(),
                            tenant: op.tenant.clone(),
                            id: app.into(),
                            data: json!({}),
                        },
                    )
                    .await?;
                }
            }
            if kind == "databases" {
                db_access(reg).await?;
            }
            Ok(json!({"deleted":true,"workspace_retained":kind=="apps"}))
        }
        _ => bail!("Operation is not allowed"),
    }
}
async fn save(reg: &Registry) -> Result<()> {
    atomic(
        &format!("{ROOT}/registry.json"),
        &serde_json::to_string_pretty(reg)?,
        0o600,
    )
    .await
}
#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt().init();
    ensure!(unsafe { libc::geteuid() } == 0, "Agent must run as root");
    tokio::fs::create_dir_all(format!("{ROOT}/backups")).await?;
    tokio::fs::set_permissions(ROOT, std::fs::Permissions::from_mode(0o700)).await?;
    let registry: Registry = match tokio::fs::read_to_string(format!("{ROOT}/registry.json")).await
    {
        Ok(s) => serde_json::from_str(&s)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            // Read-only requests use a snapshot even before the first mutation.
            let registry = Registry::default();
            save(&registry).await?;
            registry
        }
        Err(e) => return Err(e.into()),
    };
    // Reapply persisted database filters and block lists after firewall/service restart.
    tracing::info!(
        version = env!("CARGO_PKG_VERSION"),
        "Agent restoring database access"
    );
    db_access(&registry).await?;
    tracing::info!("Agent restoring firewall block lists");
    block_access(&registry).await?;
    if registry.items.values().any(|i| i.kind == "domains") {
        tracing::info!("Agent refreshing DNS zones");
        dns_sync(&registry).await?;
    }
    // Refresh generated vhosts during upgrades so existing domains gain ACME and telemetry routes.
    for (id, item) in registry.items.iter().filter(|(_, i)| i.kind == "domains") {
        tracing::info!(domain_id = %id, "Agent refreshing domain routing");
        tls_agent::render_domain(&registry, id, item).await?;
    }
    for (id, item) in registry
        .items
        .iter()
        .filter(|(_, i)| i.kind == "apps" && i.data["ide_enabled"] == true)
    {
        tracing::info!(app_id = %id, "Agent refreshing IDE routing");
        workspace_agent::render_ide(
            &registry,
            &Operation {
                action: "ide_status".into(),
                tenant: item.tenant.clone(),
                id: id.clone(),
                data: json!({}),
            },
        )
        .await?;
    }
    tracing::info!("Agent restoring IDE firewall and transfer policy");
    workspace_agent::firewall(&registry).await?;
    services_agent::refresh(&registry).await?;
    tracing::info!("Agent restoring mail configuration");
    mail_agent::refresh(&registry).await?;
    let reg = Arc::new(Mutex::new(registry));
    // Keep read-only RPC and health checks available throughout migration.
    let startup = reg.clone();
    tokio::spawn(async move {
        {
            let state = startup.lock().await;
            if let Err(error) = isolation_agent::reconcile(&state).await {
                tracing::warn!(%error,"Review account isolation before deploying");
            }
        }
        recovery_agent::start(startup.clone());
        cron_agent::start(startup);
    });
    let socket = std::env::var("CGPANEL_AGENT_SOCKET").unwrap_or("/run/cgpanel/agent.sock".into());
    if Path::new(&socket).exists() {
        tokio::fs::remove_file(&socket).await?;
    }
    let listener = tokio::net::UnixListener::bind(&socket)?;
    run("chown", &["root:cgpanel", &socket]).await?;
    tokio::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o660)).await?;
    let panel_uid: u32 = run("id", &["-u", "cgpanel"]).await?.trim().parse()?;
    tracing::info!(%socket, version = env!("CARGO_PKG_VERSION"), "Agent ready");
    loop {
        let (stream, _) = listener.accept().await?;
        let peer = stream.peer_cred()?;
        if peer.uid() != panel_uid && peer.uid() != 0 {
            continue;
        }
        let reg = reg.clone();
        tokio::spawn(async move {
            let (mut reader, mut writer) = stream.into_split();
            let mut line = String::new();
            let read = tokio::time::timeout(
                Duration::from_secs(10),
                BufReader::new((&mut reader).take(600_000)).read_line(&mut line),
            )
            .await;
            if !matches!(read, Ok(Ok(_))) {
                return;
            }
            let result = match serde_json::from_str::<Operation>(&line) {
                Ok(op) if op.action == "deployment_status" => deployment_agent::status(&op),
                Ok(op) if op.action == "tenant_delete" => retirement_agent::purge(&reg, op).await,
                Ok(op) if op.action == "console_stream" => {
                    static SLOTS: std::sync::LazyLock<tokio::sync::Semaphore> =
                        std::sync::LazyLock::new(|| tokio::sync::Semaphore::new(16));
                    let result = async {
                        let _permit = SLOTS
                            .try_acquire()
                            .map_err(|_| anyhow!("Console is busy; try again shortly"))?;
                        let snapshot: Registry = serde_json::from_str(
                            &tokio::fs::read_to_string(format!("{ROOT}/registry.json")).await?,
                        )?;
                        console_agent::stream(&snapshot, op, &mut writer).await
                    }
                    .await;
                    if let Err(e) = result {
                        let _ = writer
                            .write_all(
                                format!("{}\n", json!({"type":"error","message":e.to_string()}))
                                    .as_bytes(),
                            )
                            .await;
                    }
                    return;
                }
                Ok(op)
                    if [
                        "telegram_send",
                        "monitor_email",
                        "monitor_security",
                        "integration_list",
                        "integration_test",
                        "site_seo",
                        "schedule_status",
                        "tls_status",
                        "zone_export",
                        "egress_status",
                        "workspace_files",
                        "budget_status",
                        "services_status",
                        "protection_stats",
                        "runtime_status",
                        "runtime_catalog",
                        "ide_status",
                        "ide_password",
                        "update_status",
                        "database_query",
                        "database_studio",
                        "logs_app",
                        "host_metrics",
                        "app_metrics",
                        "health",
                        "tenant_delete_preview",
                    ]
                    .contains(&op.action.as_str()) =>
                {
                    // Read-only operations use the last atomically saved registry, so a backup
                    // cannot block alerts, monitoring, or integration status requests.
                    match tokio::fs::read_to_string(format!("{ROOT}/registry.json")).await {
                        Ok(data) => match serde_json::from_str::<Registry>(&data) {
                            Ok(mut snapshot) => execute(&mut snapshot, op).await,
                            Err(error) => Err(anyhow!(error)),
                        },
                        Err(error) => Err(anyhow!(error)),
                    }
                }
                Ok(op) => {
                    let mut reg = reg.lock().await;
                    let _deployment = deployment_agent::track(&op);
                    let result = execute(&mut reg, op).await;
                    if let Err(e) = save(&reg).await {
                        Err(e)
                    } else {
                        result
                    }
                }
                Err(e) => Err(anyhow!(e)),
            };
            let result = match result {
                Ok(v) => json!({"ok":true,"result":v}),
                Err(e) => {
                    tracing::warn!(error=%e,"operation failed");
                    json!({"ok":false,"error":e.to_string()})
                }
            };
            let _ = writer.write_all(format!("{result}\n").as_bytes()).await;
        });
    }
}

#[cfg(test)]
mod release_tests {
    use super::*;
    #[tokio::test]
    async fn subdomains_share_parent_zone_and_mail_txt_is_valid() {
        let mut reg = Registry::default();
        for (id, name) in [
            ("parent", "example.com"),
            ("child", "api.example.com"),
            ("mail", "mail.example.com"),
            ("www", "www.example.com"),
        ] {
            reg.items.insert(
                id.into(),
                Item {
                    tenant: "tenant".into(),
                    kind: "domains".into(),
                    data: json!({"name":name}),
                },
            );
        }
        assert_eq!(zone_root(&reg, "child"), "parent");
        for (id, kind, name, value) in [
            ("mx", "MX", "@", "10 mail.example.com"),
            ("spf", "TXT", "@", "v=spf1 mx -all"),
            ("dmarc", "TXT", "_dmarc", "v=DMARC1; p=none"),
        ] {
            reg.items.insert(
                id.into(),
                Item {
                    tenant: "tenant".into(),
                    kind: "dns".into(),
                    data: json!({"domain_id":"parent","type":kind,"name":name,"value":value}),
                },
            );
        }
        reg.items.insert(
            "child_txt".into(),
            Item {
                tenant: "tenant".into(),
                kind: "dns".into(),
                data: json!({"domain_id":"child","type":"TXT","name":"verify","value":"abc"}),
            },
        );
        reg.items.insert("www_cname".into(),Item{tenant:"tenant".into(),kind:"dns".into(),data:json!({"domain_id":"parent","type":"CNAME","name":"www","value":"cdn.example.net"})});
        reg.items.insert("dkim".into(),Item{tenant:"tenant".into(),kind:"dns".into(),data:json!({"domain_id":"parent","type":"TXT","name":"cgp._domainkey","value":format!("v=DKIM1; k=rsa; p={}","a".repeat(360))})});
        let zone = zone_content(&reg, "parent", "example.com", "192.0.2.10", 2026112001)
            .await
            .unwrap();
        assert!(zone.contains("api IN A 192.0.2.10"));
        assert!(!zone.contains("www IN A"));
        assert!(zone.contains("www 300 IN CNAME cdn.example.net."));
        assert!(zone.contains("verify.api 300 IN TXT \"abc\""));
        assert!(zone.contains("v=DMARC1; p=none"));
        assert!(zone.contains("\" \""));
        reg.items.insert(
            "child_a".into(),
            Item {
                tenant: "tenant".into(),
                kind: "dns".into(),
                data: json!({"domain_id":"child","type":"A","name":"@","value":"192.0.2.11"}),
            },
        );
        let with_child_a = zone_content(&reg, "parent", "example.com", "192.0.2.10", 2026112002)
            .await
            .unwrap();
        assert!(with_child_a.contains("@ IN A 192.0.2.10"));
        assert!(with_child_a.contains("api 300 IN A 192.0.2.11"));
        if let Ok(path) = std::env::var("CGPANEL_DNS_FIXTURE_OUT") {
            std::fs::write(path, zone).unwrap();
        }
    }
}
