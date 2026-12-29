//! The same subscription, ownership checks and bounded broker reads serve both transports.
use super::*;
use std::collections::HashSet;

const LOG_BYTES: usize = 32 * 1024;
const SAMPLE_TTL: Duration = Duration::from_secs(2);

struct Sample {
    taken: Instant,
    value: Option<Value>,
}

type Slot = Arc<Mutex<Option<Sample>>>;

#[derive(Default)]
pub(super) struct Samples {
    slots: Mutex<HashMap<String, Slot>>,
}

// Only the panel creates operations. Key by the whole request, including the exact
// set of owner/resource pairs. Concurrent tabs share one in-flight read per key.
async fn sample(app: &App, action: &str, tenant: &str, rid: &str, data: Value) -> Option<Value> {
    let operation = Operation {
        tenant: tenant.into(),
        action: action.into(),
        id: rid.into(),
        data,
    };
    let key = digest(&serde_json::to_string(&operation).ok()?);
    let slot = {
        let mut slots = app.live.samples.slots.lock().await;
        slots.retain(|_, slot| {
            Arc::strong_count(slot) > 1
                || slot.try_lock().is_ok_and(|s| {
                    s.as_ref()
                        .is_some_and(|entry| entry.taken.elapsed() < SAMPLE_TTL)
                })
        });
        if slots.len() >= 128 && !slots.contains_key(&key) {
            return None;
        }
        slots.entry(key).or_default().clone()
    };
    let mut slot = slot.lock().await;
    if let Some(entry) = slot.as_ref().filter(|s| s.taken.elapsed() < SAMPLE_TTL) {
        return entry.value.clone();
    }
    let mut value = timeout(
        Duration::from_secs(6),
        cgpanel::agent_call_timeout(&app.agent, operation, 5),
    )
    .await
    .ok()
    .and_then(Result::ok)
    .filter(Value::is_object);
    if action == "logs_app" {
        value = value.and_then(|v| {
            v["output"]
                .as_str()
                .map(|out| json!({"app_id":rid,"output":tail(out)}))
        });
    }
    if value
        .as_ref()
        .is_some_and(|v| v.to_string().len() > 200 * 1024)
    {
        value = None;
    }
    *slot = Some(Sample {
        taken: Instant::now(),
        value: value.clone(),
    });
    value
}

fn tail(text: &str) -> &str {
    let mut start = text.len().saturating_sub(LOG_BYTES);
    while !text.is_char_boundary(start) {
        start += 1;
    }
    &text[start..]
}

async fn jobs(app: &App, user: &Identity) -> Result<Vec<Value>, Error> {
    // Don't broadcast payloads, errors or result objects. They may contain secrets.
    let rows = sqlx::query(
        "SELECT id,owner,kind,substr(target,1,128) AS target,status,created,started,finished,
         CASE WHEN kind='deployment' AND json_valid(result)
              THEN substr(json_extract(result, '$.name'), 1, 64) END AS deployment_name
         FROM jobs WHERE owner=? OR ?='admin' ORDER BY created DESC LIMIT 100",
    )
    .bind(&user.id)
    .bind(&user.role)
    .fetch_all(&app.db)
    .await?;
    let mut jobs: Vec<Value> = rows.iter().map(|row|json!({
        "deployment_name":row.get::<Option<String,_>>("deployment_name"),
        "id": row.get::<String,_>("id"), "owner": row.get::<String,_>("owner"),
        "kind": row.get::<String,_>("kind"), "target": row.get::<String,_>("target"),
        "status": row.get::<String,_>("status"), "created": row.get::<i64,_>("created"),
        "started": row.get::<Option<i64>,_>("started"), "finished": row.get::<Option<i64>,_>("finished"),
    })).collect();
    let active = |j: &Value| {
        j["status"] == "running"
            && matches!(text(j, "kind"), "runtime" | "deployment" | "ide" | "egress")
    };
    // Do not carry a borrowing iterator across the broker await.
    if jobs.iter().any(active) {
        if let Some(status) = sample(
            app,
            "deployment_status",
            &user.id,
            "deployments",
            json!({"administrator":user.role=="admin"}),
        )
        .await
        {
            for job in jobs.iter_mut().filter(|j| active(j)) {
                if let Some(record) = status["deployments"].as_array().and_then(|entries| {
                    entries
                        .iter()
                        .find(|a| a["owner"] == job["owner"] && a["id"] == job["target"])
                }) {
                    job["stage"] = record["stage"].clone();
                }
            }
        }
    }
    Ok(jobs)
}

