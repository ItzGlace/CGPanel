import { icon } from "/icons.js";
import { live } from "/live.js";

const known = n => Number.isFinite(n) && n >= 0;
const percent = (used, total) => known(used) && known(total) && total > 0 ? 100 * used / total : null;
const decimal = new Intl.NumberFormat(undefined, {maximumFractionDigits: 1});
const pct = n => known(n) ? decimal.format(n) + "%" : "—";
const time = at => new Date(at * 1000).toLocaleTimeString(undefined, {hourCycle:"h23"});
const mark = key => icon(key,"overview-icon");
function bytes(n) {
  if (!known(n)) return "—";
  let i = 0;
  while (i < 5 && n >= 1024) { n /= 1024; i++; }
  return decimal.format(n) + " " + ["B","KiB","MiB","GiB","TiB","PiB"][i];
}
const rate = n => known(n) ? bytes(n) + "/s" : "—";
function uptime(seconds) {
  if (!known(seconds)) return "—";
  const days = Math.floor(seconds / 86400);
  return (days ? days + "d " : "") + Math.floor(seconds / 3600) % 24 + "h " +
    Math.floor(seconds / 60) % 60 + "m";
}
function meter(n, series) {
  return known(n) ? `<meter aria-hidden="true" class="overview-line ${series}" value="${Math.min(100, n)}" max="100"></meter>` : "";
}
function serverCards(host) {
  const memory = percent(host.memory_used_bytes, host.memory_total_bytes);
  const disk = percent(host.disk_used_bytes, host.disk_total_bytes);
  return [
    ["cpu", "CPU usage", pct(host.cpu_percent), "All cores", host.cpu_percent, "o-cpu"],
    ["memory-stick", "Memory", pct(memory), `${bytes(host.memory_used_bytes)} / ${bytes(host.memory_total_bytes)}`, memory, "o-ram"],
    ["hard-drive", "Disk usage", pct(disk), `${bytes(host.disk_used_bytes)} / ${bytes(host.disk_total_bytes)}`, disk, "o-disk"],
    ["network", "Network", rate(host.network_rx_bps), rate(host.network_tx_bps), null, "o-net"],
  ].map(([glyph, label, value, detail, ratio, series]) => {
    const network = series === "o-net";
    return `<section class="overview-box overview-kpi ${series}">
      <h2>${mark(glyph)}${label}</h2>
      <strong>${network ? '<span aria-label="Inbound">↓</span> ' : ""}${value}</strong>
      <small>${network ? '<span aria-label="Outbound">↑</span> ' : ""}${detail}</small>
      ${network ? "" : meter(ratio, series)}
    </section>`;
  }).join("");
}

function allocations(budget) {
  return [
    ["cpu_millis", "CPU", "o-cpu", n => n / 1000 + (n === 1000 ? " core" : " cores")],
    ["memory_mb", "Memory", "o-ram", n => bytes(n * 1048576)],
    ["disk_mb", "Workspace disk", "o-disk", n => bytes(n * 1048576)],
  ].map(([key, label, series, format]) => {
    const display = n => known(n) ? format(n) : "—";
    const used = budget.allocated[key], total = budget.total[key];
    return `<div><h3>${label}</h3>
      <strong>${display(budget.free[key])} available</strong>
      <span>${display(used)} / ${display(total)} allocated</span>
      ${meter(percent(used, total), series)}</div>`;
  }).join("");
}
function serviceHealth(host, esc) {
  return `<div class="overview-head"><h2>Service health</h2>${mark("server")}</div>
    <div class="overview-uptime">${mark("clock-3")} Uptime <strong>${uptime(host.uptime_seconds)}</strong></div>
    ${(host.services || []).map(({name,status}) => `<div class="overview-row">${esc(name)}
      <span class="overview-state" data-state="${esc(status)}">${esc(status)}</span></div>`).join("") ||
      '<p class="overview-note">Service status unavailable.</p>'}`;
}
function applications(apps, esc) {
  if (!apps.length) return '<p class="overview-note">No applications yet. <a href="#apps">Deploy your first application →</a></p>';
  const rows = apps.slice().sort((a,b) => Number(!!b.alerts?.length) - Number(!!a.alerts?.length) ||
    (b.memory_bytes ?? -1) - (a.memory_bytes ?? -1)).slice(0, 6);
  return `<table aria-label="Applications with alerts and highest memory use"><thead>
    <tr><th>Application</th><th>Status</th><th>CPU quota used</th><th>Memory / limit</th></tr>
    </thead><tbody>${rows.map(app => {
      const ram = percent(app.memory_bytes, app.memory_limit_bytes);
      return `<tr><th scope="row">${esc(app.name)}
        ${app.limits_enforced === false ? '<small>Limits not enforced</small>' : ""}</th>
        <td><span class="overview-state" data-state="${esc(app.status)}">${esc(app.status)}</span></td>
        <td data-label="CPU quota used">${pct(app.cpu_percent)}</td>
        <td data-label="Memory">${bytes(app.memory_bytes)} / ${bytes(app.memory_limit_bytes)}
          ${meter(ram, ram >= 90 ? "o-hot" : "o-ram")}</td></tr>`;
    }).join("")}</tbody></table>`;
}

