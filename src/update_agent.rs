//! Root-owned update settings and status. A previous boot can leave a stale
//! progress record, but the kernel releases both advisory locks on exit.
use super::*;
use std::{fs::File, io::ErrorKind};

fn busy() -> Result<bool> {
    for name in ["lock", "installer.lock"] {
        let path = format!("/var/lib/cgpanel-updates/{name}");
        match File::open(path) {
            Ok(file) => {
                if file.try_lock_shared().is_err() {
                    return Ok(true);
                }
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(false)
}

fn normalize(status: &mut Value, channel: &str, installed: &str, active: bool) {
    if channel == "unknown" {
        *status = json!({"state":"failed","error":"Check /etc/cgpanel/package-channel. The updater cannot determine the configured channel."});
    } else if !s(status, "channel").is_empty() && s(status, "channel") != channel {
        *status = json!({});
    } else if !active
        && matches!(
            s(status, "state"),
            "checking" | "waiting" | "downloading" | "installing"
        )
    {
        status["state"] = json!("failed");
        status["error"] = json!("The update was interrupted. Inspect /var/lib/cgpanel-updates/last-update.log and last-install.log before retrying.");
    } else if s(status, "state") == "available" && s(status, "available") == format!("v{installed}")
    {
        status["state"] = json!("current");
        status["stage"] = json!("Installed");
    }
}

pub(super) async fn status() -> Result<Value> {
    let channel = match tokio::fs::read_to_string("/etc/cgpanel/package-channel").await {
        Ok(marker) if marker.trim() == "apt" => "apt",
        Err(error)
            if error.kind() == ErrorKind::NotFound
                && !Path::new("/usr/share/cgpanel/payload/manifest.json").try_exists()? =>
        {
            "github"
        }
        _ => "unknown",
    };
    let config = tokio::fs::read_to_string("/etc/cgpanel/updates.json")
        .await
        .unwrap_or_default();
    let config = serde_json::from_str::<Value>(&config).unwrap_or(Value::Null);
    let enabled = config["enabled"].as_bool();
    let mut status = match tokio::fs::read_to_string("/var/lib/cgpanel-updates/status.json").await {
        Ok(data) => serde_json::from_str::<Value>(&data).ok().filter(Value::is_object)
            .unwrap_or_else(|| json!({"state":"failed","error":"Could not read update status. Run a new check."})),
        Err(error) if error.kind() == ErrorKind::NotFound => json!({}),
        Err(error) => return Err(error.into()),
    };
    let installed = env!("CARGO_PKG_VERSION");
    normalize(&mut status, channel, installed, busy()?);
    if enabled.is_none() && status.get("error").is_none() {
        status["error"] = json!(
            "Automatic update preferences are missing or invalid. Save your preference again."
        );
    }
    Ok(json!({
        "installed": installed, "channel": channel, "config": {"enabled":enabled.unwrap_or(false),"valid":enabled.is_some()},
        "status":status, "repository":"https://github.com/ItzGlace/CGPanel"
    }))
}

pub(super) async fn configure(data: &Value) -> Result<Value> {
    match s(data, "action") {
        "settings" => {
            ensure!(data["enabled"].is_boolean(), "enabled must be a boolean");
            atomic(
                "/etc/cgpanel/updates.json",
                &json!({"enabled":data["enabled"]}).to_string(),
                0o600,
            )
            .await?;
        }
        action @ ("check" | "apply") => {
            ensure!(
                !busy()?,
                "Another update is in progress. Retry after it finishes."
            );
            let unit = if action == "check" {
                "cgpanel-update-check.service"
            } else {
                "cgpanel-update.service"
            };
            run("systemctl", &["start", "--no-block", unit]).await?;
        }
        _ => bail!("Choose settings, check or apply"),
    }
    Ok(json!({"accepted": true}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interrupted_updates_do_not_appear_active_forever() {
        let mut status = json!({"state":"installing", "progress":70});
        normalize(&mut status, "apt", "0.7.2", true);
        assert_eq!(status["state"], "installing");
        normalize(&mut status, "apt", "0.7.2", false);
        assert_eq!(status["state"], "failed");
        assert_eq!(status["progress"], 70);
    }

    #[test]
    fn status_is_bound_to_the_current_channel_and_version() {
        let mut status = json!({"state":"available", "available":"v0.7.3", "channel":"apt"});
        normalize(&mut status, "apt", "0.7.3", false);
        assert_eq!(status["state"], "current");
        normalize(&mut status, "github", "0.7.3", false);
        assert_eq!(status, json!({}));
        normalize(&mut status, "unknown", "0.7.3", false);
        assert_eq!(status["state"], "failed");
    }
}
