use super::*;
use axum::body::Body;
use tokio::io::AsyncWriteExt;
use tokio_util::io::ReaderStream;

pub fn routes() -> Router<App> {
    Router::new()
        .route("/v5/apps/{id}/console", post(console))
        .route("/v5/network-range", post(network_range))
        .route("/v5/apps/{id}/git", post(git))
        .route(
            "/v5/apps/{id}/services",
            get(services).post(configure_services),
        )
        .route("/v5/users/{id}/budget", get(budget).post(set_budget))
        .route("/v5/apps/{id}/limits", post(set_limits))
        .route("/v5/apps/{id}/performance", post(performance))
        .route("/v5/apps/{id}/backup-import", post(import_backup))
}
async fn import_backup(
    State(app): State<App>,
    Extension(user): Extension<Identity>,
    Path(rid): Path<String>,
    Json(value): Json<Value>,
) -> Api<Value> {
    let r = owned(&app, &user, &rid).await?;
    if r.kind != "apps" {
        return Err(bad("Choose an application"));
    }
    Ok(Json(
        host(&app, &user, "backup_import", &r.owner, &rid, value).await?,
    ))
}
async fn budget(
    State(app): State<App>,
    Extension(user): Extension<Identity>,
    Path(uid): Path<String>,
) -> Api<Value> {
    if user.role != "admin" && user.id != uid {
        return Err(forbidden());
    }
    Ok(Json(
        host(&app, &user, "budget_status", &uid, &uid, json!({})).await?,
    ))
}

#[derive(PartialEq, Eq)]
pub(super) enum LimitRequest {
    Create,
    Account,
    Application,
}

/// Only a verified administrator can set isolation policy. Tenants retain their
/// existing ability to allocate CPU, RAM and disk within an unlocked budget.
pub(super) fn validate_limits(
    value: &Value,
    user: &Identity,
    scope: LimitRequest,
) -> Result<(), Error> {
    let fields = value
        .as_object()
        .ok_or_else(|| bad("Expected a resource settings object"))?;
    if fields.contains_key("administrator") {
        return Err(forbidden());
    }
    if scope != LimitRequest::Create
        && (fields.is_empty()
            || fields
                .keys()
                .any(|key| !cgpanel::LIMIT_FIELDS.contains(&key.as_str())))
    {
        return Err(bad("Include only allocation fields"));
    }
    if fields.contains_key("limits_locked") {
        if user.role != "admin" {
            return Err(forbidden());
        }
        if scope == LimitRequest::Account || !value["limits_locked"].is_boolean() {
            return Err(bad("limits_locked must be a boolean on an application"));
        }
    }
    for (key, min, max, admin_only) in [
        ("memory_mb", 64, 1_073_741_824, false),
        ("cpu_millis", 50, 1_073_741_824, false),
        ("disk_mb", 128, 1_073_741_824, false),
        ("pids_max", 16, 32_768, true),
        ("swap_mb", 0, 1_073_741_824, true),
        ("memory_high_pct", 50, 99, true),
    ] {
        if !fields.contains_key(key) {
            if scope == LimitRequest::Account && !admin_only {
                return Err(bad(format!("Missing {key}")));
            }
            continue;
        }
        if admin_only && user.role != "admin" {
            return Err(forbidden());
        }
        if !value[key]
            .as_u64()
            .is_some_and(|n| (min..=max).contains(&n))
        {
            return Err(bad(format!(
                "{key} must be a whole number between {min} and {max}"
            )));
        }
    }
    Ok(())
}

pub(super) fn mirror_limits(data: &mut Value, limits: &Value) {
    for key in cgpanel::LIMIT_FIELDS {
        if let Some(value) = limits.get(key) {
            data[key] = value.clone();
        }
    }
}

