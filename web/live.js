// One session-scoped transport. Only alerts stay subscribed between routes.
const states = {
  connecting: ["Connecting", "Connecting to the live feed"],
  live: ["Live", "Connected to the live feed"],
  fallback: [
    "Periodic",
    "Live feed unavailable. Refreshing over HTTP while reconnecting.",
  ],
  offline: [
    "Offline",
    "Disconnected. Data may be stale. Reconnecting automatically.",
  ],
};

function controls(signal) {
  const root = document.querySelector("#live-controls");
  if (!root) return {};
  root.innerHTML = `<span class="feed-state" role="status"></span>
    <button type="button" class="feed-bell" aria-label="Notifications" aria-expanded="false" aria-controls="feed-alerts">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M18 9a6 6 0 0 0-12 0c0 5-2 5-2 8h16c0-3-2-3-2-8M10 20a2.5 2.5 0 0 0 4 0"/>
      </svg>
    </button>
    <section id="feed-alerts" hidden aria-label="Notifications">
      <strong>Notifications</strong><p></p><div>Checking for alerts…</div>
    </section>`;
  const indicator = root.querySelector(".feed-state");
  const bell = root.querySelector("button");
  const popover = root.querySelector("section");
  const list = root.querySelector("div");
  let previous;
  function toggle(open) {
    popover.hidden = !open;
    bell.setAttribute("aria-expanded", String(open));
    if (open) {
      bell.classList.remove("has-news");
      bell.setAttribute("aria-label", "Notifications");
    }
  }
  bell.onclick = () => toggle(popover.hidden);
  root.onkeydown = (e) => {
    if (e.key === "Escape" && !popover.hidden) {
      toggle(false);
      bell.focus();
    }
  };
  document.addEventListener(
    "click",
    (event) => {
      if (
        !root.contains(event.target) ||
        event.target.closest("#feed-alerts a")
      )
        toggle(false);
    },
    { signal },
  );
  document.addEventListener(
    "focusin",
    (event) => {
      if (!root.contains(event.target)) toggle(false);
    },
    { signal },
  );
  signal.addEventListener("abort", () => {
    root.onkeydown = null;
    root.replaceChildren();
  });
  return {
    state(name) {
      const [text, title] = states[name];
      indicator.dataset.state = name;
      indicator.textContent = text;
      indicator.title = title;
      indicator.setAttribute("aria-label", title);
      root.querySelector("p").textContent = title;
    },
    alerts(entries) {
      const alerts = entries.slice(0, 32);
      const fingerprint = JSON.stringify(alerts);
      if (previous === fingerprint) return;
      previous = fingerprint;
      const focused =
        list.contains(document.activeElement) &&
        document.activeElement.dataset.alert;
      list.replaceChildren();
      if (!alerts.length) list.textContent = "No recent alerts.";
      for (const alert of alerts) {
        const link = document.createElement("a");
        link.href =
          "#" +
          (["jobs", "apps", "updates", "monitoring"].includes(alert.kind)
            ? alert.kind
            : "home");
        link.textContent = alert.message;
        link.dataset.alert = alert.id;
        list.append(link);
        if (focused && focused === alert.id)
          link.focus({ preventScroll: true });
      }
      const unread = alerts.length && popover.hidden;
      bell.classList.toggle("has-news", Boolean(unread));
      bell.setAttribute(
        "aria-label",
        unread ? "New notifications" : "Notifications",
      );
    },
    error(message) {
      previous = null;
      list.textContent = message;
    },
  };
}

