//! Linux host counters. Never invent a zero reading when a counter is missing,
//! has wrapped, a network interface changed, or this is the first sample.
use super::*;

const UNITS: &[(&str, &str)] = &[
    ("cgpanel.service", "CGPanel"),
    ("cgpanel-agent.service", "Broker"),
    ("nginx.service", "Nginx"),
    ("mariadb.service", "MariaDB"),
    // postgresql.service itself is a oneshot wrapper on Ubuntu.
    ("postgresql@16-main.service", "PostgreSQL"),
    ("named.service", "DNS"),
    ("ssh.service", "SSH"),
    ("nftables.service", "Firewall"),
];

fn parse_services(text: &str) -> Vec<Value> {
    let mut states = BTreeMap::new();
    for block in text.split("\n\n") {
        let get = |prefix: &str| block.lines().find_map(|line| line.strip_prefix(prefix));
        if let (Some(unit), Some("loaded"), Some(state)) =
            (get("Id="), get("LoadState="), get("ActiveState="))
        {
            states.insert(unit, state);
        }
    }
    UNITS
        .iter()
        .map(|&(unit, name)| {
            let mut status = states.get(unit).copied().unwrap_or("unknown");
            // Ubuntu 24.04 can activate sshd on demand.
            if unit == "ssh.service"
                && matches!(status, "inactive" | "unknown")
                && states.get("ssh.socket") == Some(&"active")
            {
                status = "active";
            }
            json!({"name":name,"status":status})
        })
        .collect()
}

async fn services() -> Vec<Value> {
    let mut command = args(&[
        "show",
        "--no-pager",
        "--property=Id,ActiveState,LoadState",
        "ssh.socket",
    ]);
    command.extend(UNITS.iter().map(|&(unit, _)| unit.to_owned()));
    let text = exec_output("systemctl", command, None, 2)
        .await
        .map(|r| r.stdout)
        .unwrap_or_default();
    parse_services(&text)
}

#[derive(Clone, Copy)]
struct Cpu {
    total: u64,
    idle: u64,
}

fn cpu(stat: &str) -> Option<Cpu> {
    let mut fields = stat.lines().next()?.split_whitespace();
    if fields.next()? != "cpu" {
        return None;
    }
    // guest and guest_nice are already counted in user and nice.
    let mut ticks = [0u64; 8];
    for value in &mut ticks {
        *value = fields.next()?.parse().ok()?;
    }
    Some(Cpu {
        total: ticks.iter().try_fold(0u64, |sum, &t| sum.checked_add(t))?,
        idle: ticks[3].checked_add(ticks[4])?,
    })
}

fn cpu_busy(first: Cpu, last: Cpu) -> Option<f64> {
    let total = last.total.checked_sub(first.total)?;
    let idle = last.idle.checked_sub(first.idle)?;
    let busy = total.checked_sub(idle)?;
    (total > 0).then_some(100.0 * busy as f64 / total as f64)
}

type Network = BTreeMap<String, (u64, u64)>;
fn network(text: &str) -> Option<Network> {
    let mut devices = Network::new();
    for line in text.lines().skip(2) {
        let (interface, values) = line.rsplit_once(':')?;
        if interface.trim() == "lo" {
            continue;
        }
        let mut fields = values.split_whitespace();
        let rx = fields.next()?.parse().ok()?;
        let tx = fields.nth(7)?.parse().ok()?;
        devices.insert(interface.trim().to_owned(), (rx, tx));
    }
    (!devices.is_empty()).then_some(devices)
}

fn rates(first: &Network, last: &Network, seconds: f64) -> Option<(f64, f64)> {
    if seconds <= 0.0 || first.len() != last.len() {
        return None;
    }
    let (mut rx, mut tx) = (0.0, 0.0);
    for (name, &(incoming, outgoing)) in last {
        let (previous_rx, previous_tx) = first.get(name)?;
        rx += incoming.checked_sub(*previous_rx)? as f64;
        tx += outgoing.checked_sub(*previous_tx)? as f64;
    }
    Some((rx / seconds, tx / seconds))
}

fn memory(text: &str) -> Option<(u64, u64)> {
    let bytes = |key: &str| counter(text, key)?.checked_mul(1024);
    let total = bytes("MemTotal:")?;
    let used = total.checked_sub(bytes("MemAvailable:")?)?;
    Some((used, total))
}

fn load_average(text: &str) -> Option<[f64; 3]> {
    let mut fields = text.split_whitespace();
    let mut average = [0.0_f64; 3];
    for value in &mut average {
        *value = fields.next()?.parse().ok()?;
        if !value.is_finite() || *value < 0.0 {
            return None;
        }
    }
    Some(average)
}

fn disk() -> Option<(u64, u64)> {
    let mut stat = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: the literal is NUL-terminated and statvfs initializes stat on success.
    let stat = unsafe {
        if libc::statvfs(c"/".as_ptr(), stat.as_mut_ptr()) != 0 {
            return None;
        }
        stat.assume_init()
    };
    Some((
        stat.f_blocks
            .checked_sub(stat.f_bfree)?
            .checked_mul(stat.f_frsize)?,
        stat.f_blocks.checked_mul(stat.f_frsize)?,
    ))
}

struct HostSample {
    at: Instant,
    cpu: Option<Cpu>,
    network: Option<Network>,
    value: Value,
}

