import { live } from "/live.js";

const rules = [
  ["memory_mb", "RAM (MiB)", 64, 1073741824, 512],
  ["cpu_millis", "CPU (millicores)", 50, 1073741824, 1000],
  ["disk_mb", "Workspace disk (MiB)", 128, 1073741824, 1024],
  ["pids_max", "Process and thread limit", 16, 32768, 128],
  ["swap_mb", "Swap (MiB)", 0, 1073741824, 0],
  ["memory_high_pct", "RAM pressure threshold (%)", 50, 99, 85],
];

export function allocationValues(values) {
  for (const [key] of rules) {
    if (values[key] !== undefined) values[key] = Number(values[key]);
  }
  if (values.limits_locked !== undefined)
    values.limits_locked = values.limits_locked === "true";
  return values;
}

const num = (value) =>
  Number.isFinite(value)
    ? value.toLocaleString(undefined, { maximumFractionDigits: 2 })
    : "—";

export function allocationControls({
  api,
  esc,
  modal,
  ownerName,
  getMe,
  toast,
  render,
  glyph,
}) {
  const admin = () => getMe().role === "admin";
  const budgetUrl = (id) => "/v5/users/" + id + "/budget";
  const close = () => document.querySelector("#dialog").close();
  const warning = (message) =>
    `<div role="alert" class="mb-4 rounded-lg bg-amber-50 p-3 text-xs leading-5 text-amber-900">${esc(message)}</div>`;

  function summary(budget) {
    const { total, free, allocated, isolation } = budget;
    const notes = [];
    if (budget.server_storage?.pressure)
      notes.push(
        "Storage is running low. Free space before growing workspaces.",
      );
    if (!isolation?.enforced)
      notes.push(
        isolation?.error ||
          "Account limits could not be verified. Check cgroup support before starting more workloads.",
      );
    if (isolation?.swap_supported === false)
      notes.push("This host cannot enforce swap limits.");
    if (isolation?.oom_kills > 0)
      notes.push(
        `The kernel stopped ${num(isolation.oom_kills)} processes due to memory exhaustion. Review application logs.`,
      );
    const actual = isolation?.enforced
      ? `<div class="mb-3 text-xs text-emerald-700">Account limits active · ${num(isolation.memory_mb)} / ${num(isolation.effective_memory_mb)} MiB RAM in use · ${num(isolation.pids)} tasks</div>`
      : "";
    const rows = [
      ["memory_mb", "RAM", "MiB", 1],
      ["cpu_millis", "CPU", "cores", 1000],
      ["disk_mb", "Workspace", "MiB", 1],
      ["pids_max", "Tasks", "", 1],
      ["swap_mb", "Swap", "MiB", 1],
    ].filter(
      ([key]) => Number.isFinite(allocated[key]) && Number.isFinite(free[key]),
    );
    return (
      notes.map(warning).join("") +
      actual +
      `<section class="mb-4 rounded-xl border border-slate-200 p-3 text-xs tabular-nums">
        <div class="mb-2 flex justify-between font-medium"><span>Account allocations</span><span>Available</span></div>
        ${rows
          .map(
            ([
              key,
              label,
              unit,
              scale,
            ]) => `<div class="flex flex-wrap items-baseline justify-between gap-x-2 py-1">
          <span>${label} <span class="text-slate-500">${num(allocated[key] / scale)} / ${num(total[key] / scale)} ${unit}</span></span>
          <strong>${num(free[key] / scale)} ${unit}</strong>
        </div>`,
          )
          .join("")}
      </section>`
    );
  }

  function fields(limits = {}, account = false) {
    const locked = limits.limits_locked && !admin();
    const numbers = rules
      .filter((_, index) => admin() || index < 3)
      .map(([key, label, min, max, fallback]) => {
        const value =
          limits[key] ?? (account && key === "pids_max" ? 1024 : fallback);
        const minimum =
          !account && key === "disk_mb" ? (limits.disk_mb ?? min) : min;
        return `<label class="min-w-0">${label}
          <input type="number" name="${key}" min="${esc(minimum)}" max="${max}" step="1"
            required value="${esc(value)}" ${locked ? "disabled" : ""}>
        </label>`;
      })
      .join("");
    const policy =
      !account && admin()
        ? `<label>Who can change this allocation?
      <select name="limits_locked">
        <option value="false">Owner and administrators</option>
        <option value="true" ${limits.limits_locked ? "selected" : ""}>Administrators only</option>
      </select></label>`
        : "";
    const detail = admin()
      ? "Memory pressure slows work before the hard cap. Set swap to zero to disable it where supported."
      : limits.pids_max != null
        ? `Administrator policy · ${num(limits.pids_max)} tasks, ${num(limits.swap_mb)} MiB swap, pressure at ${num(limits.memory_high_pct)}% RAM.`
        : "The administrator sets process, swap and pressure limits.";
    return `<div class="grid gap-x-4 sm:grid-cols-2">${numbers}</div>${policy}
      <div class="mb-3 text-xs leading-5 text-slate-500">1,000 millicores = 1 CPU core. ${detail}</div>`;
  }

  async function editBudget(uid) {
    const budget = await api(budgetUrl(uid));
    modal(
      "Account budget · " + ownerName(uid),
      summary(budget) +
        fields(budget.total, true) +
        `<p>Totals include IDE reservations. ${esc(budget.disk_scope)}</p>`,
      "Save budget",
      async (value) => {
        const result = await api(
          budgetUrl(uid),
          "POST",
          allocationValues(value),
        );
        close();
        toast(
          result.isolation?.enforced
            ? "Account budget applied."
            : "Budget saved. Check the account’s enforcement status.",
        );
      },
    );
  }

  async function editApp(item) {
    const budget = await api(budgetUrl(item.owner));
    const entry = budget.applications.find((app) => app.id === item.id);
    if (!entry)
      throw new Error(
        "Allocation unavailable. Refresh Applications and try again.",
      );
    const locked = entry.limits.limits_locked && !admin();
    const note = locked
      ? "Only an administrator can change these limits."
      : "Reducing RAM below current usage can stop processes. Growing disk or enabling volume limits briefly stops this application and IDE. Volumes cannot shrink.";
    modal(
      "Resources · " + item.name,
      summary(budget) +
        fields(entry.limits) +
        (entry.disk_enforced
          ? ""
          : warning("Workspace disk limits are not yet active.")) +
        `<div class="text-xs leading-5 text-slate-500">${note}</div>`,
      "Apply limits",
      locked
        ? null
        : async (value) => {
            await api(
              "/v5/apps/" + item.id + "/limits",
              "POST",
              allocationValues(value),
            );
            close();
            await render();
            toast("Application allocation saved.");
          },
    );
  }

  function watchBudget(target, owner) {
    let revision = 0;
    async function load() {
      const current = ++revision;
      target.textContent = "Checking available resources…";
      try {
        const budget = await api(budgetUrl(owner?.value || getMe().id));
        if (target.isConnected && revision === current)
          target.innerHTML = summary(budget);
      } catch (error) {
        if (target.isConnected && revision === current)
          target.textContent = error.message;
      }
    }
    owner?.addEventListener("change", load);
    load();
  }

  function readings(app, sample) {
    const bytes = sample?.memory_bytes;
    const cap = sample?.memory_limit_bytes;
    const cpu = sample?.cpu_percent;
    const memory = Number.isFinite(bytes) ? bytes / 1048576 : null;
    const memoryLimit = cap > 0 ? cap / 1048576 : app.data.memory_mb;
    const cores = sample?.cpu_millis ?? app.data.cpu_millis;
    const tasks = sample?.pids_limit ?? app.data.pids_max;
    const meter = (label, value, limit, display) => `<div class="min-w-0">
      <div class="mb-1 text-xs text-slate-500">${label}</div><div class="text-xs tabular-nums">${display}</div>
      ${
        Number.isFinite(value) && limit > 0
          ? `<meter class="mt-1 block h-2 w-full" aria-label="${label}" value="${Math.min(limit, value)}" max="${limit}"></meter>`
          : ""
      }
    </div>`;
    const warnings = new Set(sample?.alerts || []);
    if (sample?.limits_enforced === false) warnings.add("Limits not enforced");
    if (sample?.status === "running" && sample.limits_enforced == null)
      warnings.add("Enforcement unknown");
    if (sample?.oom_kills > 0)
      warnings.add(`Out of memory · ${num(sample.oom_kills)} killed`);
    const status = sample ? sample.status || "Unknown" : "Unavailable";
    return `<div class="grid grid-cols-[1.4fr_1fr_1fr] gap-3">
      ${meter("RAM · MiB", memory, memoryLimit, `${num(memory)} / ${num(memoryLimit)}`)}
      ${meter(`CPU · ${num(cores / 1000)} ${cores === 1000 ? "core" : "cores"}`, cpu, 100, Number.isFinite(cpu) ? num(cpu) + "%" : "—")}
      ${meter("Tasks", sample?.pids, tasks, `${num(sample?.pids)} / ${num(tasks)}`)}
      </div>
      <div class="mt-2 text-xs ${status === "running" ? "text-emerald-700" : "text-slate-500"}">
        <span class="capitalize">${esc(status)}</span>
        ${sample?.limits_enforced === true ? " · Limits active" : ""}
        ${warnings.size ? `<span class="text-red-600"> · ${esc([...warnings].join(" · "))}</span>` : ""}
      </div>`;
  }

  function applications(rows) {
    const content = document.querySelector("#content");
    const button = (app, action, text, icon) =>
      `<button type="button" class="secondary inline-flex items-center justify-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-xs"
        data-action="${action}" data-id="${esc(app.id)}" aria-label="${text} · ${esc(app.name)}">${glyph(icon, "size-4")}${text}</button>`;
    content.innerHTML = `<div class="resource-tools mb-4 flex flex-wrap items-center justify-between gap-3">
      <input class="rounded-lg border border-slate-200 px-3 py-2 text-sm" type="search" aria-label="Filter applications" placeholder="Filter applications">
      <span class="text-xs text-slate-500" role="status"></span></div>
      <div data-app-error role="status" class="text-xs text-red-600"></div>
      <ul class="card divide-y divide-slate-100 rounded-xl border border-slate-200 bg-white">${rows
        .map(
          (app) => `
        <li class="grid min-w-0 items-center gap-4 p-5 md:grid-cols-2 xl:grid-cols-[minmax(0,1fr)_minmax(18rem,1.3fr)_auto]">
          <div class="min-w-0 break-words">
            <h3 class="text-sm font-semibold">${esc(app.name)}</h3>
            <div class="mt-1 text-xs text-slate-500">${esc(ownerName(app.owner))} · ${esc(app.data.runtime)} · ${esc(app.data.mode)}</div>
            <div class="mt-1 break-all font-mono text-xs text-slate-500">${
              app.data.mode === "private"
                ? `cgp_${esc(app.id)}:${esc(app.data.container_port || 8080)}`
                : esc(app.id.slice(0, 12))
            }</div>
          </div>
          <div data-app-metrics="${esc(app.id)}" class="min-w-0 text-xs text-slate-500">Checking application…</div>
          <div class="flex flex-wrap items-center gap-2 md:col-span-2 xl:col-span-1">
            ${button(app, "limits", "Resources", "activity")}
            ${button(app, "logs", "Logs", "logs")}
            <button type="button" class="secondary rounded-lg border border-slate-200 px-3 py-2 text-xs" data-more aria-haspopup="dialog" aria-label="More actions for ${esc(app.name)}">More</button>
          </div>
        </li>`,
        )
        .join("")}</ul>`;
    const search = content.querySelector("input");
    const count = content.querySelector("[role=status]");
    const error = content.querySelector("[data-app-error]");
    const entries = Array.from(content.querySelectorAll("li"), (row, i) => {
      const app = rows[i];
      row.querySelector("[data-more]").onclick = () => {
        modal(
          "Manage · " + app.name,
          `<div class="grid grid-cols-2 gap-3" id="app-actions">
          ${[
            ["start", "Start", "play"],
            ["stop", "Stop", "square"],
            ["restart", "Restart", "refresh-cw"],
            ["inspect", "Status", "activity"],
            ["open-terminal", "Terminal", "terminal"],
            ["performance", "Performance", "settings"],
          ]
            .map((args) => button(app, ...args))
            .join("")}
          <button type="button" class="danger col-span-2 rounded-lg border border-red-100 p-3 text-xs text-red-600" data-delete="${esc(app.id)}">Delete application</button>
        </div>`,
          "",
          null,
        );
        document.querySelector("#app-actions").onclick = (event) => {
          if (event.target.closest("button")) close();
        };
      };
      return {
        app,
        row,
        stats: row.querySelector("[data-app-metrics]"),
        terms: row.firstElementChild.innerText.toLowerCase(),
      };
    });
    search.oninput = () => {
      const query = search.value.trim().toLowerCase();
      let visible = 0;
      for (const { row, terms } of entries) {
        row.hidden = !terms.includes(query);
        if (!row.hidden) visible++;
      }
      count.textContent = visible
        ? `${visible} of ${entries.length} applications`
        : "No matching applications";
    };
    search.oninput();
    function update(snapshot, message = "") {
      const samples = new Map(
        (snapshot?.applications || []).map((app) => [app.id, app]),
      );
      error.textContent = message;
      for (const entry of entries) {
        const rendered = readings(entry.app, samples.get(entry.app.id));
        if (entry.last !== rendered) {
          entry.stats.innerHTML = rendered;
          entry.last = rendered;
        }
      }
    }
    live.subscribe("metrics", (snapshot) => update(snapshot), {
      onError: (message, partial) => update(partial, message),
    });
  }
  return { applications, editBudget, editApp, fields, watchBudget, summary };
}
