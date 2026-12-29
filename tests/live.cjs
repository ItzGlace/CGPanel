// Run through tests/live.py. Exercise the actual socket and fallback protocols,
// independently of client reconnection logic. Never connect to an installed panel.
const assert = require("node:assert/strict");
const http = require("node:http");
const { randomBytes } = require("node:crypto");
const { chromium } = require("playwright");

const base = process.env.CGPANEL_BROWSER_URL;
const password = process.env.CGPANEL_BROWSER_PASSWORD;
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(base) && password, "Use tests/live.py");
const appA = "a".repeat(32), appB = "b".repeat(32);
const alphaId = "1".repeat(32), bravoId = "2".repeat(32);
const snapshotPath = "/api/live/snapshot?topics=";
const subscribe = (topics, app_id) => ({ type: "subscribe", topics, app_id });

async function session(browser, username) {
  const page = await browser.newPage({ baseURL: base });
  // Use CGPanel's own CSP and origin without loading the app's socket client.
  await page.goto("/healthz");
  if (!username) return { page };
  const login = await page.request.post("/api/login", { data: { username, password } });
  assert.equal(login.status(), 200);
  const { csrf } = await login.json();
  const cookie = (await page.context().cookies()).find(c => c.name === "cg_session");
  assert(cookie?.httpOnly);
  return { page, cookie: "cg_session=" + cookie.value, csrf };
}

async function post({ page, csrf }, path, data) {
  const response = await page.request.post(path, { headers: { "x-csrf-token": csrf }, data });
  assert.equal(response.status(), 200, path);
  return response.json();
}

async function fallback({ page }, topics, expected = 200, headers = {}) {
  const response = await page.request.get(snapshotPath + topics, { headers });
  assert.equal(response.status(), expected, topics);
  if (expected === 200) {
    assert.match(response.headers()["cache-control"], /no-store/);
    return response.json();
  }
}

// WebSocket clients can't override the Origin header. For negative handshakes
// send an explicit session cookie, independent of SameSite browser behavior.
async function denyUpgrade(headers, status) {
  const result = await new Promise((resolve, reject) => {
    const request = http.get(base + "/api/live", {
      headers: {
        Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": randomBytes(16).toString("base64"), ...headers,
      },
    });
    request.setTimeout(5000, () => request.destroy(new Error("Handshake timeout")));
    request.on("error", reject);
    request.on("response", response => { response.resume(); resolve(response.statusCode); });
    request.on("upgrade", (_, socket) => { socket.destroy(); resolve(101); });
  });
  assert.equal(result, status, "Unexpected upgrade status");
}

async function connect({ page }) {
  const name = randomBytes(8).toString("hex");
  await page.evaluate(name => {
    const ws = new WebSocket("ws://" + location.host + "/api/live");
    const state = window[name] = { ws, received: [] };
    ws.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      state.received.push(message);
      if (message.type === "heartbeat") ws.send('{"type":"pong"}');
    };
    ws.onclose = event => { state.code = event.code; };
  }, name);
  await page.waitForFunction(n => window[n].ws.readyState !== WebSocket.CONNECTING, name);
  assert.equal(await page.evaluate(n => window[n].ws.readyState, name), 1);
  return {
    send(message, count = 1) {
      return page.evaluate(({ name, message, count }) => {
        const data = typeof message === "string" ? message : JSON.stringify(message);
        for (let i = 0; i < count; i++) window[name].ws.send(data);
      }, { name, message, count });
    },
    async receive(type, id, timeout = 9000) {
      const handle = await page.waitForFunction(({ name, type, id }) => {
        const state = window[name];
        const index = state.received.findIndex(m => m.type === type && (!id || m.id === id));
        if (index >= 0) return state.received.splice(index, 1)[0];
        if (state.code) throw new Error("Closed before " + type + ": " + state.code);
      }, { name, type, id }, { timeout, polling: 50 });
      return handle.jsonValue();
    },
    async closed(code) {
      await page.waitForFunction(n => window[n].code, name, { timeout: 8000, polling: 50 });
      const state = await page.evaluate(n => {
        const { received, code } = window[n];
        delete window[n];
        return { received, code };
      }, name);
      if (code) assert.equal(state.code, code);
      return state.received;
    },
    async close() {
      await page.evaluate(n => window[n].ws.close(), name);
      await this.closed();
    },
  };
}

function tenantFrame(frame, owner, app, other) {
  assert.equal(frame.type, "snapshot");
  assert.equal(frame.user_id, owner);
  assert(Number.isInteger(frame.sampled_at));
  assert.equal(frame.metrics.host, undefined);
  assert.equal(frame.updates, undefined);
  assert.deepEqual(frame.metrics.applications.map(a => a.id), [app]);
  assert.deepEqual(frame.logs, { app_id: app, output: "only-" + app });
  assert(frame.jobs.length && frame.jobs.every(j => j.owner === owner && j.target === app));
  assert(frame.alerts.some(a => a.id === "job:job-" + app[0] + ":failed"));
  assert(!JSON.stringify(frame).includes(other), "Foreign application in tenant frame");
  assert(!JSON.stringify(frame).includes("private-"), "Job details leaked");
}