// Keep only the visible session's recent samples. No cross-account or persisted history.
function historyChart(root, admin) {
  const plot = root.querySelector('[role="slider"]');
  const legend = root.querySelector(".overview-legend");
  const picker = root.querySelector("select");
  let history = [], selected = null, network = false, currentApp;
  const colors = ["o-cpu","o-ram","o-disk"];
  function draw() {
    const series = network ? ["Received", "Sent"] : admin ? ["CPU", "Memory", "Disk"] : ["CPU", "Memory"];
    const points = history.map(s => network ? s.network : s.usage);
    const format = network ? rate : pct;
    const values = points.flat().filter(known);
    const max = Math.max(network ? 1 : 100, ...values);
    const start = history[0]?.at, end = history.at(-1)?.at;
    let index = history.findIndex(s => s.at === selected);
    if (index < 0) { index = history.length - 1; selected = null; }
    const label = series.map((name, i) => [name, format(points[index]?.[i])]);
    const stamp = index < 0 ? "" : time(history[index].at);
    legend.innerHTML = label.map(([name, value], i) =>
      `<span class="${colors[i]}">${name} <b>${value}</b></span>`).join("") +
      `<time>${stamp}</time>`;
    plot.setAttribute("aria-valuemax", Math.max(0, history.length - 1));
    plot.setAttribute("aria-valuenow", Math.max(0, index));
    plot.setAttribute("aria-valuetext", [stamp, ...label.map(pair => pair.join(" "))].join(", "));
    if (!values.length || history.length < 2) {
      plot.innerHTML = `<p class="overview-note">${picker && !picker.value ? "Usage will appear when an application is running." :
        history.length < 2 ? "Collecting usage samples…" : "Usage unavailable for this period."}</p>`;
      return;
    }
    // Scale by elapsed seconds. Break paths on unavailable samples or large gaps.
    const x = i => Math.round((history[i].at - start) / (end - start) * 1000);
    const paths = series.map((_, col) => {
      let connected = false, d = "", dots = "";
      points.forEach((point, i) => {
        if (!known(point[col])) { connected = false; return; }
        const y = (200 - point[col] / max * 200).toFixed(2);
        const next = connected && history[i].at - history[i-1].at <= 30;
        d += `${next ? "L" : "M"}${x(i)},${y}`;
        if (i === index || (!next && (!known(points[i+1]?.[col]) || history[i+1].at-history[i].at>30))) {
          dots += `<path class="overview-point" d="M${x(i)} ${y}h0"/>`;
        }
        connected = true;
      });
      return `<g class="${colors[col]}"><path d="${d}"/>${dots}</g>`;
    }).join("");
    const ticks = [0,1,2,3,4];
    plot.innerHTML = `<div class="overview-y">${ticks.map(i => `<span>${format(max * (4-i) / 4)}</span>`).join("")}</div>
      <div class="overview-graph"><svg viewBox="0 0 1000 200" preserveAspectRatio="none" aria-hidden="true">
      ${ticks.map(i => `<line x2="1000" y1="${i*50}" y2="${i*50}"/>`).join("")}
      <line class="overview-cursor" x1="${x(index)}" x2="${x(index)}" y2="200"/>${paths}</svg>
      <div class="overview-x">${(end - start >= 4 ? ticks : [0,4]).map(i => `<span>${time(start+(end-start)*i/4)}</span>`).join("")}</div></div>`;
  }

  plot.onpointermove = plot.onpointerdown = event => {
    const graph = plot.querySelector(".overview-graph");
    if (!graph) return;
    const rect = graph.getBoundingClientRect();
    const at = history[0].at + (history.at(-1).at - history[0].at) * (event.clientX - rect.left) / rect.width;
    const nearest = history.reduce((best, s) => Math.abs(s.at-at) < Math.abs(best.at-at) ? s : best);
    if (nearest.at !== selected) { selected = nearest.at; draw(); }
  };
  plot.onpointerleave = plot.onblur = () => { selected = null; draw(); };
  plot.onkeydown = event => {
    if (!history.length) return;
    const last = history.length - 1;
    const index = selected === null ? last : history.findIndex(s => s.at === selected);
    const next = {ArrowLeft:index-1, ArrowDown:index-1, ArrowRight:index+1, ArrowUp:index+1, Home:0, End:last}[event.key];
    if (!Number.isInteger(next)) return;
    event.preventDefault();
    selected = history[Math.min(last, Math.max(0,next))].at;
    draw();
  };
  root.querySelectorAll("[data-trend]").forEach(btn => btn.onclick = () => {
    network = btn.dataset.trend === "network";
    root.querySelectorAll("[data-trend]").forEach(b => b.setAttribute("aria-pressed", b === btn));
    draw();
  });
  if (picker) picker.onchange = () => { currentApp = picker.value; history = []; selected = null; draw(); };
  draw();
  return (host, apps, sampledAt) => {
    const at = host?.sampled_at ?? sampledAt;
    if (!known(at)) return;
    let sample = host;
    if (picker) {
      if (picker.length !== apps.length || apps.some((app,i) => picker.options[i].value !== app.id || picker.options[i].text !== app.name)) {
        picker.replaceChildren(...apps.map(a => new Option(a.name, a.id)));
        picker.value = apps.find(a => a.id === currentApp)?.id || apps.find(a => a.status === "running")?.id || apps[0]?.id || "";
        if (picker.value !== currentApp) picker.onchange();
      }
      picker.hidden = !apps.length;
      sample = apps.find(a => a.id === currentApp);
    }
    if (!sample) { draw(); return; }
    const usage = admin ? [host.cpu_percent,percent(host.memory_used_bytes, host.memory_total_bytes),percent(host.disk_used_bytes, host.disk_total_bytes)]
      : [sample.cpu_percent,percent(sample.memory_bytes,sample.memory_limit_bytes)];
    history = history.filter(s => s.at < at && at - s.at <= 300);
    history.push({at,usage,network:admin ? [host.network_rx_bps,host.network_tx_bps] : []});
    draw();
  };
}