async fn host_metrics(app: &App, user: &Identity) -> Option<Value> {
    if user.role != "admin" {
        return None;
    }
    sample(app, "host_metrics", &user.id, "host", json!({})).await
}

async fn app_metrics(app: &App, user: &Identity) -> Result<(Vec<Value>, bool), Error> {
    let rows = sqlx::query(
        "SELECT id,owner FROM resources r WHERE kind='apps' AND (owner=? OR ?='admin')
         AND NOT EXISTS (SELECT 1 FROM account_deletions a WHERE a.user_id=r.owner AND a.state!='completed')
         ORDER BY created DESC,id LIMIT 129"
    ).bind(&user.id).bind(&user.role).fetch_all(&app.db).await?;
    let authorized: Vec<Value> = rows
        .iter()
        .take(128)
        .map(|r| json!({"id":r.get::<String,_>("id"),"owner":r.get::<String,_>("owner")}))
        .collect();
    let mut partial = rows.len() > 128;
    let mut output = Vec::new();
    for chunk in authorized.chunks(64) {
        let mut ids: HashSet<String> = chunk
            .iter()
            .map(|item| text(item, "id").to_owned())
            .collect();
        let result = sample(app, "app_metrics", &user.id, "apps", json!({"apps":chunk})).await;
        if let Some(rows) = result.as_ref().and_then(|r| r["applications"].as_array()) {
            for item in rows {
                if ids.remove(text(item, "id")) {
                    output.push(item.clone());
                }
            }
        }
        partial |= !ids.is_empty();
    }
    Ok((output, partial))
}

fn notice(kind: &str, id: String, message: String) -> Value {
    json!({"id":id,"kind":kind,"message":message})
}

