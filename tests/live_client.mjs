import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { live, runConsole } from "../web/live.js";

const sockets = [],
  requests = [];
const frame = { type: "snapshot", user_id: "tenant", sampled_at: 24 };
let expired;
class Socket {
  readyState = 0;
  sent = [];
  constructor(url) {
    this.url = url;
    sockets.push(this);
  }
  open() {
    this.readyState = 1;
    this.onopen();
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  receive(data) {
    this.onmessage({ data: JSON.stringify(data) });
  }
  close(code = 1006) {
    this.readyState = 3;
    this.onclose({ code });
  }
}

function start() {
  live.start("tenant", () => {
    live.stop();
    expired++;
  });
  return sockets.at(-1);
}

beforeEach((t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  sockets.length = requests.length = expired = 0;
  globalThis.window = Object.assign(new EventTarget(), { WebSocket: Socket });
  globalThis.document = Object.assign(new EventTarget(), {
    querySelector: () => null,
  });
  globalThis.location = { protocol: "https:", host: "panel.test:2083" };
  globalThis.WebSocket = Socket;
  globalThis.fetch = (url, options) =>
    new Promise((resolve) => requests.push({ url, options, resolve }));
});
afterEach(() => live.stop());
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("one connection, coalesced subscriptions and tenant-specific log changes", (t) => {
  const ws = start(),
    received = [];
  const append = (logs) => received.push(logs.output);
  const unsubscribe = live.subscribe("logs", append, { appId: "a" });
  live.subscribe("jobs", () => {});
  live.subscribe("jobs", () => {});
  ws.open();
  t.mock.timers.tick(200);
  assert.equal(ws.url, "wss://panel.test:2083/api/live");
  assert.deepEqual(ws.sent, [
    { type: "subscribe", topics: ["alerts", "jobs", "logs"], app_id: "a" },
  ]);
  ws.receive({ ...frame, logs: { app_id: "a", output: "first" } });
  unsubscribe();
  live.subscribe("logs", append, { appId: "b" });
  t.mock.timers.tick(200);
  assert.equal(ws.sent.at(-1).app_id, "b");
  ws.receive({ ...frame, logs: { app_id: "a", output: "stale" } });
  ws.receive({ ...frame, logs: { app_id: "b", output: "second" } });
  live.reset();
  t.mock.timers.tick(200);
  assert.deepEqual(ws.sent.at(-1), {
    type: "subscribe",
    topics: ["alerts"],
    app_id: null,
  });
  ws.receive({ ...frame, logs: { app_id: "b", output: "old route" } });
  assert.deepEqual(received, ["first", "second"]);
  assert.equal(requests.length, 0);
  assert.equal(sockets.length, 1);
});

test("deliver partial metrics with an error, reject changed accounts and stop on revocation", (t) => {
  const ws = start(),
    received = [];
  live.subscribe("metrics", (values, stamp) => received.push([values, stamp]), {
    onError: (message, values) => received.push([message, values]),
  });
  ws.open();
  const metrics = { applications: [] };
  ws.receive({ ...frame, metrics, errors: { metrics: "Host unavailable" } });
  ws.receive({ ...frame, metrics, user_id: "someone_else" });
  assert.deepEqual(received, [
    [metrics, 24],
    ["Host unavailable", metrics],
  ]);
  assert.equal(expired, 1);
  assert.equal(ws.readyState, 3);
  const next = start();
  next.open();
  next.close(4401);
  t.mock.timers.tick(90000);
  assert.equal(expired, 2);
  assert.equal(sockets.length, 2);
  assert.equal(requests.length, 0);
});

test("missed heartbeat switches to HTTP, reconnect backs off, late polls cannot overwrite live data", async (t) => {
  const ws = start(),
    received = [];
  live.subscribe("metrics", (data) => received.push(data));
  ws.open();
  ws.receive({ type: "heartbeat" });
  assert.deepEqual(ws.sent.at(-1), { type: "pong" });
  t.mock.timers.tick(40001);
  assert.equal(ws.readyState, 3);
  assert.equal(requests.length, 1);
  assert.ok(requests[0].url.includes("topics=alerts%2Cmetrics"));
  assert.equal(requests[0].options.credentials, "same-origin");
  t.mock.timers.tick(1000);
  assert.equal(sockets.length, 2);
  sockets[1].close();
  t.mock.timers.tick(1100);
  assert.equal(sockets.length, 2);
  t.mock.timers.tick(950);
  assert.equal(sockets.length, 3);
  assert.equal(requests.length, 1);
  const next = sockets[2];
  next.open();
  next.receive({ ...frame, metrics: "latest" });
  assert.ok(requests[0].options.signal.aborted);
  requests[0].resolve(Response.json({ ...frame, metrics: "stale" }));
  await settle();
  assert.deepEqual(received, ["latest"]);
  live.stop();
  t.mock.timers.tick(120000);
  assert.equal(sockets.length, 3);
  assert.equal(requests.length, 1);
});

test("HTTP fallback is single flight and detects expired sessions", async (t) => {
  window.WebSocket = null;
  const values = [];
  start();
  live.subscribe("updates", (data) => values.push(data));
  t.mock.timers.tick(200);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].options.signal.aborted, true);
  requests[1].resolve(Response.json({ ...frame, updates: "installing" }));
  await settle();
  t.mock.timers.tick(4000);
  assert.equal(requests.length, 3);
  t.mock.timers.tick(10000);
  assert.equal(requests.length, 3);
  requests[2].resolve(new Response(null, { status: 401 }));
  await settle();
  t.mock.timers.tick(120000);
  assert.equal(requests.length, 3);
  assert.deepEqual(values, ["installing"]);
  assert.equal(expired, 1);
});

test("command stream correlates frames, decodes split UTF-8 and never replays a disconnected command", async (t) => {
  const ws = start(),
    output = [];
  const run = () =>
    runConsole("app", "csrf", "echo", new AbortController().signal, (text) =>
      output.push(text),
    );
  ws.open();
  ws.receive(frame);
  const command = run();
  const { id, app_id, csrf } = ws.sent.at(-1);
  assert.equal(app_id, "app");
  assert.equal(csrf, "csrf");
  ws.receive({ type: "console", id: "old", event: { type: "exit", code: 1 } });
  ws.receive({ type: "console", id, event: { type: "stdout", data: "4g==" } });
  ws.receive({ type: "console", id, event: { type: "stdout", data: "nJM=" } });
  ws.receive({ type: "console", id, event: { type: "exit", code: 0 } });
  await command;
  assert.equal(output.join(""), "✓\n[exit 0]\n");
  const interrupted = run();
  ws.close();
  await assert.rejects(interrupted, /interrupted/);
  t.mock.timers.tick(1000);
  sockets[1].open();
  assert.deepEqual(
    sockets[1].sent.map((x) => x.type),
    ["subscribe"],
  );
  assert.ok(requests.every((request) => !request.options.method));
});

test("offline command uses one CSRF-protected POST and reports a truncated response", async () => {
  const output = [];
  const task = runConsole(
    "app",
    "csrf",
    "echo",
    new AbortController().signal,
    (text) => output.push(text),
  );
  assert.equal(requests[0].url, "/api/v5/apps/app/console");
  assert.equal(requests[0].options.headers["x-csrf-token"], "csrf");
  requests[0].resolve(new Response('{"type":"stdout","data":"b2s="}\n'));
  await assert.rejects(task, /interrupted/);
  assert.deepEqual(output, ["ok"]);
  assert.equal(requests.length, 1);
});