export function renderDashboard({root, me, api, esc, signal}) {
  const admin = me.role === "admin";
  const find = selector => root.querySelector(selector);
  const loading = '<p class="overview-pending" role="status">Loading…</p>';
  const budget = `<section class="overview-box overview-budget ${admin ? "" : "overview-kpis"}">
    <div class="overview-head"><h2>Your account budget</h2><a href="#apps">Manage allocations →</a></div>
    <div data-budget-detail>${loading}</div></section>`;
  root.innerHTML = `<div class="overview">
    <p class="overview-error overview-alert" role="status" hidden></p>
    <div class="overview-alerts overview-alert" role="status" hidden></div>
    ${admin ? `<div class="overview-kpis">${serverCards({})}</div>` : budget}
    <div class="${admin ? "overview-columns" : ""}">
      <section class="overview-box overview-chart">
        <div class="overview-head"><h2>${admin ? "Server usage" : "Application usage"}</h2>
          ${admin ? `<div role="group" aria-label="Chart metric">
            <button data-trend="usage" aria-pressed="true">Resources</button>
            <button data-trend="network" aria-pressed="false">Network</button></div>` :
            '<select aria-label="Application" hidden></select>'}
        </div>
        <div class="overview-legend"></div>
        <div class="overview-plot" tabindex="0" role="slider" aria-valuemin="0"
          aria-label="Usage samples from this session, up to five minutes. Use arrow keys to explore."></div>
      </section>
      ${admin ? `<section class="overview-box overview-services">${loading}</section>` : ""}
    </div>
    <div class="overview-columns">
      <section class="overview-box"><div class="overview-head">
        <h2>Applications <small data-running></small></h2><a href="#apps">View all →</a></div>
        <div class="overview-apps">${loading}</div></section>
      <section class="overview-box"><div class="overview-head">
        <h2>Recent activity</h2><a href="#audit">View all →</a></div>
        <div data-activity>${loading}</div></section>
    </div>
    <section class="overview-box overview-tools">
      <div class="overview-head"><h2>Workspace</h2><button data-tools>${mark("search")} Find a tool</button></div>
      <div data-inventory>${loading}</div>
    </section>
    ${admin ? budget : ""}
    <footer data-version></footer>
  </div>`;
  find("[data-tools]").onclick = () => document.getElementById("search-tools")?.click();
  const chart = historyChart(find(".overview-chart"), admin);
  const error = find(".overview-error");
  const alerts = find(".overview-alerts");
  const onError = message => {
    if (signal.aborted) return;
    error.textContent = `Metrics unavailable. ${message} Displayed readings may be stale. Retrying automatically.`;
    error.hidden = false;
    for (const node of root.querySelectorAll(".overview-pending[data-metrics]")) node.textContent = "Waiting for measurements…";
  };
  const release = live.subscribe("metrics", (data, at) => {
    if (signal.aborted) return;
    const host = admin ? data.host : undefined;
    const apps = data.applications || [];
    error.hidden = true;
    chart(host, apps, at);
    if (admin) {
      find(".overview-kpis").innerHTML = serverCards(host || {});
      find(".overview-services").innerHTML = serviceHealth(host || {}, esc);
      if (!host) onError("The host did not return a sample.");
    }
    find(".overview-apps").innerHTML = applications(apps,esc);
    find("[data-running]").textContent = apps.length ? `${apps.filter(a => a.status === "running").length} of ${apps.length} running` : "";
    const messages = [...(host?.alerts || []), ...apps.flatMap(app =>
      (app.alerts || []).map(message => app.name + " · " + message))];
    alerts.hidden = !messages.length;
    const content = messages.slice(0,3).map(message => `<p>${esc(message)}</p>`).join("") +
      (messages.length > 3 ? `<a href="#apps">${messages.length - 3} more alerts →</a>` : "");
    if (alerts.innerHTML !== content) alerts.innerHTML = content;
  }, {onError});
  signal.addEventListener("abort", release, {once:true});

  async function load(path, selector, apply) {
    const node = find(selector);
    node.innerHTML = loading;
    try {
      const result = await api(path);
      if (!signal.aborted) apply(result);
    } catch (err) {
      if (signal.aborted) return;
      node.innerHTML = `<p class="overview-note">${esc(err.message)} <button>Retry</button></p>`;
      node.querySelector("button").onclick = () => load(path,selector,apply);
    }
  }
  return Promise.all([
    load("/v5/users/"+me.id+"/budget", "[data-budget-detail]", b => {
      find("[data-budget-detail]").innerHTML =
        (b.server_storage?.pressure ? '<p class="overview-alert" role="alert">Server storage reserve is low. Free space before growing workspaces.</p>' : "") +
        `<div class="overview-allocations">${allocations(b)}</div>`;
    }),
    load("/overview","[data-inventory]", d => {
      find("[data-inventory]").innerHTML = [
        ["apps","Applications","boxes"],["domains","Domains","globe"],
        ["databases","Databases","database"],["backups","Snapshots","archive"],
      ].map(([id,label,glyph]) => `<a href="#${id}">${mark(glyph)}${label}<b>${esc(d.counts[id] || 0)}</b></a>`).join("");
      find("[data-version]").textContent = `CGPanel ${d.version} · ${admin ? "Administrator" : "Tenant"}`;
      find("[data-activity]").innerHTML = d.events.slice(0,4).map(e =>
        `<div class="overview-event">${mark("activity")}<div><strong>${esc(e.action.replaceAll("_"," "))}</strong>
        <small>${esc(e.actor)} · ${esc(e.created)} UTC</small></div></div>`).join("") ||
        '<p class="overview-note">No recent activity.</p>';
    }),
  ]);
}
