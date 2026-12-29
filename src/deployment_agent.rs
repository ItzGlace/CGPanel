//! Registry mutations are serialized by the broker. Expose the current phase
//! independently so a long image build cannot block its own progress reader.
use super::*;

struct Phase {
    owner: String,
    app: String,
    stage: &'static str,
}

static CURRENT: std::sync::Mutex<Option<Phase>> = std::sync::Mutex::new(None);

pub(super) struct Guard;

impl Drop for Guard {
    fn drop(&mut self) {
        *CURRENT.lock().unwrap() = None;
    }
}

// Must be held inside the registry write lock, including across nested
// create_app calls during runtime activation. Never store request data.
pub(super) fn track(op: &Operation) -> Option<Guard> {
    if !matches!(
        op.action.as_str(),
        "create_app" | "runtime_configure" | "ide_configure" | "egress_configure"
    ) || op.tenant.len() != 32
        || !identifier(&op.tenant)
        || op.id.len() != 32
        || !identifier(&op.id)
    {
        return None;
    }
    *CURRENT.lock().unwrap() = Some(Phase {
        owner: op.tenant.clone(),
        app: op.id.clone(),
        stage: "Validating configuration",
    });
    Some(Guard)
}

pub(super) fn set(op: &Operation, stage: &'static str) {
    if let Some(current) = CURRENT.lock().unwrap().as_mut() {
        if current.owner == op.tenant && current.app == op.id {
            current.stage = stage;
        }
    }
}

pub(super) fn preparing(op: &Operation, runtime: &str) {
    set(
        op,
        if runtime == "php" {
            "Building and loading the PHP runtime image"
        } else {
            "Pulling the runtime image"
        },
    );
}

pub(super) fn status(op: &Operation) -> Result<Value> {
    ensure!(
        identifier(&op.tenant)
            && op.tenant.len() == 32
            && op.id == "deployments"
            && op.data.as_object().is_some_and(|o| o.len() == 1)
            && op.data["administrator"].is_boolean(),
        "Invalid deployment query"
    );
    let current = CURRENT.lock().unwrap();
    let records = current
        .iter()
        .filter(|phase| phase.owner == op.tenant || op.data["administrator"] == true)
        .map(|phase| json!({"id":phase.app,"owner":phase.owner,"stage":phase.stage}))
        .collect::<Vec<_>>();
    Ok(json!({"deployments":records}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn phases_are_scoped_metadata_and_clear_on_drop() {
        let job = Operation {
            action: "create_app".into(),
            tenant: "a".repeat(32),
            id: "b".repeat(32),
            data: json!({"env":{"TOKEN":"secret"}}),
        };
        let mut query = Operation {
            action: "deployment_status".into(),
            tenant: job.tenant.clone(),
            id: "deployments".into(),
            data: json!({"administrator":false}),
        };
        let guard = track(&job).unwrap();
        preparing(&job, "php");
        let visible = status(&query).unwrap();
        assert!(!visible.to_string().contains("secret"));
        assert!(visible["deployments"][0]["stage"]
            .as_str()
            .unwrap()
            .contains("PHP"));
        query.tenant = "c".repeat(32);
        assert_eq!(status(&query).unwrap()["deployments"], json!([]));
        query.data["administrator"] = json!("true");
        assert!(status(&query).is_err());
        query.data["administrator"] = json!(true);
        assert_eq!(status(&query).unwrap(), visible);
        drop(guard);
        assert_eq!(status(&query).unwrap()["deployments"], json!([]));
    }
}