// Do not store snapshots, credentials or command history across sign-ins.
class Feed {
  listeners = new Set();
  lifetime = new AbortController();
  failures = 0;
  pollFailures = 0;
  constructor(userId, expired) {
    this.userId = userId;
    this.expired = expired;
    const { signal } = this.lifetime;
    this.ui = controls(signal);
    this.state("connecting");
    const pause = () => {
      this.close();
      this.state("offline");
    };
    const resume = () => {
      if (!document.hidden && !this.socket && !this.retry) this.connect();
    };
    window.addEventListener("pagehide", pause, { signal });
    window.addEventListener("pageshow", resume, { signal });
    window.addEventListener("offline", pause, { signal });
    window.addEventListener("online", resume, { signal });
    document.addEventListener(
      "visibilitychange",
      () => {
        clearTimeout(this.idle);
        if (!document.hidden) resume();
        else
          this.idle = setTimeout(() => {
            if (!this.command) pause();
          }, 45000);
      },
      { signal },
    );
    this.connect();
  }
  state(name) {
    if (this.status === name) return;
    this.status = name;
    this.ui.state?.(name);
    if (name === "offline") {
      for (const listener of this.listeners)
        listener.onError?.(states.offline[1]);
    }
  }
  subscribe(topic, callback, { appId, onError } = {}) {
    const item = { topic, callback, appId, onError };
    this.listeners.add(item);
    if (this.status === "offline") onError?.(states.offline[1]);
    this.change();
    return () => {
      if (this.listeners.delete(item)) this.change();
    };
  }
  subscription() {
    const topics = new Set(["alerts"]);
    let app_id = null;
    for (const listener of this.listeners) {
      topics.add(listener.topic);
      if (listener.topic === "logs") app_id = listener.appId;
    }
    return { type: "subscribe", topics: [...topics].sort(), app_id };
  }
  change() {
    clearTimeout(this.update);
    this.update = setTimeout(() => {
      if (this.socket?.readyState === 1) this.sendSubscription();
      if (
        this.status !== "live" &&
        this.polling &&
        this.pollKey !== JSON.stringify(this.subscription())
      ) {
        this.stopPoll();
        this.poll();
      }
    }, 150);
  }
  sendSubscription() {
    const subscription = JSON.stringify(this.subscription());
    if (subscription !== this.sent) {
      this.sent = subscription;
      this.send(subscription);
    }
  }
  send(text) {
    try {
      if (this.socket.bufferedAmount > 65536) throw Error();
      this.socket.send(text);
    } catch {
      this.disconnected();
    }
  }
  connect() {
    if (this.lifetime.signal.aborted || navigator.onLine === false)
      return this.state("offline");
    if (!window.WebSocket) return this.poll();
    let ws;
    try {
      ws = new WebSocket(
        (location.protocol === "https:" ? "wss://" : "ws://") +
          location.host +
          "/api/live",
      );
    } catch {
      return this.disconnected();
    }
    this.socket = ws;
    this.watch(10000);
    ws.onopen = () => {
      if (this.socket === ws) this.sendSubscription();
    };
    ws.onclose = ({ code }) => {
      if (this.socket !== ws) return;
      if (code === 4401) this.expired();
      else this.disconnected(code);
    };
    ws.onmessage = ({ data }) => {
      if (this.socket !== ws) return;
      this.watch(40000);
      let frame;
      try {
        frame = JSON.parse(data);
      } catch {
        return this.disconnected();
      }
      if (frame.type === "heartbeat") this.send('{"type":"pong"}');
      if (frame.type === "console" && this.command?.id === frame.id)
        this.command.receive(frame.event);
      if (frame.type === "snapshot") {
        this.stopPoll();
        this.failures = 0;
        this.snapshot(frame, "live");
      }
    };
  }
  watch(ms) {
    clearTimeout(this.deadline);
    this.deadline = setTimeout(() => this.disconnected(), ms);
  }
  snapshot(frame, state) {
    if (frame.user_id !== this.userId) return this.expired();
    this.state(state);
    if (frame.errors?.alerts) this.ui.error?.(frame.errors.alerts);
    else if (frame.alerts) this.ui.alerts?.(frame.alerts);
    for (const { topic, appId, callback, onError } of this.listeners) {
      // A failed host read may still include authorized application metrics.
      if (
        frame[topic] != null &&
        (topic !== "logs" || appId === frame.logs.app_id)
      )
        callback(frame[topic], frame.sampled_at);
      if (frame.errors?.[topic]) onError?.(frame.errors[topic], frame[topic]);
    }
  }
  disconnected(code) {
    this.closeSocket();
    if (!this.polling) {
      this.state("offline");
      this.poll();
    }
    const delay = Math.min(60000, 1000 * 2 ** Math.min(this.failures++, 6));
    this.retry = setTimeout(
      () => {
        this.retry = null;
        this.connect();
      },
      Math.max(
        [4403, 4429].includes(code) ? 30000 : 0,
        delay * (0.75 + Math.random() / 4),
      ),
    );
  }
  async poll() {
    if (this.polling || this.lifetime.signal.aborted) return;
    const request = (this.polling = new AbortController());
    const subscription = this.subscription();
    this.pollKey = JSON.stringify(subscription);
    const { topics, app_id } = subscription;
    const params = new URLSearchParams({ topics: topics.join(",") });
    if (app_id) params.set("app_id", app_id);
    const timer = setTimeout(() => request.abort(), 15000);
    try {
      const response = await fetch("/api/live/snapshot?" + params, {
        signal: request.signal,
        credentials: "same-origin",
        cache: "no-store",
      });
      if (this.polling !== request) return;
      if (response.status === 401) return this.expired();
      if (!response.ok) throw Error();
      const frame = await response.json();
      if (this.polling !== request) return;
      this.pollFailures = 0;
      this.snapshot(frame, "fallback");
    } catch {
      if (this.polling !== request) return;
      this.pollFailures++;
      this.state("offline");
    } finally {
      clearTimeout(timer);
      if (this.polling === request) {
        const delay =
          topics.length === 1
            ? 30000
            : topics.includes("updates")
              ? 4000
              : 8000;
        this.nextPoll = setTimeout(
          () => {
            this.polling = null;
            this.poll();
          },
          Math.min(60000, delay * 2 ** Math.min(this.pollFailures, 4)),
        );
      }
    }
  }
  stopPoll() {
    clearTimeout(this.nextPoll);
    this.polling?.abort();
    this.polling = null;
  }
  // A command may have run even if its final frame never arrived. Never replay.
  execute(app_id, csrf, command, receive) {
    if (this.status !== "live" || this.socket?.readyState !== 1) return null;
    if (this.command)
      return Promise.reject(Error("A command is already running."));
    const id = Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.disconnected(), 45000);
      const finish = (error) => {
        this.command = null;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      this.command = {
        id,
        finish,
        receive(event) {
          try {
            receive(event);
            if (["exit", "error"].includes(event.type)) finish();
          } catch (error) {
            finish(error);
          }
        },
      };
      this.send(JSON.stringify({ type: "console", id, app_id, csrf, command }));
    });
  }
  closeSocket() {
    clearTimeout(this.deadline);
    const ws = this.socket;
    this.socket = this.sent = null;
    ws?.close();
    this.command?.finish(
      Error(
        "Stream interrupted. Check the result before running this command again.",
      ),
    );
  }
  close() {
    this.closeSocket();
    this.stopPoll();
    clearTimeout(this.retry);
    this.retry = null;
    clearTimeout(this.update);
    clearTimeout(this.idle);
  }
  reset() {
    this.listeners.clear();
    // The server suppresses unchanged frames. A fresh view needs its first
    // snapshot even when it subscribes to exactly the same topics.
    this.pollKey = this.sent = null;
    if (this.command) this.disconnected();
    this.change();
  }
  stop() {
    this.lifetime.abort();
    this.listeners.clear();
    this.close();
  }
}

