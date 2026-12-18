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
    breakfast: { rolls: 3, price: 1.50 },
    rolls: [
      { id: "semmel", name: "Semmel" },
      { id: "croissant", name: "Croissant" },
      { id: "laugenstange", name: "Laugenstange" }
    ],
    meals: [
      { id: "mittagessen", name: "Mittagessen", price: 5.00 },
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
    return day;
  }, label + " – " + session.name);
  await loadData();
  render();
}

function pickRoll(id) {
  if (breakfastPicks.length >= config.breakfast.rolls) return;
  breakfastPicks.push(id);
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
  breakfastPicks = [];
  await addItems(items, "Frühstück");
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
  await updateJson("users.json", users => {
    users[i].role = $("#role-" + i).value;
    return users;
  }, "Rolle geändert: " + users[i].name);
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
function renderLogin() {
  document.querySelector("#app").innerHTML = `
    <div class="login">
      <h1>🔥 Kassenapp Feuerwache</h1>
      <input id="login-name" placeholder="Dein Name (z.B. Max)">
      <input id="login-token" type="password" placeholder="GitHub Fine-Grained Token">
      <button onclick="login()">Anmelden</button>
      <small>Token wird nur lokal im Browser (sessionStorage) gespeichert.<br>
      Fine-Grained Token mit „Contents: Read/Write“ + „Issues: Read/Write“ auf das Daten-Repo erstellen.</small>
    </div>`;
}

function render() {
  if (!session) return renderLogin();
  const app = document.querySelector("#app");

  const tabs = [
    ["eintragen", "Eintragen"],
    ["broetchen", "Brötchen"],
    ["konto", "Mein Konto"],
    ["historie", "Historie"]
  ];
  if (session.role !== "user") tabs.push(["kasse", "Kassenwart"]);
  if (session.role === "admin" || session.role === "kassenwart") tabs.push(["statistik", "Statistik"]);
  if (session.role === "admin") tabs.push(["admin", "Admin"]);

  app.innerHTML = `
    <header>
      <h1>🔥 Kassenapp</h1>
      <div><span>${session.name}</span> <small>(${session.role})</small> <button onclick="logout()">Abmelden</button></div>
    </header>
    <nav>${tabs.map(t => `<button class="${t[0]===activeTab?"active":""}" onclick="setTab('${t[0]}')">${t[1]}</button>`).join("")}</nav>
    <main id="main"></main>`;

  const renderers = {
    eintragen: renderEintragen,
    broetchen: renderBroetchen,
    konto: renderKonto,
    historie: renderHistorie,
    statistik: renderStatistik,
    kasse: renderKasse,
    admin: renderAdmin
  };
  renderers[activeTab]();
}

function setTab(t) {
  activeTab = t;
  render();
}

// ----- TAB: EINTRAGEN -----
function renderEintragen() {
  const rollBtns = config.rolls.map(r => {
    const count = breakfastPicks.filter(p => p === r.id).length;
    return `<button onclick="pickRoll('${r.id}')">${r.name} <small>(${count})</small></button>`;
  }).join("");

  const picksHtml = breakfastPicks.length
    ? `<p>Gewählt: ${breakfastPicks.map((p, idx) => {
        const r = config.rolls.find(x => x.id === p) || { name: p };
        return `<span style="margin-right:8px">${r.name} <a href="#" onclick="removeRoll(${idx});return false">✕</a></span>`;
      }).join("")}</p>`
    : "";

  document.querySelector("#main").innerHTML = `
    <h2>Heute eintragen</h2>
    <section>
      <h3>Frühstück (${config.breakfast.rolls} Brötchen zur Auswahl) – ${eur(config.breakfast.price)}</h3>
      <div class="grid">${rollBtns}</div>
      ${picksHtml}
      <p>Ausgewählt: ${breakfastPicks.length} / ${config.breakfast.rolls}
        ${breakfastPicks.length === config.breakfast.rolls ? '<button onclick="submitBreakfast()">Frühstück buchen</button>' : ''}</p>
    </section>
    <section>
      <h3>Weitere Mahlzeiten</h3>
      <div class="grid">${config.meals.map(m => `<button onclick='addMeal(${JSON.stringify(m)})'>${m.name} – ${eur(m.price)}</button>`).join("")}</div>
    </section>`;
}

// ----- TAB: BRÖTCHEN -----
function renderBroetchen() {
  const counts = rollCounts();
  const entries = Object.entries(counts);
  const total = entries.reduce((a, [, q]) => a + q, 0);
  document.querySelector("#main").innerHTML = `
    <h2>Brötchen heute (${dayStr()})</h2>
    <p><strong>Gesamt zur Vorbereitung: ${total} Brötchen</strong></p>
    <table>${entries.length ? entries.map(([n, q]) => `<tr><td>${n}</td><td>${q}</td></tr>`).join("") : "<tr><td colspan='2'>Noch keine Einträge</td></tr>"}</table>`;
}

// ----- TAB: KONTO -----
function renderKonto() {
  const my = (todayFile.entries || []).filter(e => e.user === session.github);
  const pending = my.find(e => e.status === "pushed");

  const pendingHtml = pending ? `
    <div class="pending">
      <h3>⚠️ Abstimmung offen (gepusht von ${pending.pushedBy})</h3>
      <table>${pending.items.map(i => `<tr><td>${i.qty}× ${i.name || i.article}</td><td>${eur(i.price * i.qty)}</td></tr>`).join("")}</table>
      <p><strong>Summe: ${eur(sum(pending))}</strong></p>
      <button onclick="respond(true)">✔ Zustimmen & bezahlen</button>
      <button onclick="respond(false)">✘ Ablehnen</button>
    </div>` : "";

  const historyHtml = my.length ? my.map(e => `
    <details><summary>${statusLabel(e.status)} – ${eur(sum(e))}</summary>
      <table>${e.items.map(i => `<tr><td>${i.qty}× ${i.name || i.article}</td><td>${eur(i.price * i.qty)}</td></tr>`).join("")}</table>
    </details>`).join("") : "<p>Heute noch nichts eingetragen.</p>";

  document.querySelector("#main").innerHTML = `
    <h2>Mein Konto</h2>
    <p class="balance">Guthaben: <strong>${eur(session.user.balance)}</strong></p>
    ${pendingHtml}
    <h3>Meine Einträge heute</h3>
    ${historyHtml}`;
}

// ----- TAB: HISTORIE -----
async function renderHistorie() {
  const main = document.querySelector("#main");
  main.innerHTML = `<h2>📅 Historie</h2><p>Lade Daten...</p>`;
  const files = await listDayFiles();
  let html = `<h2>📅 Historie (letzte 30 Tage)</h2><table><tr><th>Datum</th><th>Einträge</th><th>Summe</th><th>Status</th></tr>`;

  for (const f of files.slice(0, 30)) {
    const day = await loadDayFile(f);
    if (!day) continue;
    const myEntries = day.entries.filter(e => e.user === session.github);
    if (session.role === "user" && myEntries.length === 0) continue;
    const allEntries = session.role === "user" ? myEntries : day.entries;
    const sumDay = allEntries.reduce((s, e) => s + sum(e), 0);
    const statuses = [...new Set(allEntries.map(e => statusLabel(e.status)))].join(", ");
    html += `<tr>
      <td>${day.date}</td>
      <td>${allEntries.map(e => e.items.map(i => `${i.qty}× ${i.name||i.article}`).join(", ")).join("<br>") || "–"}</td>
      <td>${eur(sumDay)}</td>
      <td>${statuses || "–"}</td>
    </tr>`;
  }
  main.innerHTML = html + "</table>";
}

// ----- TAB: STATISTIK -----
async function renderStatistik() {
  const main = document.querySelector("#main");
  main.innerHTML = `<h2>📊 Statistik</h2><p>Lade alle Daten (letzte 90 Tage)...</p>`;
  const days = await loadAllDays(90);

  const perUser = {};
  const perArticle = {};
  let grandTotal = 0;
  let rollTotal = 0;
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

  const userRows = Object.values(perUser).sort((a,b) => b.total - a.total)
    .map(u => `<tr><td>${u.name}</td><td>${u.count}</td><td>${eur(u.total)}</td><td>${eur(u.total / dayCount)}</td></tr>`).join("") || "<tr><td colspan='4'>Keine Daten</td></tr>";

  const articleRows = Object.values(perArticle).sort((a,b) => b.count - a.count)
    .map(a => `<tr><td>${a.name}</td><td>${a.count}×</td><td>${eur(a.total)}</td></tr>`).join("") || "<tr><td colspan='3'>Keine Daten</td></tr>";

  main.innerHTML = `
    <h2>📊 Statistik (letzte ${dayCount} Tage)</h2>
    <p><strong>Gesamtausgaben: ${eur(grandTotal)}</strong> | Ø pro Tag: ${eur(grandTotal / dayCount)} | Brötchen gesamt: ${rollTotal}</p>
    <h3>Pro Benutzer</h3>
    <table><tr><th>Name</th><th>Einträge</th><th>Gesamt</th><th>Ø/Tag</th></tr>${userRows}</table>
    <h3>Pro Artikel</h3>
    <table><tr><th>Artikel</th><th>Anzahl</th><th>Umsatz</th></tr>${articleRows}</table>`;
}

// ----- TAB: KASSENWART -----
async function renderKasse() {
  const main = document.querySelector("#main");
  main.innerHTML = `<h2>Kassenwart</h2><p>Lade...</p>`;
  const usersFile = await readJson("users.json");
  const users = usersFile ? usersFile.data : [];
  const entries = todayFile.entries || [];
  const openCount = entries.filter(e => e.status === "open").length;

  main.innerHTML = `
    <h2>Kassenwart – ${dayStr()}</h2>
    <p><button ${openCount ? 'onclick="pushDay()"' : "disabled"}>📤 Alle offenen Beträge pushen (${openCount} offen)</button></p>
    <h3>Einträge heute</h3>
    <table><tr><th>Name</th><th>Positionen</th><th>Summe</th><th>Status</th></tr>
    ${entries.map(e => `<tr><td>${e.name || e.user}</td><td>${e.items.map(i => `${i.qty}× ${i.name || i.article}`).join(", ")}</td><td>${eur(sum(e))}</td><td>${statusLabel(e.status)}</td></tr>`).join("") || "<tr><td colspan='4'>Keine Einträge</td></tr>"}</table>
    <h3>Guthaben aufladen</h3>
    <table><tr><th>Name</th><th>Guthaben</th><th>Aktion</th></tr>
    ${users.map(u => `<tr><td>${u.name}</td><td>${eur(u.balance)}</td><td>
      <button onclick="topUp('${u.github}',15)">+15 €</button>
      <button onclick="topUp('${u.github}',30)">+30 €</button>
      <button onclick="topUp('${u.github}',50)">+50 €</button>
      <input id="amt-${u.github}" type="number" step="0.01" min="0" style="width:70px" placeholder="€">
      <button onclick="topUp('${u.github}', parseFloat(document.querySelector('#amt-${u.github}').value))">+Eigen</button>
    </td></tr>`).join("")}</table>`;
}

// ----- TAB: ADMIN -----
async function renderAdmin() {
  const main = document.querySelector("#main");
  main.innerHTML = `<h2>Admin</h2><p>Lade...</p>`;
  const usersFile = await readJson("users.json");
  const users = usersFile ? usersFile.data : [];

  main.innerHTML = `
    <h2>Admin</h2>
    <h3>Benutzer & Rollen</h3>
    <table><tr><th>GitHub</th><th>Name</th><th>Rolle</th><th></th></tr>
    ${users.map((u, i) => `<tr><td>${u.github}</td><td>${u.name}</td><td>
      <select id="role-${i}">
        ${["user","kassenwart","admin"].map(r => `<option value="${r}" ${u.role===r?"selected":""}>${r}</option>`).join("")}
      </select></td><td><button onclick="saveRole(${i})">Speichern</button></td></tr>`).join("")}</table>
    <h4>Neuer Benutzer</h4>
    <input id="nu-github" placeholder="GitHub-Username">
    <input id="nu-name" placeholder="Anzeigename">
    <select id="nu-role"><option value="user">user</option><option value="kassenwart">kassenwart</option><option value="admin">admin</option></select>
    <button onclick="addUser()">Anlegen</button>
    <h3>Artikel & Preise (config.json)</h3>
    <textarea id="config-editor" rows="18">${JSON.stringify(config, null, 2)}</textarea><br>
    <button onclick="saveConfig()">Konfiguration speichern</button>`;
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