async function limits(user) {
  // The fifth socket is rejected, and a disconnect releases the account slot.
  const sockets = await Promise.all(Array.from({ length: 4 }, () => connect(user)));
  await denyUpgrade({ Cookie: user.cookie, Origin: base }, 429);
  await sockets.pop().close();
  sockets.push(await connect(user));
  const flood = sockets.pop();
  await flood.send({ type: "pong" }, 13);
  await flood.closed(4429);
  await Promise.all(sockets.map(s => s.close()));
  // Six handshakes plus six HTTP reads exhaust one shared admission window.
  for (let i = 0; i < 6; i++) await fallback(user, "jobs");
  await fallback(user, "jobs", 429);
}

async function main(browser) {
  const anon = await session(browser);
  await fallback(anon, "jobs", 401);
  await denyUpgrade({ Origin: base }, 401);
  const admin = await session(browser, "admin");
  const alpha = await session(browser, "alpha");
  const bravo = await session(browser, "bravo");
  const quota = await session(browser, "quota");
  const token = await post(admin, "/api/admin/tokens", { name: "live-test", scope: "admin" });
  const Authorization = "Bearer " + token.token;
  await fallback(admin, "jobs", 403, { Authorization });
  await denyUpgrade({ Authorization, Origin: base, Cookie: admin.cookie }, 403);
  await denyUpgrade({ Cookie: alpha.cookie }, 403);
  await denyUpgrade({ Cookie: alpha.cookie, Origin: "http://127.0.0.1" }, 403);
  await fallback(alpha, "jobs", 403, { Origin: "https://different.example" });
  await fallback(alpha, "updates", 403);
  await fallback(alpha, "logs&app_id=" + appB, 403);
  for (const invalid of ["jobs,jobs", "unknown", "logs", "metrics&app_id=" + appA]) {
    await fallback(alpha, invalid, 400);
  }

  const topics = ["jobs", "metrics", "alerts", "logs"];
  const query = topics.join(",") + "&app_id=";
  tenantFrame(await fallback(alpha, query + appA), alphaId, appA, appB);
  tenantFrame(await fallback(bravo, query + appB), bravoId, appB, appA);
  for (const message of ["{", subscribe(["updates"]), subscribe(["logs"], appB)]) {
    const bad = await connect(alpha);
    await bad.send(message);
    const messages = await bad.closed(4403);
    assert(!messages.some(m => m.type === "snapshot"));
  }

  const control = await connect(admin);
  await control.send(subscribe(["metrics", "updates"]));
  const full = await control.receive("snapshot");
  assert.equal(full.metrics.host.cpu_percent, 12.5);
  assert.deepEqual(full.metrics.applications.map(a => a.id).sort(), [appA, appB]);
  assert.equal(full.updates.status.progress, 65);

  const first = await connect(alpha), second = await connect(bravo);
  await first.send(subscribe(topics, appA));
  await second.send(subscribe(topics, appB));
  tenantFrame(await first.receive("snapshot"), alphaId, appA, appB);
  tenantFrame(await second.receive("snapshot"), bravoId, appB, appA);
  const command = { type: "console", app_id: appA, csrf: alpha.csrf, command: "pwd" };
  for (const invalid of [{ id: "foreign", app_id: appB }, { id: "bad-csrf", csrf: "invalid" }]) {
    await first.send({ ...command, ...invalid });
    assert.equal((await first.receive("console", invalid.id)).event.type, "error");
  }
  await first.send({ ...command, id: "valid" });
  const stdout = (await first.receive("console", "valid")).event;
  assert.equal(stdout.type, "stdout");
  assert.equal(Buffer.from(stdout.data, "base64").toString(), "/workspace\n");
  assert.deepEqual((await first.receive("console", "valid")).event, { type: "exit", code: 0 });
  // A metrics frame already in flight when the command ran may predate the job.
  let changed = false;
  for (let i = 0; i < 3 && !changed; i++) {
    const frame = await first.receive("snapshot");
    tenantFrame(frame, alphaId, appA, appB);
    changed = frame.jobs.some(job => job.id === "job-new");
  }
  assert(changed, "No job change on active socket");
  tenantFrame(await second.receive("snapshot"), bravoId, appB, appA);

  await limits(quota);
  await post(alpha, "/api/logout", {});
  await post(admin, "/api/users/" + bravoId, { enabled: false, allowed_ips: [] });
  await Promise.all([first.closed(4401), second.closed(4401)]);
  await fallback(alpha, "jobs", 401);
  await fallback(bravo, "jobs", 401);
  await denyUpgrade({ Origin: base, Cookie: alpha.cookie }, 401);
  await control.receive("heartbeat", undefined, 23000);
  await control.close();
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CGPANEL_CHROMIUM });
  try {
    await main(browser);
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