let session;
export const live = {
  start(userId, expired) {
    this.stop();
    session = new Feed(userId, expired);
  },
  stop() {
    session?.stop();
    session = null;
  },
  reset() {
    session?.reset();
  },
  subscribe(...args) {
    return session?.subscribe(...args) || (() => {});
  },
  execute(...args) {
    return session?.execute(...args);
  },
};

// Only use the existing POST transport when no WebSocket command has been sent.
export async function runConsole(appId, csrf, command, signal, print) {
  const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  let done = false;
  function receive(event) {
    if (signal.aborted || done) return;
    if (event.type === "stdout" || event.type === "stderr") {
      const bytes = Uint8Array.from(atob(event.data), (c) => c.charCodeAt(0));
      print(decoders[event.type].decode(bytes, { stream: true }));
    } else if (event.type === "exit" || event.type === "error") {
      done = true;
      print(decoders.stdout.decode() + decoders.stderr.decode());
      print(
        "\n" +
          (event.type === "exit"
            ? "[exit " + event.code + "]"
            : event.message) +
          "\n",
      );
    }
  }
  signal.throwIfAborted();
  const stream = live.execute(appId, csrf, command, receive);
  if (stream) return stream;
  const response = await fetch(
    "/api/v5/apps/" + encodeURIComponent(appId) + "/console",
    {
      method: "POST",
      credentials: "same-origin",
      signal,
      headers: { "Content-Type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify({ command }),
    },
  );
  if (!response.ok)
    throw Error((await response.json()).error || "Command failed");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    while (!done) {
      const chunk = await reader.read();
      if (chunk.done)
        throw Error(
          "Stream interrupted. Check the result before running this command again.",
        );
      buffer += chunk.value;
      let at;
      while ((at = buffer.indexOf("\n")) >= 0) {
        receive(JSON.parse(buffer.slice(0, at)));
        buffer = buffer.slice(at + 1);
      }
      if (buffer.length > 65536) throw Error("Invalid command output.");
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