pub(super) async fn sample() -> Result<Value> {
    static LAST: Mutex<Option<HostSample>> = Mutex::const_new(None);
    let mut last = LAST.lock().await;
    if let Some(cached) = last.as_ref().filter(|s| s.at.elapsed() < CACHE_TTL) {
        return Ok(cached.value.clone());
    }
    let current_services = services().await;
    let at = Instant::now();
    let sampled_at = chrono::Utc::now().timestamp();
    let read = |path| std::fs::read_to_string(path).unwrap_or_default();
    let cpu = cpu(&read("/proc/stat"));
    let network = network(&read("/proc/net/dev"));
    let previous = last
        .as_ref()
        .filter(|s| at.duration_since(s.at) <= MAX_INTERVAL);
    let busy = previous.and_then(|p| cpu_busy(p.cpu?, cpu?));
    let speed = previous.and_then(|p| {
        rates(
            p.network.as_ref()?,
            network.as_ref()?,
            at.duration_since(p.at).as_secs_f64(),
        )
    });
    let memory = memory(&read("/proc/meminfo"));
    let disk = disk();
    let uptime = read("/proc/uptime")
        .split('.')
        .next()
        .and_then(|n| n.parse::<u64>().ok());
    let mut alerts = Vec::new();
    for service in &current_services {
        if matches!(s(service, "status"), "failed" | "inactive") {
            alerts.push(format!(
                "{} is {}",
                s(service, "name"),
                s(service, "status")
            ));
        }
    }
    for (label, metric) in [("Memory", memory), ("Root disk", disk)] {
        if metric.is_some_and(|(used, total)| total > 0 && used as f64 / total as f64 >= 0.9) {
            alerts.push(format!("{label} usage is at least 90%"));
        }
    }
    if busy.is_some_and(|n| n >= 95.0) {
        alerts.push("CPU usage is at least 95%".into());
    }
    let value = json!({
        "sampled_at":sampled_at,
        "cpu_percent":busy,
        "load_average":load_average(&read("/proc/loadavg")),
        "memory_used_bytes":memory.map(|n|n.0),"memory_total_bytes":memory.map(|n|n.1),
        "disk_used_bytes":disk.map(|n|n.0),"disk_total_bytes":disk.map(|n|n.1),
        "network_rx_bps":speed.map(|n|n.0),"network_tx_bps":speed.map(|n|n.1),
        "uptime_seconds":uptime,"services":current_services,"alerts":alerts,
    });
    *last = Some(HostSample {
        at,
        cpu,
        network,
        value: value.clone(),
    });
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cpu_excludes_guest_and_detects_resets() {
        let a = cpu("cpu 80 0 20 890 10 0 0 0 15 1").unwrap();
        let b = cpu("cpu 95 0 30 960 15 0 0 0 22 1").unwrap();
        assert_eq!(cpu_busy(a, b), Some(25.0));
        assert_eq!(cpu_busy(a, a), None);
        assert_eq!(cpu_busy(b, a), None);
        assert!(cpu("cpu 0 x").is_none());
    }
    #[test]
    fn net_rates_are_bytes_per_second_without_loopback_or_interface_churn() {
        let sample = |iface: &str, rx: u64, tx: u64| {
            network(&format!(
                "headers\nheaders\n lo: {rx} 0 0 0 0 0 0 0 {tx}\n {iface}: {rx} 0 0 0 0 0 0 0 {tx}"
            ))
            .unwrap()
        };
        let a = sample("ens3", 10, 200);
        let b = sample("ens3", 20, 300);
        assert_eq!(rates(&a, &b, 2.0), Some((5.0, 50.0)));
        assert_eq!(rates(&b, &a, 2.0), None);
        assert_eq!(rates(&a, &sample("ens4", 20, 300), 2.0), None);
    }
    #[test]
    fn memory_uses_available_not_free() {
        assert_eq!(
            memory("MemTotal: 100 kB\nMemFree: 4 kB\nMemAvailable: 40 kB"),
            Some((61440, 102400))
        );
        assert_eq!(memory("MemTotal: 100 kB"), None);
    }
    #[test]
    fn load_average_reports_only_the_three_time_windows() {
        assert_eq!(
            load_average("0.21 1.17 2.10 1/236 23456\n"),
            Some([0.21, 1.17, 2.1])
        );
        assert!(load_average("0.21 1.17").is_none());
        assert!(load_average("0.21 NaN 2.10").is_none());
    }
    #[test]
    fn service_status_uses_loaded_units_and_ssh_socket() {
        let rows=parse_services("Id=ssh.service\nLoadState=loaded\nActiveState=inactive\n\nId=ssh.socket\nLoadState=loaded\nActiveState=active\n\nId=nginx.service\nActiveState=failed\nLoadState=loaded\n\nId=named.service\nActiveState=inactive\nLoadState=not-found\n");
        let lookup = |name: &str| {
            s(
                rows.iter().find(|row| row["name"] == name).unwrap(),
                "status",
            )
        };
        assert_eq!(lookup("SSH"), "active");
        assert_eq!(lookup("Nginx"), "failed");
        assert_eq!(lookup("DNS"), "unknown");
        assert_eq!(lookup("CGPanel"), "unknown");
    }
}
