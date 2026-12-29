//! Browser-session live feed. No long-lived grants or credentials in URLs.
use super::*;
use axum::extract::{
    ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
    Query,
};
use tokio::{
    sync::{OwnedSemaphorePermit, Semaphore},
    task::JoinSet,
    time::{interval, timeout, MissedTickBehavior},
};

mod console;
mod snapshot;

pub fn routes() -> Router<App> {
    Router::new()
        .route("/live", get(upgrade))
        .route("/live/snapshot", get(fallback))
}

const TICK: Duration = Duration::from_secs(3);
const WINDOW: Duration = Duration::from_secs(10);
const MAX_FRAME: usize = 512 * 1024;

#[derive(Clone)]
pub(super) struct Session {
    pub token_hash: String,
    pub peer: Option<IpAddr>,
}

impl Session {
    async fn valid(&self, app: &App, user: &Identity) -> bool {
        let allowed: Result<Option<String>, _> = sqlx::query_scalar(
            "SELECT u.allowed_ips FROM sessions s JOIN users u ON u.id=s.user_id
             WHERE s.token_hash=? AND s.user_id=? AND s.csrf=? AND s.expires>unixepoch()
             AND u.role=? AND u.enabled=1",
        )
        .bind(&self.token_hash)
        .bind(&user.id)
        .bind(&user.csrf)
        .bind(&user.role)
        .fetch_optional(&app.db)
        .await;
        matches!(allowed, Ok(Some(ips)) if ip_allowed(&ips, self.peer))
    }
}

struct Rate {
    start: Instant,
    requests: u8,
}

impl Rate {
    fn new() -> Self {
        Self {
            start: Instant::now(),
            requests: 0,
        }
    }
    fn allow(&mut self) -> bool {
        if self.start.elapsed() >= WINDOW {
            *self = Self::new();
        }
        if self.requests >= 12 {
            return false;
        }
        self.requests += 1;
        true
    }
}

struct Account {
    sockets: Arc<Semaphore>,
    requests: Rate,
}

pub(super) struct Hub {
    accounts: Mutex<HashMap<String, Account>>,
    sockets: Arc<Semaphore>,
    reads: Semaphore,
    samples: snapshot::Samples,
}
impl Default for Hub {
    fn default() -> Self {
        Self {
            accounts: Mutex::default(),
            sockets: Arc::new(Semaphore::new(128)),
            reads: Semaphore::new(24),
            samples: snapshot::Samples::default(),
        }
    }
}

fn busy() -> Error {
    Error(
        StatusCode::TOO_MANY_REQUESTS,
        "Live feed busy. Retry shortly.".into(),
    )
}

