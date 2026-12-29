import { databaseWorkspace, formatStorage } from "/database-studio.js";
import { mailPanel } from "/mail.js";
import { workspaceTools } from "/workspace.js";
import { features } from "/features.js";
import { live, runConsole } from "/live.js";
import { documentation } from "/documentation.js";
import { allocationControls, allocationValues } from "/allocations.js";
import { icon as glyph } from "/icons.js";
("use strict");
const $ = (q, root = document) => root.querySelector(q);
const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
let routeController, renderEpoch = 0;
let me,
  current = "home",
  userList = [],
  resources = {},
  csrf = "",
  pending = false;
const studioRender=databaseWorkspace({api,esc,modal,toast});
const tools4 = workspaceTools({api,esc,glyph,toast,modal,getCurrent:()=>current,getMe:()=>me});
const pages = {
  mcp: ["AI connections · MCP", "Connect Claude, ChatGPT and compatible clients securely.", "terminal"],
  "login-security": ["Panel login security", "Basic bot challenges and persistent login limits.", "shield-check"],
  "database-studio": ["Database Studio", "Browse tables and execute SQL with database-specific privileges.", "database"],
  mail: ["Mail hosting", "Mailboxes, delivery security, and domain setup.", "mail"],
  services: ["Services", "Manage secure file-transfer access for each workspace.", "network"],
  "program-logs": ["Program logs", "Application output and errors, with automatic refresh.", "logs"],
  protection: ["Website protection", "Traffic limits, WAF, crawler policies, and request patterns.", "shield-check"],
  captcha: ["CAPTCHA", "Verify visitors locally or with your chosen provider.", "key-round"],
  editor: ["File editor", "Edit your workspace files with conflict protection.", "file-text"],
  ide: ["Workspace IDE", "Code, install extensions, and manage Git in your browser.", "folder-code"],
  runtimes: ["Runtime versions", "Choose the language version for each application.", "boxes"],
  updates: ["Panel updates", "Check the configured release channel and manage automatic installation.", "refresh-cw"],
  docs: [
    "Documentation",
    "Guides for building, operating, and automating your workspace.",
    "folder-code",
  ],
  "admin-api": [
    "Admin API",
    "Endpoint reference and secure access for administrator automation.",
    "terminal",
  ],
  monitoring: [
    "Website monitoring",
    "Availability, response times, and Telegram alerts.",
    "activity",
  ],
  analytics: [
    "Website analytics",
    "Daily unique IPs, popular pages, and click hotspots.",
    "activity",
  ],
  integrations: [
    "Integrations",
    "Connect Telegram, S3, SSH, Cloudflare, and SOCKS5.",
    "network",
  ],
  "backup-center": [
    "Full backups",
    "Portable .cgp archives and scheduled off-site delivery.",
    "archive",
  ],
  certificates: [
    "Certificates & CDN",
    "Let\u2019s Encrypt, automatic renewal, and DNS zone exports.",
    "lock-keyhole",
  ],
  egress: [
    "Outgoing traffic",
    "Route application traffic through an isolated SOCKS5 gateway.",
    "shield-check",
  ],
  jobs: [
    "Background jobs",
    "Track long-running operations and delivery results.",
    "clock-3",
  ],

  home: [
    "Overview",
    "",
    "layout-dashboard",
  ],
  apps: [
    "Applications",
    "Manage websites, APIs, bots and background workers.",
    "boxes",
  ],
  domains: [
    "Domains",
    "Assign domains, connect applications, and manage HTTPS.",
    "globe",
  ],
  databases: [
    "Databases",
    "MySQL and PostgreSQL, with a separate identity for each database.",
    "database",
  ],
  dns: [
    "DNS zone editor",
    "Publish records for your assigned domains.",
    "network",
  ],
  files: [
    "File manager",
    "Browse, upload, organize, and edit your website files.",
    "folder-code",
  ],
  terminal: [
    "Terminal",
    "Run commands and install application packages in your container.",
    "terminal",
  ],
  schedules: [
    "Scheduled tasks",
    "Run recurring commands inside your applications.",
    "clock-3",
  ],
  backups: [
    "Backups",
    "Create and restore snapshots of application workspaces.",
    "archive",
  ],
  security: [
    "Security center",
    "Inspect the protections around your hosting environment.",
    "shield-check",
  ],
  blocks: [
    "IP blocklist",
    "Block specific source addresses at the host firewall.",
    "ban",
  ],
  users: [
    "User manager",
    "Create tenant accounts and control panel access.",
    "users",
  ],
  audit: [
    "Activity log",
    "A record of account changes and server operations.",
    "logs",
  ],
  settings: [
    "Account settings",
    "Manage your password and session.",
    "settings",
  ],
};
async function api(path, method = "GET", body) {
  const options = {
    method,
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
  };
  if (method !== "GET") options.headers["x-csrf-token"] = csrf;
  if (method === "GET" && routeController) options.signal = routeController.signal;
  if (body !== undefined) options.body = JSON.stringify(body);
  const response = await fetch("/api" + path, options);
  const data = await response
    .json()
    .catch(() => ({ error: "Unexpected server response" }));
  if (!response.ok) {
    if (response.status === 401 && !["/login", "/login-challenge"].includes(path)) showLogin();
    throw new Error(data.error || "Request failed");
  }
  return data;
}
function toast(message) {
  const t = $("#toast");
  if (!me) return;
  $("span", t).textContent = message;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), 8000);
}
$("#toast button").onclick = () => ($("#toast").hidden = true);
function showLogin() {
  live.stop();
  me = null;
  ++renderEpoch;
  routeController?.abort();
  routeController = null;
  csrf = "";
  userList = [];
  resources = {};
  finishTour?.();
  closeMenu();
  for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
  $("#dialog-fields").replaceChildren();
  $("#content").replaceChildren();
  $("#toast").hidden = true;
  document.title = "Sign in · CGPanel";
  $("#panel").hidden = true;
  $("#login-screen").hidden = false;
  $("#login [name=username]").focus();
  loginChallenge().catch(e=>$("#login-error").textContent=e.message);
}
async function loginChallenge(){const config=await api('/login-challenge');$('#login-challenge').innerHTML=config.enabled?`<label class="grid gap-2 text-xs">${esc(config.question)}<input name="answer" required inputmode="numeric" autocomplete="off" class="rounded-lg border border-slate-200 p-3"><input type="hidden" name="challenge" value="${esc(config.nonce)}"></label>`:'';}
async function boot() {
  try {
    me = await api("/me");
    csrf = me.csrf;
    live.start(me.id, showLogin);
    $("#username").textContent = me.username;
    $("#account-role").textContent = me.role === "admin" ? "Administrator" : "Tenant";
    $("#avatar").textContent = me.username[0].toUpperCase();
    $("#login-screen").hidden = true;
    $("#panel").hidden = false;
    nav();
    await render();
  } catch (e) {
    if ($("#login-screen").hidden) {
      showLogin();
      $("#login-error").textContent = e.message;
    }
  }
}
$("#login").addEventListener("submit", async (e) => {
  e.preventDefault();
  const b = $("button", e.target);
  b.disabled = true;
  $("#login-error").textContent = "";
  try {
    await api("/login", "POST", Object.fromEntries(new FormData(e.target)));
    e.target.reset();
    await boot();
  } catch (e) {
    $("#login-error").textContent = e.message;
    await loginChallenge().catch(()=>{});
  } finally {
    b.disabled = false;
  }
});
const systemTheme = matchMedia("(prefers-color-scheme: dark)");
let savedTheme;
try {
  savedTheme = localStorage.getItem("cgp-theme");
} catch { /* Storage can be disabled by the browser. */ }
function applyTheme() {
  const dark = savedTheme === "dark" || (savedTheme !== "light" && systemTheme.matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  $('meta[name="theme-color"]').content = dark ? "#10171d" : "#f7f8fa";
  for (const button of document.querySelectorAll("[data-theme-toggle]")) {
    button.title = dark ? "Use light theme" : "Use dark theme";
    button.setAttribute("aria-label", button.title);
    button.innerHTML = glyph(dark ? "sun" : "moon", "size-5");
    button.onclick = () => {
      savedTheme = dark ? "light" : "dark";
      try { localStorage.setItem("cgp-theme", savedTheme); } catch { /* Session only. */ }
      applyTheme();
    };
  }
}
applyTheme();
systemTheme.addEventListener("change", applyTheme);
for (const node of document.querySelectorAll("[data-icon]")) {
  node.innerHTML = glyph(node.dataset.icon, "size-[18px]");
}

const groups = [
  ["Hosting", ["apps", "domains", "dns", "certificates", "databases", "database-studio", "mail"]],
  ["Development", ["files", "ide", "terminal", "program-logs", "runtimes", "services", "mcp"]],
  ["Operations", ["monitoring", "analytics", "jobs", "schedules", "backup-center", "backups", "integrations", "audit"]],
  ["Security", ["security", "protection", "captcha", "egress"]],
  ["Administration", ["users", "updates", "blocks", "login-security", "admin-api"]],
];
const aliases = {
  apps: "deploy web sites worker",
  databases: "mariadb mysql postgres",
  "database-studio": "sql tables import export",
  certificates: "ssl tls lets encrypt",
  services: "ftp ftps sftp ssh",
  ide: "code server git",
  settings: "logout sign out mfa password",
  users: "permissions budgets limits",
  updates: "apt release upgrade",
};
const sectionIcon = {
  services: "server", mail: "mail", mcp: "bot", ide: "code-xml",
  "database-studio": "table", analytics: "chart", docs: "book",
  egress: "arrow-up-right", "admin-api": "command", jobs: "play",
  protection: "lock-keyhole", "login-security": "key-round",
  integrations: "network", runtimes: "cpu", "backup-center": "hard-drive",
};
const pageIcon = key => glyph(sectionIcon[key] || pages[key][2], "size-[18px] shrink-0");
function nav() {
  const link = key => `<a href="#${key}" data-nav="${key}">${pageIcon(key)}${pages[key][0]}</a>`;
  const sections = groups.filter(([name]) => name !== "Administration" || me.role === "admin");
  $("#nav").innerHTML = link("home") + sections.map(([name, keys], index) =>
    `<details ${index < 2 ? "open" : ""}><summary>${name}${glyph("chevron-right","size-3.5")}</summary>
      ${keys.map(link).join("")}</details>`
  ).join("");
}
const desktop = matchMedia("(min-width: 1024px)");
function closeMenu() {
  const wasOpen = $("#sidebar").classList.contains("open");
  $("#sidebar").classList.remove("open");
  $("#mobile-menu").setAttribute("aria-expanded", "false");
  $("#menu-shade").hidden = true;
  $(".panel-body").inert = false;
  $("#sidebar").inert = !desktop.matches;
  if (wasOpen && !desktop.matches) $("#mobile-menu").focus();
}
desktop.addEventListener("change", closeMenu);
$("#mobile-menu").onclick = () => {
  $("#sidebar").inert = false;
  $("#sidebar").classList.add("open");
  $("#mobile-menu").setAttribute("aria-expanded", "true");
  $("#menu-shade").hidden = false;
  $(".panel-body").inert = true;
  $("#close-menu").focus();
};
$("#menu-shade").onclick = $("#close-menu").onclick = closeMenu;
$("#sidebar").addEventListener("click", event => {
  if (event.target.closest("a, [data-help-tour]")) closeMenu();
});
$(".skip-link").onclick = event => {
  event.preventDefault();
  $("#page-title").focus();
};

const picker = $("#tool-picker");
const query = $("#tool-query");
function findTools() {
  const terms = query.value.trim().toLowerCase().split(/\s+/);
  const tools = [...document.querySelectorAll("[data-nav]")].map(link => link.dataset.nav);
  tools.push("settings");
  const matches = tools.filter(key => {
    const words = [key, pages[key][0], aliases[key], pages[key][1]].join(" ").toLowerCase();
    return terms.every(term => words.includes(term));
  });
  $("#tool-results").innerHTML = matches.map(key =>
    `<a href="#${key}">${pageIcon(key)}${pages[key][0]}${glyph("arrow-right", "size-4")}</a>`
  ).join("");
  $("#tool-results").scrollTop = 0;
  $("#tool-count").textContent = matches.length
    ? `${matches.length} ${matches.length === 1 ? "tool" : "tools"} · ↑ ↓ to move · Enter to open`
    : "No tools found. Try another search.";
}
query.oninput = findTools;
$("#search-tools").onclick = () => {
  closeMenu();
  query.value = "";
  findTools();
  picker.showModal();
  query.focus();
};
$("#close-picker").onclick = () => picker.close();
$("#tool-results").onclick = event => {
  if (event.target.closest("a")) picker.close();
};
picker.addEventListener("keydown", event => {
  const links = [...$("#tool-results").querySelectorAll("a")];
  if (event.key === "Enter" && event.target === query) {
    event.preventDefault();
    links[0]?.click();
  } else if (["ArrowDown", "ArrowUp"].includes(event.key)) {
    event.preventDefault();
    const index = links.indexOf(event.target);
    const next = event.key === "ArrowDown" ? index + 1 : (index === -1 ? links.length - 1 : index - 1);
    (links[next] || query).focus();
  }
});
document.addEventListener("keydown", event => {
  if (!me || event.defaultPrevented || $("dialog[open]")) return;
  if (event.key === "Escape") closeMenu();
  if (event.key.toLowerCase() === "k" && (event.ctrlKey || event.metaKey) && !event.altKey &&
      !event.target.closest("textarea, input, [contenteditable]")) {
    event.preventDefault();
    finishTour?.();
    $("#search-tools").click();
  }
});
window.addEventListener("hashchange", () => {
  if (!me) return;
  finishTour?.();
  picker.close();
  render();
  window.scrollTo(0, 0);
  $("#page-title").focus({preventScroll: true});
});
async function load(kind) {
  resources[kind] = await api("/resources/" + kind);
  return resources[kind];
}
async function render() {
  const epoch = ++renderEpoch;
  live.reset();
  routeController?.abort();
  routeController = new AbortController();
  current = location.hash.slice(1).split("?")[0] || "home";
  if (!Object.hasOwn(pages, current)) current = "home";
  closeMenu();
  for (const link of document.querySelectorAll("[data-nav]")) {
    if (link.dataset.nav === current) {
      link.setAttribute("aria-current", "page");
      const group = link.closest("details");
      if (group) group.open = true;
      if (desktop.matches) link.scrollIntoView({block: "nearest"});
    } else link.removeAttribute("aria-current");
  }
  const [title, description] = pages[current];
  document.title = title + " · CGPanel";
  document.querySelector('#app-help')?.remove();
  if(current==='apps'){const help=document.createElement('button');help.id='app-help';help.dataset.helpApp='';help.className='mt-3 rounded-lg border border-emerald-200 bg-white/60 px-3 py-2 text-xs text-emerald-700';help.textContent='What is an application?';$('#page-description').after(help)}
  $("#page-title").textContent = title;
  $("#breadcrumb").textContent = title;
  $("#page-description").textContent = description;
  $("#overview-date").hidden = current !== "home";
  $("#overview-date").textContent = new Date().toLocaleDateString(undefined, {
    weekday: "short", month: "short", day: "numeric", year: "numeric",
  });
  const action = $("#page-action");
  action.hidden = ![
    "apps",
    "domains",
    "databases",
    "dns",
    "schedules",
    "backups",
    "users",
    "blocks",
  ].includes(current);
  action.innerHTML = glyph("plus", "size-4") +
    (current === "users"
      ? "Add user"
      : current === "blocks"
        ? "Block IP"
        : "Create");
  $("#content").setAttribute("aria-busy", "true");
  $("#content").innerHTML =
    '<div class="busy" role="status"><span class="sr-only">Loading…</span><i></i><i></i><i></i></div>';
  try {
    if (me.role === "admin" && !userList.length) userList = await api("/users");
    if (epoch !== renderEpoch) return;
    if (current === "home") await dashboard();
    else if (["protection","captcha"].includes(current)) await protectionPage();
    else if (current === "mcp") await mcpPage();
    else if (current === "login-security") await loginSecurityPage();
    else if (current === "database-studio") await databaseStudio();
    else if (current === "security") await security();
    else if (current === "audit") await auditPage();
    else if (["files","editor","ide","runtimes","updates"].includes(current)) await tools4.render(current);
    else if (current === "terminal") await workspace(current);
    else if (current === "program-logs") await programLogs();
    else if (current === "services") await servicesPage();
    else if (current === "mail") await mailPanel({api,esc,modal,input,select,getMe:()=>me,toast}).render();
    else if (current === "settings") await settings();
    else if (current === "docs" || current === "admin-api")
      await docs.render(current);
    else if (
      [
        "monitoring",
        "analytics",
        "integrations",
        "backup-center",
        "certificates",
        "egress",
        "jobs",
      ].includes(current)
    )
      await extra.render(current);
    else if (current === "users") await usersPage();
    else await resourcePage(current);
  } catch (e) {
    if (epoch !== renderEpoch || e.name === "AbortError") return;
    $("#content").innerHTML =
      `<section class="load-error" role="alert"><h2>Couldn’t load ${esc(title)}</h2>
        <p>${esc(e.message)}</p><button class="secondary" id="retry-page">${glyph("refresh-cw", "size-4")}Retry</button></section>`;
    $("#retry-page").onclick = () => render();
  } finally {
    if (epoch === renderEpoch) {
      $("#content").removeAttribute("aria-busy");
      for (const table of document.querySelectorAll(".table-wrap .data-table")) {
        const headings = [...table.querySelectorAll("thead th")];
        if (!headings.length) continue;
        for (const row of table.querySelectorAll("tbody tr")) {
          [...row.cells].forEach((cell, index) => {
            cell.dataset.label = headings[index]?.textContent || "";
          });
        }
        table.classList.add("stackable");
      }
    }
  }
}
const allocations = allocationControls({api, esc, modal, ownerName, getMe: () => me, toast, render, glyph});
const budgetSummary = allocations.summary;
document.addEventListener("click", event => {
  const button = event.target.closest("[data-budget]");
  if (button) allocations.editBudget(button.dataset.budget).catch(error => toast(error.message));
});
async function servicesPage(){
  const apps=await api('/resources/apps');const entries=await Promise.all(apps.map(async app=>({app,info:await api('/v5/apps/'+app.id+'/services')})));
  $('#content').innerHTML='<div class="grid gap-5 xl:grid-cols-2">'+entries.map(({app,info})=>'<section class="rounded-2xl border border-white/80 bg-white/75 p-6"><h2 class="text-lg font-semibold">'+esc(app.name)+'</h2><div class="my-5 grid grid-cols-2 gap-3"><div class="rounded-xl bg-emerald-50 p-4 text-sm">SFTP · '+(info.sftp?'Enabled':'Disabled')+'<p class="mt-2 text-xs text-slate-500">SSH · Port 22</p></div><div class="rounded-xl bg-emerald-50 p-4 text-sm">FTPS · '+(info.ftps?'Enabled':'Disabled')+'<p class="mt-2 text-xs text-slate-500">Explicit TLS · Port 21</p></div></div><dl class="space-y-2 text-xs text-slate-600"><div>Host: <code>'+esc(info.host)+'</code></div><div>Username: <code>'+esc(info.username)+'</code></div><div>Directory: <code>'+esc(info.directory)+'</code></div></dl><p class="my-5 text-xs leading-6 text-slate-500">'+esc(info.note)+' Use the server IP in your transfer client; ordinary Cloudflare proxying does not carry FTP or SSH.</p><div class="flex gap-3"><button data-service="'+app.id+'" class="rounded-xl bg-forest px-4 py-2.5 text-xs text-white">Manage access</button><button data-transfer-rotate="'+app.id+'" class="rounded-xl border border-slate-200 px-4 py-2.5 text-xs">Reset password</button></div></section>').join('')+'</div>';
  if(!apps.length)$('#content').textContent='Create an application to manage its file-transfer services.';
  const edit=(id,rotate)=>{const {app,info}=entries.find(e=>e.app.id===id);modal('Transfer access · '+app.name,
    '<label class="mb-4 flex items-center gap-3 text-sm"><input type="checkbox" name="sftp" '+(info.sftp?'checked':'')+'> Enable SFTP</label><label class="mb-4 flex items-center gap-3 text-sm"><input type="checkbox" name="ftps" '+(info.ftps?'checked':'')+'> Enable FTPS (explicit TLS)</label>'+textarea('allowed_ips','Allowed client IPs or prefixes','Blank allows any client address. Connections are confined to this application workspace.',(info.allowed_ips||[]).join('\n'))+'<p class="text-xs leading-6 text-slate-500">Changing access closes existing transfer sessions. '+(rotate?'This also generates a new password.':'A password is generated when this account is first created.')+'</p>',rotate?'Save and reset password':'Save access',async value=>{
      const result=await api('/v5/apps/'+id+'/services','POST',{sftp:!!value.sftp,ftps:!!value.ftps,rotate,allowed_ips:value.allowed_ips.split(/[\n,]+/).map(s=>s.trim()).filter(Boolean)});$('#dialog').close();await servicesPage();if(result.password)modal('Save your transfer password','<p class="mb-4 text-sm">Username: '+esc(result.username)+'</p><input readonly class="w-full rounded-xl border border-slate-200 p-3 font-mono text-xs" value="'+esc(result.password)+'"><p class="mt-4 text-xs text-slate-500">This password is shown once. It is separate from your panel password.</p>','',null);else toast('Transfer access saved.');
    });};
  document.querySelectorAll('[data-service]').forEach(b=>b.onclick=()=>edit(b.dataset.service,false));document.querySelectorAll('[data-transfer-rotate]').forEach(b=>b.onclick=()=>edit(b.dataset.transferRotate,true));
}
async function programLogs() {
  const apps = await api("/resources/apps");
  if (!apps.length) {
    $("#content").textContent = "Create an application to view its logs.";
    return;
  }
  const saved = sessionStorage.getItem("cg-app");
  let chosen = apps.find(a => a.id === saved)?.id || apps[0].id;
  $("#content").innerHTML = `
    <section class="card overflow-hidden rounded-xl border border-slate-200 bg-white">
      <header class="flex flex-wrap items-center gap-4 p-5">
        <select id="logs-app" aria-label="Application" class="max-w-full rounded-lg border border-slate-200 p-2 text-xs">
          ${apps.map(a => `<option value="${esc(a.id)}" ${a.id === chosen ? "selected" : ""}>${esc(a.name)} · ${esc(a.data.runtime)}</option>`).join("")}
        </select>
        <label class="flex items-center gap-2 text-xs"><input id="logs-live" type="checkbox" checked> Follow logs</label>
        <button id="logs-refresh" class="rounded-lg border border-slate-200 px-3 py-2 text-xs">Refresh</button>
        <span id="logs-state" class="text-xs text-slate-500" role="status">Connecting…</span>
      </header>
      <pre id="program-output" tabindex="0" aria-label="Application output" class="h-[min(56vh,560px)] overflow-auto whitespace-pre-wrap break-words bg-forest p-6 font-mono text-xs leading-6 text-emerald-50"></pre>
      <p class="p-5 text-xs leading-6 text-slate-500">Recent stdout and stderr, up to 200 lines. Open project log files in File manager. Output may contain secrets.</p>
    </section>`;
  const output = $("#program-output"), state = $("#logs-state");
  const follow = $("#logs-live"), button = $("#logs-refresh");
  let unsubscribe, sequence = 0;
  function show(data, sampledAt) {
    if (!output.isConnected) return;
    const pinned = output.scrollHeight - output.scrollTop - output.clientHeight < 40;
    const text = data.output || "No application output yet.";
    if (output.textContent !== text) {
      output.textContent = text;
      if (pinned) output.scrollTop = output.scrollHeight;
    }
    state.textContent = "Updated " + new Date(sampledAt ? sampledAt * 1000 : Date.now()).toLocaleTimeString();
  }
  async function refresh() {
    const request = ++sequence;
    button.disabled = true;
    try {
      const result = await api("/resource/" + chosen + "/logs", "POST", {});
      if (request === sequence) show(result);
    } catch (error) {
      if (request === sequence) state.textContent = error.message;
    } finally {
      if (request === sequence) button.disabled = false;
    }
  }
  function subscribe() {
    ++sequence;
    unsubscribe?.();
    button.disabled = false;
    if (!follow.checked) {
      state.textContent = "Paused";
      return;
    }
    state.textContent = "Connecting…";
    unsubscribe = live.subscribe("logs", (data, sampledAt) => {
      ++sequence;
      button.disabled = false;
      show(data, sampledAt);
    }, {appId: chosen, onError: message => state.textContent = message});
  }
  $("#logs-app").onchange = e => {
    chosen = e.target.value;
    sessionStorage.setItem("cg-app", chosen);
    output.textContent = "";
    subscribe();
    if (!follow.checked) refresh();
  };
  follow.onchange = subscribe;
  button.onclick = refresh;
  subscribe();
}
async function protectionPage(){
  const domains=await api('/resources/domains');
  if(!domains.length){$('#content').innerHTML='<p class="rounded-xl bg-white/70 p-8 text-sm text-slate-500">Add an assigned domain to configure website protection.</p>';return}
  const chosen=sessionStorage.getItem('cgp-protection-domain');const domain=domains.find(d=>d.id===chosen)||domains[0];
  const [config,traffic]=await Promise.all([api('/v5/protection/'+domain.id),api('/v5/protection/'+domain.id+'/traffic').catch(error=>({note:'Traffic statistics unavailable: '+error.message}))]);
  const pick=(name,label,options)=>select(name,label,options);
  const providers=[['off','Disabled'],['local','Local arithmetic challenge'],['turnstile','Cloudflare Turnstile'],['hcaptcha','hCaptcha'],['recaptcha','Google reCAPTCHA v2 checkbox']];
  $('#content').innerHTML='<select id="protection-domain" class="mb-5 rounded-xl border border-slate-200 bg-white/80 p-3 text-sm">'+domains.map(d=>'<option value="'+d.id+'" '+(d.id===domain.id?'selected':'')+'>'+esc(d.name)+'</option>').join('')+'</select><div class="grid gap-6 xl:grid-cols-2"><section class="rounded-2xl border border-white/80 bg-white/75 p-6"><h2 class="mb-5 text-lg font-semibold">'+(current==='captcha'?'Visitor verification':'Request protection')+'</h2><form id="protection-form" class="space-y-4">'+
    (current==='captcha'?pick('captcha','Provider',providers)+input('site_key','Public site key','text','Not needed for the local challenge.',config.site_key||'')+input('secret','Provider secret','password',config.secret_set?'A secret is saved. Leave blank to retain it.':'Stored on the server, never sent to visitors.')+'<p class="rounded-lg bg-amber-50 p-4 text-xs leading-6 text-amber-900">When enabled, visitors must verify before accessing the website. API clients, webhooks, and crawlers cannot solve browser challenges. Leave this disabled for public APIs. Local arithmetic is a basic obstacle; advanced bots can solve it.</p>':
    input('requests_per_second','Requests per second per IP','number','Burst allowance: 40 requests.',config.requests_per_second)+input('connections','Concurrent connections per IP','number','',config.connections)+pick('waf','OWASP Core Rule Set WAF',[['off','Off'],['detect','Detect and log'],['enforce','Block matching requests']])+pick('crawlers','Crawler policy',[['allow','Allow crawlers'],['block_ai','Block known AI user agents'],['block_all','Block common crawler user agents']])+'<label class="flex items-center gap-3 text-sm"><input name="sitemap" type="checkbox" '+(config.sitemap?'checked':'')+'> Publish a sitemap</label>'+'<label class="flex items-center gap-3 text-sm"><input name="sitemap_auto" type="checkbox" '+(config.sitemap_auto?'checked':'')+'> Automatically include observed page paths</label><p class="text-xs text-slate-500">Automatic mapping uses up to 1,000 paths seen by your analytics tracker. Enable only if tracked pages are public; private route names would otherwise be published. Query strings are excluded.</p>'+textarea('sitemap_paths','Sitemap paths','One public path per line. Publishing replaces the panel-served /robots.txt and /sitemap.xml.',(config.sitemap_paths||['/']).join('\n'))+'<p class="text-xs leading-6 text-slate-500">Crawler rules match declared user agents and publish robots.txt. Bots can disguise themselves or ignore robots.txt. Start the WAF in detection mode and check your application before enabling blocking.</p>')+
    '<button class="rounded-xl bg-forest px-5 py-3 text-sm text-white">Save protection</button><p id="protection-result" class="text-xs text-emerald-700" role="status"></p></form></section><section class="rounded-2xl border border-white/80 bg-white/75 p-6"><h2 class="text-lg font-semibold">Recent traffic</h2><div class="my-5 grid grid-cols-3 gap-3">'+[['Requests',traffic.samples||0],['Rejected',traffic.rejected||0],['Server errors',traffic.server_errors||0]].map(([label,value])=>'<div class="rounded-xl bg-emerald-50 p-4"><p class="text-xs text-slate-500">'+label+'</p><p class="mt-2 text-2xl font-semibold">'+value+'</p></div>').join('')+'</div><p class="mb-5 text-xs leading-6 text-slate-500">'+esc(traffic.note)+'</p><div class="space-y-2">'+(traffic.sources||[]).map(r=>'<div class="flex flex-wrap justify-between gap-3 rounded-lg '+(r.unusual?'bg-amber-50':'bg-slate-50')+' p-3 text-xs"><span>'+esc(r.ip)+'</span><span>'+r.requests+' requests · '+r.rejected+' rejected'+(r.unusual?' · Investigate':'')+'</span></div>').join('')+'</div><p class="mt-6 text-xs leading-6 text-slate-500">These controls reduce application abuse. Attacks that saturate the network connection require upstream mitigation.</p></section></div>';
  for(const name of ['site_key','secret']){const field=$('#protection-form [name="'+name+'"]');if(field)field.required=false;}
  // Apply saved selections.
  for(const key of ['captcha','waf','crawlers']){const field=$('#protection-form [name="'+key+'"]');if(field)field.value=config[key]}
  $('#protection-domain').onchange=e=>{sessionStorage.setItem('cgp-protection-domain',e.target.value);protectionPage().catch(e=>toast(e.message))};
  $('#protection-form').onsubmit=async e=>{e.preventDefault();const button=e.target.querySelector('button');button.disabled=true;try{const form=Object.fromEntries(new FormData(e.target));const next={...config,...form};delete next.secret_set;if(current==='protection'){next.requests_per_second=Number(form.requests_per_second);next.connections=Number(form.connections);next.sitemap=!!form.sitemap;next.sitemap_auto=!!form.sitemap_auto;next.sitemap_paths=(form.sitemap_paths||'').split('\n').map(s=>s.trim()).filter(Boolean)}await api('/v5/protection/'+domain.id,'POST',next);$('#protection-result').textContent='Protection saved. Existing visitor passes have been revoked.'}catch(error){toast(error.message)}finally{button.disabled=false}};
}
let finishTour;
function startTour(){
  finishTour?.();
  const steps=[['home','Your overview','Start here to see your applications, domains, and available tools.'],['apps','What is an application?','An application is an isolated workspace with files, a language runtime, and a startup command. A website, API, Telegram bot, or background worker each runs as an application. Domains connect visitors to a web application.'],['domains','Connect a domain','Add an assigned domain and choose the web application it should serve. Point your DNS records at this server or configure your CDN.'],['files','Manage your files','Browse folders, upload your website, and open text files in a separate editor tab. Deleted files move to Trash.'],['ide','Your development workspace','Open code-server to edit your project, use Git, install editor extensions, and run interactive commands.'],['schedules','Automate tasks','Create scheduled commands. The timing helper previews upcoming runs; Run command now executes your command immediately.'],['backup-center','Protect your work','Create full backups and keep an off-site copy. Review the archive and destination before restoring.'],['monitoring','Keep an eye on your site','Check availability and connect Telegram alerts. Analytics needs the tracker installed on your website.']];
  const guidance={databases:'Create a MySQL or PostgreSQL database, copy its credentials into your application, and restrict external access to the IPs or networks that need it.',dns:'Manage DNS records when this server is authoritative. If Cloudflare hosts your DNS, apply records there or export the zone.',services:'Enable SFTP or encrypted FTPS for an application, set allowed source networks, and rotate its transfer password.',mail:'Create domain mailboxes and manage passwords and quotas. Your administrator must configure the mail hostname, trusted certificate and public DNS first.',runtimes:'Choose a runtime track or an available official image tag. Switching briefly restarts the application; test code and dependencies before discarding the previous runtime.',terminal:'Run application commands with live output. Tab completes installed commands, arrow keys recall history, and clear resets the display. Use the IDE for interactive programs.','program-logs':'Select an application to watch its stdout and stderr. Configure your framework to write errors there so hidden failures appear here.',analytics:'Install the generated tracker to see page views, estimated unique IPs and click hotspots. Privacy settings can reduce what is collected.',certificates:'Issue and renew HTTPS certificates, choose HTTP or DNS verification, and export records for your CDN provider.',integrations:'Connect backup storage, Telegram alerts, DNS providers or SOCKS5 proxies. Secrets stay private and can be replaced later.',egress:'Route an application through a SOCKS5 gateway. Applying the change restarts the application; administrators can lock its proxy policy.',jobs:'Check queued and running operations here. A queued backup, certificate or IDE installation is not finished until its job succeeds.',protection:'Start the WAF in detection mode, inspect traffic and then enable blocking. Set per-IP request limits and optional crawler or sitemap policies.',captcha:'Choose local arithmetic verification, Cloudflare Turnstile, hCaptcha or reCAPTCHA. Site-wide verification can affect API clients and webhooks.',security:'Review the available isolation, access and traffic protections, and understand their operating limits.',users:'Create accounts, assign permitted domains and set RAM, CPU and workspace disk budgets. Disabling an account revokes its access.',blocks:'Block an individual IP or CIDR range. Read the displayed first and last address to avoid blocking your own management network.','admin-api':'Create scoped expiring administrator tokens and explore endpoint examples. Store each token privately; it is shown only once.',updates:'Control automatic stable-release updates, check for a release or apply one manually. Background jobs must finish before an update starts.',audit:'Review account and provisioning changes to investigate unexpected activity.',docs:'Read the bundled user guides, mail setup instructions and administrator API reference.'};
  for(const link of document.querySelectorAll('[data-nav]')){const key=link.dataset.nav;if(!steps.some(s=>s[0]===key)&&pages[key])steps.push([key,pages[key][0],guidance[key]||pages[key][1]]);}
  steps.push(['settings','Your account','Open the account menu to change your password, configure authenticator MFA, save recovery codes, or sign out.']);
  let step=0,highlight=null;const card=document.createElement('section');card.id='cgp-tour';card.setAttribute('role','dialog');card.setAttribute('aria-label','Workspace guide');card.className='fixed bottom-5 left-5 right-5 z-50 rounded-2xl border border-white/80 bg-white/95 p-6 shadow-2xl backdrop-blur-xl motion-safe:animate-enter md:bottom-auto md:left-72 md:right-auto md:top-24 md:w-96';document.body.append(card);
  const end=()=>{highlight?.classList.remove('ring-2','ring-emerald-400');card.remove();document.removeEventListener('keydown',keys);finishTour=null};
  finishTour=end;
  const draw=()=>{highlight?.classList.remove('ring-2','ring-emerald-400');const [page,title,description]=steps[step];highlight=page==='settings'?document.querySelector('#account-menu'):document.querySelector('[data-nav="'+page+'"]');highlight?.classList.add('ring-2','ring-emerald-400');highlight?.scrollIntoView({block:'nearest'});card.innerHTML='<p class="text-xs font-medium text-emerald-700">WORKSPACE GUIDE · '+(step+1)+' / '+steps.length+'</p><h2 class="mt-3 text-lg font-semibold">'+esc(title)+'</h2><p class="mt-3 text-sm leading-6 text-slate-600">'+esc(description)+'</p><div class="mt-5 flex items-center gap-3"><button data-tour="skip" class="mr-auto text-xs text-slate-500">Close guide</button><button data-tour="back" class="rounded-lg border border-slate-200 px-3 py-2 text-xs" '+(step?'':'disabled')+'>Back</button><button data-tour="next" class="rounded-lg bg-forest px-4 py-2 text-xs text-white">'+(step===steps.length-1?'Finish':'Next')+'</button></div>';card.querySelector('[data-tour="skip"]').onclick=end;card.querySelector('[data-tour="back"]').onclick=()=>{step--;draw()};card.querySelector('[data-tour="next"]').onclick=()=>{if(++step===steps.length)end();else draw()};card.querySelector('[data-tour="next"]').focus()};
  const keys=e=>{if(e.key==='Escape'){end();return}if(e.key==='Tab'){const buttons=[...card.querySelectorAll('button:not(:disabled)')];if(e.shiftKey&&document.activeElement===buttons[0]){e.preventDefault();buttons.at(-1).focus()}else if(!e.shiftKey&&document.activeElement===buttons.at(-1)){e.preventDefault();buttons[0].focus()}}};document.addEventListener('keydown',keys);draw();
}
document.addEventListener('click',e=>{if(e.target.closest('[data-help-tour]'))startTour();if(e.target.closest('[data-help-app]'))modal('What is an application?','<p class="text-sm leading-7 text-slate-600">An application is your project: its files, language runtime, environment variables, and startup command. It runs in an isolated container without host root access. Use a web application for a website or API, or a worker for a Telegram bot and background processing. A domain directs visitors to a web application. Databases are managed separately and connected using credentials in your application configuration.</p>','',null)});
const tool = (page, title, subtitle, icon) =>
  `<a class="tool group flex items-center gap-3 rounded-lg p-3 text-left transition motion-reduce:transition-none hover:bg-[#f3f7f0] [&_strong]:block [&_strong]:text-[11px] [&_strong]:font-medium [&_small]:mt-1 [&_small]:block [&_small]:text-[10px] [&_small]:text-slate-400" href="#${page}"><span class="tool-icon flex size-10 shrink-0 items-center justify-center rounded-xl border border-slate-200/70 bg-white text-emerald-700/70 transition group-hover:border-emerald-200 group-hover:bg-white group-hover:text-emerald-700">${glyph(pages[page][2], "size-5")}</span><span><strong>${title}</strong><small>${subtitle}</small></span></a>`;
function toolGroup(title, items) {
  return `<section class="card mb-5 overflow-hidden rounded-xl border border-slate-200/70 bg-white shadow-xs"><div class="card-head flex items-center justify-between gap-3 border-b border-slate-100 px-5 py-4 [&_h3]:text-[12px] [&_h3]:font-semibold [&_small]:text-[9px] [&_small]:font-medium [&_small]:tracking-wider [&_small]:text-slate-400"><h3>${title}</h3><small>${items.length} TOOLS</small></div><div class="tools-grid grid grid-cols-1 gap-1 p-3 sm:grid-cols-3">${items.map((i) => tool(...i)).join("")}</div></section>`;
}
async function dashboard() {
  const budget=await api("/v5/users/"+me.id+"/budget");
  const d = await api("/overview");
  if (current !== "home") return;
  const c = d.counts;
  const memory = d.host.memory || [];
  const total = parseInt((memory[0] || "").split(":")[1]) || 0;
  const available = parseInt((memory[2] || "").split(":")[1]) || 0;
  const used = total ? Math.round(((total - available) / total) * 100) : 0;
  $("#content").innerHTML =
    `<div class="stats mb-7 grid grid-cols-2 gap-3 xl:grid-cols-4 xl:gap-4">${[
      ["Applications", c.apps || 0, "Ready for your next idea", "boxes"],
      ["Domains", c.domains || 0, "Connected to your workspace", "globe"],
      [
        "Databases",
        c.databases || 0,
        "Isolated database identities",
        "database",
      ],
      ["Backups", c.backups || 0, "Application snapshots", "archive"],
    ]
      .map(
        ([label, n, sub, icon]) =>
          `<div class="stat group rounded-xl border border-slate-200/70 bg-white p-5 shadow-xs motion-safe:animate-enter transition motion-reduce:transition-none hover:border-emerald-200"><div class="stat-label flex items-center justify-between text-[11px] font-medium text-slate-400 [&_i]:rounded-lg [&_i]:bg-[#f1f5ee] [&_i]:p-2 [&_i]:text-emerald-700/70">${label}<i>${glyph(icon, "size-5")}</i></div><div class="stat-number mb-1 mt-3 text-[32px] font-medium leading-tight tracking-tight text-slate-800">${n}</div><small class="text-[10px] text-slate-400">${sub}</small></div>`,
      )
      .join(
        "",
      )}</div><div class="dashboard-grid grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_280px]"><div><div class="welcome-card relative mb-6 flex min-h-56 items-center overflow-hidden rounded-xl bg-forest p-6 text-white sm:p-7 [&_h2]:relative [&_h2]:z-10 [&_h2]:mb-3 [&_h2]:max-w-80 [&_h2]:text-[25px] [&_h2]:font-medium [&_h2]:tracking-tight [&_p]:relative [&_p]:z-10 [&_p]:text-xs [&_p]:leading-6 [&_p]:text-emerald-50/45 [&_.eyebrow]:text-mint [&_a]:relative [&_a]:z-10"><div><div class="eyebrow mb-2 text-[9px] font-semibold tracking-[.18em] text-slate-400">BUILD SOMETHING GREAT</div><h2>Welcome back, ${esc(me.username)}.</h2><p>Your next website, API, or bot starts here.<br>Give your ideas a place to grow.</p><a href="#apps" class="mt-5 inline-flex items-center gap-3 rounded-lg bg-mint px-4 py-2.5 text-xs font-medium text-forest transition motion-reduce:transition-none hover:bg-lime-200"><img class="size-6 object-contain" src="/assets/deploy.png" alt="">Deploy an application ${glyph("arrow-up-right", "size-4")}</a></div><img class="hidden sm:block absolute -right-5 top-0 size-52 object-contain opacity-90 sm:right-0 sm:size-60" src="/assets/deploy.png" alt=""></div><input id="tool-search" class="search-tools mb-6 w-full rounded-xl border border-slate-200/70 bg-white px-5 py-3.5 text-xs outline-none transition placeholder:text-slate-400 focus:border-emerald-400 focus:ring-4 focus:ring-emerald-50" placeholder="Search your tools — domains, databases, terminal…" aria-label="Find a tool">${toolGroup(
      "Applications & files",
      [
        ["apps", "Application manager", "Deploy websites & bots"],
        ["files", "File manager", "Browse your workspace"],
        ["terminal", "Terminal", "Packages & commands"],
        ["backup-center", "Full backups", "Files, SQL & remote storage"],
        ["schedules", "Scheduled tasks", "Automate your work"],
        ["apps", "Runtime catalog", "Python, PHP, Java & more"],
      ],
    )}${toolGroup("Domains & databases", [
      ["domains", "Domains", "Assign & connect"],
      ["dns", "DNS zone editor", "A, AAAA, MX, TXT & more"],
      ["certificates", "SSL / TLS & CDN", "Certificates & DNS export"],
      ["databases", "MySQL databases", "Create & manage"],
      ["databases", "PostgreSQL databases", "SQL for your apps"],
      ["databases", "Remote database access", "Control access by IP"],
    ])}${toolGroup("Monitoring & automation", [
      ["monitoring", "Website monitoring", "Uptime & Telegram alerts"],
      ["analytics", "Website analytics", "Visitors, heatmaps & SEO"],
      ["integrations", "Integrations", "Telegram, S3 & SSH"],
      ["egress", "Outgoing traffic", "Application SOCKS routing"],
      ["jobs", "Background jobs", "Progress & delivery results"],
      ["backups", "Legacy snapshots", "Workspace-only archives"],
    ])}${toolGroup("Security & administration", [
      ["security", "Security center", "View active protections"],
      [
        me.role === "admin" ? "blocks" : "settings",
        "Access controls",
        "IP rules & account access",
      ],
      [
        me.role === "admin" ? "users" : "settings",
        "Account manager",
        "Users & permissions",
      ],
      ["audit", "Activity log", "Review recent changes"],
      ["settings", "Account settings", "Password & session"],
      ["security", "Resource isolation", "Containers & permissions"],
    ])}</div><aside class="dashboard-aside grid gap-0 sm:grid-cols-2 sm:gap-5 xl:block"><section class="card mb-5 overflow-hidden rounded-xl border border-slate-200/70 bg-white shadow-xs aside-card p-5 [&_h3]:mb-4 [&_h3]:text-[12px] [&_h3]:font-semibold [&_p]:mb-4 [&_p]:text-xs [&_p]:text-slate-400"><h3>Server information</h3><div class="server-meta flex items-center gap-3 border-b border-slate-100 pb-4 [&_b]:block [&_b]:text-xs [&_b]:font-medium [&_small]:text-[10px] [&_small]:text-slate-400"><span class="server-symbol flex size-10 items-center justify-center rounded-xl border border-slate-200 bg-slate-50 text-slate-500">${glyph("server", "size-5")}</span><div><b>CGPanel host</b><small>${d.host.agent === "online" ? "Agent connected" : "Tenant workspace"}</small></div></div><div class="detail-line mt-4 flex justify-between gap-2 text-[11px] text-slate-400 [&_strong]:font-medium [&_strong]:text-slate-600"><span>Account</span><strong>${me.role === "admin" ? "Administrator" : "Tenant"}</strong></div><div class="detail-line mt-4 flex justify-between gap-2 text-[11px] text-slate-400 [&_strong]:font-medium [&_strong]:text-slate-600"><span>Panel version</span><strong>${esc(d.version)} alpha</strong></div><div class="detail-line mt-4 flex justify-between gap-2 text-[11px] text-slate-400 [&_strong]:font-medium [&_strong]:text-slate-600"><span>Control plane</span><strong>Rust / Axum</strong></div>${total ? `<div class="meter mt-5"><div class="meter-label flex justify-between text-[11px] text-slate-400 [&_b]:font-medium [&_b]:text-emerald-700"><span>Host memory</span><b>${used}%</b></div><div class="meter-track mt-2 h-1.5 overflow-hidden rounded-full bg-slate-100"><div class="meter-fill h-full rounded-full bg-emerald-600" data-percent="${used}"></div></div></div><div class="detail-line mt-4 flex justify-between gap-2 text-[11px] text-slate-400 [&_strong]:font-medium [&_strong]:text-slate-600"><span>Load average</span><strong>${esc(String(d.host.load).split(" ").slice(0, 3).join(" / "))}</strong></div>` : ""}<div class="notice-line mt-5 border-t border-slate-100 pt-4 text-[10px] text-emerald-600">● ${d.host.agent === "online" ? "Host agent online" : "Account connected"}</div></section><section class="card mb-5 overflow-hidden rounded-xl border shadow-xs security-card relative overflow-hidden border-emerald-200/50 bg-[#edf4e8] p-5 [&_h3]:relative [&_h3]:max-w-40 [&_h3]:text-lg [&_h3]:font-medium [&_h3]:leading-snug [&_h3]:text-forest [&_p]:relative [&_p]:mb-5 [&_p]:mt-3 [&_p]:text-[11px] [&_p]:text-emerald-900/45 [&_a]:relative [&_a]:text-[11px] [&_a]:font-medium [&_a]:text-emerald-800"><img class="absolute -right-5 -top-5 size-32 object-contain opacity-90" src="/assets/security.png" alt=""><div class="eyebrow mb-2 text-[9px] font-semibold tracking-[.18em] text-slate-400 relative">SECURITY BY DESIGN</div><h3>Separate spaces.<br>Clear boundaries.</h3><p>Rootless application containers, tenant permissions, and a restricted provisioning service.</p><a href="#security"><span class="inline-flex items-center gap-2"><img class="size-6 object-contain" src="/assets/security.png" alt="">Explore your security controls ${glyph("arrow-up-right", "size-3.5")}</span></a></section><section class="card mb-5 overflow-hidden rounded-xl border border-slate-200/70 bg-white shadow-xs"><div class="card-head flex items-center justify-between gap-3 border-b border-slate-100 px-5 py-4 [&_h3]:text-[12px] [&_h3]:font-semibold [&_small]:text-[9px] [&_small]:font-medium [&_small]:tracking-wider [&_small]:text-slate-400"><h3>Recent activity</h3><a href="#audit"><small>VIEW ALL ↗</small></a></div><div class="events px-5 py-1">${
      d.events
        .slice(0, 5)
        .map(
          (e) =>
            `<div class="event flex items-center gap-3 border-b border-slate-100 py-3.5 last:border-b-0 [&_b]:block [&_b]:text-[11px] [&_b]:font-medium [&_small]:text-[9px] [&_small]:text-slate-400"><span class="event-dot flex size-7 shrink-0 items-center justify-center rounded-full bg-emerald-50 text-emerald-600">${glyph("activity", "size-3")}</span><div><b>${esc(e.action.replaceAll("_", " "))}</b><small>${esc(e.actor)} · ${esc(e.created)} UTC</small></div></div>`,
        )
        .join("") ||
      '<p class="empty flex flex-col items-center px-5 py-16 text-center [&_h3]:mb-2 [&_h3]:text-lg [&_h3]:font-medium [&_p]:mb-6 [&_p]:text-sm [&_p]:text-slate-400">No activity yet.</p>'
    }</div></section></aside></div>`;
  $("#content").insertAdjacentHTML("afterbegin",budgetSummary(budget));
  $("#tool-search").oninput = (e) =>
    document
      .querySelectorAll(".tool")
      .forEach(
        (t) =>
          (t.hidden = !t.textContent
            .toLowerCase()
            .includes(e.target.value.toLowerCase())),
      );
  document
    .querySelectorAll("[data-percent]")
    .forEach((e) =>
      e.classList.add(
        [
          "w-0",
          "w-[10%]",
          "w-[20%]",
          "w-[30%]",
          "w-[40%]",
          "w-[50%]",
          "w-[60%]",
          "w-[70%]",
          "w-[80%]",
          "w-[90%]",
          "w-full",
        ][Math.min(10, Math.round(Number(e.dataset.percent) / 10))],
      ),
    );
}
function ownerName(id) {
  return (
    userList.find((u) => u.id === id)?.username ||
    (id === me.id ? me.username : id.slice(0, 10))
  );
}
function empty(kind) {
  const [label,help,action] = {
    apps: ["No applications yet", "Start a website, API or background worker in an isolated workspace.", "Create application"],
    domains: me.role === "admin"
      ? ["No domains yet", "Assign a hostname to an account and connect it to an application or the welcome page.", "Assign domain"]
      : ["No assigned domains", "Ask your administrator to assign a domain before adding subdomains."],
    databases: ["No databases yet", "Create a MariaDB or PostgreSQL database. Save the credentials when they appear.", "Create database"],
    dns: ["No DNS records", "Add a record for an assigned domain and publish it on this nameserver.", "Add record"],
    schedules: ["No scheduled tasks", "Choose an application and a time zone to run recurring commands.", "Schedule task"],
    backups: ["No snapshots yet", "Create a local snapshot of your application files before making changes.", "Create snapshot"],
    blocks: ["No addresses blocked", "Add an IP address or CIDR range to deny access at the firewall.", "Block IP"],
  }[kind];
  return `<div class="card page-empty">
    ${glyph(pages[kind][2], "size-6")}
    <h3>${label}</h3><p>${help}</p>
    ${action ? `<button class="primary" data-create="${kind}">${glyph("plus","size-4")}${action}</button>` : ""}
  </div>`;
}

// Match only information already visible to the current account.
function filterRows(table, label) {
  const list = [...table.tBodies[0].rows];
  const container = table.parentElement;
  container.classList.add("resource-table");
  container.insertAdjacentHTML("beforebegin", `<div class="resource-tools">
    <input type="search" aria-label="Filter ${esc(label)}" placeholder="Filter ${esc(label)}">
    <span role="status"></span>
  </div>`);
  const tools = container.previousElementSibling;
  const headings = [...table.tHead.rows[0].cells].map(cell => cell.textContent);
  for (const row of list) {
    [...row.cells].forEach((cell, i) => cell.dataset.label = headings[i]);
  }
  const search = tools.querySelector("input");
  function apply() {
    const query = search.value.trim().toLowerCase();
    let matches = 0;
    for (const row of list) {
      row.hidden = ![...row.cells].some(cell => !cell.querySelector(".table-actions") && cell.textContent.toLowerCase().includes(query));
      if (!row.hidden) matches++;
    }
    tools.querySelector("span").textContent = matches ? `${matches} of ${list.length}` : "No matches";
    container.hidden = !matches;
  }
  search.oninput = apply;
  apply();
}
async function resourcePage(kind) {
  const rows = await load(kind);
  if (current !== kind) return;
  if (kind === "apps") {
    if (rows.length) allocations.applications(rows);
    else $("#content").innerHTML = empty(kind);
    return;
  }
  const applicationNames = new Map();
  if (rows.length && ["domains", "schedules"].includes(kind)) {
    const applications = await api("/resources/apps").catch(() => []);
    if (current !== kind) return;
    for (const app of applications) applicationNames.set(app.id, app.name);
  }
  if(kind==='domains') {const parent=r=>rows.filter(p=>p.owner===r.owner&&r.name.endsWith('.'+p.name)).sort((a,b)=>a.name.length-b.name.length)[0];rows.sort((a,b)=>(parent(a)?.name||a.name).localeCompare(parent(b)?.name||b.name)||a.name.length-b.name.length);for(const row of rows)row.parent=parent(row)?.name;}
  const notices = {
    domains:
      "Administrators assign a domain to an account. Tenants can then create subdomains within their assigned domains. Point DNS to this server before requesting a certificate.",
    databases:
      "Save credentials when creating a database. Remote access requires TLS and an allowed IP or CIDR. Within a container, localhost points to that container.",
    dns: "Changes update the local authoritative DNS service. Delegate your domain at its registrar to use this server’s nameserver, including glue records when needed.",
    backups:
      "Backups contain application files. Database dumps, off-server copies, and automatic retention are not included. Restoring stops and restarts the linked application.",
    schedules:
      "Hourly, daily, and weekly jobs run inside the selected application container. The application must be running; each command is limited to 25 seconds.",
    blocks:
      "These rules block individual IPs or CIDR prefixes. Check the selected range carefully before blocking a network you use for administration.",
  };
  let html = notices[kind]
    ? `<div class="info-box mb-5 rounded-xl border border-emerald-100 bg-emerald-50/60 px-5 py-4 text-xs leading-6 text-emerald-900/65">${notices[kind]}</div>`
    : "";
  if (!rows.length) {
    if (kind === "domains" && me.role !== "admin") $("#page-action").hidden = true;
    $("#content").innerHTML = empty(kind);
    return;
  }
  const cols = {
    domains: ["Domain", "Application", "Owner", "Actions"],
    databases: ["Database", "Engine / port", "Storage", "Allowed IPs", "Actions"],
    dns: ["Record", "Type / TTL", "Value", "Actions"],
    schedules: ["Task", "Schedule", "Application", "Actions"],
    backups: ["Snapshot", "Size", "Created", "Actions"],
    blocks: ["IP address", "Owner", "Created", "Actions"],
  }[kind];
  html += `<div class="card mb-5 overflow-hidden rounded-xl border border-slate-200/70 bg-white shadow-xs table-wrap overflow-x-auto"><table class="data-table w-full border-collapse whitespace-nowrap text-left [&_th]:bg-slate-50/70 [&_th]:px-5 [&_th]:py-3.5 [&_th]:text-[9px] [&_th]:font-medium [&_th]:uppercase [&_th]:tracking-wider [&_th]:text-slate-400 [&_td]:border-t [&_td]:border-slate-100 [&_td]:px-5 [&_td]:py-5 [&_td]:text-xs [&_td_small]:mt-1 [&_td_small]:block [&_td_small]:max-w-48 [&_td_small]:truncate [&_td_small]:text-[10px] [&_td_small]:text-slate-400 [&_tbody_tr]:transition [&_tbody_tr:hover]:bg-slate-50/50"><thead><tr>${cols.map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>${rows
    .map((r) => {
      let d = r.data;
      let cells = [];
      let actions = [];
      if (kind === "domains") {
        cells = [
          `<b>${r.parent?"↳ ":""}${esc(r.name)}</b><small>${r.parent?"Subdomain of "+esc(r.parent):"Assigned domain"}</small>`,
          esc(applicationNames.get(d.app_id) || d.app_id?.slice(0, 12) || "Welcome page"),
          esc(ownerName(r.owner)),
        ];
        actions = [["tls", "Enable HTTPS"]];
      }
      if (kind === "databases") {
        cells = [
          `<b>${esc(r.name)}</b><small>${esc(d.database)}</small>`,
          `${esc(d.engine)} / ${esc(d.port)}`,
          `<span data-database-size="${r.id}" aria-live="polite">Loading…</span>`,
          esc((d.allowed_ips || []).join(", ") || "Local only"),
        ];
        actions = [["access", "Access rules"]];
      }
      if (kind === "dns") {
        cells = [
          `<b>${esc(r.name)}</b><small>${esc(d.zone)}</small>`,
          `${esc(d.type)} / ${esc(d.ttl)}s`,
          esc(d.value),
        ];
      }
      if (kind === "schedules") {
        cells = [
          esc(r.name),
          esc(d.schedule) + " · " + esc(d.timezone || "UTC"),
          esc(applicationNames.get(d.app_id) || d.app_id?.slice(0, 12)),
        ];
        actions = [["status", "Run history"], ["test-cron", "Run now"]];
      }
      if (kind === "backups") {
        cells = [
          esc(r.name || r.id.slice(0, 12)),
          formatSize(d.bytes),
          esc(r.created),
        ];
        actions = [["restore", "Restore"]];
      }
      if (kind === "blocks") {
        cells = [esc(r.name), esc(ownerName(r.owner)), esc(r.created)];
      }
      return `<tr>${cells.map((c) => `<td>${c}</td>`).join("")}<td><div class="table-actions flex items-center gap-1.5 [&_button]:px-2.5 [&_button]:py-2 [&_button]:text-[10px]">${actions.map(([a, label]) => `<button class="secondary inline-flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-slate-200 bg-white px-3.5 py-2.5 text-xs font-medium text-slate-600 transition motion-reduce:transition-none hover:border-emerald-200 hover:bg-emerald-50/50 disabled:opacity-50" data-action="${a}" data-id="${r.id}">${glyph({ inspect: "activity", start: "play", stop: "square", restart: "refresh-cw", logs: "logs", "open-terminal": "terminal", tls: "lock-keyhole", access: "key-round", restore: "archive" }[a] || "arrow-up-right", "size-3.5")} ${label}</button>`).join("")}<button class="danger inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-red-100 bg-red-50/60 px-3 py-2 text-xs text-red-500 transition motion-reduce:transition-none hover:bg-red-100" data-delete="${r.id}">${glyph("trash", "size-3.5")} Delete</button></div></td></tr>`;
    })
    .join("")}</tbody></table></div>`;
  $("#content").innerHTML = html;
  if (kind !== "apps") filterRows($("#content table"), pages[kind][0].toLowerCase());
  if(kind==='databases'){
    const content=$('#content');const queue=[...rows];
    const worker=async()=>{while(queue.length){const r=queue.shift(),el=content.querySelector('[data-database-size="'+r.id+'"]');try{const value=await api('/databases/'+r.id+'/size');if(!el?.isConnected)return;el.textContent=formatStorage(value.bytes);el.title=Number(value.bytes).toLocaleString()+' bytes'+(value.estimated?' · engine estimate':' · includes database overhead');}catch(error){if(el?.isConnected){el.textContent='Unavailable';el.title=error.message;}}}};
    await Promise.all(Array.from({length:Math.min(3,rows.length)},worker));
  }
}
function formatSize(n) { return n==null?"—":formatStorage(n); }

const input = (name, label, type = "text", help = "", value = "") =>
  `<label class="grid gap-2 text-xs font-medium text-slate-700">${label}<input class="w-full min-w-0 rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-100" name="${name}" type="${type}" value="${esc(value)}" ${type === "password" ? 'autocomplete="new-password"' : ""} required>${help ? `<small class="text-xs font-normal leading-6 text-slate-500">${help}</small>` : ""}</label>`;
const textarea = (name, label, help = "", value = "") =>
  `<label class="grid gap-2 text-xs font-medium text-slate-700">${label}<textarea class="min-h-28 w-full min-w-0 rounded-xl border border-slate-200 bg-white px-4 py-3 font-mono text-sm outline-none focus:border-emerald-500" name="${name}" spellcheck="false">${esc(value)}</textarea>${help ? `<small class="text-xs font-normal leading-6 text-slate-500">${help}</small>` : ""}</label>`;
const select = (name, label, options, help = "") =>
  `<label class="grid gap-2 text-xs font-medium text-slate-700">${label}<select class="w-full min-w-0 rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm outline-none focus:border-emerald-500" name="${name}">${options.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join("")}</select>${help ? `<small class="text-xs font-normal leading-6 text-slate-500">${help}</small>` : ""}</label>`;
function ownerField() {
  return me.role === "admin"
    ? select(
        "owner",
        "Account",
        userList.filter((u) => u.enabled).map((u) => [u.id, u.username]),
      )
    : "";
}
function modal(title, fields, submit, handler) {
  $("#dialog-title").textContent = title;
  $("#dialog-fields").innerHTML = fields;
  $("#dialog-error").textContent = "";
  $("#dialog-submit").textContent = submit;
  $("#dialog-submit").classList.toggle("destructive", /^(delete|drop|erase|purge|remove|empty|revoke)/i.test(submit));
  $("#dialog-submit").hidden = !handler;
  $("#dialog-submit").disabled = false;
  $("#cancel-dialog").textContent = handler ? "Cancel" : "Close";
  $("#dialog-form").onsubmit = async (e) => {
    e.preventDefault();
    if (!handler) return;
    const b = $("#dialog-submit");
    b.disabled = true;
    $("#dialog-error").textContent = "";
    try {
      await handler(Object.fromEntries(new FormData(e.target)));
    } catch (e) {
      $("#dialog-error").textContent = e.message;
      $("#dialog-error").scrollIntoView({block: "nearest"});
    } finally {
      b.disabled = false;
    }
  };
  const schedule=$('[name="schedule"]',$('#dialog-fields'));
    if(schedule){
      const helper=document.createElement('div');helper.className='mb-5 rounded-xl border border-emerald-100 bg-emerald-50/60 p-4 text-xs';
      helper.innerHTML='<label class="block">Quick schedule<select id="cron-preset" class="my-2 w-full rounded-lg border border-slate-200 bg-white p-2"><option value="">Custom expression</option><option value="*/5 * * * *">Every 5 minutes</option><option value="0 * * * *">Every hour</option><option value="0 0 * * *">Every day at midnight</option><option value="0 9 * * 1">Every Monday at 09:00</option><option value="0 0 1 * *">First day of each month</option></select></label><p class="text-slate-500">Fields: minute · hour · day of month · month · weekday. Times use the selected timezone.</p><button type="button" id="cron-preview" class="mt-3 rounded-lg bg-forest px-3 py-2 text-white">Show next 5 runs</button><ol id="cron-dates" class="mt-3 space-y-1"></ol><button type="button" id="cron-test" class="mt-3 rounded-lg border border-slate-300 px-3 py-2">Run command now</button><p class="mt-2 text-slate-500">Runs immediately and can change files or data, just like a scheduled run. Limited to 25 seconds.</p><pre id="cron-output" class="mt-3 max-h-60 overflow-auto whitespace-pre-wrap"></pre>';
      schedule.closest('label').after(helper);
      $('#cron-preset').onchange=e=>{if(e.target.value)schedule.value=e.target.value};
      $('#cron-preview').onclick=async()=>{try{const tz=$('[name="timezone"]').value;const result=await api('/v2/cron-preview','POST',{schedule:schedule.value,timezone:tz});$('#cron-dates').textContent=result.next.map(t=>new Date(t*1000).toLocaleString(undefined,{timeZone:tz})+' '+tz).join(' · ')}catch(e){$('#cron-dates').textContent=e.message}};
      $('#cron-test').onclick=async e=>{const button=e.currentTarget;button.disabled=true;try{const app=$('[name="app_id"]').value,command=$('[name="command"]').value;if(!command.trim())throw new Error('Enter a command first.');const result=await api('/resource/'+app+'/terminal','POST',{command});$('#cron-output').textContent=result.output||'(No output)'}catch(e){$('#cron-output').textContent=e.message}finally{button.disabled=false}};
    }
    document.querySelectorAll('#dialog-fields [name="allowed_ips"], #dialog-fields [data-ip-range]').forEach(field=>{
      const hint=document.createElement('p');hint.className='my-2 text-xs leading-6 text-slate-500';hint.setAttribute('aria-live','polite');field.after(hint);field.placeholder='10.10.10.0/24, 2001:db8::1';let timer;
      field.addEventListener('input',()=>{clearTimeout(timer);timer=setTimeout(async()=>{const value=field.value;try{const rows=await api('/v5/network-range','POST',{value});if(field.value===value)hint.textContent=rows.map(r=>r.error?r.input+': '+r.error:'From '+r.first+' till '+r.last).join(' · ')}catch(e){hint.textContent=e.message}},250)});
      hint.textContent='Enter individual IPs or CIDR prefixes.'+(current==='databases'?' MariaDB supports IPv4 prefixes and individual IPv6 addresses; PostgreSQL supports both.':'');
    });
    const budgetTarget = $("#create-budget");
    if (budgetTarget) allocations.watchBudget(budgetTarget, $('#dialog-fields [name="owner"]'));
    $("#dialog").showModal();
    $("#dialog").scrollTop = 0;
    $("#dialog-fields :is(input:not([type=hidden]), select, textarea):enabled")?.focus({preventScroll: true});
}
$("#dialog").oncancel = event => {
  if ($("#dialog-submit").disabled) event.preventDefault();
};
$("#close-dialog").onclick = $("#cancel-dialog").onclick = () => {
  if (!$("#dialog-submit").disabled) $("#dialog").close();
};
async function create(kind = current) {
  try {
    let fields = "";
    if (me.role === "admin") userList = await api("/users");
    if (["domains", "schedules", "backups"].includes(kind)) await load("apps");
    if (kind === "dns" && !(await load("domains")).length)
      throw new Error("Assign a domain in Domains before creating a DNS record.");
    if (["schedules", "backups"].includes(kind) && !resources.apps.length)
      throw new Error("Create an application before configuring its tasks or snapshots.");
    const apps = () =>
      resources.apps.map((a) => [a.id, `${a.name} (${ownerName(a.owner)})`]);
    if (kind === "users") {
      fields =
        input(
          "username",
          "Username",
          "text",
          "Lowercase letters, numbers, and underscores.",
        ) +
        input("password", "Password", "password", "At least 14 characters.") +
        input(
          "quota",
          "Maximum resources per type",
          "number",
          "Applies to applications, domains, databases, and other resource types.",
          "10",
        ) +
        textarea(
          "allowed_ips",
          "Panel IP restrictions",
          "One CIDR per line; leave blank for unrestricted source addresses.",
        );
    } else {
      fields = ownerField();
      if (kind === "apps")
        fields +=
          input("name", "Application name") +
          select("runtime", "Runtime", [
            ["python", "Python 3.13"],
            ["php", "PHP 8.4"],
            ["node", "Node.js 22"],
            ["java", "Java 21"],
            ["rust", "Rust"],
            ["static", "Static website"],
          ]) +
          input("version", "Runtime version (optional)", "text", "Leave blank for the starter version, or use a supported track / official tag such as tag:3.14-slim-bookworm for Python. PHP custom tags must use FPM. Availability depends on the official image registry.").replace(" required", "") +
          select("mode", "Workload", [
            ["web", "Website / API / webhook"],
            ["worker", "Background worker / Telegram polling bot"],
            ["private", "Private service · no public access"],
          ]) +
          textarea(
            "command",
            "Start command",
            "Leave empty for a working starter. Listen on 0.0.0.0 and your chosen container port. Port 443 is HTTP behind Nginx TLS termination. Private services share an account-only network.",
          ) +
          textarea(
            "env",
            "Environment variables (JSON)",
            'Example: {"BOT_TOKEN":"your-token"}. Values are sent to the container and omitted from panel resource responses.',
            "{}",
          );
      if (kind === "apps") fields +=
        input("container_port", "Application listening port", "number", "80, 443, 8080, or another port.", "8080") +
        '<div id="create-budget" class="mt-4"></div>' + allocations.fields();
      if (kind === "domains")
        fields +=
          input(
            "name",
            "Domain name",
            "text",
            "Example: example.com or api.example.com",
          ) +
          select("app_id", "Connected application", [
            ["", "Welcome page"],
            ...apps(),
          ]);
      if (kind === "databases")
        fields +=
          input("name", "Database label") +
          select("engine", "Engine", [
            ["mysql", "MySQL compatible (MariaDB)"],
            ["postgresql", "PostgreSQL"],
          ]) +
          textarea(
            "allowed_ips",
            "External IP allowlist",
            "One IP address or CIDR prefix per line. Blank means local only.",
          );
      if (kind === "dns")
        fields +=
          select(
            "domain_id",
            "Domain",
            resources.domains.map((d) => [
              d.id,
              `${d.name} (${ownerName(d.owner)})`,
            ]),
          ) +
          input(
            "name",
            "Record name",
            "text",
            "Use @ for the zone apex.",
            "@",
          ) +
          select(
            "type",
            "Record type",
            ["A", "AAAA", "CNAME", "MX", "TXT", "NS"].map((x) => [x, x]),
          ) +
          input("value", "Value", "text", "MX example: 10 mail.example.com") +
          input("ttl", "TTL (seconds)", "number", "", "300");
      if (kind === "schedules")
        fields +=
          input("name", "Task name") +
          select("app_id", "Application", apps()) +
          input(
            "schedule",
            "Crontab expression",
            "text",
            "Minute hour day-of-month month day-of-week. Supports *, ranges, lists, and steps.",
            "0 * * * *",
          ) +
          input(
            "timezone",
            "Timezone",
            "text",
            "IANA timezone, such as Asia/Tehran or UTC.",
            "UTC",
          ) +
          textarea(
            "command",
            "Command",
            "Runs as the unprivileged container user.",
          );
      if (kind === "backups")
        fields +=
          input("name", "Snapshot label") +
          select("app_id", "Application", apps());
      if (kind === "blocks") fields += input("name", "IP address or CIDR prefix").replace("<input ","<input data-ip-range ");
    }
    modal(
      kind === "users"
        ? "Create tenant account"
        : `Create ${kind === "dns" ? "DNS record" : kind.replace(/s$/, "")}`,
      fields,
      "Create",
      async (v) => {
        if (v.allowed_ips !== undefined)
          v.allowed_ips = v.allowed_ips
            .split(/[\n,]+/)
            .map((s) => s.trim())
            .filter(Boolean);
        if (v.quota) v.quota = Number(v.quota);
        if (v.ttl) v.ttl = Number(v.ttl);
        if (kind === "apps") {
          allocationValues(v);
          v.container_port = Number(v.container_port);
        }
        if (v.env) {
          try {
            v.env = JSON.parse(v.env);
          } catch {
            throw Error("Environment variables must be valid JSON.");
          }
        }
        const result = await api(
          kind === "users" ? "/users" : "/resources/" + kind,
          "POST",
          v,
        );
        $("#dialog").close();
        if (kind === "users") userList = [];
        await render();
        if (result.result?.password)
          modal(
            "Save your database credentials",
            `<div class="info-box mb-5 rounded-xl border px-5 py-4 text-xs leading-6 warning-box border-amber-200/60 bg-amber-50/60 text-amber-900/65">This password is shown once. Store it before closing this window.</div><pre class="secret-result overflow-auto whitespace-pre-wrap break-all rounded-xl border border-slate-200 bg-slate-50 p-5 font-mono text-xs leading-7">${esc(JSON.stringify(result.result, null, 2))}</pre>`,
            "",
            null,
          );
        else toast("Created successfully.");
      },
    );
  } catch (e) {
    toast(e.message);
  }
}
$("#page-action").onclick = () => create();
document.addEventListener("click", async (e) => {
  const b = e.target.closest(
    "[data-create],[data-delete],[data-action],[data-user],[data-user-delete]",
  );
  if (!b) return;
  if (b.hasAttribute("data-create")) return create(b.dataset.create || current);
  if (b.dataset.delete) {
    modal(
      "Delete this resource?",
      `<p>This removes the resource from the server. Application workspaces are retained; database deletion is permanent.</p>`,
      "Delete",
      async () => {
        await api("/resource/" + b.dataset.delete, "DELETE");
        $("#dialog").close();
        await render();
        toast("Resource deleted.");
      },
    );
    return;
  }
  if (b.dataset.userDelete) {try{await deleteUser(b.dataset.userDelete);}catch(error){toast(error.message);}return;}
  if (b.dataset.user) return editUser(b.dataset.user);
  if (b.dataset.action) {
    const action = b.dataset.action,
      id = b.dataset.id;
    if(action==='performance'){const item=resources.apps.find(a=>a.id===id);const cores=(item.data.cpu_millis||1000)/1000;modal('Application performance · '+item.name,`<p class="mb-5 text-sm leading-6">Your CPU quota is ${cores} cores with ${item.data.memory_mb||512} MiB RAM. Multi-process servers can use all assigned cores. Start with ${Math.max(1,Math.floor(cores))} workers and measure memory per worker; increasing workers can exhaust RAM. Configure WEB_CONCURRENCY / framework workers in your application. CGPanel does not rewrite your code.</p><label class="flex gap-3 text-sm"><input name="cache" type="checkbox" ${item.data.performance?.cache?'checked':''}> Cache explicitly public web pages</label><p class="my-4 text-xs leading-6 text-slate-500">Only GET/HEAD without cookies or Authorization are eligible. The origin must send Cache-Control: public. Private/no-store/no-cache and Set-Cookie responses are excluded. Origin expiry controls freshness; publish hashed asset URLs when deploying. Cache uses up to 256 MiB server-wide.</p>`,'Save performance',async v=>{await api('/v5/apps/'+id+'/performance','POST',{cache:!!v.cache});$('#dialog').close();await render()});return;}
    if (action === "limits") {
      b.disabled = true;
      try { await allocations.editApp(resources.apps.find(app => app.id === id)); }
      catch (error) { toast(error.message); }
      finally { b.disabled = false; }
      return;
    }
    if(action==='logs'){sessionStorage.setItem('cg-app',id);location.hash='program-logs';return;}
    if (action === "test-cron") {
      const task=resources.schedules.find(r=>r.id===id);
      modal('Run scheduled command now',`<p class="mb-4 text-sm">This runs immediately in the application and can change files or data. Execution is limited to 25 seconds.</p><pre class="mb-4 whitespace-pre-wrap rounded-xl bg-mint/20 p-4 text-xs">${esc(task.data.command)}</pre><pre id="cron-run-result" class="max-h-80 overflow-auto whitespace-pre-wrap text-xs"></pre>`,'Run command',async()=>{
        const result=await api('/resource/'+task.data.app_id+'/terminal','POST',{command:task.data.command});
        $('#cron-run-result').textContent=result.output||'Command completed without output.';
      });return;
    }
    if (action === "open-terminal") {
      sessionStorage.setItem("cg-app", id);
      location.hash = "terminal";
      return;
    }
    if (action === "tls") {
      await extra.tlsForm(id);
      return;
    }
    if (action === "access") {
      const r = resources.databases.find((r) => r.id === id);
      modal(
        "Database access rules",
        textarea(
          "allowed_ips",
          "Allowed external IPs",
          "One IP or CIDR prefix per line. Remote connections require TLS.",
          (r.data.allowed_ips || []).join("\n"),
        ),
        "Save rules",
        async (v) => {
          await api(`/resource/${id}/access`, "POST", {
            allowed_ips: v.allowed_ips
              .split(/[\n,]+/)
              .map((s) => s.trim())
              .filter(Boolean),
          });
          $("#dialog").close();
          await render();
        },
      );
      return;
    }
    if (action === "restore") {
      modal(
        "Restore application files",
        `<div class="info-box mb-5 rounded-xl border px-5 py-4 text-xs leading-6 warning-box border-amber-200/60 bg-amber-50/60 text-amber-900/65">The linked application will stop while files from this snapshot overwrite the workspace. Files added since the snapshot are retained.</div>` +
          input("confirm", "Type RESTORE to continue"),
        "Restore",
        async (v) => {
          await api(`/resource/${id}/restore`, "POST", v);
          $("#dialog").close();
          toast("Application files restored.");
        },
      );
      return;
    }
    b.disabled = true;
    try {
      const r = await api(`/resource/${id}/${action}`, "POST", {});
      if (action === "status") {
        const history = [...(r.history || [])].reverse();
        modal(
          "Scheduled task history",
          `<p class="mb-4 text-xs text-slate-500">Next run: ${r.next ? esc(new Date(r.next * 1000).toLocaleString()) : "Not scheduled"} · ${esc(r.timezone || "UTC")}</p>` +
            (history.length
              ? history
                  .map(
                    (entry) =>
                      `<section class="mb-3 rounded-xl border border-slate-200 p-4"><div class="mb-2 flex justify-between text-xs"><span>${esc(new Date(entry.started * 1000).toLocaleString())}</span><span class="${entry.success ? "text-emerald-700" : "text-red-600"}">${entry.success ? "Succeeded" : "Failed"}</span></div><pre class="overflow-auto whitespace-pre-wrap break-all text-xs text-slate-500">${esc(entry.output || "No output")}</pre></section>`,
                  )
                  .join("")
              : '<p class="text-xs text-slate-500">This task has not run yet.</p>'),
          "",
          null,
        );
      } else if (["logs", "inspect"].includes(action))
        modal(
          action === "logs" ? "Application logs" : "Application status",
          `<pre class="secret-result overflow-auto whitespace-pre-wrap break-all rounded-xl border border-slate-200 bg-slate-50 p-5 font-mono text-xs leading-7">${esc(r.output ?? JSON.stringify(r, null, 2))}</pre>`,
          "",
          null,
        );
      else toast(`${action} completed.`);
    } catch (e) {
      toast(e.message);
    } finally {
      b.disabled = false;
    }
  }
});
async function workspace(mode) {
  const apps = await load("apps");
  if (!apps.length) {
    $("#content").innerHTML =
      '<div class="info-box mb-5 rounded-xl border border-emerald-100 bg-emerald-50/60 px-5 py-4 text-xs leading-6 text-emerald-900/65">Create an application first to use its isolated workspace.</div>' +
      empty("apps");
    $("[data-create]").onclick = (e) => {
      e.stopPropagation();
      create("apps");
    };
    return;
  }
  $("#content").innerHTML = `
    <div class="console-tools">
      <label>Application
        <select id="app-picker" aria-label="Application">${apps.map((a) =>
          `<option value="${a.id}">${esc(a.name)} · ${esc(a.data.runtime)}</option>`
        ).join("")}</select>
      </label>
      <a href="#ide">Interactive terminal in Workspace IDE ${glyph("arrow-up-right","size-4")}</a>
    </div>
    <div class="terminal">
      <div class="terminal-bar"><span>${glyph("terminal","size-4")} Command console</span><span>UID 1000 · /workspace</span></div>
      <pre id="terminal-output" tabindex="0" aria-label="Command output">Choose an application and enter a command.\nTry id, ls -la or python --version.\n</pre>
      <form class="command-line" id="command-form">
        <span aria-hidden="true">❯</span>
        <input id="command" autocomplete="off" spellcheck="false" placeholder="Enter command…" aria-label="Command">
        <button class="primary">Run ↵</button>
      </form>
    </div>
    <p class="terminal-help"><kbd>Tab</kbd> Complete suggestion &nbsp; <kbd>↑ ↓</kbd> History &nbsp; <kbd>Ctrl L</kbd> Clear</p>
    <p class="terminal-help">Commands run inside the selected container for up to 25 seconds. Install packages in /workspace with pip --user, npm, Maven, Gradle or Cargo. Host root access and system package installation are unavailable.</p>`;
  const picker = $("#app-picker");
  const saved = sessionStorage.getItem("cg-app");
  if (apps.some((a) => a.id === saved)) picker.value = saved;
  picker.onchange = () => sessionStorage.setItem("cg-app", picker.value);
  if(mode==='terminal'){
    const field=$('#command');let commands=['cd','clear','echo','exit','export','pwd'],history=[],historyAt=0;
    const hint=document.createElement('span');hint.className='pointer-events-none absolute inset-0 overflow-hidden whitespace-pre font-mono text-xs text-slate-500';hint.setAttribute('aria-hidden','true');
    const wrap=document.createElement('div');wrap.className='relative min-w-0 flex-1';field.replaceWith(wrap);wrap.append(hint,field);field.classList.add('relative','w-full');
    const suggestion=()=>{const value=field.value;return value&&!/\s/.test(value)?commands.find(x=>x.startsWith(value)&&x!==value)||'':''};
    field.addEventListener('input',()=>{hint.textContent=suggestion()});
    field.addEventListener('keydown',e=>{if(e.key==='Tab'&&!e.shiftKey&&suggestion()){e.preventDefault();field.value=suggestion()+' ';hint.textContent=''}
      if(e.ctrlKey&&e.key.toLowerCase()==='l'){e.preventDefault();$('#terminal-output').textContent=''}
      if(e.key==='ArrowUp'||e.key==='ArrowDown'){e.preventDefault();historyAt=Math.max(0,Math.min(history.length,historyAt+(e.key==='ArrowUp'?-1:1)));field.value=history[historyAt]||'';hint.textContent=''}
      if(e.key==='Enter'&&field.value.trim()){history.push(field.value);if(history.length>100)history.shift();historyAt=history.length;hint.textContent=''}
    });
    const complete=async()=>{const chosen=picker.value;try{const result=await api(`/resource/${chosen}/terminal`,'POST',{command:'for d in /usr/local/bin /usr/bin /bin /workspace/.local/bin /workspace/.cargo/bin; do for f in "$d"/*; do [ -f "$f" ] && [ -x "$f" ] && printf "%s\\n" "${f##*/}"; done; done | head -2000'});if(picker.value===chosen)commands=[...new Set(['cd','clear','echo','export','pwd',...result.output.split(/\r?\n/).filter(x=>/^[a-zA-Z0-9_.+-]+$/.test(x))])].sort()}catch{}};
    picker.addEventListener("change", () => {
      commands = ["cd","clear","echo","pwd"];
      history = [];
      historyAt = 0;
      field.value = hint.textContent = $("#terminal-output").textContent = "";
      complete();
    });
    complete();
  }
  if (mode === "terminal")
    $("#command-form").onsubmit = async (e) => {
      e.preventDefault();
      const command = $("#command").value;
      if (!command.trim() || pending) return;
      if (command.trim() === "clear") { $("#terminal-output").textContent = ""; $("#command").value = ""; return; }
      pending = true;
      $("button", e.target).disabled = true;
      const out = $("#terminal-output");
      out.textContent += "\n❯ " + command + "\n";
      $("#command").value = "";
      picker.disabled = true;
      const signal = routeController.signal;
      let length = out.textContent.length;
      const print = text => {
        if (!out.isConnected || !text) return;
        // Keep at most one command's worth of output in the UI.
        out.append(document.createTextNode(text));
        length += text.length;
        if (length > 2097152) {
          out.textContent = "[Earlier output trimmed]\n" + out.textContent.slice(-1572864);
          length = out.textContent.length;
        }
        out.scrollTop = out.scrollHeight;
      };
      try {
        await runConsole(picker.value, csrf, command, signal, print);
      } catch (error) {
        if (!signal.aborted) print("\n" + error.message + "\n");
      } finally {
        pending = false;
        picker.disabled = false;
        $("button", e.target).disabled = false;
        if (!signal.aborted) $("#command")?.focus();
      }
    };
  else {
    const op = async (action, body) => {
      try {
        return await api(`/resource/${picker.value}/${action}`, "POST", body);
      } catch (e) {
        toast(e.message);
      }
    };
    $("#list-files").onclick = async () => {
      const r = await op("files", {});
      if (r) {
        $("#file-list").hidden = false;
        $("#file-list").textContent = r.output;
      }
    };
    $("#read-file").onclick = async () => {
      const r = await op("read", { path: $("#file-path").value });
      if (r) $("#file-editor").value = r.output;
    };
    $("#write-file").onclick = async () => {
      const r = await op("write", {
        path: $("#file-path").value,
        content: $("#file-editor").value,
      });
      if (r) toast("File saved.");
    };
  }
}
async function usersPage() {
  userList = await api("/users");
  $("#content").innerHTML =
    `<div class="info-box mb-5 rounded-xl border border-emerald-100 bg-emerald-50/60 px-5 py-4 text-xs leading-6 text-emerald-900/65">Tenants cannot become administrators, obtain host root, or access another tenant’s resources. Account suspension revokes panel sessions; running workloads remain online.</div><div class="card mb-5 overflow-hidden rounded-xl border border-slate-200/70 bg-white shadow-xs table-wrap overflow-x-auto"><table class="data-table w-full border-collapse whitespace-nowrap text-left [&_th]:bg-slate-50/70 [&_th]:px-5 [&_th]:py-3.5 [&_th]:text-[9px] [&_th]:font-medium [&_th]:uppercase [&_th]:tracking-wider [&_th]:text-slate-400 [&_td]:border-t [&_td]:border-slate-100 [&_td]:px-5 [&_td]:py-5 [&_td]:text-xs [&_td_small]:mt-1 [&_td_small]:block [&_td_small]:max-w-48 [&_td_small]:truncate [&_td_small]:text-[10px] [&_td_small]:text-slate-400 [&_tbody_tr]:transition [&_tbody_tr:hover]:bg-slate-50/50"><thead><tr><th>Account</th><th>Role</th><th>State</th><th>Quota / type</th><th>Panel access</th><th>Actions</th></tr></thead><tbody>${userList.map((u) => `<tr><td><b>${esc(u.username)}</b><small>${u.id.slice(0, 12)}</small></td><td>${esc(u.role)}</td><td><span class="pill inline-flex items-center rounded-md border border-emerald-100 bg-emerald-50/70 px-2 py-1 text-[10px] font-medium text-emerald-700">${u.deletion_state?"Deletion "+esc(u.deletion_state):u.enabled ? "Enabled" : "Suspended"}</span></td><td>${u.quota}</td><td>${esc(u.allowed_ips.join(", ") || "Any source IP")}</td><td>${u.role === "admin" ? `<button data-budget="${esc(u.id)}" class="secondary rounded-lg border border-slate-200 px-3 py-2.5 text-xs">Resource budget</button>` : `<button class="secondary inline-flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-slate-200 bg-white px-3.5 py-2.5 text-xs font-medium text-slate-600 transition motion-reduce:transition-none hover:border-emerald-200 hover:bg-emerald-50/50 disabled:opacity-50" data-user="${u.id}" ${u.deletion_state?"disabled":""}>Manage access</button> <button data-budget="${u.id}" ${u.deletion_state?"disabled":""} class="rounded-lg border border-slate-200 px-3 py-2.5 text-xs">Resource budget</button> <button data-user-delete="${u.id}" class="rounded-lg border border-red-200 px-3 py-2.5 text-xs text-red-700">Delete permanently</button>`}</td></tr>`).join("")}</tbody></table></div>`;
}
async function deleteUser(id){
 const user=userList.find(u=>u.id===id),preview=await api('/users/'+id+'/deletion');
 const counts=Object.entries(preview.counts||{}).map(([kind,count])=>`<li>${esc(kind)}: ${count}</li>`).join('');
 modal('Permanently delete '+user.username,`<p class="mb-4 text-sm text-red-700">This stops this account’s services and permanently erases its data. This cannot be undone.</p><ul class="mb-4 text-sm">${counts}</ul><p class="mb-4 text-xs">${esc(preview.scope||'')}</p><p class="mb-4 break-all text-xs">Domains: ${esc((preview.domains||[]).join(', ')||'None')}</p>${preview.deletion?.error?`<p class="mb-4 text-sm text-red-700">Previous attempt: ${esc(preview.deletion.error)}</p>`:""}${(preview.blockers||[]).map(b=>`<p class="mb-2 text-sm text-red-700">${esc(b)}</p>`).join('')}`+input('confirm_username','Type '+user.username)+`<label class="flex items-start gap-3 text-sm"><input name="purge_data" type="checkbox" required> I understand all local files, databases, mail and backups belonging to this account will be permanently erased.</label>`,'Delete permanently',async v=>{
  const job=await api('/users/'+id,'DELETE',{confirm_username:v.confirm_username,purge_data:v.purge_data==='on',fingerprint:preview.fingerprint});$('#dialog').close();toast('Account suspended. Permanent deletion queued; follow job '+job.id.slice(0,12)+'.');location.hash='jobs';
 });
 if(preview.blockers?.length || ['queued','running'].includes(preview.deletion?.state)){$('#dialog form button[type="submit"]').disabled=true;}
}
function editUser(id) {
  const u = userList.find((x) => x.id === id);
  modal(
    "Manage " + u.username,
    select("enabled", "Account state", [
      ["true", "Enabled"],
      ["false", "Suspended"],
    ]) +
      input("quota", "Maximum resources per type", "number", "", u.quota) +
      textarea(
        "allowed_ips",
        "Panel IP restrictions",
        "One CIDR per line. Existing sessions are revoked when you save.",
        u.allowed_ips.join("\n"),
      ) +
      textarea(
        "password",
        "New password (optional)",
        "Leave blank to keep the current password. At least 14 characters.",
      ),
    "Save",
    async (v) => {
      v.enabled = v.enabled === "true";
      v.quota = Number(v.quota);
      v.allowed_ips = v.allowed_ips
        .split(/[\n,]+/)
        .map((x) => x.trim())
        .filter(Boolean);
      await api("/users/" + id, "POST", v);
      $("#dialog").close();
      await render();
    },
  );
  $("[name=enabled]", $("#dialog")).value = u.enabled ? "true" : "false";
}
async function security() {
  const items = [
    ["protection", "Website protection", "Set request and connection limits, review rejections and configure OWASP CRS detection or blocking."],
    ["captcha", "Visitor verification", "Choose a local challenge or an external provider for public websites."],
    ["apps", "Application limits", "Assign CPU and RAM within each account budget. Check workspace disk enforcement for older applications."],
    ["databases", "Database access", "Review remote IP and CIDR rules. Remote traffic requires TLS and database-specific credentials."],
    ["mail", "Mail hosting", "Review mail ports, mailbox quotas and domain DNS records."],
    ["audit", "Activity log", "Review account changes and recent provisioning operations."],
  ];
  if (me.role === "admin") items.push(
    ["login-security", "Login security", "Configure panel challenges and login limits."],
    ["users", "Account access", "Set source IP restrictions and suspend accounts."],
    ["blocks", "IP blocklist", "Manage firewall rules for individual IPs and networks."],
  );
  $("#content").innerHTML = `<section class="security-account">
    <div><h2>Two-factor authentication</h2><p id="security-mfa" role="status">Checking your account…</p></div>
    <a href="#settings">Account settings ${glyph("arrow-up-right", "size-4")}</a>
  </section>
  <div class="security-links">${items.map(([key,title,help]) =>
    `<a href="#${key}">${glyph(pages[key][2])}<div><h3>${title}</h3><p>${help}</p></div>${glyph("arrow-up-right","size-4")}</a>`
  ).join("")}</div>
  <details class="feature-guidance"><summary>How CGPanel isolates workloads</summary>
    <p>Rootless Podman containers run under separate tenant identities. A trusted broker handles privileged operations over a local Unix socket. Restrict host SSH access to administrators and keep the broker updated.</p>
    <p>CGPanel hashes passwords with Argon2id and protects expiring sessions with HttpOnly cookies, CSRF checks and login throttling.</p>
  </details>
  <p class="security-note">This alpha has not undergone an independent security audit. Arrange upstream DDoS protection with your provider for attacks that saturate the server’s network link.</p>`;
  const target = $("#security-mfa");
  try {
    const mfa = await api("/v5/mfa");
    target.textContent = mfa.enabled
      ? `Enabled · ${mfa.recovery_codes_remaining} recovery codes left`
      : "Off. Add an authenticator app to protect your account.";
  } catch (error) {
    target.textContent = "Unable to check your account. " + error.message;
  }
}
async function auditPage() {
  const d = await api("/overview");
  if (current !== "audit") return;
  if (!d.events.length) {
    $("#content").innerHTML = '<div class="page-empty"><h3>No activity yet</h3><p>Account and provisioning events will appear here.</p></div>';
    return;
  }
  $("#content").innerHTML = `<div class="card table-wrap overflow-x-auto">
    <table class="data-table w-full text-left">
    <thead><tr><th>Action</th><th>Actor</th><th>Target</th><th>Time (UTC)</th></tr></thead>
    <tbody>${d.events.map((e) => `<tr><td>${esc(e.action)}</td><td>${esc(e.actor)}</td><td>${esc(e.target)}</td><td>${esc(e.created)}</td></tr>`).join("")}</tbody>
    </table></div>
    <p class="mt-4 text-xs text-slate-500">Showing up to 20 recent events available to your account.</p>`;
  filterRows($("#content table"), "recent activity");
}
async function settings() {
  $("#content").innerHTML =
    `<div class="grid-two grid items-start gap-5 lg:grid-cols-2"><div class="card mb-5 overflow-hidden rounded-xl border border-slate-200/70 bg-white shadow-xs aside-card p-5 [&_h3]:mb-4 [&_h3]:text-[12px] [&_h3]:font-semibold [&_p]:mb-4 [&_p]:text-xs [&_p]:text-slate-400"><h3>Your account</h3><p><b>${esc(me.username)}</b> · ${esc(me.role)}</p><button class="primary inline-flex cursor-pointer items-center justify-center gap-2 rounded-lg bg-forest px-4 py-2.5 text-xs font-medium text-white transition motion-reduce:transition-none hover:bg-emerald-900 disabled:cursor-wait disabled:opacity-50" id="change-password">Change password</button><div id="mfa-settings" class="mt-6 border-t border-slate-100 pt-5"></div></div><div class="card mb-5 overflow-hidden rounded-xl border border-slate-200/70 bg-white shadow-xs aside-card p-5 [&_h3]:mb-4 [&_h3]:text-[12px] [&_h3]:font-semibold [&_p]:mb-4 [&_p]:text-xs [&_p]:text-slate-400"><h3>Current session</h3><p>Sessions expire after eight hours. Password changes revoke all your sessions and API tokens.</p><button class="secondary inline-flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-slate-200 bg-white px-3.5 py-2.5 text-xs font-medium text-slate-600 transition motion-reduce:transition-none hover:border-emerald-200 hover:bg-emerald-50/50 disabled:opacity-50" id="logout">Sign out</button></div></div>`;
  $("#logout").onclick = async () => {
    await api("/logout", "POST", {});
    showLogin();
  };
  const mfaState=await api('/v5/mfa');
  if(!$('#mfa-settings'))return;
  $('#mfa-settings').innerHTML=`<h3>Two-factor authentication</h3><p>${mfaState.enabled ? `Enabled · ${mfaState.recovery_codes_remaining} recovery codes left` : 'Add an authenticator app to protect your account.'}</p><button id="manage-mfa" class="rounded-xl bg-forest px-4 py-2.5 text-white">${mfaState.enabled?'Disable MFA':'Set up MFA'}</button>`;
  $('#manage-mfa').onclick=()=>modal(mfaState.enabled?'Disable MFA':'Set up authenticator',input('password','Current password','password')+(mfaState.enabled?input('code','Authenticator or recovery code'):''),'Continue',async v=>{
    if(mfaState.enabled){await api('/v5/mfa/disable','POST',v);toast('MFA disabled');return render();}
    const enrollment=await api('/v5/mfa/enroll','POST',v);
    setTimeout(()=>modal('Connect your authenticator',`<p class="mb-3 text-sm text-slate-600">Add a time-based account in your authenticator using this secret. Enter its six-digit code below. Setup expires in ten minutes.</p><code class="mb-5 block break-all rounded-xl bg-mint/30 p-4 select-all">${esc(enrollment.secret)}</code>`+input('code','Six-digit code'),'Enable MFA',async value=>{
      const result=await api('/v5/mfa/confirm','POST',value);
      setTimeout(()=>modal('Save your recovery codes',`<p class="mb-3 text-sm">Keep these somewhere safe. Each works once in place of an authenticator code. They will not be shown again.</p><pre class="select-all rounded-xl bg-mint/30 p-4 text-xs">${result.recovery_codes.map(esc).join('\n')}</pre>`,'I saved these codes',async()=>render()),0);
    }),0);
  });
  $("#change-password").onclick = () =>
    modal(
      "Change password",
      input("current", "Current password", "password") +
        input(
          "password",
          "New password",
          "password",
          "Use at least 14 characters.",
        ),
      "Update password",
      async (v) => {
        await api("/password", "POST", v);
        $("#dialog").close();
        showLogin();
        toast("Password updated. Sign in again.");
      },
    );
}
const extra = features({
  api,
  esc,
  glyph,
  modal,
  input,
  textarea,
  select,
  toast,
  getMe: () => me,
  getCurrent: () => current,
});
const docs = documentation({
  api,
  esc,
  modal,
  input,
  select,
  textarea,
  toast,
  getMe: () => me,
  getCurrent: () => current,
});
boot();

async function loginSecurityPage(){
 const v=await api('/login-security');$('#content').innerHTML=`<section class="max-w-2xl rounded-2xl border border-slate-200 bg-white p-6"><h2 class="mb-4 text-lg font-semibold">Protect every panel login</h2><form id="login-policy" class="grid gap-5"><label class="flex gap-3 text-sm"><input name="captcha" type="checkbox" ${v.captcha?'checked':''}> Require a one-use arithmetic challenge</label>${input('attempts','Attempts per IP and account','number','3–30 attempts per window',v.attempts)}${input('window_seconds','Window (seconds)','number','60–3600 seconds. Counters survive panel restarts.',v.window_seconds)}<p class="text-xs leading-6 text-slate-500">Local arithmetic is a basic bot obstacle; combine it with MFA, IP restrictions, HTTPS, and upstream protection. If locked out, the server owner can temporarily set CGPANEL_LOGIN_RECOVERY=1 and restart the panel to disable challenges. Throttling stays active.</p><button class="rounded-xl bg-forest p-3 text-white">Save login policy</button><p id="policy-result" role="status" class="text-xs text-emerald-700"></p></form></section>`;
 $('#login-policy').onsubmit=async e=>{e.preventDefault();try{const values=Object.fromEntries(new FormData(e.target));await api('/login-security','POST',{captcha:!!values.captcha,attempts:Number(values.attempts),window_seconds:Number(values.window_seconds)});$('#policy-result').textContent='Login policy saved'}catch(error){toast(error.message)}};
}
async function mcpPage(){
 const tokens=await api('/mcp/tokens');const oauth=new URLSearchParams(location.hash.split('?')[1]||'');
 $('#content').innerHTML=`<section class="mb-5 rounded-2xl border border-slate-200 bg-white p-6"><h2 class="text-lg font-semibold">Connect your AI assistant</h2><p class="my-4 text-sm leading-6">MCP endpoint: <code>${esc(location.origin)}/mcp</code>. Use OAuth for compatible remote connectors (including ChatGPT developer mode); use a bearer credential for clients supporting custom Authorization headers. Availability depends on your client and plan.</p><p class="mb-5 text-xs leading-6 text-slate-500">Credentials inherit your account permissions. Read-only credentials list resources and read analytics. Manage credentials can also restart permitted applications. They never grant a general shell or database administrator access. Revoke credentials you no longer use; avoid placing secrets in URLs or public chat.</p><button id="mcp-create" class="rounded-xl bg-forest px-4 py-3 text-sm text-white">Create client credential</button><a class="ml-4 text-sm text-emerald-700" href="#docs">Read setup guide</a></section><section class="grid gap-3">${tokens.map(t=>`<div class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4"><div class="text-sm"><b>${esc(t.name)}</b><p class="mt-1 text-xs text-slate-500">${esc(t.prefix)}… · ${esc(t.scope)} · expires ${new Date(t.expires*1000).toLocaleString()} ${t.revoked?'· Revoked':''}</p></div>${t.revoked?'':`<button data-revoke-mcp="${esc(t.id)}" class="rounded-lg border border-red-200 px-4 py-2 text-xs text-red-700">Revoke</button>`}</div>`).join('')}</section>`;
 $('#mcp-create').onclick=()=>modal('Create MCP credential',input('name','Client name')+select('scope','Permissions',[['read','Read only'],['manage','Read and restart applications']])+input('expires_days','Expiry (days)','number','1–90 days',30)+textarea('allowed_ips','Allowed source IPs / CIDRs','Optional. One per line.'),'Create credential',async v=>{const result=await api('/mcp/tokens','POST',{...v,expires_days:Number(v.expires_days),allowed_ips:v.allowed_ips.split(/[\n,]+/).map(s=>s.trim()).filter(Boolean)});modal('Save this credential now',`<p class="mb-4 text-xs">Shown once. Configure Authorization: Bearer &lt;credential&gt; in your MCP client.</p><textarea readonly class="w-full rounded-xl border border-slate-200 p-4 font-mono text-xs" aria-label="MCP credential">${esc(result.token)}</textarea>`,'Close',null);});
 document.querySelectorAll('[data-revoke-mcp]').forEach(button=>button.onclick=async()=>{try{await api('/mcp/tokens/'+button.dataset.revokeMcp,'DELETE');await mcpPage()}catch(e){toast(e.message)}});
 if(oauth.has('client_id')){
  const box=document.createElement('section');box.className='mb-6 rounded-2xl border border-amber-200 bg-amber-50 p-6';box.innerHTML=`<h2 class="text-lg font-semibold">Authorize an AI client?</h2><p class="my-3 break-all text-sm">Requested permissions: <b>${esc(oauth.get('scope')||'read')}</b><br>Redirect destination: ${esc(oauth.get('redirect_uri'))}</p><p class="mb-4 text-xs">Approve only if you started this connection in a trusted client. Access lasts one day and can be revoked here.</p><button id="oauth-consent" class="rounded-xl bg-forest px-4 py-3 text-sm text-white">Authorize this account</button><a href="#mcp" class="ml-4 text-sm">Cancel</a>`;$('#content').prepend(box);$('#oauth-consent').onclick=async()=>{try{const response=await api('/mcp/authorize','POST',Object.fromEntries(oauth));location.assign(response.redirect)}catch(e){toast(e.message)}};
 }
}
async function databaseStudio(){ await studioRender(); }