fn readings(alerts: &mut Vec<Value>, kind: &str, item: &Value) {
    let name = text(item, "name");
    for entry in item["alerts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .take(4)
    {
        let key = format!("{kind}:{}:{}", text(item, "id"), &digest(entry)[..12]);
        let message = if name.is_empty() {
            entry.to_owned()
        } else {
            format!("{name} · {entry}")
        };
        alerts.push(notice(kind, key, message));
    }
}

async fn alerts(
    app: &App,
    user: &Identity,
    jobs: &[Value],
    frame: &Value,
) -> Result<Vec<Value>, Error> {
    let mut notices = Vec::new();
    let status = &frame["updates"]["status"];
    if matches!(text(status, "state"), "failed" | "available" | "deferred") {
        let state = text(status, "state");
        notices.push(notice(
            "updates",
            format!("update:{state}:{}", text(status, "available")),
            format!("Panel update {state}"),
        ));
    }
    let down = sqlx::query(
        "SELECT r.id,r.name FROM monitor_settings m JOIN resources r ON r.id=m.domain_id
         AND r.owner=m.owner AND r.kind='domains' WHERE (m.owner=? OR ?='admin') AND m.enabled=1
         AND m.state='down' ORDER BY m.domain_id LIMIT 8",
    )
    .bind(&user.id)
    .bind(&user.role)
    .fetch_all(&app.db)
    .await?;
    for domain in down {
        notices.push(notice(
            "monitoring",
            format!("monitor:{}", domain.get::<String, _>("id")),
            format!("{} is down", domain.get::<String, _>("name")),
        ));
    }
    for job in jobs.iter().filter(|j| j["status"] != "queued").take(8) {
        let status = text(job, "status");
        let stage = text(job, "stage");
        let label = if stage.is_empty() { status } else { stage };
        notices.push(notice(
            "jobs",
            format!("job:{}:{status}", text(job, "id")),
            format!("{} {label}", text(job, "kind").replace('_', " ")),
        ));
    }
    readings(&mut notices, "host", &frame["metrics"]["host"]);
    for item in frame["metrics"]["applications"]
        .as_array()
        .into_iter()
        .flatten()
    {
        if notices.len() >= 32 {
            break;
        }
        readings(&mut notices, "apps", item);
    }
    notices.truncate(32);
    Ok(notices)
}

pub(super) async fn read(app: &App, user: &Identity, sub: &Subscription) -> Result<Value, Error> {
    let _read = app.live.reads.try_acquire().map_err(|_| busy())?;
    sub.validate(user)?;
    let owner = if let Some(rid) = &sub.app_id {
        let resource = owned(app, user, rid).await.map_err(|_| forbidden())?;
        if resource.kind != "apps" {
            return Err(forbidden());
        }
        Some(resource.owner)
    } else {
        None
    };
    let log_owner = owner.as_deref();
    let (metrics, list, updates, logs) = tokio::join!(
        async move {
            if !sub.has(Topic::Metrics) {
                return None;
            }
            Some(tokio::join!(
                app_metrics(app, user),
                host_metrics(app, user)
            ))
        },
        async move {
            if sub.has(Topic::Jobs) || sub.has(Topic::Alerts) {
                jobs(app, user).await
            } else {
                Ok(Vec::new())
            }
        },
        async move {
            if !sub.has(Topic::Updates) {
                return None;
            }
            sample(app, "update_status", &user.id, &user.id, json!({})).await
        },
        async move {
            if let (Some(owner), Some(rid)) = (log_owner, sub.app_id.as_ref()) {
                return sample(app, "logs_app", owner, rid, json!({})).await;
            }
            None
        }
    );
    let mut frame =
        json!({"type":"snapshot","user_id":user.id,"sampled_at":chrono::Utc::now().timestamp()});
    let jobs = list?;
    if sub.has(Topic::Jobs) {
        frame["jobs"] = json!(jobs);
    }
    if let Some((apps, host)) = metrics {
        let (applications, partial) = apps?;
        frame["metrics"] = json!({"applications":applications});
        if let Some(host) = host {
            frame["metrics"]["host"] = host;
        } else if user.role == "admin" {
            frame["errors"]["metrics"] = json!("Host metrics unavailable. Check the broker.");
        }
        if partial {
            frame["errors"]["metrics"] = json!("Partial application metrics. Check the broker and cgroup support. Up to 128 recent applications are sampled.");
        }
    }
    if sub.has(Topic::Updates) {
        if let Some(status) = updates {
            frame["updates"] = status;
        } else {
            frame["errors"]["updates"] = json!("Update status unavailable. Check the broker.");
        }
    }
    if let (Some(owner), Some(rid)) = (owner, &sub.app_id) {
        if owned(app, user, rid).await.map_err(|_| forbidden())?.owner != owner {
            return Err(forbidden());
        }
        if let Some(logs) = logs {
            frame["logs"] = logs;
        } else {
            frame["errors"]["logs"] = json!("Logs unavailable. Check the application and broker.");
        }
    }
    if sub.has(Topic::Alerts) {
        frame["alerts"] = json!(alerts(app, user, &jobs, &frame).await?);
    }
    if frame.to_string().len() > MAX_FRAME {
        return Err(bad("Too much live data. Subscribe to fewer topics."));
    }
    Ok(frame)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn log_tail_is_utf8_and_bounded() {
        assert_eq!(tail("short"), "short");
        let output = "🎛".repeat(LOG_BYTES / 4) + "x";
        assert!(tail(&output).len() <= LOG_BYTES);
        assert!(tail(&output).ends_with("🎛x"));
    }
}
