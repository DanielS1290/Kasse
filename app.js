/* ============================================================
   KASSENAPP – Feuerwache
   Komplette clientseitige Web-App mit GitHub als Datenbackend
   ============================================================ */

// ===== ANPASSEN: Deine Daten =====
const CFG = {
  owner: "DanielS1290",   // z.B. "maxmuster" – Besitzer des privaten Repos
  dataRepo: "kasse_data",           // Name deines privaten Repos
  api: "https://api.github.com"
};

// ===== VERSION (Format yy.mm.dd-x, x = laufende Nummer am Tag) =====
const VERSION = "26.12.18-2";

// ===== STATE =====
let session = null;        // { token, github, role, name, user }
let config = null;         // config.json
let todayFile = null;      // days/YYYY-MM-DD.json
let breakfastPicks = [];   // gewählte Brötchen-IDs fürs Frühstück
let activeTab = "eintragen";
let historyCache = [];     // Cache für geladene Tage

// ===== HILFSFUNKTIONEN =====
const $ = s => document.querySelector(s);
const eur = n => (n ?? 0).toFixed(2).replace(".", ",") + " €";
const b64e = s => btoa(unescape(encodeURIComponent(s)));
const b64d = s => decodeURIComponent(escape(atob(s)));
const dayStr = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
};
const dayPath = () => `days/${dayStr()}.json`;
const sum = e => (e.items || []).reduce((s, i) => s + i.price * i.qty, 0);
const statusLabel = s => ({ open:"offen", pushed:"wartet auf Zustimmung", approved:"✔ bezahlt", declined:"✘ abgelehnt" }[s] || s);

