//! Multiplex the v5 console on the existing connection. No command replay or shell on the host.
use super::*;
use futures_util::TryStreamExt;
use std::pin::Pin;
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader, Lines};
use tokio_util::io::StreamReader;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Command {
    id: String,
    app_id: String,
    csrf: String,
    command: String,
}

type Output = Lines<BufReader<Pin<Box<dyn AsyncRead + Send>>>>;

#[derive(Default)]
pub(super) struct Stream {
    lines: Option<Output>,
    request: String,
    deadline: Option<tokio::time::Instant>,
}

fn event(id: &str, inner: Value) -> Value {
    json!({"type":"console","id":id,"event":inner})
}
fn error(id: &str, message: &str) -> Value {
    event(id, json!({"type":"error","message":message}))
}

impl Stream {
    pub(super) fn active(&self) -> bool {
        self.lines.is_some()
    }

    pub(super) async fn open(&mut self, app: &App, user: &Identity, cmd: Command) -> Option<Value> {
        if !valid_id(&cmd.id)
            || !identifier(&cmd.app_id)
            || cmd.csrf != user.csrf
            || cmd.csrf.is_empty()
        {
            return Some(error(&cmd.id, "Access denied"));
        }
        if self.active() {
            return Some(error(&cmd.id, "A console command is already running"));
        }
        // Reuse ownership validation, command size checks, auditing and the broker's
        // isolated 25-second, 2 MiB console implementation. Only forward the command.
        let result = timeout(
            Duration::from_secs(4),
            v5::console(
                State(app.clone()),
                Extension(user.clone()),
                Path(cmd.app_id),
                Json(json!({"command":cmd.command})),
            ),
        )
        .await;
        let Ok(Ok(response)) = result else {
            return Some(error(
                &cmd.id,
                "Cannot start command. Check the application and broker.",
            ));
        };
        let stream = response
            .into_body()
            .into_data_stream()
            .map_err(std::io::Error::other);
        let reader: Pin<Box<dyn AsyncRead + Send>> = Box::pin(StreamReader::new(stream));
        self.lines = Some(BufReader::new(reader).lines());
        self.request = cmd.id;
        self.deadline = Some(tokio::time::Instant::now() + Duration::from_secs(40));
        None
    }

    pub(super) async fn next(&mut self) -> Value {
        // Lines::next_line is cancellation-safe when select! processes another frame.
        let next = tokio::time::timeout_at(
            self.deadline.expect("active console deadline"),
            self.lines.as_mut().expect("active console").next_line(),
        )
        .await;
        if let Ok(Ok(Some(raw))) = next {
            if let Ok(frame) = serde_json::from_str::<Value>(&raw) {
                match text(&frame, "type") {
                    "stdout" | "stderr" => return event(&self.request, frame),
                    "error" | "exit" => {
                        self.lines = None;
                        return event(&self.request, frame);
                    }
                    _ => {}
                }
            }
        }
        self.lines = None;
        error(
            &self.request,
            "Command stream interrupted. Check its effects before running again.",
        )
    }
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ids_are_bounded() {
        assert!(valid_id("cmd_01-AB"));
        for invalid in ["", "a/b", "b\nc", &"z".repeat(65)] {
            assert!(!valid_id(invalid));
        }
    }
}
