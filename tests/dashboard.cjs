// Exercise the dashboard with deterministic broker samples, without host operations.
const { chromium } = require("playwright");
const assert = require("node:assert/strict");

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CGPANEL_CHROMIUM || process.env.CGPANEL_CHROME_PATH,
  });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.route("**/*", route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/") return route.fulfill({ contentType: "text/html", body: '<main id="content"></main>' });
      if (path === "/live.js") return route.fulfill({
        contentType: "text/javascript",
        body: `export const live = {
          subscribe(topic, receive, { onError } = {}) {
            window.feeds[topic] = { receive, onError };
            return () => delete window.feeds[topic];
          }
        };`,
      });
      if (["/dashboard.js", "/icons.js"].includes(path)) {
        return route.fulfill({ contentType: "text/javascript", path: "web" + path });
      }
      return route.abort();
    });
    await page.goto("http://dashboard.test/");
    await page.evaluate(async () => {
      const { renderDashboard } = await import("/dashboard.js");
      const root = document.querySelector("#content");
      const esc = value => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
      const overview = { version: "test", counts: { apps: 2 }, events: [], host: { agent: "online" } };
      const budget = {
        total: { cpu_millis: 2000, memory_mb: 2048, disk_mb: 4096 },
        allocated: { cpu_millis: 1000, memory_mb: 1024, disk_mb: 2048 },
        free: { cpu_millis: 1000, memory_mb: 1024, disk_mb: 2048 },
      };
      const api = async path => {
        if (path === "/overview") return overview;
        if (path === "/v5/users/account/budget") return budget;
        throw new Error("Unexpected request " + path);
      };
      window.mount = role => {
        window.route?.abort();
        window.route = new AbortController();
        window.feeds = {};
        return renderDashboard({ root, esc, api, me: { role, id: "account" }, signal: window.route.signal });
      };
      const mb = 1024 ** 2;
      const apps = ["<img alt=demo>", "Worker"].map((name, i) => ({
        id: String(i + 1), name, status: "running", cpu_percent: [12, 46][i], cpu_millis: 500,
        memory_bytes: 64 * mb, memory_limit_bytes: 512 * mb, limits_enforced: true,
        pids: 4, pids_limit: 128, oom_kills: 0, alerts: [],
      }));
      window.sample = (seconds, cpu, overrides = {}) => {
        const t = 1700000000 + seconds;
        const host = {
          sampled_at: t, cpu_percent: cpu, memory_used_bytes: 1024 * mb, memory_total_bytes: 4096 * mb,
          disk_used_bytes: 4096 * mb, disk_total_bytes: 8192 * mb, uptime_seconds: 90000,
          network_rx_bps: cpu === null ? null : 2 * mb, network_tx_bps: cpu === null ? null : mb,
          services: [{ name: "private-service", status: "active" }], alerts: [], ...overrides,
        };
        window.feeds.metrics.receive({ host, applications: apps }, t);
      };
      await window.mount("admin");
    });

    const kpis = page.locator(".overview-kpis");
    const chart = page.locator(".overview-chart");
    const slider = chart.getByRole("slider");
    const cursor = () => slider.getAttribute("aria-valuetext");
    const alerts = page.locator(".overview-alerts");
    const error = page.locator(".overview-error");
    // Missing rates during warmup must be distinguishable from a real zero.
    await page.evaluate(() => window.sample(0, null));
    assert.match(await kpis.innerText(), /25%/);
    assert.match(await kpis.innerText(), /50%/);
    assert.doesNotMatch(await kpis.innerText(), /\b0(?:\.0)?%|NaN|Infinity/);
    assert.match(await page.locator(".overview-services").innerText(), /private-service/);
    assert.match(await page.locator(".overview-apps").innerText(), /<img alt=demo>/);
    assert.equal(await page.locator("#content img").count(), 0);
    assert.ok(await alerts.isHidden());
    await page.evaluate(() => window.sample(3, 0, { alerts: ["Low storage"] }));
    assert.match(await kpis.innerText(), /\b0%/);
    assert.match(await alerts.innerText(), /Low storage/);

    await page.evaluate(() => window.sample(6, 37));
    assert.ok(await alerts.isHidden());
    await slider.press("End");
    assert.match(await cursor(), /37%/);
    await slider.press("ArrowLeft");
    assert.match(await cursor(), /\b0%/);
    await slider.press("ArrowRight");
    assert.match(await cursor(), /37%/);
    await chart.locator("[data-trend=network]").click();
    assert.match(await cursor(), /2\s*MiB\/s/);
    await chart.locator("[data-trend=usage]").click();
    await page.evaluate(() => {
      window.sample(310, 63);
      window.sample(313, 17);
    });
    await slider.press("Home");
    assert.match(await cursor(), /63%/, "Samples older than five minutes must expire");

    await page.evaluate(() => window.feeds.metrics.onError("Sampler unavailable"));
    assert.match(await error.innerText(), /Sampler unavailable/);
    await page.evaluate(() => window.sample(316, 27));
    assert.ok(await error.isHidden());

    // Simulate late callbacks after an admin session is replaced with a tenant.
    await page.evaluate(async () => {
      window.oldFeed = window.feeds.metrics;
      await window.mount("user");
      window.sample(319, 86, { alerts: ["Private host warning"] });
      window.sample(322, 86);
    });
    assert.doesNotMatch(await page.locator("#content").innerText(), /private-service|Private host warning|86%/);
    assert.equal(await chart.locator("[data-trend=network]").count(), 0);
    const picker = chart.locator("select");
    await picker.selectOption({ label: "Worker" });
    await page.evaluate(() => {
      window.sample(325, 86);
      window.sample(328, 86);
    });
    await slider.press("End");
    assert.match(await cursor(), /46%/);
    const before = await page.locator("#content").innerText();
    await page.evaluate(() => {
      window.oldFeed.onError("Expired admin error");
      window.oldFeed.receive({ host: { cpu_percent: 98, alerts: ["Expired alert"] }, applications: [] }, 1700000331);
    });
    assert.equal(await page.locator("#content").innerText(), before);
    assert.deepEqual(errors, []);
    console.log("PASS: dashboard rates, alerts, chart keyboard and retention, recovery, tenant isolation and app switching");
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