// ===== GITHUB API =====
async function gh(path, { method = "GET", body } = {}) {
  const res = await fetch(CFG.api + path, {
    method,
    headers: {
      "Authorization": "Bearer " + session.token,
      "Accept": "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "Content-Type": "application/json" } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("GitHub-Fehler " + res.status + " – bitte Token/Rechte prüfen");
  return res.status === 204 ? true : res.json();
}

async function readJson(path) {
  const f = await gh(`/repos/${CFG.owner}/${CFG.dataRepo}/contents/${path}`);
  return f ? { data: JSON.parse(b64d(f.content)), sha: f.sha } : null;
}

async function writeJson(path, obj, message, sha) {
  return gh(`/repos/${CFG.owner}/${CFG.dataRepo}/contents/${path}`, { method: "PUT", body: {
    message,
    content: b64e(JSON.stringify(obj, null, 2)),
    ...(sha ? { sha } : {})
  }});
}

// Lesen → ändern → schreiben (mit Retry bei Konflikt)
async function updateJson(path, mutator, message) {
  for (let i = 0; i < 3; i++) {
    const cur = await readJson(path);
    try {
      await writeJson(path, mutator(cur ? cur.data : null), message, cur ? cur.sha : undefined);
      return;
    } catch (e) {
      if (i === 2) throw new Error("Speichern fehlgeschlagen – bitte erneut versuchen.");
    }
  }
}

// ===== DATEN LADEN =====
function defaultConfig() {
  return {
    breakfast: { rolls: 1, price: 1.50 },
    rolls: [
      { id: "normal", name: "Normal" },
      { id: "roggen", name: "Roggen" },
      { id: "koerner", name: "Körner" }
    ],
    meals: [
      { id: "mittagessen", name: "Mittagessen", price: 5.00 },
      { id: "abendessen", name: "Abendessen", price: 4.00 },
      { id: "kaffee", name: "Kaffee", price: 1.00 }
    ]
  };
}

async function loadData() {
  const c = await readJson("config.json");
  config = c ? c.data : defaultConfig();
  const t = await readJson(dayPath());
  todayFile = t ? t.data : { date: dayStr(), entries: [] };
  const u = await readJson("users.json");
  if (u) {
    const me = u.data.find(x => x.github === session.github);
    if (me) session.user = me;
  }
}

// ===== LOGIN / LOGOUT =====
async function establishSession(token, nameInput) {
  session = { token };
  const me = await gh("/user");
  if (!me || !me.login) throw new Error("Token ungültig.");
  const usersFile = await readJson("users.json");
  const users = usersFile ? usersFile.data : [];
  const u = users.find(x =>
    x.github === me.login && (!nameInput || x.name.toLowerCase() === nameInput.toLowerCase())
  );
  if (!u) throw new Error("Kein Konto gefunden. GitHub-Login: " + me.login + " | users.json gelesen: " + (usersFile ? "ja (" + users.length + " Einträge)" : "NEIN (Token-Zugriff auf Kasse_data?)"));
  session = { token, github: me.login, role: u.role, name: u.name, user: u };
  sessionStorage.setItem("kasse_token", token);
  await loadData();
}

async function login() {
  const token = $("#login-token").value.trim();
  const name = $("#login-name").value.trim();
  if (!token) return alert("Bitte Token eingeben.");
  try {
    await establishSession(token, name || null);
    render();
  } catch (e) {
    session = null;
    alert(e.message);
  }
}

function logout() {
  session = null;
  sessionStorage.removeItem("kasse_token");
  render();
}

// ===== EINTRAGEN =====
async function addItems(items, label) {
  await updateJson(dayPath(), day => {
    day = day || { date: dayStr(), entries: [] };
    let e = day.entries.find(x => x.user === session.github && x.status === "open");
    if (!e) {
      e = { user: session.github, name: session.name, items: [], status: "open", createdAt: new Date().toISOString() };
      day.entries.push(e);
    }
    for (const it of items) {
      const ex = e.items.find(i => i.article === it.article);
      if (ex && !it.countOnly) ex.qty += it.qty;
      else if (ex && it.countOnly) ex.qty += it.qty;
      else e.items.push(it);
    }
    e.log = e.log || [];
    e.log.push({ id: Date.now(), label, items: items.map(i => ({ article: i.article, qty: i.qty })) });
    return day;
  }, label + " – " + session.name);
  await loadData();
  render();
}

function pickRoll(id) {
  if (config.breakfast.rolls === 1) breakfastPicks = [id];
  else if (breakfastPicks.length >= config.breakfast.rolls) return;
  else breakfastPicks.push(id);
  render();
}

function removeRoll(index) {
  breakfastPicks.splice(index, 1);
  render();
}

async function submitBreakfast() {
  const items = breakfastPicks.map(id => {
    const r = config.rolls.find(r => r.id === id) || { name: id };
    return { article: id, name: r.name, price: 0, qty: 1, countOnly: true };
  });
  items.push({ article: "fruehstueck", name: "Frühstück", price: config.breakfast.price, qty: 1 });
  const label = "Frühstück (" + items.filter(i => i.countOnly).map(i => i.name).join(", ") + ")";
  breakfastPicks = [];
  await addItems(items, label);
}

async function cancelBooking(id) {
  if (!confirm("Diese Buchung stornieren?")) return;
  await updateJson(dayPath(), day => {
    const e = (day.entries || []).find(x => x.user === session.github && x.status === "open");
    const b = e && (e.log || []).find(l => l.id === id);
    if (!b) throw new Error("Buchung nicht mehr vorhanden.");
    for (const it of b.items) {
      const ex = e.items.find(i => i.article === it.article);
      if (ex) ex.qty -= it.qty;
    }
    e.items = e.items.filter(i => i.qty > 0);
    e.log = e.log.filter(l => l.id !== id);
    if (!e.items.length) day.entries = day.entries.filter(x => x !== e);
    return day;
  }, "Storno – " + session.name);
  await loadData();
  render();
}

const addMeal = m => addItems([{ article: m.id, name: m.name, price: m.price, qty: 1 }], m.name);

// ===== BRÖTCHEN-ÜBERSICHT =====
function rollCounts() {
  const m = {};
  for (const e of (todayFile.entries || [])) {
    if (e.status === "declined") continue;
    for (const i of e.items) {
      if (i.countOnly) {
        const key = i.name || i.article;
        m[key] = (m[key] || 0) + i.qty;
      }
    }
  }
  return m;
}

// ===== TAGESABSCHLUSS (PUSH / ABSTIMMUNG) =====
async function pushDay() {
  if (!confirm("Alle offenen Beträge heute pushen und GitHub-Issue erstellen?")) return;
  const today = dayStr();

  // 1. Status auf "pushed" setzen
  await updateJson(dayPath(), day => {
    (day.entries || []).forEach(e => {
      if (e.status === "open") {
        e.status = "pushed";
        e.pushedBy = session.github;
        e.pushedAt = new Date().toISOString();
      }
    });
    return day;
  }, "Tagesabschluss gepusht von " + session.name);

  // 2. GitHub-Issue mit @mentions erstellen (Benachrichtigung)
  try {
    const pushed = (todayFile.entries || []).filter(e => e.status === "pushed");
    const mentions = pushed.map(e => "@" + e.user).join(" ");
    await gh(`/repos/${CFG.owner}/${CFG.dataRepo}/issues`, { method: "POST", body: {
      title: `💰 Tagesabschluss ${today} – bitte abstimmen`,
      body: `Hallo ${mentions},\\n\\nder Kassenwart hat den Tagesabschluss gepusht.\\nBitte in der Kassenapp unter „Mein Konto“ zustimmen oder ablehnen.`
    }});
  } catch (e) {
    console.warn("Issue konnte nicht erstellt werden (Token braucht Issues-Rechte):", e);
  }

  await loadData();
  render();
}

async function respond(ok) {
  const e = todayFile.entries.find(x => x.user === session.github && x.status === "pushed");
  if (!e) return;
  const total = sum(e);

  // Status setzen
  await updateJson(dayPath(), day => {
    const en = day.entries.find(x => x.user === session.github && x.status === "pushed");
    if (en) {
      en.status = ok ? "approved" : "declined";
      en.total = total;
      en.respondedAt = new Date().toISOString();
    }
    return day;
  }, (ok ? "Zustimmung" : "Ablehnung") + " " + session.name);

  // Bei Zustimmung: Guthaben belasten
  if (ok) {
    await updateJson("users.json", users => {
      const u = users.find(x => x.github === session.github);
      if (u) u.balance = Math.round((u.balance - total) * 100) / 100;
      return users;
    }, "Belastung " + eur(total) + " (" + session.name + ")");
  }

  await loadData();
  render();
}

async function topUp(github, amount) {
  if (!amount || amount <= 0 || isNaN(amount)) return alert("Bitte gültigen Betrag eingeben.");
  await updateJson("users.json", users => {
    const u = users.find(x => x.github === github);
    if (u) u.balance = Math.round((u.balance + amount) * 100) / 100;
    return users;
  }, "Guthaben +" + eur(amount) + " für " + github);
  await loadData();
  render();
}

// ===== ADMIN =====
async function addUser() {
  const ghUser = $("#nu-github").value.trim();
  const name = $("#nu-name").value.trim();
  const role = $("#nu-role").value;
  if (!ghUser || !name) return alert("GitHub-Name und Anzeigename erforderlich.");
  await updateJson("users.json", users => {
    users = users || [];
    if (users.find(u => u.github === ghUser)) throw new Error("Benutzer existiert bereits.");
    users.push({ github: ghUser, name, role, balance: 0 });
    return users;
  }, "Neuer Benutzer: " + name);
  render();
}

async function saveRole(i) {
  const newRole = $("#role-" + i).value;
  const target = (window._adminUsers || [])[i];
  if (target && target.github === session.github && newRole !== "admin")
    return alert("Du kannst dir die Admin-Rolle nicht selbst entziehen.");
  await updateJson("users.json", users => {
    users[i].role = $("#role-" + i).value;
    return users;
  }, "Rolle geändert (Benutzer " + (i + 1) + ")");
  render();
}

async function saveConfig() {
  try {
    const obj = JSON.parse($("#config-editor").value);
    await updateJson("config.json", () => obj, "Konfig aktualisiert von " + session.name);
    config = obj;
    render();
  } catch (e) {
    alert("Ungültiges JSON: " + e.message);
  }
}

// ===== HISTORIE & STATISTIK =====
async function listDayFiles() {
  const res = await gh(`/repos/${CFG.owner}/${CFG.dataRepo}/contents/days`);
  if (!res) return [];
  return res.filter(f => f.name.endsWith(".json")).map(f => f.name).sort().reverse();
}

async function loadDayFile(filename) {
  const date = filename.replace(".json", "");
  let cached = historyCache.find(h => h.date === date);
  if (cached) return cached;
  const f = await readJson(`days/${filename}`);
  if (!f) return null;
  const obj = { date, entries: f.data.entries || [] };
  historyCache.push(obj);
  return obj;
}

async function loadAllDays(limit = 90) {
  const files = await listDayFiles();
  const slice = files.slice(0, limit);
  const days = await Promise.all(slice.map(f => loadDayFile(f)));
  return days.filter(Boolean);
}

// ===== RENDER =====
const lowLimit = () => (config && config.lowBalance) ?? 10;
const balClass = b => (b ?? 0) < 0 ? "neg" : (b ?? 0) < lowLimit() ? "warn" : "pos";
const lowNotice = () => (session.user.balance ?? 0) < lowLimit()
  ? `<div class="card warnbox"><b>Guthaben niedrig (${eur(session.user.balance)})</b><div class="mut">Bitte beim Kassenwart aufladen.</div></div>` : "";
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const ICON = {
  fire: "M17.66 11.2C17.43 10.9 17.15 10.64 16.89 10.38C16.22 9.78 15.46 9.35 14.82 8.72C13.33 7.26 13 4.85 13.95 3C13 3.23 12.17 3.75 11.46 4.32C8.87 6.4 7.85 10.07 9.07 13.22C9.11 13.32 9.15 13.42 9.15 13.55C9.15 13.77 9 13.97 8.8 14.05C8.57 14.15 8.33 14.09 8.14 13.93C8.08 13.88 8.04 13.83 8 13.76C6.87 12.33 6.69 10.28 7.45 8.64C5.78 10 4.87 12.3 5 14.47C5.06 14.97 5.12 15.47 5.29 15.97C5.43 16.57 5.7 17.17 6 17.7C7.08 19.43 8.95 20.67 10.96 20.92C13.1 21.19 15.39 20.8 17.03 19.32C18.86 17.66 19.5 15 18.56 12.72L18.43 12.46C18.22 12 17.66 11.2 17.66 11.2M14.5 17.5C14.22 17.74 13.76 18 13.4 18.1C12.28 18.5 11.16 17.94 10.5 17.28C11.69 17 12.4 16.12 12.61 15.23C12.78 14.43 12.46 13.77 12.33 13C12.21 12.26 12.23 11.63 12.5 10.94C12.69 11.32 12.89 11.7 13.13 12C13.9 13 15.11 13.44 15.37 14.8C15.41 14.94 15.43 15.08 15.43 15.23C15.46 16.05 15.1 16.95 14.5 17.5H14.5Z",
  plus: "M19,13H13V19H11V13H5V11H11V5H13V11H19V13Z",
  list: "M7,5H21V7H7V5M7,13V11H21V13H7M4,4.5A1.5,1.5 0 0,1 5.5,6A1.5,1.5 0 0,1 4,7.5A1.5,1.5 0 0,1 2.5,6A1.5,1.5 0 0,1 4,4.5M4,10.5A1.5,1.5 0 0,1 5.5,12A1.5,1.5 0 0,1 4,13.5A1.5,1.5 0 0,1 2.5,12A1.5,1.5 0 0,1 4,10.5M7,19V17H21V19H7M4,16.5A1.5,1.5 0 0,1 5.5,18A1.5,1.5 0 0,1 4,19.5A1.5,1.5 0 0,1 2.5,18A1.5,1.5 0 0,1 4,16.5Z",
  user: "M12,4A4,4 0 0,1 16,8A4,4 0 0,1 12,12A4,4 0 0,1 8,8A4,4 0 0,1 12,4M12,14C16.42,14 20,15.79 20,18V20H4V18C4,15.79 7.58,14 12,14Z",
  history: "M13.5,8H12V13L16.28,15.54L17,14.33L13.5,12.25V8M13,3A9,9 0 0,0 4,12H1L4.96,16.03L9,12H6A7,7 0 0,1 13,5A7,7 0 0,1 20,12A7,7 0 0,1 13,19C11.07,19 9.32,18.21 8.06,16.94L6.64,18.36C8.27,20 10.5,21 13,21A9,9 0 0,0 22,12A9,9 0 0,0 13,3",
  cash: "M3,6H21V18H3V6M12,9A3,3 0 0,1 15,12A3,3 0 0,1 12,15A3,3 0 0,1 9,12A3,3 0 0,1 12,9M7,8A2,2 0 0,1 5,10V14A2,2 0 0,1 7,16H17A2,2 0 0,1 19,14V10A2,2 0 0,1 17,8H7Z",
  chart: "M22,21H2V3H4V19H6V10H10V19H12V6H16V19H18V14H22V21Z",
  tools: "M21.71 20.29L20.29 21.71A1 1 0 0 1 18.88 21.71L7 9.85A3.81 3.81 0 0 1 6 10A4 4 0 0 1 2.22 4.7L4.76 7.24L5.29 6.71L6.71 5.29L7.24 4.76L4.7 2.22A4 4 0 0 1 10 6A3.81 3.81 0 0 1 9.85 7L21.71 18.88A1 1 0 0 1 21.71 20.29M2.29 18.88A1 1 0 0 0 2.29 20.29L3.71 21.71A1 1 0 0 0 5.12 21.71L10.59 16.25L7.76 13.42M20 2L16 4V6L13.83 8.17L15.83 10.17L18 8H20L22 4Z"
};
const ico = n => `<svg class="i" viewBox="0 0 24 24"><path d="${ICON[n]}"/></svg>`;
const itemsText = e => (e.items || []).map(i => `${i.qty}× ${esc(i.name || i.article)}`).join(", ");
const chip = s => `<span class="chip ${s}">${statusLabel(s)}</span>`;
const itemRows = e => (e.items || []).map(i => `<div class="row"><span class="l">${i.qty}× ${esc(i.name || i.article)}</span><b>${eur(i.price * i.qty)}</b></div>`).join("");
const loading = t => `<div class="card mut">${t}</div>`;

function renderLogin() {
  document.querySelector("#app").innerHTML = `
    <div class="login">
      <svg class="logo" viewBox="0 0 24 24"><path d="${ICON.fire}"/></svg>
      <h1>Kasse FRW 10</h1>
      <div class="mut">Feuerwache · Frühstück &amp; Mahlzeiten</div>
      <label for="login-name">Dein Name</label>
      <input id="login-name" placeholder="z.B. Max" autocomplete="username">
      <label for="login-token">GitHub-Token</label>
      <input id="login-token" type="password" placeholder="github_pat_…" autocomplete="current-password">
      <button class="primary" onclick="login()">Anmelden</button>
      <p class="mut" style="margin-top:18px;text-align:center">Das Token wird nur in diesem Browser-Tab gespeichert.</p>
      <div class="ver">Version ${VERSION}</div>
    </div>`;
}

function render() {
  if (!session) return renderLogin();

  const tabs = [
    ["eintragen", "Eintragen", "plus"],
    ["broetchen", "Brötchen", "list"],
    ["konto", "Konto", "user"],
    ["historie", "Historie", "history"]
  ];
  if (session.role !== "user") tabs.push(["kasse", "Kasse", "cash"]);
  if (session.role === "admin" || session.role === "kassenwart") tabs.push(["statistik", "Statistik", "chart"]);
  if (session.role === "admin") tabs.push(["admin", "Admin", "tools"]);

  document.querySelector("#app").innerHTML = `
    <div class="top">
      <div class="brand"><svg viewBox="0 0 24 24"><path d="${ICON.fire}"/></svg><h1>Kasse FRW 10</h1></div>
      <div class="who"><div><b>${esc(session.name)}</b><span class="${balClass(session.user.balance)}">${(session.user.balance ?? 0) < lowLimit() ? "⚠ " : ""}${eur(session.user.balance)}</span></div>
        <button class="sm" onclick="logout()">Abmelden</button></div>
    </div>
    <main id="main"></main>
    <div class="ver">Version ${VERSION}</div>
    <nav>${tabs.map(t => `<button class="${t[0] === activeTab ? "on" : ""}" onclick="setTab('${t[0]}')">${ico(t[2])}${t[1]}</button>`).join("")}</nav>`;

  const renderers = {
    eintragen: renderEintragen,
    broetchen: renderBroetchen,
    konto: renderKonto,
    historie: renderHistorie,
    statistik: renderStatistik,
    kasse: renderKasse,
    admin: renderAdmin
  };
  (renderers[activeTab] || renderEintragen)();
}

function setTab(t) {
  activeTab = t;
  render();
  window.scrollTo(0, 0);
}

const addMealById = id => addMeal(config.meals.find(m => m.id === id));

// ----- TAB: EINTRAGEN -----
function renderEintragen() {
  const max = config.breakfast.rolls;
  const rollBtns = config.rolls.map(r => {
    const count = breakfastPicks.filter(p => p === r.id).length;
    return `<button class="opt ${max === 1 && count ? "sel" : ""}" onclick="pickRoll('${r.id}')">${esc(r.name)}${max > 1 && count ? `<span class="badge">${count}</span>` : ""}</button>`;
  }).join("");

  const picksHtml = breakfastPicks.length
    ? `<div class="picks">${breakfastPicks.map((p, idx) => {
        const r = config.rolls.find(x => x.id === p) || { name: p };
        return `<span class="pick">${esc(r.name)} <u onclick="removeRoll(${idx})">✕</u></span>`;
      }).join("")}</div>` : "";

  const dots = Array.from({ length: max }, (_, i) => `<i class="${i < breakfastPicks.length ? "on" : ""}"></i>`).join("");

  document.querySelector("#main").innerHTML = `
    <h2>Heute eintragen</h2>
    ${lowNotice()}
    <div class="card">
      <h3>Frühstück · ${eur(config.breakfast.price)}</h3>
      <div class="mut" style="margin:-6px 0 12px">${max === 1 ? "Wähle 1 Brötchen" : `Wähle ${max} Brötchen`}</div>
      <div class="${config.rolls.length === 3 ? "grid3" : "grid"}">${rollBtns}</div>
      ${max > 1 ? `<div class="dots">${dots}</div>${picksHtml}` : ""}
      <button class="primary" ${breakfastPicks.length === max ? "" : "disabled"} onclick="submitBreakfast()">${max === 1 ? "Frühstück buchen" : `Frühstück buchen (${breakfastPicks.length}/${max})`}</button>
    </div>
    <div class="card">
      <h3>Weitere Mahlzeiten</h3>
      <div class="grid">${config.meals.map(m => `<button class="opt meal" onclick="addMealById('${m.id}')"><b>${esc(m.name)}</b><span>${eur(m.price)}</span></button>`).join("")}</div>
    </div>`;
}

// ----- TAB: BRÖTCHEN -----
function dayOverview() {
  const rolls = {};
  const people = [];
  let mittag = 0, brot = 0;
  for (const e of (todayFile.entries || [])) {
    if (e.status === "declined") continue;
    const p = { name: e.name || e.user, rolls: [], mittag: 0 };
    for (const i of e.items) {
      if (i.countOnly) {
        const n = i.name || i.article;
        rolls[n] = (rolls[n] || 0) + i.qty;
        for (let k = 0; k < i.qty; k++) p.rolls.push(n);
        brot += i.qty;
      } else if (i.article === "mittagessen" || /mittag/i.test(i.name || "")) {
        p.mittag += i.qty;
        mittag += i.qty;
      }
    }
    people.push(p);
  }
  people.sort((a, b) => a.name.localeCompare(b.name, "de"));
  return { rolls, people, mittag, brot };
}

function renderBroetchen() {
  const { rolls, people, mittag, brot } = dayOverview();
  const rollRows = Object.entries(rolls).sort((a, b) => b[1] - a[1]);
  const [y, m, d] = dayStr().split("-");
  document.querySelector("#main").innerHTML = `
    <h2>Heute · ${d}.${m}.${y}</h2>
    <div class="kpis two">
      <div class="kpi big"><b>${brot}</b><span>Brötchen</span></div>
      <div class="kpi big"><b>${mittag}</b><span>Mittagessen</span></div>
    </div>
    <div class="card"><h3>Brötchen</h3>
      <table class="tbl"><tr><th>Sorte</th><th class="r">Anzahl</th></tr>
      ${rollRows.map(([n, q]) => `<tr><td>${esc(n)}</td><td class="r">${q}</td></tr>`).join("") || `<tr><td colspan="2" class="mut">Noch keine Einträge</td></tr>`}
      <tr class="sum"><td>Gesamt</td><td class="r">${brot}</td></tr></table>
    </div>
    <div class="card"><h3>Wer hat was?</h3>
      <table class="tbl"><tr><th>Name</th><th>Brötchen</th><th class="r">Mittag</th></tr>
      ${people.map(p => `<tr><td>${esc(p.name)}</td><td>${esc(p.rolls.join(", ")) || "–"}</td><td class="r">${p.mittag ? (p.mittag > 1 ? p.mittag + "×" : "✔") : "–"}</td></tr>`).join("") || `<tr><td colspan="3" class="mut">Noch keine Einträge</td></tr>`}
      </table>
    </div>
    <button class="primary" onclick="shareList()">Liste teilen / kopieren</button>`;
}

async function shareList() {
  const { rolls, people, mittag, brot } = dayOverview();
  const [y, m, d] = dayStr().split("-");
  const text = `Kasse FRW 10 – ${d}.${m}.${y}\n\nBrötchen:\n` +
    Object.entries(rolls).map(([n, q]) => `${n}: ${q}`).join("\n") + `\nGesamt: ${brot}\n\n` +
    `Mittagessen: ${mittag}` + (mittag ? " (" + people.filter(p => p.mittag).map(p => p.name).join(", ") + ")" : "");
  try {
    if (navigator.share) await navigator.share({ text });
    else { await navigator.clipboard.writeText(text); alert("Liste kopiert."); }
  } catch (e) { if (e.name !== "AbortError") alert("Teilen nicht möglich: " + e.message); }
}

// ----- TAB: KONTO -----
function renderKonto() {
  const my = (todayFile.entries || []).filter(e => e.user === session.github);
  const pending = my.find(e => e.status === "pushed");
  const bal = session.user.balance;

  const pendingHtml = pending ? `
    <div class="card pending">
      <h3>Abstimmung offen</h3>
      <div class="mut" style="margin:-6px 0 8px">gepusht von ${esc(pending.pushedBy)}</div>
      ${itemRows(pending)}
      <div class="row"><b>Summe</b><b>${eur(sum(pending))}</b></div>
      <button class="ok" onclick="respond(true)">✔ Zustimmen &amp; bezahlen</button>
      <button class="bad" onclick="respond(false)">✘ Ablehnen</button>
    </div>` : "";

  const entriesHtml = my.length ? my.map(e => `
    <div class="card">
      <div class="row" style="padding-top:0"><span class="l">${chip(e.status)}</span><b>${eur(sum(e))}</b></div>
      ${itemRows(e)}
      ${e.status === "open" && (e.log || []).length ? `<div class="mut" style="margin:14px 0 2px">Buchungen</div>${e.log.map(l => `<div class="row"><span class="l">${esc(l.label)}</span><button class="sm bad" onclick="cancelBooking(${l.id})">Stornieren</button></div>`).join("")}` : ""}
    </div>`).join("") : `<div class="card mut">Heute noch nichts eingetragen.</div>`;

  document.querySelector("#main").innerHTML = `
    <h2>Mein Konto</h2>
    <div class="kpi big"><b class="${balClass(bal)}">${eur(bal)}</b><span>Guthaben</span></div>
    ${lowNotice()}
    ${pendingHtml}
    <h2 style="margin-top:26px">Heute</h2>
    ${entriesHtml}`;
}

// ----- TAB: HISTORIE -----
async function renderHistorie() {
  const main = document.querySelector("#main");
  main.innerHTML = `<h2>Historie</h2>${loading("Lade Daten …")}`;
  const files = await listDayFiles();
  let html = `<h2>Historie</h2>`;
  let any = false;

  for (const f of files.slice(0, 30)) {
    const day = await loadDayFile(f);
    if (!day) continue;
    const mine = day.entries.filter(e => e.user === session.github);
    if (session.role === "user" && mine.length === 0) continue;
    const list = session.role === "user" ? mine : day.entries;
    if (!list.length) continue;
    any = true;
    const [y, m, d] = day.date.split("-");
    html += `<div class="card">
      <div class="row" style="padding-top:0"><b>${d}.${m}.${y}</b><b>${eur(list.reduce((s, e) => s + sum(e), 0))}</b></div>
      ${list.map(e => `<div class="row"><span class="l">${session.role === "user" ? "" : `<b>${esc(e.name || e.user)}</b> · `}${itemsText(e) || "–"}</span>${chip(e.status)}</div>`).join("")}
    </div>`;
  }
  main.innerHTML = html + (any ? "" : `<div class="card mut">Keine Einträge vorhanden.</div>`);
}

// ----- TAB: STATISTIK -----
async function renderStatistik() {
  const main = document.querySelector("#main");
  main.innerHTML = `<h2>Statistik</h2>${loading("Lade Daten (letzte 90 Tage) …")}`;
  const days = await loadAllDays(90);

  const perUser = {}, perArticle = {};
  let grandTotal = 0, rollTotal = 0;
  const dayCount = days.length || 1;

  for (const day of days) {
    for (const e of day.entries) {
      if (e.status === "declined") continue;
      const s = sum(e);
      grandTotal += s;
      perUser[e.user] = perUser[e.user] || { name: e.name || e.user, total: 0, count: 0 };
      perUser[e.user].total += s;
      perUser[e.user].count += 1;
      for (const i of e.items) {
        if (i.countOnly) { rollTotal += i.qty; continue; }
        perArticle[i.article] = perArticle[i.article] || { name: i.name || i.article, count: 0, total: 0 };
        perArticle[i.article].count += i.qty;
        perArticle[i.article].total += i.price * i.qty;
      }
    }
  }

  const bars = (arr, valFn, labelFn) => {
    const max = Math.max(...arr.map(valFn), 1);
    return arr.map(x => `<div class="hb"><span>${esc(x.name)}</span><div><u style="width:${Math.max(valFn(x) / max * 100, 2)}%"></u></div><b>${labelFn(x)}</b></div>`).join("") || `<div class="mut">Keine Daten</div>`;
  };
  const users = Object.values(perUser).sort((a, b) => b.total - a.total);
  const arts = Object.values(perArticle).sort((a, b) => b.count - a.count);

  main.innerHTML = `
    <h2>Statistik</h2>
    <div class="mut" style="margin:-8px 0 4px">letzte ${dayCount} Tage</div>
    <div class="kpis">
      <div class="kpi"><b>${eur(grandTotal)}</b><span>Gesamt</span></div>
      <div class="kpi"><b>${eur(grandTotal / dayCount)}</b><span>Ø pro Tag</span></div>
      <div class="kpi"><b>${rollTotal}</b><span>Brötchen</span></div>
    </div>
    <div class="card"><h3>Pro Benutzer</h3>${bars(users, u => u.total, u => eur(u.total))}</div>
    <div class="card"><h3>Pro Artikel</h3>${bars(arts, a => a.count, a => a.count + "×")}</div>`;
}

// ----- TAB: KASSENWART -----
async function renderKasse() {
  const main = document.querySelector("#main");
  main.innerHTML = `<h2>Kassenwart</h2>${loading("Lade …")}`;
  const usersFile = await readJson("users.json");
  const users = usersFile ? usersFile.data : [];
  window._users = users;
  const entries = todayFile.entries || [];
  const openCount = entries.filter(e => e.status === "open").length;

  main.innerHTML = `
    <h2>Kassenwart</h2>
    <button class="primary" ${openCount ? 'onclick="pushDay()"' : "disabled"}>Tagesabschluss pushen (${openCount} offen)</button>
    <div class="card" style="margin-top:18px"><h3>Einträge heute</h3>
      ${entries.map(e => `<div class="row"><span class="l"><b>${esc(e.name || e.user)}</b><small>${itemsText(e)}</small></span><span style="text-align:right"><b>${eur(sum(e))}</b><br>${chip(e.status)}</span></div>`).join("") || `<div class="mut">Keine Einträge</div>`}
    </div>
    <div class="card"><h3>Guthaben-Übersicht</h3>
      <div class="kpis two" style="margin:0 0 8px">
        <div class="kpi"><b>${eur(users.reduce((a, u) => a + (u.balance || 0), 0))}</b><span>Summe</span></div>
        <div class="kpi"><b class="${users.some(u => (u.balance || 0) < lowLimit()) ? "warn" : "pos"}">${users.filter(u => (u.balance || 0) < lowLimit()).length}</b><span>unter ${lowLimit()} €</span></div>
      </div>
      ${[...users].sort((a, b) => (a.balance || 0) - (b.balance || 0)).map(u => `<div class="row"><span class="l">${esc(u.name)}</span><b class="${balClass(u.balance)}">${eur(u.balance)}</b></div>`).join("")}
      <button class="primary" onclick="exportBalances()">Als CSV exportieren</button>
    </div>
    <h2 style="margin-top:26px">Guthaben aufladen</h2>
    ${users.map(u => `<div class="card">
      <div class="row" style="padding-top:0"><b>${esc(u.name)}</b><b class="${u.balance < 0 ? "neg" : "pos"}">${eur(u.balance)}</b></div>
      <div class="chips">
        ${[15, 30, 50].map(a => `<button class="primary" onclick="topUp('${u.github}',${a})">+${a} €</button>`).join("")}
      </div>
      <div class="eig"><input id="amt-${u.github}" type="number" inputmode="decimal" step="0.01" min="0" placeholder="Betrag in €">
        <button class="primary" onclick="topUp('${u.github}', parseFloat(document.querySelector('#amt-${u.github}').value))">Buchen</button></div>
    </div>`).join("")}`;
}

function exportBalances() {
  const rows = [["Name", "GitHub", "Guthaben"], ...(window._users || []).map(u => [u.name, u.github, (u.balance || 0).toFixed(2).replace(".", ",")])];
  const csv = "\uFEFF" + rows.map(r => r.join(";")).join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  a.download = "Guthaben_FRW10_" + dayStr() + ".csv";
  a.click();
}

// ----- TAB: ADMIN -----
async function renderAdmin() {
  const main = document.querySelector("#main");
  main.innerHTML = `<h2>Admin</h2>${loading("Lade …")}`;
  const usersFile = await readJson("users.json");
  const users = usersFile ? usersFile.data : [];
  window._adminUsers = users;

  main.innerHTML = `
    <h2>Admin</h2>
    ${users.map((u, i) => `<div class="card">
      <div class="row" style="padding-top:0"><span class="l"><b>${esc(u.name)}</b><small>${esc(u.github)}</small></span></div>
      <div class="eig"><select id="role-${i}">
        ${["user", "kassenwart", "admin"].map(r => `<option value="${r}" ${u.role === r ? "selected" : ""}>${r}</option>`).join("")}
      </select><button class="primary" onclick="saveRole(${i})">Speichern</button></div>
    </div>`).join("")}
    <div class="card">
      <h3>Neuer Benutzer</h3>
      <label for="nu-github">GitHub-Username</label><input id="nu-github" autocapitalize="off">
      <label for="nu-name">Anzeigename</label><input id="nu-name">
      <label for="nu-role">Rolle</label>
      <select id="nu-role"><option value="user">user</option><option value="kassenwart">kassenwart</option><option value="admin">admin</option></select>
      <button class="primary" onclick="addUser()">Anlegen</button>
    </div>
    <div class="card">
      <h3>Artikel &amp; Preise</h3>
      <div class="mut" style="margin:-6px 0 8px">config.json</div>
      <textarea id="config-editor" spellcheck="false">${esc(JSON.stringify(config, null, 2))}</textarea>
      <button class="primary" onclick="saveConfig()">Konfiguration speichern</button>
    </div>`;
}

// ===== BOOT =====
async function boot() {
  const t = sessionStorage.getItem("kasse_token");
  if (!t) return render();
  try {
    await establishSession(t, null);
    render();
  } catch (e) {
    logout();
  }
}

window.onload = boot;
