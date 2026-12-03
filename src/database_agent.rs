use super::*;
pub async fn query(reg: &Registry, op: &Operation) -> Result<Value> {
    let item = owned(reg, op, "databases")?;
    let sql = s(&op.data, "sql");
    ensure!(
        op.action == "database_studio" || (!sql.trim().is_empty() && sql.len() <= 262144),
        "Invalid SQL size"
    );
    let mut value = if op.action == "database_studio" {
        op.data.clone()
    } else {
        json!({"action":"sql","sql":sql})
    };
    value["database"] = json!(db_name(&op.id));
    value["engine"] = item.data["engine"].clone();
    value["password"] = item.data["password"].clone();
    let result = exec_output(
        "python3",
        args(&["/usr/local/lib/cgpanel/database-query.py"]),
        Some(value.to_string()),
        35,
    )
    .await
    .map_err(|_| {
        anyhow!("Database operation could not complete. Check database availability and retry.")
    })?;
    parse_output(result)
}

fn parse_output(result: ExecOutput) -> Result<Value> {
    // stderr may contain credentials, SQL or row values; never return it to HTTP clients.
    ensure!(result.status.success(), "Database operation failed (exit {}). Check database availability, permissions and statement validity, then retry.", result.status.code().unwrap_or(-1));
    serde_json::from_str(&result.stdout)
        .map_err(|_| anyhow!("Database executor returned invalid JSON. Check the installed CGPanel version and retry."))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn database_transport_separates_diagnostics_and_status() {
        let output = exec_output(
            "sh",
            args(&[
                "-c",
                "printf '{\"ok\":true}\\n'; printf 'warning: secret SQL\\n' >&2",
            ]),
            None,
            2,
        )
        .await
        .unwrap();
        assert_eq!(parse_output(output).unwrap(), json!({"ok":true}));
        let output = exec_output(
            "sh",
            args(&[
                "-c",
                "printf '{\"ok\":true}'; printf 'password private row' >&2; exit 7",
            ]),
            None,
            2,
        )
        .await
        .unwrap();
        let error = parse_output(output).unwrap_err().to_string();
        assert!(error.contains("exit 7"));
        assert!(!error.contains("private"));
        let output = exec_output("sh", args(&["-c", "printf 'broken secret SQL'"]), None, 2)
            .await
            .unwrap();
        let error = parse_output(output).unwrap_err().to_string();
        assert!(error.contains("invalid JSON"));
        assert!(!error.contains("secret"));
    }

    #[tokio::test]
    async fn database_transport_timeout_includes_stdin_write() {
        let error = exec_output(
            "sh",
            args(&["-c", "sleep 10"]),
            Some("x".repeat(1_000_000)),
            1,
        )
        .await
        .err()
        .unwrap();
        assert!(error.to_string().contains("timed out"));
    }
}