impl Hub {
    async fn admit(&self, user: &Identity) -> Result<Arc<Semaphore>, Error> {
        if user.api_token.is_some() {
            return Err(forbidden());
        }
        let mut accounts = self.accounts.lock().await;
        accounts.retain(|_, a| {
            a.requests.start.elapsed() < WINDOW || Arc::strong_count(&a.sockets) > 1
        });
        if accounts.len() >= 4096 && !accounts.contains_key(&user.id) {
            return Err(busy());
        }
        let account = accounts.entry(user.id.clone()).or_insert_with(|| Account {
            sockets: Arc::new(Semaphore::new(4)),
            requests: Rate::new(),
        });
        if !account.requests.allow() {
            return Err(busy());
        }
        Ok(account.sockets.clone())
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Topic {
    Metrics,
    Jobs,
    Updates,
    Logs,
    Alerts,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Subscription {
    topics: Vec<Topic>,
    app_id: Option<String>,
}

impl Subscription {
    fn has(&self, topic: Topic) -> bool {
        self.topics.contains(&topic)
    }
    fn validate(&self, user: &Identity) -> Result<(), Error> {
        if self.topics.is_empty()
            || self.topics.len() > 5
            || self
                .topics
                .iter()
                .enumerate()
                .any(|(i, t)| self.topics[..i].contains(t))
            || self.has(Topic::Logs) != self.app_id.is_some()
            || self.app_id.as_ref().is_some_and(|rid| !identifier(rid))
        {
            return Err(bad(
                "Choose unique live topics and one application for logs",
            ));
        }
        if self.has(Topic::Updates) && user.role != "admin" {
            return Err(forbidden());
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SnapshotQuery {
    topics: String,
    app_id: Option<String>,
}

impl SnapshotQuery {
    fn parse(self) -> Result<Subscription, Error> {
        if self.topics.len() > 64 {
            return Err(bad("Invalid live topics"));
        }
        let topics = self
            .topics
            .split(',')
            .map(|topic| {
                serde_json::from_value(json!(topic)).map_err(|_| bad("Unknown live topic"))
            })
            .collect::<Result<_, _>>()?;
        Ok(Subscription {
            topics,
            app_id: self.app_id,
        })
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
enum Client {
    Subscribe(Subscription),
    Console(console::Command),
    Pong,
}

fn same_origin(headers: &HeaderMap, secure: bool) -> bool {
    let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let scheme = if secure { "https" } else { "http" };
    !host.is_empty()
        && !host.contains('@')
        && host.parse::<axum::http::uri::Authority>().is_ok()
        && headers.get_all(header::ORIGIN).iter().count() == 1
        && headers.get_all(header::HOST).iter().count() == 1
        && origin.eq_ignore_ascii_case(&format!("{scheme}://{host}"))
}

async fn fallback(
    State(app): State<App>,
    Extension(user): Extension<Identity>,
    session: Option<Extension<Session>>,
    headers: HeaderMap,
    Query(query): Query<SnapshotQuery>,
) -> Api<Value> {
    if headers.contains_key(header::ORIGIN) && !same_origin(&headers, app.secure) {
        return Err(forbidden());
    }
    let session = session.ok_or_else(forbidden)?.0;
    app.live.admit(&user).await?;
    let sub = query.parse()?;
    let frame = snapshot::read(&app, &user, &sub).await?;
    if !session.valid(&app, &user).await {
        return Err(forbidden());
    }
    Ok(Json(frame))
}

async fn upgrade(
    State(app): State<App>,
    Extension(user): Extension<Identity>,
    session: Option<Extension<Session>>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Result<Response, Error> {
    let session = session.ok_or_else(forbidden)?.0;
    if !same_origin(&headers, app.secure) {
        return Err(forbidden());
    }
    let account = app
        .live
        .admit(&user)
        .await?
        .try_acquire_owned()
        .map_err(|_| busy())?;
    let slot = app
        .live
        .sockets
        .clone()
        .try_acquire_owned()
        .map_err(|_| busy())?;
    Ok(ws
        .max_message_size(16 * 1024)
        .max_frame_size(16 * 1024)
        .write_buffer_size(8192)
        .max_write_buffer_size(MAX_FRAME + 16 * 1024)
        .on_upgrade(move |socket| run(socket, app, user, session, [slot, account])))
}

async fn send(socket: &mut WebSocket, message: Message) -> Result<(), u16> {
    if matches!(&message, Message::Text(raw) if raw.len() > MAX_FRAME) {
        return Err(1009);
    }
    match timeout(Duration::from_secs(4), socket.send(message)).await {
        Ok(Ok(())) => Ok(()),
        _ => Err(1013),
    }
}

async fn run(
    mut socket: WebSocket,
    app: App,
    user: Identity,
    session: Session,
    _permits: [OwnedSemaphorePermit; 2],
) {
    if let Err(code) = stream(&mut socket, &app, &user, &session).await {
        let _ = send(
            &mut socket,
            Message::Close(Some(CloseFrame {
                code,
                reason: "".into(),
            })),
        )
        .await;
    }
}

async fn stream(
    socket: &mut WebSocket,
    app: &App,
    user: &Identity,
    session: &Session,
) -> Result<(), u16> {
    let mut rate = Rate::new();
    let mut sub: Option<Subscription> = None;
    let mut work: JoinSet<Result<Value, Error>> = JoinSet::new();
    let mut console = console::Stream::default();
    let mut tick = interval(TICK);
    tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut heartbeat = Instant::now();
    let mut alive = heartbeat;
    let mut last = String::new();
    loop {
        tokio::select! {
            incoming = socket.recv() => {
                let Some(Ok(message)) = incoming else {return Ok(())};
                if !rate.allow() {
                    return Err(4429);
                }
                let client = match message {
                    Message::Close(_) => return Ok(()),
                    Message::Ping(_) => continue, // handled by tungstenite
                    Message::Pong(_) => Client::Pong,
                    Message::Text(raw) => serde_json::from_str::<Client>(&raw).map_err(|_| 4403u16)?,
                    Message::Binary(_) => return Err(1003),
                };
                match client {
                    Client::Pong => alive = Instant::now(),
                    Client::Subscribe(next) => {
                        next.validate(user).map_err(|_| 4403u16)?;
                        // Drop the old read and all its unsent data before changing log ownership.
                        work = JoinSet::new();
                        sub = Some(next);
                        last.clear();
                        tick.reset_immediately();
                    }
                    Client::Console(cmd) => {
                        if !session.valid(app,user).await {return Err(4401)}
                        if let Some(error) = console.open(app,user,cmd).await {
                            send(socket,Message::Text(error.to_string().into())).await?;
                        }
                    }
                }
            }
            _ = tick.tick() => {
                if alive.elapsed() >= Duration::from_secs(45)
                    || (sub.is_none() && !console.active() && heartbeat.elapsed() >= Duration::from_secs(12)) {
                    return Err(1008);
                }
                if !session.valid(app,user).await {return Err(4401)}
                if heartbeat.elapsed() >= Duration::from_secs(15) {
                    send(socket, Message::Ping(Default::default())).await?;
                    send(socket, Message::Text(r#"{"type":"heartbeat"}"#.into())).await?;
                    heartbeat = Instant::now();
                }
                if work.is_empty() {
                    if let Some(topics) = sub.clone() {
                        let app = app.clone();
                        let user = user.clone();
                        work.spawn(async move {snapshot::read(&app, &user, &topics).await});
                    }
                }
            }
            Some(result) = work.join_next(), if !work.is_empty() => {
                let mut frame = match result {
                    Ok(Ok(frame)) => frame,
                    Ok(Err(Error(StatusCode::TOO_MANY_REQUESTS,_))) => return Err(4429),
                    Ok(Err(Error(StatusCode::FORBIDDEN,_))) => return Err(4403),
                    _ => return Err(1011),
                };
                if !session.valid(app,user).await {return Err(4401)}
                // Do not resend unchanged log tails, jobs or alerts. Preserve metric timestamps.
                let sampled = frame["sampled_at"].take();
                let fingerprint = digest(&frame.to_string());
                if fingerprint != last || frame.get("metrics").is_some() {
                    last = fingerprint;
                    frame["sampled_at"] = sampled;
                    send(socket, Message::Text(frame.to_string().into())).await?;
                }
            }
            event = console.next(), if console.active() => {
                send(socket, Message::Text(event.to_string().into())).await?;
            }
        }
    }
}