async fn set_budget(
    State(app): State<App>,
    Extension(user): Extension<Identity>,
    Path(uid): Path<String>,
    Json(mut value): Json<Value>,
) -> Api<Value> {
    admin_api::require_admin(&user)?;
    validate_limits(&value, &user, LimitRequest::Account)?;
    value["administrator"] = json!(true);
    let _guard = app.writes.lock().await;
    let exists: Option<i64> = sqlx::query_scalar("SELECT 1 FROM users WHERE id=?")
        .bind(&uid)
        .fetch_optional(&app.db)
        .await?;
    if exists.is_none() {
        return Err(bad("User not found"));
    }
    accounts::ensure_active(&app, &uid).await?;
    Ok(Json(
        host(&app, &user, "budget_configure", &uid, &uid, value).await?,
    ))
}
async fn set_limits(
    State(app): State<App>,
    Extension(user): Extension<Identity>,
    Path(rid): Path<String>,
    Json(mut value): Json<Value>,
) -> Api<Value> {
    let _guard = app.writes.lock().await;
    let mut r = owned(&app, &user, &rid).await?;
    if r.kind != "apps" {
        return Err(bad("Choose an application"));
    }
    validate_limits(&value, &user, LimitRequest::Application)?;
    if user.role == "admin" {
        value["administrator"] = json!(true);
    } else if r.data["limits_locked"] == true {
        return Err(forbidden());
    }
    let result = host(&app, &user, "allocation_configure", &r.owner, &rid, value).await?;
    let limits = result["applications"]
        .as_array()
        .and_then(|apps| apps.iter().find(|a| a["id"] == rid))
        .and_then(|app| app.get("limits"))
        .filter(|limits| limits.is_object())
        .ok_or_else(|| bad("Broker did not return allocations. Check the account budget."))?;
    mirror_limits(&mut r.data, limits);
    sqlx::query("UPDATE resources SET data=? WHERE id=?")
        .bind(r.data.to_string())
        .bind(&rid)
        .execute(&app.db)
        .await?;
    Ok(Json(result))
}
async fn services(
    State(app): State<App>,
    Extension(user): Extension<Identity>,
    Path(rid): Path<String>,
) -> Api<Value> {
    let r = owned(&app, &user, &rid).await?;
    if r.kind != "apps" {
        return Err(bad("Choose an application"));
    }
    Ok(Json(
        host(&app, &user, "services_status", &r.owner, &rid, json!({})).await?,
    ))
}
async fn configure_services(
    State(app): State<App>,
    Extension(user): Extension<Identity>,
    Path(rid): Path<String>,
    Json(value): Json<Value>,
) -> Api<Value> {
    let r = owned(&app, &user, &rid).await?;
    if r.kind != "apps" {
        return Err(bad("Choose an application"));
    }
    let _guard = app.writes.lock().await;
    Ok(Json(
        host(&app, &user, "services_configure", &r.owner, &rid, value).await?,
    ))
}
async fn git(
    State(app): State<App>,
    Extension(user): Extension<Identity>,
    Path(rid): Path<String>,
    Json(value): Json<Value>,
) -> Api<Value> {
    let r = owned(&app, &user, &rid).await?;
    if r.kind != "apps" {
        return Err(bad("Choose an application"));
    }
    Ok(Json(
        host(&app, &user, "workspace_git", &r.owner, &rid, value).await?,
    ))
}

async fn network_range(Json(value): Json<Value>) -> Api<Value> {
    let values = text(&value, "value");
    if values.len() > 4096 {
        return Err(bad("Too many addresses"));
    }
    let ranges = values
        .split([',', '\n'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|ip| match cgpanel::network::range(ip) {
            Ok((first, last)) => json!({"input":ip,"first":first,"last":last}),
            Err(_) => json!({"input":ip,"error":"Invalid IP address or prefix"}),
        })
        .collect::<Vec<_>>();
    Ok(Json(json!(ranges)))
}

pub(super) async fn console(
    State(app): State<App>,
    Extension(user): Extension<Identity>,
    Path(rid): Path<String>,
    Json(value): Json<Value>,
) -> Result<Response, Error> {
    let r = owned(&app, &user, &rid).await?;
    if r.kind != "apps" {
        return Err(bad("Choose an application"));
    }
    let command = text(&value, "command");
    if command.is_empty() || command.len() > 4000 || command.contains('\0') {
        return Err(bad("Invalid command"));
    }
    #[cfg(unix)]
    {
        let mut stream = tokio::net::UnixStream::connect(&app.agent)
            .await
            .map_err(|e| bad(e.to_string()))?;
        let op = Operation {
            action: "console_stream".into(),
            tenant: r.owner,
            id: rid.clone(),
            data: value,
        };
        stream
            .write_all(format!("{}\n", serde_json::to_string(&op).unwrap()).as_bytes())
            .await
            .map_err(|e| bad(e.to_string()))?;
        audit(&app, &user.id, "console:start", &rid).await;
        Ok((
            [
                (header::CONTENT_TYPE, "application/x-ndjson"),
                (header::CACHE_CONTROL, "no-store"),
                (header::HeaderName::from_static("x-accel-buffering"), "no"),
            ],
            Body::from_stream(ReaderStream::new(stream)),
        )
            .into_response())
    }
    #[cfg(not(unix))]
    {
        Err(bad("Console requires Linux"))
    }
}

async fn performance(
    State(app): State<App>,
    Extension(user): Extension<Identity>,
    Path(rid): Path<String>,
    Json(v): Json<Value>,
) -> Api<Value> {
    let _guard = app.writes.lock().await;
    let mut r = owned(&app, &user, &rid).await?;
    if r.kind != "apps" {
        return Err(bad("Choose an application"));
    }
    let result = host(&app, &user, "performance_configure", &r.owner, &rid, v).await?;
    r.data["performance"] = result["performance"].clone();
    sqlx::query("UPDATE resources SET data=? WHERE id=?")
        .bind(r.data.to_string())
        .bind(rid)
        .execute(&app.db)
        .await?;
    Ok(Json(result))
}
