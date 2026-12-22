/* ============================================================
   KASSENAPP – Feuerwache
   Komplette clientseitige Web-App mit GitHub als Datenbackend
   ============================================================ */

// ===== ANPASSEN: Deine Daten =====
const CFG = {
  owner: "DanielS1290",   // z.B. "maxmuster" – Besitzer des privaten Repos
  dataRepo: "kasse_data",           // Name deines privaten Repos
  guestRepo: "Kasse_Gast_data",     // eigenes Repo für Gäste (eigener Gast-Token, nur Zugriff auf dieses Repo)
  api: "https://api.github.com"
};
const GUEST_HOURS = 26;             // Gastzugang gilt ab Anmeldung so viele Stunden

// ===== VERSION (Format yy.mm.dd-x, x = laufende Nummer am Tag) =====
const VERSION = "26.12.22-9";

// ===== STATE =====
let session = null;        // { token, github, role, name, user }
let config = null;         // config.json
let todayFile = null;      // days/YYYY-MM-DD.json
let activeTab = "eintragen";
let historyCache = [];     // Cache für geladene Tage

// ===== HILFSFUNKTIONEN =====
const $ = s => document.querySelector(s);
const eur = n => (n ?? 0).toFixed(2).replace(".", ",") + " €";
const b64e = s => btoa(unescape(encodeURIComponent(s)));
const b64d = s => decodeURIComponent(escape(atob(s)));
// 24-Stunden-Dienst: fester 21-Tage-Rhythmus (So, Mi, Sa, Di, Do, Mo, Fr), Start So 20.12.2026, Wachwechsel 06:00 Uhr
const SHIFT_ANCHOR = Date.UTC(2026, 11, 20), SHIFT_OFFSETS = [0, 3, 6, 9, 11, 15, 19], SHIFT_CYCLE = 21, SHIFT_HOUR = 6;
// Schicht gilt von So 06:00 bis Folgetag 08:00; danach ist bis zum nächsten Dienst (06:00) die kommende Schicht aktiv (alles leer)
const SHIFT_END_HOUR = 8;
const shiftInfoAt = ts => {
  const n = new Date(ts - SHIFT_HOUR * 3600 * 1000);
  const days = Math.floor((Date.UTC(n.getFullYear(), n.getMonth(), n.getDate()) - SHIFT_ANCHOR) / 86400000);
  const cyc = Math.floor(days / SHIFT_CYCLE), rest = days - cyc * SHIFT_CYCLE;
  let off = SHIFT_OFFSETS[0];
  for (const o of SHIFT_OFFSETS) if (o <= rest) off = o;
  let d = new Date(SHIFT_ANCHOR + (cyc * SHIFT_CYCLE + off) * 86400000);
  let end = new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, SHIFT_END_HOUR).getTime();
  if (ts >= end) {
    const nx = SHIFT_OFFSETS.find(o => o > off);
    d = new Date(SHIFT_ANCHOR + (nx !== undefined ? cyc * SHIFT_CYCLE + nx : (cyc + 1) * SHIFT_CYCLE + SHIFT_OFFSETS[0]) * 86400000);
    end = new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, SHIFT_END_HOUR).getTime();
  }
  const start = new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), SHIFT_HOUR).getTime();
  return { date: `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`, end, idle: ts < start };
};
const dayStr = () => shiftInfoAt(Date.now()).date;
const dayPath = () => `days/${dayStr()}.json`;
const sum = e => (e.items || []).reduce((s, i) => s + i.price * i.qty, 0);
const statusLabel = s => ({ open:"offen", pushed:"wartet auf Zustimmung", approved:"✔ bezahlt", declined:"✘ abgelehnt", pending:"wartet auf Bestätigung" }[s] || s);

// ===== GITHUB API =====
async function gh(path, { method = "GET", body } = {}) {
  const res = await fetch(CFG.api + path, {
    method,
    cache: "no-cache",   // immer den aktuellen Stand holen (GitHub erlaubt sonst 60 s Browser-Cache)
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

// Repo: Gäste arbeiten nur in Kasse_Gast_data, alle anderen in Kasse_data (explizit überschreibbar)
const repoOf = () => (session && session.repo) || CFG.dataRepo;
async function readJson(path, repo = repoOf()) {
  const f = await gh(`/repos/${CFG.owner}/${repo}/contents/${path}`);
  return f ? { data: JSON.parse(b64d(f.content)), sha: f.sha } : null;
}

async function writeJson(path, obj, message, sha, repo = repoOf()) {
  return gh(`/repos/${CFG.owner}/${repo}/contents/${path}`, { method: "PUT", body: {
    message,
    content: b64e(JSON.stringify(obj, null, 2)),
    ...(sha ? { sha } : {})
  }});
}

// Lesen → ändern → schreiben (mit Retry bei Konflikt)
async function updateJsonRaw(path, mutator, message, repo = repoOf()) {
  for (let i = 0; i < 3; i++) {
    const cur = await readJson(path, repo);
    try {
      await writeJson(path, mutator(cur ? cur.data : null), message, cur ? cur.sha : undefined, repo);
      return;
    } catch (e) {
      if (!/^GitHub-Fehler/.test(e.message)) throw e;   // fachlicher Fehler aus dem Mutator → direkt melden
      if (i === 2) throw new Error("Speichern fehlgeschlagen – bitte erneut versuchen.");
    }
  }
}
async function updateJson(path, mutator, message, repo) {
  busyN++; showBusy();
  try { return await updateJsonRaw(path, mutator, message, repo); }
  finally { busyN--; if (!busyN && !busyHold) hideBusy(); }
}

// ===== DATEN LADEN =====
function defaultConfig() {
  return {
    breakfast: { price: 1.50 },
    rolls: [
      { id: "normal", name: "Normal", price: 1.50 },
      { id: "roggen", name: "Roggen", price: 1.50 },
      { id: "koerner", name: "Körner", price: 2.00 }
    ],
    meals: [
      { id: "mittagessen", name: "Mittagessen", price: 5.00 },
      { id: "kaffee", name: "Kaffee", price: 1.00 },
      { id: "abendessen", name: "Abendessen", price: 1.00 }
    ],
    snacks: [{ id: "duplo", name: "Duplo", price: 1.00 }],
    drinks: [{ id: "cokezero", name: "Coke Zero", price: 1.00 }],
    extras: [0.30, 0.50, 0.80, 1.00]
  };
}

async function loadData() {
  const c = await readJson("config.json");
  config = c && c.data && c.data.rolls && c.data.meals ? c.data : defaultConfig();
  config.snacks = config.snacks || [];
  config.drinks = config.drinks || [];
  if (session.role === "guest") return loadGuestData();
  const t = await readJson(dayPath());
  todayFile = t ? t.data : { date: dayStr(), entries: [] };
  const u = await readJson("users.json");
  if (u) {
    const me = u.data.find(x => x.github === session.github);
    if (me) session.user = me;
  }
  await loadGuests();
  guestHousekeeping();
}

// ===== GÄSTE (Repo Kasse_Gast_data: config.json = Spiegel der Artikel/Preise, guests.json = Gäste + Bestellungen) =====
// guests.json: [{ id, name, createdAt, until, orders: [{ date, items, status: "open"|"paid", createdAt, paidAt, paidBy, logged }] }]
let guests = [], guestRepoOk = false, guestHk = false, guestMode = false;
const guestToken = () => { try { return localStorage.getItem("kasse_gtoken") || ""; } catch (e) { return ""; } };
const gName = g => "Gast_" + g.name;
const gActive = g => Date.parse(g.until) > Date.now();
const gOpenOrders = g => (g.orders || []).filter(o => o.status === "open" && (o.items || []).length);
const gOpenSum = g => Math.round(gOpenOrders(g).reduce((a, o) => a + sum(o), 0) * 100) / 100;
const gPaid = g => !gOpenOrders(g).length && (g.orders || []).some(o => o.status === "paid");   // alles bar abkassiert
const gBusy = g => gOpenOrders(g).length > 0 || (g.orders || []).some(o => o.status === "paid" && !o.logged);

async function loadGuestData() {
  const f = await readJson("guests.json");
  const me = f && Array.isArray(f.data) && f.data.find(x => x.id === session.github);
  if (!me) throw new Error("Gastzugang nicht mehr vorhanden.");
  session.user = me;
  session.name = me.name;
  todayFile = { date: dayStr(), entries: (me.orders || []).filter(o => o.date === dayStr()).map(o => ({ user: me.id, name: me.name, items: o.items, status: o.status === "paid" ? "approved" : "open" })) };
}

// Gast-Ansicht: solange etwas offen ist, alle 15 s prüfen, ob der Kassierer abkassiert hat
async function refreshGuest() {
  if (document.hidden || booking || !session || session.role !== "guest" || !gOpenOrders(session.user).length) return;
  try {
    const s = session;
    await loadGuestData();
    if (session === s && !booking && !pressT && gPaid(s.user)) renderEintragen();
  } catch (e) { /* nächster Versuch beim nächsten Takt */ }
}
function startGuestLive() {
  stopLive();
  liveTimer = setInterval(refreshGuest, 15000);
  document.onvisibilitychange = refreshGuest;
}

async function loadGuests() {
  try {
    const f = await readJson("guests.json", CFG.guestRepo);
    guests = f && Array.isArray(f.data) ? f.data : [];
    guestRepoOk = true;
  } catch (e) { guests = []; guestRepoOk = false; }
}

// Offene Gast-Bestellungen von heute (für Übersicht / Brötchenzählung beim Personal)
const guestTodayEntries = () => guests.flatMap(g => gOpenOrders(g).filter(o => o.date === dayStr()).map(o => ({ user: g.id, name: gName(g), items: o.items, status: "open", guest: true })));

// Artikel & Preise ins Gast-Repo spiegeln (nur wenn sich etwas geändert hat)
async function syncGuestConfig() {
  const want = JSON.parse(JSON.stringify({ breakfast: config.breakfast, rolls: config.rolls, meals: config.meals, snacks: config.snacks || [], drinks: config.drinks || [], extras: config.extras, sunday: config.sunday }));
  const cur = await readJson("config.json", CFG.guestRepo);
  if (cur && JSON.stringify(cur.data) === JSON.stringify(want)) return;
  await writeJson("config.json", want, "Artikel & Preise aus Kasse übernommen", cur ? cur.sha : undefined, CFG.guestRepo);
}

// Bezahlte Gast-Bestellungen ins Kassenbuch (Kasse_data/days/<Bestelltag>.json) übernehmen – doppelt-sicher über cashKey
async function logPaidGuests() {
  const todo = guests.flatMap(g => (g.orders || []).filter(o => o.status === "paid" && !o.logged).map(o => ({ g, o })));
  if (!todo.length) return;
  const done = new Set();
  for (const { g, o } of todo) {
    const key = "gast:" + g.id + ":" + o.createdAt;
    await updateJsonRaw(`days/${o.date}.json`, day => {
      day = day || { date: o.date, entries: [] };
      day.entries = day.entries || [];
      if (!day.entries.some(e => e.cashKey === key))
        day.entries.push({ user: "gast-" + g.id, name: gName(g), items: o.items, status: "approved", guest: true, paidCash: true, cashKey: key, total: sum(o), createdAt: o.createdAt, respondedAt: o.paidAt, pushedBy: o.paidBy });
      return day;
    }, "Gast bar bezahlt: " + gName(g) + " " + eur(sum(o)), CFG.dataRepo);
    done.add(key);
  }
  await updateJsonRaw("guests.json", list => {
    (list || []).forEach(g => (g.orders || []).forEach(o => { if (done.has("gast:" + g.id + ":" + o.createdAt)) o.logged = true; }));
    return list;
  }, "Gast-Zahlungen protokolliert", CFG.guestRepo);
  await loadGuests();
}

// Einmal pro Sitzung: Preise spiegeln, Zahlungen nachprotokollieren, abgelaufene + erledigte Gäste löschen
async function guestHousekeeping() {
  if (guestHk || !guestRepoOk) return;
  guestHk = true;
  try {
    await syncGuestConfig();
    await logPaidGuests();
    if (guests.some(g => !gActive(g) && !gBusy(g))) {
      await updateJsonRaw("guests.json", list => (list || []).filter(g => gActive(g) || gBusy(g)), "Abgelaufene Gäste gelöscht", CFG.guestRepo);
      await loadGuests();
    }
  } catch (e) { guestHk = false; }
}

// ===== LOGIN / LOGOUT =====
// Login: Name (vom Admin angelegt) + 4-stellige PIN + gemeinsames Zugangs-Token (Contents-Recht auf Kasse_data).
// Die Benutzer brauchen kein eigenes GitHub-Konto. Die PIN steht nur als PBKDF2-Hash in users.json.
// Token, Name und PIN bleiben auf dem Gerät gespeichert (angemeldet bleiben).
const PIN_RE = /^\d{4}$/;
const DEFAULT_PIN = "0000"; // Start-PIN: gilt, solange ein Benutzer keine eigene PIN gesetzt hat
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
async function hashPin(pin, salt, id) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(pin), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: enc.encode(id + ":" + salt), iterations: 250000, hash: "SHA-256" }, key, 256);
  return hex(bits);
}
async function makePin(pin, id) {
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
  return { salt, hash: await hashPin(pin, salt, id) };
}

async function establishSession(token, nameInput, pin) {
  session = { token };
  const usersFile = await readJson("users.json");
  if (!usersFile) throw new Error("users.json nicht lesbar – Token oder Zugriff auf Kasse_data prüfen.");
  const users = usersFile.data || [];
  if (!PIN_RE.test(pin || "")) throw new Error("Die PIN muss aus genau 4 Ziffern bestehen.");
  const wanted = (nameInput || "").trim().toLowerCase();
  const u = wanted && users.find(x => x.name.trim().toLowerCase() === wanted);
  if (!u || u.role === "guest") throw new Error("Name oder PIN falsch.");
  let mustChange = false;
  if (u.pin) {
    if (await hashPin(pin, u.pin.salt, u.github) !== u.pin.hash) throw new Error("Name oder PIN falsch.");
  } else {
    // keine eigene PIN: es gilt die Start-PIN 0000, danach muss der Benutzer eine neue vergeben
    if (pin !== DEFAULT_PIN) throw new Error("Name oder PIN falsch.");
    mustChange = true;
  }
  session = { token, github: u.github, role: u.role, name: u.name, user: u, mustChangePin: mustChange, pinForced: mustChange };
  try {
    localStorage.setItem("kasse_token", token);
    localStorage.setItem("kasse_lastname", u.name);
    localStorage.setItem("kasse_user", u.name);
    localStorage.setItem("kasse_pin", pin);
  } catch (e) {}
  await loadData();
}

const MDI = {
  eye: "M12,9A3,3 0 0,0 9,12A3,3 0 0,0 12,15A3,3 0 0,0 15,12A3,3 0 0,0 12,9M12,17A5,5 0 0,1 7,12A5,5 0 0,1 12,7A5,5 0 0,1 17,12A5,5 0 0,1 12,17M12,4.5C7,4.5 2.73,7.61 1,12C2.73,16.39 7,19.5 12,19.5C17,19.5 21.27,16.39 23,12C21.27,7.61 17,4.5 12,4.5Z",
  eyeOff: "M11.83,9L15,12.16C15,12.11 15,12.05 15,12A3,3 0 0,0 12,9C11.94,9 11.89,9 11.83,9M7.53,9.8L9.08,11.35C9.03,11.56 9,11.77 9,12A3,3 0 0,0 12,15C12.22,15 12.44,14.97 12.65,14.92L14.2,16.47C13.53,16.8 12.79,17 12,17A5,5 0 0,1 7,12C7,11.21 7.2,10.47 7.53,9.8M2,4.27L4.28,6.55L4.73,7C3.08,8.3 1.78,10 1,12C2.73,16.39 7,19.5 12,19.5C13.55,19.5 15.03,19.2 16.38,18.66L16.81,19.08L19.73,22L21,20.73L3.27,3M12,7A5,5 0 0,1 17,12C17,12.64 16.87,13.26 16.64,13.82L19.57,16.75C21.07,15.5 22.27,13.86 23,12C21.27,7.61 17,4.5 12,4.5C10.6,4.5 9.26,4.75 8,5.2L10.17,7.35C10.74,7.13 11.35,7 12,7Z",
  close: "M19,6.41L17.59,5L12,10.59L6.41,5L5,6.41L10.59,12L5,17.59L6.41,19L12,13.41L17.59,19L19,17.59L13.41,12L19,6.41Z"
};
const mdi = (d, size = 20) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="currentColor" style="display:inline-block;vertical-align:middle"><path d="${d}"/></svg>`;
const ROLE_LABEL = { user: "Benutzer", kassenwart: "Kassierer", admin: "Admin" };
const storedToken = () => { try { return localStorage.getItem("kasse_token") || ""; } catch (e) { return ""; } };
const lastName = () => { try { return localStorage.getItem("kasse_lastname") || ""; } catch (e) { return ""; } };

async function login() {
  busyN++; showBusy("Anmeldung …");
  try { await loginInner(); } finally { busyN--; hideBusy(); }
}
async function loginInner() {
  const stored = storedToken();
  const token = stored || ($("#login-token") ? $("#login-token").value.trim() : "");
  const name = $("#login-name").value.trim();
  const pin = $("#login-pin").value.trim();
  if (!name) return alert("Bitte Namen eingeben.");
  if (!pin) return alert("Bitte PIN eingeben.");
  if (!token) return alert("Bitte Token eingeben.");
  try {
    await establishSession(token, name, pin);
    render();
  } catch (e) {
    session = null;
    if (stored && /GitHub-Fehler (401|403)|nicht lesbar/.test(e.message)) {
      try { localStorage.removeItem("kasse_token"); } catch (x) {}
      alert("Das gespeicherte Token ist ungültig oder abgelaufen. Bitte neues Token eingeben.");
      return renderLogin();
    }
    alert(e.message);
  }
}

function forgetToken() {
  try { localStorage.removeItem("kasse_token"); } catch (e) {}
  renderLogin();
}

function logout() {
  if (session && session.role === "guest") guestMode = true;   // nächster Gast auf demselben Handy
  session = null;
  cart = {};
  popupLater = false;
  removePopup();
  try { localStorage.removeItem("kasse_user"); localStorage.removeItem("kasse_pin"); localStorage.removeItem("kasse_guest"); } catch (e) {}
  render();
}

// ===== EINTRAGEN =====
async function addItems(items, label) {
  if (session.role === "guest") {
    await updateJson("guests.json", list => {
      const g = (list || []).find(x => x.id === session.github);
      if (!g) throw new Error("Gastzugang nicht mehr vorhanden.");
      if (!gActive(g)) throw new Error("Dein Gastzugang ist abgelaufen.");
      g.orders = g.orders || [];
      let o = g.orders.find(x => x.date === dayStr() && x.status === "open");
      if (!o) { o = { date: dayStr(), items: [], status: "open", createdAt: new Date().toISOString() }; g.orders.push(o); }
      for (const it of items) {
        const ex = o.items.find(i => i.article === it.article && i.price === it.price);
        if (ex) ex.qty += it.qty; else o.items.push({ ...it });
      }
      return list;
    }, label + " – Gast " + session.name);
    await loadData();
    render();
    return;
  }
  await updateJson(dayPath(), day => {
    day = day || { date: dayStr(), entries: [] };
    day.entries = day.entries || [];
    let e = day.entries.find(x => x.user === session.github && x.status === "open");
    if (!e) {
      e = { user: session.github, name: session.name, items: [], status: "open", createdAt: new Date().toISOString() };
      if (session.role === "guest") e.guest = true;
      day.entries.push(e);
    }
    for (const it of items) {
      const ex = e.items.find(i => i.article === it.article && i.price === it.price);
      if (ex) ex.qty += it.qty;
      else e.items.push({ ...it });
    }
    return day;
  }, label + " – " + session.name);
  await loadData();
  render();
}

async function removeOne(article, price) {
  const key = String(article);
  const it = (todayFile.entries || []).flatMap(e => e.items).find(i => i.article === key && i.price === price);
  if (!confirm("1× " + (it ? it.name : key) + " stornieren?")) return;
  await updateJson(dayPath(), day => {
    const e = (day.entries || []).find(x => x.user === session.github && x.status === "open");
    const ex = e && e.items.find(i => i.article === key && i.price === price);
    if (!ex) throw new Error("Artikel nicht mehr vorhanden (schon gepusht?).");
    ex.qty -= 1;
    e.items = e.items.filter(i => i.qty > 0);
    if (!e.items.length) day.entries = day.entries.filter(x => x !== e);
    return day;
  }, "Storno 1 Artikel – " + session.name);
  await loadData();
  render();
}
async function cancelAll() {
  if (!confirm("Alle heutigen Buchungen stornieren?")) return;
  await updateJson(dayPath(), day => {
    const before = (day.entries || []).length;
    day.entries = (day.entries || []).filter(x => !(x.user === session.github && x.status === "open"));
    if (day.entries.length === before) throw new Error("Nichts zu stornieren (schon gepusht?).");
    return day;
  }, "Storno alles – " + session.name);
  await loadData();
  render();
}

// ----- WARENKORB: erst alles antippen, dann unten buchen -----
let cart = {};          // key -> Anzahl; r:<id> Brötchen, m:<id> Mahlzeit, x:<betrag> Sonstiges
let booking = false;
const openG = { sd: false };
const extraList = () => (config.extras && config.extras.length ? config.extras : [0.3, 0.5, 0.8, 1]);
const sundayItems = () => (config.sunday && config.sunday.items && config.sunday.items.length ? config.sunday.items : [{ id: "knobi", name: "Knobibaguette", price: 2 }, { id: "kraeuter", name: "Kräuterbaguette", price: 2 }]);
const sundayOn = () => !!(config.sunday && config.sunday.active);
const rollPrice = r => r.price ?? config.breakfast.price;
function cartItems() {
  const items = [];
  for (const [key, qty] of Object.entries(cart)) {
    if (!(qty > 0)) continue;
    const [kind, id] = [key.slice(0, 1), key.slice(2)];
    if (kind === "r") { const r = config.rolls.find(x => x.id === id); if (r && !r.hidden) items.push({ article: r.id, name: r.name, price: rollPrice(r), qty, countOnly: true }); }
    else if (kind === "b") { const r = sundayItems().find(x => x.id === id); if (r && sundayOn()) items.push({ article: "b-" + r.id, name: r.name, price: r.price, qty, countOnly: true }); }
    else if (kind === "m") { const m = config.meals.find(x => x.id === id); if (m && !m.hidden) items.push({ article: m.id, name: m.name, price: m.price, qty }); }
    else if (kind === "s" || kind === "d") { const a = (kind === "s" ? config.snacks : config.drinks).find(x => x.id === id); if (a && !a.hidden) items.push({ article: a.id, name: a.name, price: a.price, qty }); }
    else if (kind === "x") { const v = parseFloat(id); items.push({ article: "extra-" + Math.round(v * 100), name: eur(v), price: v, qty }); }
  }
  return items;
}
const cartTotal = () => Math.round(cartItems().reduce((a, i) => a + i.price * i.qty, 0) * 100) / 100;
function cartAdd(key) {
  if (key.startsWith("m:") || key.startsWith("b:")) { if (cart[key]) delete cart[key]; else cart[key] = 1; }  // Einfachwahl: Antippen wählt an/ab
  else cart[key] = (cart[key] || 0) + 1;
  renderEintragen();
}
function cartSub(key) { if (cart[key] > 1) cart[key]--; else delete cart[key]; renderEintragen(); }
function cartClear() { cart = {}; renderEintragen(); }
// Kurz tippen = +1, lang drücken (0,5 s) = Zähler auf 0
let pressT = null, pressLong = false;
function pressStart(key) {
  pressLong = false; clearTimeout(pressT);
  pressT = setTimeout(() => { pressT = null; pressLong = true; if (navigator.vibrate) try { navigator.vibrate(30); } catch (e) {} delete cart[key]; renderEintragen(); }, 500);
}
function pressEnd(key) {
  if (pressT) { clearTimeout(pressT); pressT = null; if (!pressLong) cartAdd(key); }
}
function pressCancel() { clearTimeout(pressT); pressT = null; }
async function bookCart() {
  const had = new Set();
  for (const e of (todayFile.entries || [])) if (e.user === session.github && e.status !== "declined") for (const i of e.items) had.add(i.article);
  const items = cartItems().filter(i => !config.meals.some(m => m.id === i.article) || !had.has(i.article));
  if (!items.length || booking) return;
  booking = true;
  const btn = document.querySelector("#book-btn");
  if (btn) { btn.disabled = true; btn.textContent = "Buche …"; }
  try {
    await addItems(items, "Buchung: " + items.map(i => i.qty + "× " + i.name).join(", "));
    cart = {};
    render();
  } catch (e) {
    alert("Buchung fehlgeschlagen: " + e.message);
    renderEintragen();
  } finally { booking = false; }
}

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
  if (!confirm("Alle offenen Beträge heute abschließen? Danach kannst du allen per WhatsApp den offenen Betrag schicken.")) return;
  window._sent = {};
  const today = dayStr();

  // 1. Status auf "pushed" setzen
  await updateJson(dayPath(), day => {
    (day.entries || []).forEach(e => {
      if (e.status === "open" && !e.guest) {
        e.status = "pushed";
        e.pushedBy = session.github;
        e.pushedAt = new Date().toISOString();
      }
    });
    return day;
  }, "Tagesabschluss gepusht von " + session.name);

  await loadData();
  render();
}

// Abbuchung genau einmal: Marker in u.charged verhindert Doppelabbuchung bei Wiederholung.
async function chargeOnce(key, amount, msg) {
  await updateJson("users.json", users => {
    const u = users.find(x => x.github === session.github);
    if (!u) throw new Error("Benutzer nicht gefunden.");
    u.charged = u.charged || [];
    if (!u.charged.includes(key)) {
      u.balance = Math.round((u.balance - amount) * 100) / 100;
      u.charged.push(key);
      if (u.charged.length > 60) u.charged = u.charged.slice(-60);
    }
    return users;
  }, msg);
}
let busyN = 0, busyHold = false;
function showBusy(text) {
  const old = document.querySelector("#busy");
  if (old) { if (text) old.querySelector(".bt").textContent = text; return; }
  const d = document.createElement("div");
  d.id = "busy"; d.className = "modal"; d.style.zIndex = 70;
  d.innerHTML = `<div class="sheet" style="text-align:center"><div class="card"><div class="spin"></div><div class="bt" style="font-size:16px;margin-top:14px">${text || "Bitte warten …"}</div></div></div>`;
  document.body.appendChild(d);
}
function hideBusy() { busyHold = false; if (busyN) return; const d = document.querySelector("#busy"); if (d) d.remove(); }
let responding = false;
async function respond(ok) {
  if (responding) return;
  const e = todayFile.entries.find(x => x.user === session.github && x.status === "pushed");
  if (!e) return;
  const total = sum(e);
  const key = "day:" + dayStr() + ":" + (e.createdAt || "") + ":" + (e.pushedAt || "");
  responding = true;
  document.querySelectorAll(".pending button").forEach(b => b.disabled = true);
  busyHold = true; showBusy("Zahlung wird verbucht …");
  try {
    // 1. ZUERST abbuchen (mit Marker), 2. dann erst als bezahlt markieren
    if (ok) await chargeOnce(key, total, "Belastung " + eur(total) + " (" + session.name + ")");
    await updateJson(dayPath(), day => {
      const en = day.entries.find(x => x.user === session.github && x.status === "pushed");
      if (en) {
        en.status = ok ? "approved" : "declined";
        en.total = total;
        en.respondedAt = new Date().toISOString();
      }
      return day;
    }, (ok ? "Zustimmung" : "Ablehnung") + " " + session.name);
  } catch (err) {
    responding = false; hideBusy();
    alert("Es ist ein Fehler aufgetreten: " + err.message + "\nBitte nochmal auf Zustimmen tippen – es wird nicht doppelt abgebucht.");
    try { await loadData(); } catch (e2) {}
    render();
    return;
  }
  responding = false;
  await loadData();
  hideBusy();
  render();
  if (ok) showNotice("Betrag beglichen", `<b>${eur(total)}</b> wurden abgebucht.<br>Aktuelles Guthaben: <b class="${balClass(session.user.balance)}">${eur(session.user.balance)}</b>`);
}

function fillAmt(github, a) { const el = document.getElementById("amt-" + github); if (el) { const cur = parseFloat(String(el.value).replace(",", ".")) || 0; el.value = (Math.round((cur + a) * 100) / 100).toFixed(2).replace(".", ","); el.focus(); } }
async function bookTopUp(github) {
  const el = document.getElementById("amt-" + github);
  const amount = parseFloat(String((el && el.value) || "").replace(",", "."));
  if (!amount || amount <= 0 || isNaN(amount)) return alert("Bitte gültigen Betrag eingeben.");
  const u = (window._users || []).find(x => x.github === github);
  if (!confirm(eur(amount) + " wirklich auf das Konto von " + (u ? u.name : github) + " aufladen?")) return;
  await topUp(github, amount);
}
async function topUp(github, amount) {
  if (!amount || amount <= 0 || isNaN(amount)) return alert("Bitte gültigen Betrag eingeben.");
  await updateJson("users.json", users => {
    const u = users.find(x => x.github === github);
    if (u) u.balance = Math.round((u.balance + amount) * 100) / 100;
    return users;
  }, "Guthaben +" + eur(amount) + " für " + github);
  try {
    const u = (window._users || []).find(x => x.github === github);
    const now = new Date().toISOString();
    await updateJson("credits.json", list => {
      list = Array.isArray(list) ? list : [];
      list.push({ id: Date.now(), user: github, name: u ? u.name : github, text: "Aufladung", kind: "topup", amount, by: session.name, at: now, seenAt: now });
      return list;
    }, "Aufladung-Protokoll: " + (u ? u.name : github));
  } catch (e) {}
  await loadData();
  render();
}
// Aufladeverlauf des eigenen Kontos (Tipp auf das Guthaben)
async function showTopupHistory() {
  let list = [];
  try { list = (await loadCredits()).filter(c => c.user === session.github).reverse(); } catch (e) { return alert("Verlauf konnte nicht geladen werden: " + e.message); }
  const fmt = iso => { const d = new Date(iso); return d.toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit", year: "2-digit" }) + " " + d.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" }); };
  const body = list.length ? `<div style="max-height:50vh;overflow:auto;text-align:left">${list.slice(0, 40).map(c => `<div class="row"><span class="l">${esc(c.kind === "topup" ? "Aufladung" : "Gutschrift: " + c.text)}<small>${fmt(c.at)}${c.by ? " · " + esc(c.by) : ""}</small></span><b class="pos">+${eur(c.amount)}</b></div>`).join("")}</div>` : "Noch keine Aufladungen oder Gutschriften.";
  showNotice("Aufladeverlauf", body);
}

// ----- RECHNUNGEN (Kassierer stellt in Rechnung, Benutzer bestätigt) -----
async function loadInvoices() {
  const f = await readJson("invoices.json");
  return f && Array.isArray(f.data) ? f.data : [];
}

async function createInvoice() {
  const user = $("#inv-user").value;
  const amount = Math.round(parseFloat(String($("#inv-amt").value).replace(",", ".")) * 100) / 100;
  const text = $("#inv-txt").value.trim();
  if (!user) return alert("Bitte Benutzer wählen.");
  if (!amount || amount <= 0) return alert("Bitte gültigen Betrag eingeben.");
  if (!text) return alert("Bitte einen Text eingeben.");
  const target = (window._users || []).find(u => u.github === user);
  const inv = { id: Date.now(), user, name: target ? target.name : user, text, amount, status: "pending", createdBy: session.name, createdAt: new Date().toISOString() };
  const btn = document.querySelector("#inv-btn");
  if (btn) { btn.disabled = true; btn.textContent = "Speichere …"; }
  try {
    await updateJson("invoices.json", list => {
      list = Array.isArray(list) ? list : [];
      list.push(inv);
      return list;
    }, "Rechnung " + eur(amount) + " für " + inv.name);
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = "In Rechnung stellen"; }
    return alert("Rechnung konnte nicht gespeichert werden: " + e.message);
  }
  window._lastInv = inv;
  renderKasse();
}

async function respondInvoice(id, ok) {
  if (responding) return;
  const inv0 = (await loadInvoices()).find(x => x.id === id && x.user === session.github);
  if (!inv0) { alert("Rechnung nicht gefunden."); return; }
  const amount = inv0.amount;
  responding = true;
  document.querySelectorAll(".pending button").forEach(b => b.disabled = true);
  busyHold = true; showBusy("Zahlung wird verbucht …");
  try {
    if (ok) await chargeOnce("inv:" + id, amount, "Belastung Rechnung " + eur(amount) + " (" + session.name + ")");
    await updateJson("invoices.json", list => {
      const inv = (list || []).find(x => x.id === id && x.user === session.github && x.status === "pending");
      if (inv) {
        inv.status = ok ? "approved" : "declined";
        inv.respondedAt = new Date().toISOString();
      }
      return list;
    }, (ok ? "Rechnung bestätigt" : "Rechnung abgelehnt") + " – " + session.name);
  } catch (err) {
    responding = false; hideBusy();
    alert("Es ist ein Fehler aufgetreten: " + err.message + "\nBitte nochmal auf Bestätigen tippen – es wird nicht doppelt abgebucht.");
    try { await loadData(); } catch (e2) {}
    render();
    return;
  }
  responding = false;
  await loadData();
  hideBusy();
  render();
  if (ok) showNotice("Betrag beglichen", `<b>${eur(amount)}</b> wurden abgebucht.<br>Aktuelles Guthaben: <b class="${balClass(session.user.balance)}">${eur(session.user.balance)}</b>`);
}

// ----- WHATSAPP-ERINNERUNG (öffnet WhatsApp mit fertigem Text, Senden tippt der Kassierer) -----
const appUrl = () => location.origin + location.pathname;
function waLink(user, text) {
  let p = ((user && user.phone) || "").replace(/[^0-9+]/g, "").replace(/^\+/, "");
  if (p.startsWith("00")) p = p.slice(2);
  else if (p.startsWith("0")) p = "49" + p.slice(1);
  return "https://wa.me/" + p + "?text=" + encodeURIComponent(text);
}
const hasPhone = user => !!(user && user.phone && user.phone.replace(/\D/g, "").length >= 6);
const waBtn = (user, text) => hasPhone(user)
  ? `<a class="wa" href="${waLink(user, text)}" target="_blank" rel="noopener">WhatsApp</a>`
  : `<small style="color:var(--warn,#e0a030)">keine Handynummer – Benutzer muss sie im Tab Konto eintragen</small>`;
const dayMsg = (e, d, m) => `Hallo ${e.name || e.user}, am ${d}.${m}. sind bei dir ${eur(sum(e))} offen (${itemsText(e)}). Bitte in der Kasse-App bestätigen: ${appUrl()}`;
window._sent = window._sent || {};
// Nächste Nachricht des Tagesabschlusses öffnen (ein Tipp = eine Person, Browser erlauben nur ein Fenster pro Tipp)
function groupMsg() {
  const [y, m, d] = dayStr().split("-");
  const pushed = ((todayFile && todayFile.entries) || []).filter(x => x.status === "pushed");
  const lines = pushed.map(e => `${e.name || e.user}: ${eur(sum(e))}`);
  const total = pushed.reduce((a, e) => a + sum(e), 0);
  return `Essensliste FRW 10/1 – offene Beträge vom ${d}.${m}.${y.slice(2)}:\n${lines.join("\n")}\nSumme: ${eur(total)}\nBitte in der App bestätigen: ${appUrl()}`;
}
function sendGroup() { window.open("https://wa.me/?text=" + encodeURIComponent(groupMsg()), "_blank"); }
async function copyGroup() {
  try { await navigator.clipboard.writeText(groupMsg()); alert("Text kopiert."); }
  catch (e) { prompt("Text zum Kopieren:", groupMsg()); }
}
function sendNext() {
  const [y, m, d] = dayStr().split("-");
  const users = window._users || [];
  const e = ((todayFile && todayFile.entries) || []).find(x => x.status === "pushed" && !window._sent[x.user] && hasPhone(users.find(u => u.github === x.user)));
  if (!e) return;
  window._sent[e.user] = true;
  window.open(waLink(users.find(u => u.github === e.user), dayMsg(e, d, m)), "_blank");
  renderKasse();
}

// ===== ADMIN =====
const slug = n => n.toLowerCase().replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "user";

async function addUser() {
  const name = $("#nu-name").value.trim();
  const role = $("#nu-role").value;
  if (!name) return alert("Name erforderlich.");
  const existing = window._adminUsers || [];
  if (existing.find(u => u.name.trim().toLowerCase() === name.toLowerCase())) return alert("Name existiert bereits.");
  let id = slug(name), n = 2;
  while (existing.find(u => u.github === id)) id = slug(name) + "-" + n++;
  await updateJson("users.json", users => {
    users = users || [];
    if (users.find(u => u.name.trim().toLowerCase() === name.toLowerCase() || u.github === id)) throw new Error("Name existiert bereits.");
    users.push({ github: id, name, role, phone: "", balance: 0 });
    return users;
  }, "Neuer Benutzer: " + name);
  render();
}

async function resetPin(i) {
  const target = (window._adminUsers || [])[i];
  if (!target || !confirm("PIN von " + target.name + " auf 0000 zurücksetzen? Beim nächsten Login muss der Benutzer eine neue PIN vergeben.")) return;
  await updateJson("users.json", users => {
    const u = users.find(x => x.github === target.github);
    if (u) delete u.pin;
    return users;
  }, "PIN zurückgesetzt: " + target.name);
  render();
}

// Jeder Benutzer pflegt seine Handynummer (für WhatsApp-Erinnerungen) selbst
async function saveMyPhone() {
  const phone = $("#my-phone").value.trim();
  if (phone && !/^[+0-9][0-9 ()\/.-]{5,}$/.test(phone)) return alert("Bitte eine gültige Handynummer eingeben, z.B. 0171 1234567.");
  await updateJson("users.json", users => {
    const u = users.find(x => x.github === session.github);
    if (!u) throw new Error("Benutzer nicht gefunden.");
    u.phone = phone;
    return users;
  }, "Handynummer geändert: " + session.name);
  session.user.phone = phone;
  alert(phone ? "Handynummer gespeichert." : "Handynummer entfernt.");
  render();
}

async function saveUser(i) {
  const name = $("#name-" + i).value.trim();
  const newRole = $("#role-" + i).value;
  const list = window._adminUsers || [];
  const target = list[i];
  if (!target) return;
  if (!name) return alert("Name erforderlich.");
  if (list.some((u, k) => k !== i && u.name.trim().toLowerCase() === name.toLowerCase())) return alert("Name existiert bereits.");
  if (target.github === session.github && newRole !== "admin")
    return alert("Du kannst dir die Admin-Rolle nicht selbst entziehen.");
  await updateJson("users.json", users => {
    const u = users.find(x => x.github === target.github);
    if (!u) throw new Error("Benutzer nicht gefunden.");
    u.name = name;
    u.role = newRole;
    return users;
  }, "Benutzer geändert: " + name);
  if (target.github === session.github) { session.name = name; session.role = newRole; }
  render();
}

async function deleteUser(i) {
  const target = (window._adminUsers || [])[i];
  if (!target) return;
  if (target.github === session.github) return alert("Du kannst dich nicht selbst löschen.");
  if (!confirm("Benutzer „" + target.name + "“ wirklich löschen?\nAktuelles Guthaben: " + eur(target.balance) + "\nBisherige Buchungen bleiben in der Historie erhalten.")) return;
  await updateJson("users.json", users => users.filter(x => x.github !== target.github), "Benutzer gelöscht: " + target.name);
  render();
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
const lowNotice = () => {
  const b = session.user.balance ?? 0;
  if (b >= lowLimit()) return "";
  return `<div class="card warnbox"><b>${b <= 0 ? "Du bist pleite!" : "Du bist fast pleite!"}</b><div style="margin-top:2px">Kontostand: <b>${eur(b)}</b></div><div class="mut" style="margin-top:2px">Bitte beim Kassierer aufladen</div></div>`;
};
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const ICON = {
  fire: "M17.66 11.2C17.43 10.9 17.15 10.64 16.89 10.38C16.22 9.78 15.46 9.35 14.82 8.72C13.33 7.26 13 4.85 13.95 3C13 3.23 12.17 3.75 11.46 4.32C8.87 6.4 7.85 10.07 9.07 13.22C9.11 13.32 9.15 13.42 9.15 13.55C9.15 13.77 9 13.97 8.8 14.05C8.57 14.15 8.33 14.09 8.14 13.93C8.08 13.88 8.04 13.83 8 13.76C6.87 12.33 6.69 10.28 7.45 8.64C5.78 10 4.87 12.3 5 14.47C5.06 14.97 5.12 15.47 5.29 15.97C5.43 16.57 5.7 17.17 6 17.7C7.08 19.43 8.95 20.67 10.96 20.92C13.1 21.19 15.39 20.8 17.03 19.32C18.86 17.66 19.5 15 18.56 12.72L18.43 12.46C18.22 12 17.66 11.2 17.66 11.2M14.5 17.5C14.22 17.74 13.76 18 13.4 18.1C12.28 18.5 11.16 17.94 10.5 17.28C11.69 17 12.4 16.12 12.61 15.23C12.78 14.43 12.46 13.77 12.33 13C12.21 12.26 12.23 11.63 12.5 10.94C12.69 11.32 12.89 11.7 13.13 12C13.9 13 15.11 13.44 15.37 14.8C15.41 14.94 15.43 15.08 15.43 15.23C15.46 16.05 15.1 16.95 14.5 17.5H14.5Z",
  plus: "M19,13H13V19H11V13H5V11H11V5H13V11H19V13Z",
  euro: "M15 18.5C12.5 18.5 10.32 17.08 9.24 15H15L16 13H8.58C8.53 12.67 8.5 12.34 8.5 12S8.53 11.33 8.58 11H15L16 9H9.24C10.32 6.92 12.5 5.5 15 5.5C16.61 5.5 18.09 6.09 19.23 7.07L21 5.3C19.41 3.87 17.3 3 15 3C11.08 3 7.76 5.5 6.5 9H3L2 11H6.06C6 11.33 6 11.66 6 12S6 12.67 6.06 13H3L2 15H6.5C7.76 18.5 11.08 21 15 21C17.31 21 19.41 20.13 21 18.7L19.22 16.93C18.09 17.91 16.62 18.5 15 18.5Z",
  list: "M7,5H21V7H7V5M7,13V11H21V13H7M4,4.5A1.5,1.5 0 0,1 5.5,6A1.5,1.5 0 0,1 4,7.5A1.5,1.5 0 0,1 2.5,6A1.5,1.5 0 0,1 4,4.5M4,10.5A1.5,1.5 0 0,1 5.5,12A1.5,1.5 0 0,1 4,13.5A1.5,1.5 0 0,1 2.5,12A1.5,1.5 0 0,1 4,10.5M7,19V17H21V19H7M4,16.5A1.5,1.5 0 0,1 5.5,18A1.5,1.5 0 0,1 4,19.5A1.5,1.5 0 0,1 2.5,18A1.5,1.5 0 0,1 4,16.5Z",
  cart: "M17,18C15.89,18 15,18.89 15,20A2,2 0 0,0 17,22A2,2 0 0,0 19,20C19,18.89 18.1,18 17,18M1,2V4H3L6.6,11.59L5.24,14.04C5.09,14.32 5,14.65 5,15A2,2 0 0,0 7,17H19V15H7.42A0.25,0.25 0 0,1 7.17,14.75C7.17,14.7 7.18,14.66 7.2,14.63L8.1,13H15.55C16.3,13 16.96,12.58 17.3,11.97L20.88,5.5C20.95,5.34 21,5.17 21,5A1,1 0 0,0 20,4H5.21L4.27,2M7,18C5.89,18 5,18.89 5,20A2,2 0 0,0 7,22A2,2 0 0,0 9,20C9,18.89 8.1,18 7,18Z",
  camera: "M4,4H7L9,2H15L17,4H20A2,2 0 0,1 22,6V18A2,2 0 0,1 20,20H4A2,2 0 0,1 2,18V6A2,2 0 0,1 4,4M12,7A5,5 0 0,0 7,12A5,5 0 0,0 12,17A5,5 0 0,0 17,12A5,5 0 0,0 12,7M12,9A3,3 0 0,1 15,12A3,3 0 0,1 12,15A3,3 0 0,1 9,12A3,3 0 0,1 12,9Z",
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
  if (guestMode || (guestToken() && !storedToken())) return renderGuest();
  document.querySelector("#app").innerHTML = `
    <div class="login">
      <img class="logo" src="wappen.png" alt="Feuerwache 10">
      <h1>Essensliste FRW 10/1</h1>
      <div class="mut"><i>Hier wird noch kameradschaftlich abgezockt.</i></div>
      <label for="login-name">Dein Name</label>
      <input id="login-name" autocomplete="username" value="${esc(lastName())}">
      <label for="login-pin">PIN (4 Ziffern)</label>
      <input id="login-pin" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="current-password">
      ${storedToken() ? "" : `<label for="login-token">Zugangs-Token (nur einmal pro Gerät)</label>
      <input id="login-token" type="password" placeholder="github_pat_…" autocomplete="off">
      <button onclick="scanQr()">${ico("camera")} Token per QR-Code scannen (Kamera)</button>`}
      <button class="primary" onclick="login()">Anmelden</button>
      ${guestToken() ? `<button onclick="guestMode=true;renderGuest()">Als Gast anmelden</button>` : ""}
      <p class="mut" style="margin-top:18px;text-align:center">${storedToken() ? 'Token ist auf diesem Gerät gespeichert. <a href="#" onclick="forgetToken();return false" style="color:var(--mut)">Token entfernen</a>' : "Token und Anmeldung bleiben auf diesem Gerät gespeichert, bis du dich abmeldest."}</p>
      <div class="ver">Version ${VERSION}</div>
    </div>`;
}

// ----- GASTZUGANG (26 Stunden ab Anmeldung, nur Name, eigener Gast-Token aus dem QR-Code, bezahlt wird bar beim Kassierer) -----
function renderGuest() {
  const gt = guestToken();
  document.querySelector("#app").innerHTML = `
    <div class="login">
      <img class="logo" src="wappen.png" alt="Feuerwache 10">
      <h1>Essensliste FRW 10/1</h1>
      <div class="mut"><i>Hier wird noch kameradschaftlich abgezockt.</i></div>
      <div class="mut" style="margin-top:6px">Gastzugang · bezahlt wird bar beim Kassierer</div>
      ${gt ? `<label for="g-name">Dein Name</label>
      <input id="g-name" autocomplete="off" onkeydown="if(event.key==='Enter')guestLogin()">
      <button class="primary" onclick="guestLogin()">Anmelden</button>`
      : `<div class="card warnbox" style="margin-top:18px">Kein Gast-Zugang auf diesem Gerät. Bitte den Gast-QR-Code beim Kassierer mit der Handykamera scannen.</div>`}
      ${storedToken() ? `<button onclick="guestMode=false;renderLogin()">Zur Mitarbeiter-Anmeldung</button>` : ""}
      <div class="ver">Version ${VERSION}</div>
    </div>`;
}
async function guestLogin() {
  const gt = guestToken();
  const name = ($("#g-name") ? $("#g-name").value : "").trim().replace(/\s+/g, " ").slice(0, 30);
  if (!name) return alert("Bitte Namen eingeben.");
  if (!gt) return alert("Kein Gast-Token – bitte den QR-Code beim Kassierer scannen.");
  busyN++; showBusy("Anmeldung …");
  try {
    session = { token: gt, repo: CFG.guestRepo, role: "guest" };
    let me = null;
    await updateJsonRaw("guests.json", list => {
      list = Array.isArray(list) ? list : [];
      const taken = n => list.some(g => g.name.toLowerCase() === n.toLowerCase());
      let disp = name, k = 2;
      while (taken(disp)) disp = `${name} (${k++})`;
      const now = Date.now();
      me = { id: "g" + now.toString(36) + hex(crypto.getRandomValues(new Uint8Array(3))), name: disp, createdAt: new Date(now).toISOString(), until: new Date(shiftInfoAt(now).end).toISOString(), orders: [] };
      list.push(me);
      return list;
    }, "Gast angemeldet: " + name);
    session = { token: gt, repo: CFG.guestRepo, role: "guest", github: me.id, name: me.name, user: me };
    try { localStorage.setItem("kasse_guest", me.id); } catch (e) {}
    activeTab = "eintragen";
    await loadData();
    render();
  } catch (e) {
    session = null;
    alert(/GitHub-Fehler (401|403)/.test(e.message) ? "Der Gast-Zugang ist ungültig. Bitte den aktuellen QR-Code beim Kassierer scannen." : e.message);
  } finally { busyN--; hideBusy(); }
}
// Gespeicherten Gast auf diesem Gerät wieder anmelden (falls noch gültig)
async function restoreGuest() {
  let id = "";
  try { id = localStorage.getItem("kasse_guest") || ""; } catch (e) {}
  const gt = guestToken();
  if (!id || !gt) return false;
  session = { token: gt, repo: CFG.guestRepo, role: "guest", github: id, name: "" };
  try {
    await loadData();
    if (!gActive(session.user)) throw new Error("abgelaufen");
    return true;
  } catch (e) {
    session = null;
    try { localStorage.removeItem("kasse_guest"); } catch (x) {}
    return false;
  }
}

// ----- QR-CODE-SCANNER (Kamera) für das Zugangs-Token -----
let scanStream = null, scanRun = false;
function tokenFromQr(text) {
  const m = /[#&]t=([A-Za-z0-9_\-]+)/.exec(text || "");
  if (m) return m[1];
  const t = (text || "").trim();
  return /^[A-Za-z0-9_\-]{20,}$/.test(t) ? t : "";
}
function stopScan() {
  scanRun = false;
  if (scanStream) { scanStream.getTracks().forEach(t => t.stop()); scanStream = null; }
  const o = document.querySelector("#scan"); if (o) o.remove();
}
async function scanQr() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return alert("Die Kamera ist hier nicht verfügbar (Seite muss über https geöffnet sein).");
  const o = document.createElement("div");
  o.id = "scan"; o.className = "modal"; o.style.cssText = "z-index:80;bottom:0";
  o.innerHTML = `<div class="sheet"><div class="card" style="text-align:center"><h2 style="margin-top:0">QR-Code scannen</h2><video id="scan-v" playsinline muted style="width:100%;border-radius:12px;background:#000"></video><div class="mut" id="scan-t" style="margin:10px 0">Halte die Kamera auf den QR-Code aus dem Admin-Tab.</div><button onclick="stopScan()">Abbrechen</button></div></div>`;
  document.body.appendChild(o);
  try {
    scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
  } catch (e) { stopScan(); return alert("Kein Zugriff auf die Kamera. Bitte die Kamera-Berechtigung für diese Seite erlauben."); }
  const v = document.querySelector("#scan-v");
  v.srcObject = scanStream; await v.play().catch(() => {});
  scanRun = true;
  const cv = document.createElement("canvas"), cx = cv.getContext("2d", { willReadFrequently: true });
  const tick = () => {
    if (!scanRun) return;
    if (v.readyState >= 2 && v.videoWidth) {
      const k = Math.min(1, 640 / v.videoWidth);
      cv.width = Math.round(v.videoWidth * k); cv.height = Math.round(v.videoHeight * k);
      cx.drawImage(v, 0, 0, cv.width, cv.height);
      const img = cx.getImageData(0, 0, cv.width, cv.height);
      const r = window.jsQR && jsQR(img.data, img.width, img.height, { inversionAttempts: "dontInvert" });
      if (r && r.data) {
        const tok = tokenFromQr(r.data);
        if (tok) {
          try { localStorage.setItem("kasse_token", tok); } catch (e) {}
          const guestPage = !!document.querySelector("#g-name");
          stopScan();
          return guestPage ? renderGuest() : renderLogin();
        }
        const t = document.querySelector("#scan-t"); if (t) t.textContent = "Das ist nicht der Token-QR-Code. Bitte den QR-Code aus dem Admin-Tab scannen.";
      }
    }
    setTimeout(tick, 120);
  };
  tick();
}

function renderChangePin() {
  const forced = session.pinForced;
  document.querySelector("#app").innerHTML = `
    <div class="login">
      <img class="logo" src="wappen.png" alt="Feuerwache 10">
      <h1>Neue PIN vergeben</h1>
      <div class="mut">${forced ? "Du bist mit der Start-PIN 0000 angemeldet. Bitte vergib jetzt deine eigene 4-stellige PIN." : "Gib deine neue 4-stellige PIN ein."}</div>
      <label for="pin-new">Neue PIN</label>
      <input id="pin-new" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="new-password">
      <label for="pin-new2">PIN wiederholen</label>
      <input id="pin-new2" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="new-password">
      <button class="primary" onclick="saveNewPin()">PIN speichern</button>
      ${forced ? `<button onclick="logout()">Abmelden</button>` : `<button onclick="cancelPinChange()">Abbrechen</button>`}
      <div class="ver">Version ${VERSION}</div>
    </div>`;
}

async function saveNewPin() {
  const p1 = $("#pin-new").value.trim(), p2 = $("#pin-new2").value.trim();
  if (!PIN_RE.test(p1)) return alert("Die PIN muss aus genau 4 Ziffern bestehen.");
  if (p1 !== p2) return alert("Die beiden PINs stimmen nicht überein.");
  if (p1 === DEFAULT_PIN) return alert("Bitte nicht die Start-PIN 0000 verwenden.");
  const pinObj = await makePin(p1, session.github);
  await updateJson("users.json", users => {
    const u = users.find(x => x.github === session.github);
    if (!u) throw new Error("Benutzer nicht gefunden.");
    u.pin = pinObj;
    return users;
  }, "PIN geändert: " + session.name);
  session.user.pin = pinObj;
  session.mustChangePin = false;
  session.pinForced = false;
  try { localStorage.setItem("kasse_pin", p1); } catch (e) {}
  alert("PIN gespeichert.");
  render();
}

function startPinChange() { session.mustChangePin = true; session.pinForced = false; render(); }
function cancelPinChange() { session.mustChangePin = false; render(); }

function render() {
  if (!session) return renderLogin();
  if (session.mustChangePin) return renderChangePin();
  if (session.role === "guest" && !gActive(session.user)) { alert("Dein Gastzugang ist abgelaufen. Offene Beträge bitte bar beim Kassierer bezahlen."); return logout(); }
  removePopup();
  stopLive();
  lastPopupCheck = 0;
  const isGuest = session.role === "guest";
  if (isGuest) { activeTab = "eintragen"; startGuestLive(); }

  const tabs = [
    ["eintragen", "Eintragen", "plus"],
    ["broetchen", "Übersicht", "list"],
    ["konto", "Konto", "euro"],
    ["historie", "Historie", "history"]
  ];
  if (session.role !== "user") tabs.push(["kasse", "Kasse", "cash"]);
  if (session.role === "admin" || session.role === "kassenwart") tabs.push(["statistik", "Statistik", "chart"]);
  if (session.role === "admin") tabs.push(["admin", "Admin", "tools"]);

  if (isGuest) tabs.splice(0, tabs.length, ["eintragen", "Eintragen", "plus"]);
  window._tabs = tabs.map(t => t[0]);
  window._dir = window._dir || 0;
  document.querySelector("#app").innerHTML = `
    <div class="top">
      <div class="brand"><img src="wappen.png" alt=""><h1>Essensliste FRW 10/1</h1></div>
      <div class="who"><div>${isGuest ? `<span class="mut" style="font-size:15px;font-weight:700">Gast ${esc(session.name)}</span>` : ""}<span class="${balClass(session.user.balance)}" ${isGuest ? 'hidden' : ''} style="font-size:18px;font-weight:700">${(session.user.balance ?? 0) < lowLimit() ? "⚠ " : ""}${eur(session.user.balance)}</span></div></div>
    </div>
    <main id="main" class="${window._dir === 1 ? "in-r" : window._dir === -1 ? "in-l" : ""}"></main>
    <div class="ver">Version ${VERSION}</div>
    <nav ${isGuest ? 'hidden' : ""}>${tabs.map(t => `<button class="${t[0] === activeTab ? "on" : ""}" onclick="setTab('${t[0]}')">${ico(t[2])}${t[1]}</button>`).join("")}</nav>`;

  window._dir = 0;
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
  if (t === "historie" && activeTab !== "historie") histScope = "mine";
  activeTab = t;
  render();
  window.scrollTo(0, 0);
}


// ----- TAB: EINTRAGEN -----
function renderEintragen() {
  const [y, m, d] = dayStr().split("-");
  const mine = (todayFile.entries || []).filter(e => e.user === session.github && (e.status === "open" || e.status === "pushed"));
  const booked = Math.round(mine.reduce((a, e) => a + sum(e), 0) * 100) / 100;
  const add = cartTotal();
  const done = new Set();   // heute schon gebuchte Einfachwahl-Artikel
  for (const e of (todayFile.entries || [])) if (e.user === session.github && e.status !== "declined") for (const i of e.items) done.add(i.article);
  const tile = (key, title, price, hid) => {
    const h = tile0(key, title, price, hid);
    if (key.startsWith("b:")) {
      if (/kr[äa]uter/i.test(title)) return h.replace("<b>", '<img class="mug bag" src="kraeuterbutter.png?v=3" alt="">' + "<b>");
      if (/knob|knoblauch/i.test(title)) return h.replace("<b>", '<img class="mug bag" src="knoblauch.png?v=1" alt="">' + "<b>");
      return h;
    }
    if (!key.startsWith("m:")) return h;
    if (/kaffee/i.test(title)) return h.replace("<b>", '<img class="mug" src="tasse.png?v=5" alt="">' + "<b>");
    if (/mittag/i.test(title)) return h.replace("<b>", '<img class="mug plate" src="mittag.png?v=1" alt="">' + "<b>");
    if (/abend/i.test(title)) return h.replace("<b>", '<img class="mug plate" src="abend.png?v=2" alt="">' + "<b>");
    return h;
  };
  const tile0 = (key, title, price, hid) => {
    const n = cart[key] || 0;
    if (hid) return `<button class="opt hid" disabled><b>${title}</b><small>${price}</small></button>`;
    if (key.startsWith("m:")) {
      if (done.has(key.slice(2))) return `<button class="opt done" disabled><b>${title}</b><small>heute gebucht ✔</small></button>`;
      return `<button class="opt ${n ? "sel" : ""}" onpointerdown="pressStart('${key}')" onpointerup="pressEnd('${key}')" onpointerleave="pressCancel()" onpointercancel="pressCancel()" oncontextmenu="return false"><b>${title}</b><small>${price}</small>${n ? `<span class="badge">✔</span>` : ""}</button>`;
    }
    return `<button class="opt ${n ? "sel" : ""}" onpointerdown="pressStart('${key}')" onpointerup="pressEnd('${key}')" onpointerleave="pressCancel()" onpointercancel="pressCancel()" oncontextmenu="return false"><b>${title}</b><small>${price}</small>${n ? `<span class="badge">${key.startsWith("b:") ? "✔" : n}</span>` : ""}</button>`;
  };
  const sdGroup = () => {
    const sn = config.snacks || [], dr = config.drinks || [];
    if (!sn.length && !dr.length) return "";
    const n = Object.entries(cart).filter(([k]) => k.startsWith("s:") || k.startsWith("d:")).reduce((a, [, q]) => a + q, 0);
    const part = (label, list, pre) => list.length ? `<div class="sub">${label}</div><div class="grid3">${list.map(a => tile(pre + ":" + a.id, esc(a.name), eur(a.price), a.hidden)).join("")}</div>` : "";
    return `<details class="card ud" ${openG.sd ? "open" : ""} ontoggle="openG.sd=this.open"><summary class="ctr"><span class="un">Snacks &amp; Getränke${n ? " (" + n + ")" : ""}</span></summary>${part("Snacks", sn, "s")}${part("Getränke", dr, "d")}</details>`;
  };
  document.querySelector("#main").innerHTML = `
    <div class="testbanner">Testbetrieb</div>
    <div class="daybar"><span>${shiftInfoAt(Date.now()).idle ? "kein Dienst" : `24er am ${d}.${m}.${y.slice(2)}`}</span><span class="amt">${session.role === "guest" ? "" : ico("cart") + " "}${session.role === "guest" && !booked && gPaid(session.user) ? `<b class="paid">bezahlt</b>` : eur(booked)}${add ? `<em> + ${eur(add)}</em>` : ""}</span></div>
    ${session.role === "guest" ? "" : lowNotice()}
    <div class="card">
      <div class="grid3" ${sundayOn() ? 'style="grid-template-columns:1fr 1fr"' : ""}>${sundayOn() ? sundayItems().map(r => tile("b:" + r.id, esc(r.name), eur(r.price), false)).join("") : config.rolls.map(r => tile("r:" + r.id, esc(r.name), eur(rollPrice(r)), r.hidden)).join("")}</div>
    </div>
    <div class="card"><div class="grid3">${config.meals.map(x => tile("m:" + x.id, esc(x.name), eur(x.price), x.hidden)).join("")}</div></div>
    ${sdGroup()}
    <div class="card"><div class="grid4">${extraList().map(v => tile("x:" + v, eur(v), "")).join("")}</div></div>
    <div class="mut" style="text-align:center;margin:0 0 8px">lange drücken = löschen${Object.keys(cart).length ? ` · <u onclick="cartClear()" style="cursor:pointer">Auswahl leeren</u>` : ""}</div>
    <div class="bookbar${session.role === "guest" ? " end" : ""}">
      <button id="book-btn" class="primary" ${add > 0 && !booking ? "" : "disabled"} onclick="bookCart()">Buchen${add ? " · " + eur(add) : ""}</button>
      ${session.role === "guest" ? `<button style="margin-top:8px" onclick="logout()">Abmelden</button>` : ""}
    </div>`;
  checkPopups();
}

// ----- TAB: BRÖTCHEN -----
function dayOverview() {
  const rolls = {};
  const people = [];
  let mittag = 0, abend = 0, brot = 0;
  for (const e of [...(todayFile.entries || []), ...(session.role === "guest" ? [] : guestTodayEntries())]) {
    if (e.status === "declined") continue;
    const p = { name: e.name || e.user, rolls: [], mittag: 0, abend: 0, other: 0, total: sum(e) };
    for (const i of e.items) {
      if (i.countOnly) {
        const n = i.name || i.article;
        rolls[n] = (rolls[n] || 0) + i.qty;
        for (let k = 0; k < i.qty; k++) p.rolls.push(n);
        brot += i.qty;
      } else if (i.article === "mittagessen" || /mittag/i.test(i.name || "")) {
        p.mittag += i.qty;
        mittag += i.qty;
      } else if (i.article === "abendessen" || /abend/i.test(i.name || "")) {
        p.abend += i.qty;
        abend += i.qty;
      } else {
        p.other += (i.price || 0) * i.qty;   // Kaffee, Snacks, Getränke, Beträge …
      }
    }
    const key = e.user || p.name;
    const ex = people.find(q => q._k === key);
    if (ex) { ex.rolls.push(...p.rolls); ex.mittag += p.mittag; ex.abend += p.abend; ex.other += p.other; ex.total += p.total; }
    else { p._k = key; people.push(p); }
  }
  people.sort((a, b) => a.name.localeCompare(b.name, "de"));
  return { rolls, people, mittag, abend, brot };
}

function renderBroetchen() {
  const { rolls, people, mittag, abend, brot } = dayOverview();
  const [y, m, d] = dayStr().split("-");
  const names = (sundayOn() ? sundayItems() : config.rolls).map(r => r.name);
  Object.keys(rolls).forEach(n => { if (!names.includes(n)) names.push(n); });
  const short = n => n.replace(/\s*Brötchen\s*$/i, "");
  const lbl = n => /baguette/i.test(n) ? n : (/es\s+Brötchen\s*$/i.test(n) ? n : n.replace(/\s*Brötchen\s*$/i, "brötchen"));
  const full = n => /baguette/i.test(n) ? n : short(n) + " Brötchen";
  const cnt = (p, n) => p.rolls.filter(x => x === n).length;
  document.querySelector("#main").innerHTML = `
    <h2>Übersicht heute</h2>
    ${session.role === "guest" ? "" : `<h3 style="margin:4px 0 10px">Meine Bestellung</h3>${myEntriesHtml()}<h3 style="margin:18px 0 10px">Dienstgruppe</h3>`}
    <div class="ov3">
      <div class="box"><div class="rr">${names.map(n => `<div><span>${esc(lbl(n))}</span><b>${rolls[n] || 0}</b></div>`).join("")}</div></div>
      <div class="box"><div class="n">${mittag}<small>Mittagessen</small></div></div>
      <div class="box"><div class="n">${abend}<small>Abendessen</small></div></div>
    </div>
    <div class="card"><table class="tbl ov-t">
      <tr><th class="nm"></th>${names.map(n => `<th class="c"><span class="v">${esc(short(n))}</span></th>`).join("")}<th class="c mt"><span class="v">Mittag</span></th><th class="c"><span class="v">Abend</span></th></tr>
      ${people.map(p => `<tr><td class="nm">${esc(p.name)}</td>${names.map(n => `<td class="c">${cnt(p, n) || ""}</td>`).join("")}<td class="c mt">${p.mittag ? (p.mittag > 1 ? p.mittag + "×" : "✕") : ""}</td><td class="c">${p.abend ? (p.abend > 1 ? p.abend + "×" : "✕") : ""}</td></tr>`).join("") || `<tr><td colspan="${names.length + 3}" class="mut" style="text-align:center">Noch keine Einträge</td></tr>`}
    </table></div>
    <button class="primary" onclick="shareList()">Liste teilen / kopieren</button>`;
}

async function shareList() {
  const { rolls, people, mittag, brot } = dayOverview();
  const [y, m, d] = dayStr().split("-");
  const text = `Essensliste FRW 10/1 – ${d}.${m}.${y.slice(2)}\n\nBrötchen:\n` +
    Object.entries(rolls).map(([n, q]) => `${n}: ${q}`).join("\n") + `\nGesamt: ${brot}\n\n` +
    `Mittagessen: ${mittag}` + (mittag ? " (" + people.filter(p => p.mittag).map(p => p.name).join(", ") + ")" : "");
  try {
    if (navigator.share) await navigator.share({ text });
    else { await navigator.clipboard.writeText(text); alert("Liste kopiert."); }
  } catch (e) { if (e.name !== "AbortError") alert("Teilen nicht möglich: " + e.message); }
}

// ----- TAB: KONTO -----
const pendingDayCard = pending => pending ? `
    <div class="card pending">
      <h3>Tagesabschluss bestätigen</h3>
      <div class="mut" style="margin:-6px 0 8px">gepusht von ${esc(pending.pushedBy)}</div>
      ${itemRows(pending)}
      <div class="row sum"><b>Summe</b><b>${eur(sum(pending))}</b></div>
      <button class="ok" onclick="respond(true)">✔ Zustimmen &amp; bezahlen</button>
      <button class="bad" onclick="respond(false)">✘ Ablehnen</button>
    </div>` : "";
const invoiceCard = i => `
    <div class="card pending">
      <h3>Rechnung bestätigen</h3>
      <div class="mut" style="margin:-6px 0 8px">von ${esc(i.createdBy)}</div>
      <div class="row"><span class="l">${esc(i.text)}</span><b>${eur(i.amount)}</b></div>
      <button class="ok" onclick="respondInvoice(${i.id}, true)">✔ Bestätigen &amp; bezahlen</button>
      <button class="bad" onclick="respondInvoice(${i.id}, false)">✘ Ablehnen</button>
    </div>`;

// Pop-up auf der Startseite: offene Zahlungen (Tagesabschluss / Rechnungen)
function pickUser(id) {
  const old = document.querySelector("#notice"); if (old) old.remove();
  const div = document.createElement("div");
  div.id = "notice"; div.className = "modal"; div.style.zIndex = 60;
  div.onclick = e => { if (e.target === div) div.remove(); };
  div.innerHTML = `<div class="sheet"><div class="card"><h2 style="margin-top:0;text-align:center">Benutzer wählen</h2><div class="pkg">${(window._users || []).map(u => `<button class="pk" data-g="${esc(u.github)}" data-n="${esc(u.name)}">${esc(u.name)}</button>`).join("")}</div><button class="bad" onclick="document.querySelector('#notice').remove()">Abbrechen</button></div></div>`;
  div.querySelectorAll(".pk").forEach(b => b.onclick = () => { document.getElementById(id).value = b.dataset.g; document.getElementById(id + "-b").textContent = b.dataset.n; div.remove(); });
  document.body.appendChild(div);
}
function showNotice(title, text, okJs = "") {
  const old = document.querySelector("#notice"); if (old) old.remove();
  const div = document.createElement("div");
  div.id = "notice"; div.className = "modal"; div.style.zIndex = 60;
  div.innerHTML = `<div class="sheet"><div class="card" style="text-align:center"><h2 style="margin-top:0">${title}</h2><div style="font-size:17px;line-height:1.6">${text}</div><button class="primary" onclick="${okJs}document.querySelector('#notice').remove()">OK</button></div></div>`;
  document.body.appendChild(div);
}
// Gutschriften beim Begünstigten: einmal als Pop-up anzeigen, dann als gesehen markieren
async function ackCredits(ids) {
  try {
    await updateJson("credits.json", list => { (Array.isArray(list) ? list : []).forEach(c => { if (ids.includes(c.id)) c.seenAt = new Date().toISOString(); }); return list; }, "Gutschrift gesehen – " + session.name);
    await loadData(); render();
  } catch (e) {}
}
async function showCreditNotice() {
  if (!session || activeTab !== "eintragen" || session.mustChangePin || document.querySelector("#notice")) return;
  let list = [];
  try { list = (await loadCredits()).filter(c => c.user === session.github && !c.seenAt); } catch (e) { return; }
  if (!list.length || document.querySelector("#notice")) return;
  let bal = session.user.balance;
  try { const f = await readJson("users.json"); const u = f && f.data.find(x => x.github === session.github); if (u) bal = u.balance; } catch (e) {}
  const total = list.reduce((a, c) => a + c.amount, 0);
  showNotice("Gutschrift", list.map(c => `<b class="pos">+${eur(c.amount)}</b><br><span class="mut">${esc(c.text)}</span>`).join("<br><br>") + `<br><br>Aktuelles Guthaben: <b class="${balClass(bal)}">${eur(bal)}</b>`, `ackCredits([${list.map(c => c.id).join(",")}]);`);
}
let lastPopupCheck = 0;
function checkPopups() {
  if (session.role === "guest") return;
  if (Date.now() - lastPopupCheck < 30000) return;
  lastPopupCheck = Date.now();
  showPendingPopup();
  showCreditNotice();
}
let popupLater = false;
function removePopup() { const p = document.querySelector("#popup"); if (p) p.remove(); }
function closePopup() { popupLater = true; removePopup(); }
async function showPendingPopup() {
  removePopup();
  if (popupLater || !session || activeTab !== "eintragen" || session.mustChangePin) return;
  let inv = [];
  try { inv = (await loadInvoices()).filter(i => i.user === session.github && i.status === "pending"); } catch (e) {}
  const pending = (todayFile.entries || []).find(e => e.user === session.github && e.status === "pushed");
  if (!pending && !inv.length) return;
  if (activeTab !== "eintragen" || !session || document.querySelector("#popup")) return;
  const div = document.createElement("div");
  div.id = "popup"; div.className = "modal";
  div.innerHTML = `<div class="sheet"><h2 style="margin-top:0">Offene Zahlung</h2>${pendingDayCard(pending)}${inv.map(invoiceCard).join("")}<button onclick="closePopup()">Später</button></div>`;
  document.body.appendChild(div);
}

function myEntriesHtml() {
  const my = (todayFile.entries || []).filter(e => e.user === session.github);
  return my.length ? my.map(e => `
    <div class="card">
      <div class="row" style="padding-top:0"><span class="l">${chip(e.status)}</span>${e.status === "open" ? `<button class="sm bad xbtn" title="Alles stornieren" onclick="cancelAll()">${mdi(MDI.close, 18)}</button>` : ""}</div>
      ${(e.items || []).map(i => `<div class="row"><span class="l">${i.qty}× ${esc(i.name || i.article)}</span><b>${eur(i.price * i.qty)}</b>${e.status === "open" ? `<button class="sm bad" title="einen stornieren" onclick="removeOne('${esc(i.article)}', ${i.price})">−1</button>` : ""}</div>`).join("")}
      <div class="row sum" style="border-top:1px solid #fff;border-bottom:0"><span class="l"><b>Summe</b></span><b>${eur(sum(e))}</b>${e.status === "open" ? `<button class="sm" style="visibility:hidden" tabindex="-1">−1</button>` : ""}</div>
    </div>`).join("") : `<div class="card mut">Noch nichts bestellt.</div>`;
}
async function renderKonto() {
  const my = (todayFile.entries || []).filter(e => e.user === session.github);
  const pending = my.find(e => e.status === "pushed");
  const bal = session.user.balance;
  const invoices = (await loadInvoices()).filter(i => i.user === session.github).reverse();
  const pendingInv = invoices.filter(i => i.status === "pending");

  const pendingHtml = pendingDayCard(pending);
  const invoiceHtml = pendingInv.map(invoiceCard).join("");

  const doneInv = invoices.filter(i => i.status !== "pending").slice(0, 5);
  const invListHtml = false ? `<h2 style="margin-top:26px">Rechnungen</h2><div class="card">${doneInv.map(i => `<div class="row"><span class="l">${esc(i.text)}<small>${new Date(i.createdAt).toLocaleDateString("de-DE")}</small></span><span style="text-align:right"><b>${eur(i.amount)}</b><br>${chip(i.status)}</span></div>`).join("")}</div>` : "";



  document.querySelector("#main").innerHTML = `
    <h2>Mein Konto</h2>
    <div class="kpi big" style="cursor:pointer" onclick="showTopupHistory()"><b class="${balClass(bal)}">${eur(bal)}</b><span>Guthaben</span></div>
    ${invoiceHtml}
    ${pendingHtml}
    ${invListHtml}
    <div class="card" style="margin-top:26px"><h3>Meine PIN</h3>
      <button class="primary" style="margin-top:0" onclick="startPinChange()">PIN ändern</button>
    </div>
    <div class="card"><h3>Handynummer (optional)</h3>
      <div class="mut" style="margin:-6px 0 8px;text-align:center">Für Erinnerungen per WhatsApp vom Kassierer.</div>
      <input id="my-phone" type="tel" value="${esc(session.user.phone || "")}" placeholder="z.B. 0171 1234567">
      <button class="primary" onclick="saveMyPhone()">Speichern</button>
    </div>
    <div class="card"><h3>Angemeldet als ${esc(session.name)}</h3>
      <button class="bad" style="margin-top:0" onclick="logout()">Abmelden</button>
    </div>`;
}

// ----- TAB: HISTORIE -----
const hhmm = iso => { try { return iso ? new Date(iso).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" }) : ""; } catch (e) { return ""; } };
const isoDay = d => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
let histScope = "mine";
async function renderHistorie() {
  const main = document.querySelector("#main");
  const scopeBar = session.role === "user" ? "" : `<div class="seg"><button class="${histScope === "mine" ? "on" : ""}" onclick="histScope='mine';renderHistorie()">Eigene</button><button class="${histScope === "all" ? "on" : ""}" onclick="histScope='all';renderHistorie()">Gesamte DG</button></div>`;
  main.innerHTML = `<h2>Historie</h2>${scopeBar}${loading("Lade Daten …")}`;
  const files = await listDayFiles();
  const isUser = session.role === "user" || histScope === "mine";
  let credits = [];
  try { credits = (await loadCredits()).filter(c => !isUser || c.user === session.github); } catch (e) {}
  let invs = [];
  try { invs = (await loadInvoices()).filter(i => i.status !== "pending" && (!isUser || i.user === session.github)); } catch (e) {}

  // Tage zusammenführen: Buchungen aus den Tagesdateien + Gutschriften
  const days = {};
  for (const f of files.slice(0, 30)) {
    const day = await loadDayFile(f);
    if (!day) continue;
    days[day.date] = { entries: isUser ? day.entries.filter(e => e.user === session.github) : day.entries, credits: [] };
  }
  for (const c of credits) {
    const k = isoDay(new Date(c.at));
    (days[k] = days[k] || { entries: [], credits: [] }).credits.push(c);
  }

  for (const iv of invs) {
    const k = isoDay(new Date(iv.respondedAt || iv.createdAt));
    (days[k] = days[k] || { entries: [], credits: [] }).invs = (days[k].invs || []).concat(iv);
  }
  let html = `<h2>Historie</h2>${scopeBar}`, any = false;
  for (const date of Object.keys(days).sort().reverse().slice(0, 30)) {
    const { entries, credits: cr } = days[date]; const ivs = days[date].invs || [];
    if (!entries.length && !cr.length && !ivs.length) continue;
    any = true;
    const [y, m, d] = date.split("-");
    const rows = [
      ...entries.map(e => ({ t: e.respondedAt || e.createdAt || "", html: `<div class="hrow ${isUser ? "own" : ""}">${isUser ? "" : `<b class="hn">${esc(e.name || e.user)}</b>`}<span class="hi">${itemsText(e) || "–"}</span><span class="hr"><span class="chip ${e.status}">${statusLabel(e.status)}</span>${e.status === "approved" && e.respondedAt ? `<small class="tm">${hhmm(e.respondedAt)}</small>` : ""}</span></div>` })),
      ...ivs.map(iv => ({ t: iv.respondedAt || iv.createdAt, html: `<div class="hrow ${isUser ? "own" : ""}">${isUser ? "" : `<b class="hn">${esc(iv.name || iv.user)}</b>`}<span class="hi">Rechnung: ${esc(iv.text)}</span><span class="hr"><span class="chip ${iv.status}">${iv.status === "approved" ? "✔ bezahlt" : "✘ abgelehnt"}</span><small class="tm">${hhmm(iv.respondedAt)}</small></span></div>` })),
      ...cr.map(c => ({ t: c.at, html: `<div class="hrow ${isUser ? "own" : ""}">${isUser ? "" : `<b class="hn">${esc(c.name || c.user)}</b>`}<span class="hi">${c.kind === "topup" ? "Aufladung" : "Gutschrift: " + esc(c.text)}</span><span class="hr"><span class="chip approved">+ aufs Konto</span><small class="tm">${hhmm(c.at)}</small></span></div>` }))
    ].sort((a, b) => String(b.t).localeCompare(String(a.t)));
    html += `<div class="card">
      <div class="row" style="padding-top:0"><b>${d}.${m}.${y.slice(2)}</b>${(() => { const t = Math.round((cr.reduce((a, c) => a + c.amount, 0) - entries.filter(e => e.status !== "declined").reduce((a, e) => a + sum(e), 0) - ivs.filter(v => v.status === "approved").reduce((a, v) => a + v.amount, 0)) * 100) / 100; return `<b class="${t < 0 ? "neg" : t > 0 ? "pos" : ""}">${t < 0 ? "−" : t > 0 ? "+" : ""}${eur(Math.abs(t))}</b>`; })()}</div>
      ${rows.map(r => r.html).join("")}
    </div>`;
  }
  main.innerHTML = html + (any ? "" : `<div class="card mut">Keine Einträge vorhanden.</div>`);
}

// ----- TAB: STATISTIK -----
async function renderStatistik() {
  const main = document.querySelector("#main");
  main.innerHTML = `<h2>Statistik</h2>${loading("Lade Daten (letzte 90 Tage) …")}`;
  window._statAll = (await loadAllDays(90)).sort((a, b) => String(b.date).localeCompare(String(a.date)));
  drawStatistik();
}
let statRange = "today";
function setStat(r) { statRange = r; drawStatistik(); }
function drawStatistik() {
  const main = document.querySelector("#main");
  const all = window._statAll || [];
  const days = statRange === "today" ? all.filter(d => d.date === dayStr()) : statRange === "3" ? all.slice(0, 3) : statRange === "10" ? all.slice(0, 10) : all;
  const rangeBar = `<div class="seg four">${[["today", "Heute"], ["3", "Letzte 3"], ["10", "Letzte 10"], ["all", "Gesamt"]].map(([k, t]) => `<button class="${statRange === k ? "on" : ""}" onclick="setStat('${k}')">${t}</button>`).join("")}</div>`;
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
        if (i.countOnly) { rollTotal += i.qty; if (!i.price) continue; }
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
    <h2>Statistik</h2>${rangeBar}
    <div class="mut" style="margin:0 0 4px;text-align:center">${days.length} ${days.length === 1 ? "Schicht" : "Schichten"}</div>
    <div class="kpis">
      <div class="kpi"><b>${eur(grandTotal)}</b><span>Gesamt</span></div>
      <div class="kpi"><b>${eur(grandTotal / dayCount)}</b><span>Ø pro Schicht</span></div>
      <div class="kpi"><b>${rollTotal}</b><span>Brötchen</span></div>
    </div>
    <div class="card"><h3>Pro Benutzer</h3>${bars(users, u => u.total, u => eur(u.total))}</div>
    <div class="card"><h3>Pro Artikel</h3>${bars(arts, a => a.count, a => a.count + "×")}</div>`;
}

// ----- TAB: KASSIERER -----
// Betragsfeld: ab der 3. Ziffer setzt sich das Komma automatisch vor die letzten zwei Ziffern (150 → 1,50)
function fmtMoney(el) {
  const d = el.value.replace(/\D/g, "").replace(/^0+(?=\d)/, "");
  el.value = d.length >= 3 ? d.slice(0, -2) + "," + d.slice(-2) : d;
}

// ----- ARTIKEL & PREISE (für Kassierer/Admin, ohne Code) -----
let cfgDraft = null;
const priceTxt = v => (Number.isFinite(Number(v)) ? Number(v).toFixed(2) : "").replace(".", ",");
function cfgInit() {
  cfgDraft = {
    rolls: config.rolls.map(r => ({ id: r.id, name: r.name, price: priceTxt(rollPrice(r)), hidden: !!r.hidden })),
    meals: config.meals.map(m => ({ id: m.id, name: m.name, price: priceTxt(m.price), hidden: !!m.hidden })),
    snacks: (config.snacks || []).map(m => ({ id: m.id, name: m.name, price: priceTxt(m.price), hidden: !!m.hidden })),
    drinks: (config.drinks || []).map(m => ({ id: m.id, name: m.name, price: priceTxt(m.price), hidden: !!m.hidden })),
    extras: extraList().map(v => ({ price: priceTxt(v) }))
  };
}
function cfgHtml() {
  const rows = (kind, label) => `<div class="mut" style="margin:14px 0 6px"><b>${label}</b></div>` +
    cfgDraft[kind].map((x, i) => `<div class="crow ${x.hidden ? "off" : ""}"><input value="${esc(x.name)}" placeholder="Name" oninput="cfgSet('${kind}',${i},'name',this.value)"><input class="pr" inputmode="numeric" value="${esc(x.price)}" placeholder="0,00" oninput="fmtMoney(this);cfgSet('${kind}',${i},'price',this.value)"><span class="eu">€</span><button class="x eye" title="${x.hidden ? "ausgeblendet – antippen zum Einblenden" : "sichtbar – antippen zum Ausblenden"}" onclick="cfgToggle('${kind}',${i})">${mdi(x.hidden ? MDI.eyeOff : MDI.eye)}</button><button class="x" onclick="cfgDel('${kind}',${i})">${mdi(MDI.close)}</button></div>`).join("") +
    `<button onclick="cfgAdd('${kind}')">+ hinzufügen</button>`;
  return rows("rolls", "Brötchen") + rows("meals", "Mahlzeiten") + rows("snacks", "Snacks") + rows("drinks", "Getränke") +
    `<div class="mut" style="margin:14px 0 6px"><b>Beträge (Schnellwahl)</b></div><div class="three">` +
    cfgDraft.extras.map((x, i) => `<div class="crow"><input class="pr" inputmode="numeric" value="${esc(x.price)}" placeholder="0,00" oninput="fmtMoney(this);cfgSet('extras',${i},'price',this.value)"><button class="x" onclick="cfgDel('extras',${i})">${mdi(MDI.close, 18)}</button></div>`).join("") + `</div>` +
    `<button onclick="cfgAdd('extras')">+ hinzufügen</button>
     <button class="primary" onclick="cfgSave()">Speichern</button>`;
}
const cfgRefresh = () => { const b = document.querySelector("#cfg-box"); if (b) b.innerHTML = cfgHtml(); };
function cfgSet(kind, i, field, val) { cfgDraft[kind][i][field] = val; }
function cfgAdd(kind) { cfgDraft[kind].push(kind === "extras" ? { price: "" } : { name: "", price: "" }); cfgRefresh(); }
function cfgToggle(kind, i) { cfgDraft[kind][i].hidden = !cfgDraft[kind][i].hidden; cfgRefresh(); }
function cfgDel(kind, i) { cfgDraft[kind].splice(i, 1); cfgRefresh(); }
async function cfgSave() {
  const num = t => { const v = parseFloat(String(t).replace(",", ".")); return Number.isFinite(v) && v >= 0 ? Math.round(v * 100) / 100 : null; };
  const out = { ...config };
  const seen = new Set();
  for (const kind of ["rolls", "meals", "snacks", "drinks"]) {
    const list = [];
    for (const x of cfgDraft[kind]) {
      const name = (x.name || "").trim(), price = num(x.price);
      if (!name) return alert("Bitte bei jedem Artikel einen Namen eingeben.");
      if (price === null) return alert("Ungültiger Preis bei „" + name + "“.");
      let id = x.id || slug(name) || "a" + Date.now();
      while (seen.has(id)) id += "-2";
      seen.add(id);
      list.push(x.hidden ? { id, name, price, hidden: true } : { id, name, price });
    }
    if (!list.length && (kind === "rolls" || kind === "meals")) return alert("Es muss mindestens ein Eintrag vorhanden sein (" + (kind === "rolls" ? "Brötchen" : "Mahlzeiten") + ").");
    out[kind] = list;
  }
  const ex = [];
  for (const x of cfgDraft.extras) {
    if (!String(x.price).trim()) continue;
    const v = num(x.price);
    if (v === null || v === 0) return alert("Ungültiger Betrag: " + x.price);
    ex.push(v);
  }
  out.extras = ex;
  try {
    await updateJson("config.json", () => out, "Artikel & Preise geändert von " + session.name);
    config = out;
    try { await syncGuestConfig(); } catch (e) { alert("Hinweis: Preise konnten nicht ins Gast-Repo übernommen werden (" + e.message + ")."); }
    alert("Gespeichert.");
    renderKasse();
  } catch (e) { alert("Speichern fehlgeschlagen: " + e.message); }
}

// ----- GUTSCHRIFT / VERRECHNEN (z. B. Einkauf, bei dem ein Benutzer Geld vorgelegt hat) -----
async function loadCredits() {
  const f = await readJson("credits.json");
  return f && Array.isArray(f.data) ? f.data : [];
}
async function creditUser() {
  const gh_ = $("#cr-user").value;
  const amount = parseFloat(String($("#cr-amt").value).replace(",", "."));
  const text = $("#cr-txt").value.trim();
  if (!gh_) return alert("Bitte einen Benutzer wählen.");
  if (!amount || amount <= 0 || isNaN(amount)) return alert("Bitte einen gültigen Betrag eingeben.");
  if (!text) return alert("Bitte einen Text eingeben (z. B. Einkauf Edeka).");
  const u = (window._users || []).find(x => x.github === gh_);
  if (!confirm(eur(amount) + " dem Konto von " + (u ? u.name : gh_) + " gutschreiben?\n(" + text + ")")) return;
  const btn = $("#cr-btn"); if (btn) { btn.disabled = true; btn.textContent = "Buche …"; }
  try {
    await updateJson("users.json", users => {
      const x = users.find(v => v.github === gh_);
      if (!x) throw new Error("Benutzer nicht gefunden.");
      x.balance = Math.round(((x.balance || 0) + amount) * 100) / 100;
      return users;
    }, "Gutschrift " + eur(amount) + " für " + gh_ + " (" + text + ")");
    await updateJson("credits.json", list => {
      list = Array.isArray(list) ? list : [];
      list.push({ id: Date.now(), user: gh_, name: u ? u.name : gh_, text, amount, by: session.name, at: new Date().toISOString() });
      return list;
    }, "Gutschrift-Protokoll: " + (u ? u.name : gh_));
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = "Gutschreiben"; }
    return alert("Gutschrift fehlgeschlagen: " + e.message);
  }
  await loadData();
  alert(eur(amount) + " wurden " + (u ? u.name : gh_) + " gutgeschrieben.");
  renderKasse();
}

// ----- LIVE-STATUS (Kassierer): wer hat bezahlt? Aktualisiert sich selbst alle 15 s -----
let liveTimer = null;
const stopLive = () => { if (liveTimer) { clearInterval(liveTimer); liveTimer = null; } };
function liveHtml(entries, invs) {
  const rows = [
    ...entries.filter(e => e.status !== "open" || true).map(e => ({ name: e.name || e.user, text: "", amount: sum(e), status: e.status, wa: e.status === "pushed" ? waBtn(byId(e.user), `Hallo ${e.name || e.user}, dein Tagesabschluss vom ${dayStr().slice(8)}.${dayStr().slice(5, 7)}. (${eur(sum(e))}) wartet auf deine Zustimmung in der Kasse-App: ${appUrl()}`) : "" })),
    ...invs.map(i => ({ name: i.name, text: "Rechnung: " + i.text, amount: i.amount, status: i.status }))
  ];
  if (!rows.length) return `<div class="mut">Heute noch keine Buchungen.</div>`;
  const paid = rows.filter(r => r.status === "approved").reduce((a, r) => a + r.amount, 0);
  const wait = rows.filter(r => r.status === "pushed" || r.status === "pending").reduce((a, r) => a + r.amount, 0);
  const open = rows.filter(r => r.status === "open").reduce((a, r) => a + r.amount, 0);
  const order = { pushed: 0, pending: 0, open: 1, declined: 2, approved: 3 };
  rows.sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || a.name.localeCompare(b.name, "de"));
  return `<div class="kpis three-k" style="margin:0 0 6px">
      <div class="kpi"><b class="pos">${eur(paid)}</b><span>bezahlt</span></div>
      <div class="kpi"><b class="warn">${eur(wait)}</b><span>wartet</span></div>
      <div class="kpi"><b>${eur(open)}</b><span>noch offen</span></div></div>` +
    (() => {
      const rw = r => `<div class="row live"><span class="l"><b>${esc(r.name)}</b>${r.text ? `<small>${esc(r.text)}</small>` : ""}${r.wa || ""}</span><span class="st">${r.status === "pushed" || r.status === "pending" ? `<span class="chip pushed">wartet</span>` : chip(r.status)}</span><b class="am">${eur(r.amount)}</b></div>`;
      const pd = rows.filter(r => r.status === "approved");
      return rows.filter(r => r.status !== "approved").map(rw).join("") + (pd.length ? `<details class="ud sub-ud"><summary><span class="un">Bezahlt (${pd.length})</span></summary>${pd.map(rw).join("")}</details>` : "");
    })() +
    `<div class="mut" style="margin-top:8px;font-size:12px;text-align:center">Stand ${new Date().toLocaleTimeString("de-DE")} · aktualisiert sich automatisch</div>`;
}
async function refreshLive() {
  const box = document.querySelector("#live-box");
  if (!box || !session) return;
  try {
    const t = await readJson(dayPath());
    const today = dayStr();
    const all = (t && t.data && t.data.entries) || [];
    const entries = all.filter(e => !e.guest);
    todayFile = { date: today, entries: all };
    const invs = (await loadInvoices()).filter(i => i.status === "pending" || (i.respondedAt || i.createdAt || "").slice(0, 10) === today);
    const b2 = document.querySelector("#live-box");
    if (b2) b2.innerHTML = liveHtml(entries, invs);
  } catch (e) { /* nächster Versuch beim nächsten Takt */ }
}
function startLive() {
  stopLive();
  liveTimer = setInterval(() => { if (!document.hidden && activeTab === "kasse" && session) refreshLive(); }, 15000);
  document.onvisibilitychange = () => { if (!document.hidden && activeTab === "kasse" && session) refreshLive(); };
}

// ----- GÄSTE beim Kassierer: offene Beträge bar kassieren, Gast-QR-Code -----
const dm = iso => new Date(iso).toLocaleString("de-DE", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
function guestCard() {
  if (!guestRepoOk) return `<div class="card"><h3>Gäste</h3><div class="mut">Repo ${CFG.guestRepo} nicht erreichbar. Das Zugangs-Token der Kollegen braucht Lese-/Schreibrecht auf ${CFG.guestRepo}.</div></div>`;
  const today = dayStr();
  const list = guests.filter(g => gActive(g) || gOpenSum(g) > 0 || (g.orders || []).some(o => o.status === "paid" && (o.paidAt || "").slice(0, 10) === today));
  const rows = list.map(g => {
    const open = gOpenSum(g);
    const paid = (g.orders || []).filter(o => o.status === "paid" && (o.paidAt || "").slice(0, 10) === today).reduce((a, o) => a + sum(o), 0);
    const items = gOpenOrders(g).map(o => (o.date !== today ? o.date.split("-").reverse().slice(0, 2).join(".") + ".: " : "") + itemsText(o)).join(" · ");
    return `<div class="row"><span class="l"><b>${esc(gName(g))}</b><small>${gActive(g) ? "aktiv bis " + dm(g.until) : "abgelaufen"}${items ? " · " + items : ""}</small></span>${open > 0
      ? `<b>${eur(open)}</b><button class="sm ok" onclick="settleGuest('${esc(g.id)}')">Bar kassiert</button>`
      : paid > 0 ? `<span class="chip approved">✔ ${eur(paid)} bar</span>` : `<span class="mut">nichts offen</span>`}</div>`;
  }).join("");
  const total = list.reduce((a, g) => a + gOpenSum(g), 0);
  const wrapO = list.length ? `<div class="card"><h3>Gäste</h3>` : `<details class="card ud"><summary><span class="un">Gäste</span></summary>`, wrapC = list.length ? `</div>` : `</details>`;
  return `${wrapO}${rows || `<div class="mut">Keine Gäste angemeldet.</div>`}${total > 0 ? `<div class="row sum"><span class="l">Noch offen</span><b>${eur(total)}</b></div>` : ""}
    ${window._gtok ? `<button id="gqr-btn" onclick="toggleGuestQr()">Gast-QR-Code anzeigen</button><div id="gqr-box" style="text-align:center"></div>` : `<div class="mut" style="margin-top:8px">Für den Gast-QR-Code muss der Admin den Gast-Token im Tab Admin hinterlegen.</div>`}${wrapC}`;
}
async function settleGuest(id) {
  const g = guests.find(x => x.id === id);
  if (!g) return;
  const total = gOpenSum(g);
  if (!total || !confirm(gName(g) + ": " + eur(total) + " bar kassiert?")) return;
  busyN++; showBusy("Zahlung wird verbucht …");
  try {
    const now = new Date().toISOString();
    // 1. im Gast-Repo als bezahlt markieren (danach bucht der Gast in eine neue Bestellung)
    await updateJsonRaw("guests.json", list => {
      const x = (list || []).find(v => v.id === id);
      if (!x) throw new Error("Gast nicht mehr vorhanden.");
      gOpenOrders(x).forEach(o => { o.status = "paid"; o.paidAt = now; o.paidBy = session.name; o.logged = false; });
      return list;
    }, "Gast bar bezahlt: " + gName(g) + " " + eur(total), CFG.guestRepo);
    // 2. im Kassenbuch Kasse_data protokollieren
    await loadGuests();
    await logPaidGuests();
    await loadData();
  } catch (err) {
    alert("Fehler: " + err.message + "\nBeim nächsten Öffnen der App wird die Protokollierung automatisch nachgeholt.");
  } finally { busyN--; hideBusy(); }
  render();
}
let gqrTimer = null;
function toggleGuestQr() {
  const box = document.querySelector("#gqr-box"), btn = document.querySelector("#gqr-btn");
  if (!box) return;
  clearTimeout(gqrTimer);
  if (box.innerHTML) { box.innerHTML = ""; btn.textContent = "Gast-QR-Code anzeigen"; return; }
  try {
    const qr = qrcode(0, "M");
    qr.addData(appUrl() + "#g=" + window._gtok);
    qr.make();
    box.innerHTML = `<div style="background:#fff;display:inline-block;padding:10px;border-radius:12px;margin-top:12px;max-width:100%">${qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true })}</div><div class="mut" style="margin-top:8px">Gast scannt mit der Handykamera, gibt seinen Namen ein und kann bestellen.</div>`;
    const svg = box.querySelector("svg"); if (svg) { svg.style.width = "min(72vw, 280px)"; svg.style.height = "auto"; svg.style.display = "block"; }
    btn.textContent = "QR-Code ausblenden";
  } catch (e) { alert("QR-Code konnte nicht erstellt werden: " + e.message); }
}
// Gast-Token liegt in Kasse_data/guest.json (nur Kollegen mit Haupt-Token können es lesen)
async function loadGuestTok() {
  try { const f = await readJson("guest.json", CFG.dataRepo); window._gtok = (f && f.data && f.data.token) || ""; } catch (e) { window._gtok = ""; }
}
async function removeGuestTok() {
  if (!confirm("Gast-Token wirklich entfernen? Gäste können sich dann nicht mehr anmelden.")) return;
  await updateJson("guest.json", () => ({ token: "", by: session.name, at: new Date().toISOString() }), "Gast-Token entfernt von " + session.name, CFG.dataRepo);
  window._gtok = "";
  render();
}
async function saveGuestTok() {
  const t = $("#gt-tok").value.trim();
  if (!t) return alert("Bitte zuerst einen Token eingeben.");
  if (t && !/^[A-Za-z0-9_\-]{20,}$/.test(t)) return alert("Das sieht nicht wie ein gültiger Token aus.");
  if (t) {
    try {
      const res = await fetch(CFG.api + `/repos/${CFG.owner}/${CFG.guestRepo}`, { headers: { "Authorization": "Bearer " + t, "Accept": "application/vnd.github+json" } });
      if (!res.ok) return alert("Mit diesem Token ist " + CFG.guestRepo + " nicht erreichbar (Fehler " + res.status + ").");
    } catch (e) { return alert("Prüfung fehlgeschlagen: " + e.message); }
  }
  await updateJson("guest.json", () => ({ token: t, by: session.name, at: new Date().toISOString() }), "Gast-Token " + (t ? "geändert" : "entfernt") + " von " + session.name, CFG.dataRepo);
  window._gtok = t;
  alert(t ? "Gast-Token gespeichert." : "Gast-Token entfernt.");
  render();
}
async function toggleSunday() {
  const on = !sundayOn();
  try {
    await updateJson("config.json", c => { c = c || defaultConfig(); c.sunday = c.sunday || {}; c.sunday.active = on; if (!c.sunday.items) c.sunday.items = sundayItems(); return c; }, "Knobibaguette Sonntag " + (on ? "an" : "aus") + " – " + session.name);
    cart = {};
    await loadData();
    try { await syncGuestConfig(); } catch (e) {}
    render();
  } catch (e) { alert("Fehler: " + e.message); }
}
async function renderKasse() {
  const main = document.querySelector("#main");
  main.innerHTML = `<h2>Kasse</h2>${loading("Lade …")}`;
  await Promise.all([loadGuests(), loadGuestTok()]);
  const usersFile = await readJson("users.json");
  const users = (usersFile ? usersFile.data : []).filter(u => u.role !== "guest").sort((a, b) => (a.name || "").localeCompare(b.name || "", "de"));
  window._users = users;
  const invoices = (await loadInvoices()).reverse();
  const entries = (todayFile.entries || []).filter(e => !e.guest);
  const openCount = entries.filter(e => e.status === "open").length;
  const [y, m, d] = dayStr().split("-");
  const byId = id => users.find(u => u.github === id);

  main.innerHTML = `
    <h2>Kasse</h2>
    <div class="card"><h3>Wer hat bezahlt?</h3><div id="live-box">${liveHtml(entries, invoices.filter(i => i.status === "pending" || (i.respondedAt || i.createdAt || "").slice(0, 10) === dayStr()))}</div></div>
    ${guestCard()}
    <button class="primary" style="margin-top:0" ${openCount ? 'onclick="pushDay()"' : "disabled"}>Tagesabschluss pushen (${openCount} offen)</button>
    <div class="card"><div class="row" style="padding:0"><span class="l" style="flex:1;min-width:0;text-align:left"><b style="font-size:14px;white-space:nowrap">Knoblauchbaguette Sonntag</b></span><button class="sm ${sundayOn() ? "bad" : "ok"}" style="flex:0 0 auto;width:auto;margin:0" onclick="toggleSunday()">${sundayOn() ? "Ausschalten" : "Einschalten"}</button></div></div>
    ${(() => {
      const pushed = entries.filter(e => e.status === "pushed");
      if (!pushed.length) return "";
      const todo = pushed.filter(e => !window._sent[e.user] && hasPhone(byId(e.user)));
      const nophone = pushed.filter(e => !hasPhone(byId(e.user)));
      return `<div class="card" style="margin-top:18px"><h3>Offene Beträge per WhatsApp senden</h3>
        <button class="primary" style="margin-top:0" onclick="sendGroup()">An Gruppe / Chat senden (eine Nachricht für alle)</button>
        <div class="mut" style="margin:6px 0 12px">WhatsApp öffnet sich, dort wählst du die Gruppe. In der Nachricht stehen alle Namen mit Beträgen. <u onclick="copyGroup()" style="cursor:pointer">Text kopieren</u></div>
        <div class="mut" style="margin-bottom:6px">Oder einzeln:</div>
        <button ${todo.length ? 'onclick="sendNext()"' : "disabled"}>${todo.length ? "Nächste Nachricht: " + esc(todo[0].name || todo[0].user) + " (" + eur(sum(todo[0])) + ") – " + todo.length + " offen" : "Alle Nachrichten geöffnet"}</button>
        <div class="mut" style="margin:6px 0">Pro Tipp öffnet sich WhatsApp für eine Person. Dort nur noch auf Senden tippen, zurück zur App und erneut tippen.</div>
        ${pushed.map(e => `<div class="row"><span class="l"><b>${esc(e.name || e.user)}</b><small>${eur(sum(e))}${window._sent[e.user] ? " · geöffnet ✔" : ""}</small></span><span>${waBtn(byId(e.user), dayMsg(e, d, m))}</span></div>`).join("")}
        ${nophone.length ? `<div class="mut">Ohne Handynummer: ${nophone.map(e => esc(e.name || e.user)).join(", ")}</div>` : ""}</div>`;
    })()}
    ${window._lastInv ? `<div class="card" style="margin-top:18px"><h3>Rechnung gestellt ✔</h3>
      <div>${esc(window._lastInv.name)}: ${eur(window._lastInv.amount)} – ${esc(window._lastInv.text)}</div>
      ${hasPhone(byId(window._lastInv.user)) ? `<a class="wa" style="display:block;margin-top:10px;text-align:center" href="${waLink(byId(window._lastInv.user), `Hallo ${window._lastInv.name}, du hast eine Rechnung "${window._lastInv.text}" über ${eur(window._lastInv.amount)}. Bitte in der Kasse-App bestätigen: ${appUrl()}`)}" target="_blank" rel="noopener">Jetzt per WhatsApp benachrichtigen</a>` : ""}
    </div>` : ""}
    <div class="card"><h3>Guthaben</h3>
      <div class="kpis two" style="margin:0 0 8px">
        <div class="kpi"><b>${eur(users.reduce((a, u) => a + (u.balance || 0), 0))}</b><span>Summe</span></div>
        <div class="kpi"><b class="${users.some(u => (u.balance || 0) < lowLimit()) ? "warn" : "pos"}">${users.filter(u => (u.balance || 0) < lowLimit()).length}</b><span>unter ${lowLimit()} €</span></div>
      </div>
      <details class="ud sub-ud"><summary><span class="un">Übersicht</span></summary>
      ${users.map(u => `<div class="row bal"><span>${esc(u.name)}</span><b class="${balClass(u.balance)}">${eur(u.balance)}</b></div>`).join("")}
      </details>
    <details class="ud sub-ud"><summary><span class="un">Aufladen</span></summary>
    <div class="mut" style="margin:0 0 10px">Mitarbeiter aufklappen, Betrag antippen oder eintippen, dann „Aufladen“.</div>
    ${users.map(u => `<details class="ud sub-ud">
      <summary><span class="un">${esc(u.name)}</span><span class="ub ${balClass(u.balance)}">${eur(u.balance)}</span></summary>
      <div class="amts">${[10, 15, 30, 50].map(a => `<button class="primary" onclick="fillAmt('${u.github}',${a})">${a} €</button>`).join("")}</div>
      <div class="eig"><input id="amt-${u.github}" type="text" inputmode="numeric" placeholder="Betrag in €" oninput="fmtMoney(this)">
        <button class="primary" onclick="bookTopUp('${u.github}')">Aufladen</button></div>
    </details>`).join("")}
    <div id="tu-list"></div>
    </details>
    </div>
    <details class="card ud"><summary><span class="un">Rechnung</span></summary>
      <div class="mut" style="margin:-6px 0 4px">Der Benutzer muss die Rechnung in seinem Konto bestätigen.</div>
      <label for="inv-user">Benutzer</label>
      <input type="hidden" id="inv-user" value=""><button type="button" class="pickbtn" id="inv-user-b" onclick="pickUser('inv-user')">– wählen –</button>
      <label for="inv-amt">Betrag in €</label>
      <input id="inv-amt" type="text" inputmode="numeric" placeholder="z.B. 250 = 2,50" oninput="fmtMoney(this)">
      <label for="inv-txt">Betreff</label>
      <input id="inv-txt" placeholder="z.B. Kaffeekasse Dezember">
      <button id="inv-btn" class="primary" onclick="createInvoice()">In Rechnung stellen</button>
      <div class="mut" style="margin:16px 0 4px;text-align:center"><b>Letzte Rechnungen</b></div>
      ${invoices.slice(0, 5).map(i => { const u = byId(i.user); const st = { pending: ["pushed", "wartet"], approved: ["approved", "✔"], declined: ["declined", "✕"] }[i.status] || ["", i.status]; return `<div class="row one"><b class="n">${esc(i.name)}</b><small class="t">${esc(i.text)} · ${new Date(i.createdAt).toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit", year: "2-digit" })}</small><b>${eur(i.amount)}</b><span class="chip ${st[0]}">${st[1]}</span>${i.status === "pending" ? (hasPhone(u) ? `<a class="wa" href="${waLink(u, `Hallo ${i.name}, du hast eine Rechnung "${i.text}" über ${eur(i.amount)}. Bitte in der Kasse-App bestätigen: ${appUrl()}`)}" target="_blank" rel="noopener">WA</a>` : `<small title="keine Handynummer">kein Tel.</small>`) : ""}</div>`; }).join("") || `<div class="mut" style="text-align:center">Keine Rechnungen</div>`}
        </details>
    <details class="card ud"><summary><span class="un">Gutschrift</span></summary>
      <div class="mut" style="margin:6px 0 4px">Wenn ein Benutzer für alle eingekauft und Geld vorgelegt hat: Betrag laut Beleg auf sein Konto gutschreiben.</div>
      <label for="cr-user">Benutzer</label>
      <input type="hidden" id="cr-user" value=""><button type="button" class="pickbtn" id="cr-user-b" onclick="pickUser('cr-user')">– wählen –</button>
      <label for="cr-amt">Betrag in €</label>
      <input id="cr-amt" type="text" inputmode="numeric" placeholder="z.B. 2350 = 23,50" oninput="fmtMoney(this)">
      <label for="cr-txt">Betreff</label>
      <input id="cr-txt" placeholder="z.B. Einkauf Netto">
      <button id="cr-btn" class="primary" onclick="creditUser()">Gutschreiben</button>
      <div id="cr-list"></div>
    </details>
    <details class="card ud"><summary><span class="un">Artikel &amp; Preise</span></summary><div id="cfg-box"></div></details>`;
  cfgInit(); cfgRefresh();
  startLive();
  loadCredits().then(c => {
    const el = document.querySelector("#cr-list");
    if (el && c.some(x => x.kind !== "topup")) el.innerHTML = `<div class="mut" style="margin:16px 0 4px;text-align:center"><b>Letzte Gutschriften</b></div>` + c.filter(x => x.kind !== "topup").slice(-5).reverse().map(x => `<div class="row one"><b class="n">${esc(x.name)}</b><small class="t">${esc(x.text)} · ${new Date(x.at).toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit", year: "2-digit" })}</small><b>${eur(x.amount)}</b></div>`).join("");
    const tl = document.querySelector("#tu-list"), tp = c.filter(x => x.kind === "topup").slice(-5).reverse();
    if (tl && tp.length) tl.innerHTML = `<div class="mut" style="margin:16px 0 4px;text-align:center"><b>Letzte Aufladungen</b></div>` + tp.map(x => `<div class="row one tu"><b class="n">${esc(x.name)}</b><small class="t" style="text-align:center">${new Date(x.at).toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit", year: "2-digit" })}</small><b class="pos">+${eur(x.amount)}</b></div>`).join("");
  }).catch(() => {});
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
let qrTimer = null;
function toggleQr() {
  const box = document.querySelector("#qr-box"), btn = document.querySelector("#qr-btn");
  if (!box) return;
  clearTimeout(qrTimer);
  if (box.innerHTML) { box.innerHTML = ""; btn.textContent = "Token als QR-Code anzeigen"; return; }
  try {
    const qr = qrcode(0, "M");
    qr.addData(appUrl() + "#t=" + session.token);
    qr.make();
    box.innerHTML = `<div style="background:#fff;display:inline-block;padding:10px;border-radius:12px;margin-top:12px;max-width:100%">${qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true })}</div><div class="mut" style="margin-top:8px">Wird nach 60 Sekunden ausgeblendet.</div>`;
    const svg = box.querySelector("svg"); if (svg) { svg.style.width = "min(72vw, 280px)"; svg.style.height = "auto"; svg.style.display = "block"; }
    btn.textContent = "QR-Code ausblenden";
  } catch (e) { alert("QR-Code konnte nicht erstellt werden: " + e.message); }
}

async function resetAll() {
  const days = $("#rs-days").checked, inv = $("#rs-inv").checked, bal = $("#rs-bal").checked;
  if (!days && !inv && !bal) return alert("Nichts ausgewählt.");
  const what = [days && "alle Buchungen und Tagesabschlüsse", inv && "alle Rechnungen", bal && "alle Guthaben (auf 0,00 €)"].filter(Boolean).join(", ");
  if (!confirm("Wirklich löschen: " + what + "?\nDas kann nicht rückgängig gemacht werden.")) return;
  if ((prompt("Zur Bestätigung RESET eingeben:") || "").trim().toUpperCase() !== "RESET") return alert("Abgebrochen.");
  try {
    if (days) {
      const res = await gh(`/repos/${CFG.owner}/${CFG.dataRepo}/contents/days`);
      for (const f of (res || []).filter(x => x.name.endsWith(".json"))) {
        await gh(`/repos/${CFG.owner}/${CFG.dataRepo}/contents/days/${f.name}`, { method: "DELETE", body: { message: "Reset: " + f.name + " gelöscht", sha: f.sha } });
      }
      historyCache.length = 0;
    }
    if (inv) await updateJson("invoices.json", () => [], "Reset: Rechnungen gelöscht");
    if (bal) await updateJson("users.json", users => { users.forEach(u => { u.balance = 0; }); return users; }, "Reset: Guthaben auf 0");
    await loadData();
    alert("Zurückgesetzt.");
    render();
  } catch (e) { alert("Reset fehlgeschlagen: " + e.message); }
}

async function renderAdmin() {
  const main = document.querySelector("#main");
  main.innerHTML = `<h2>Admin</h2>${loading("Lade …")}`;
  const usersFile = await readJson("users.json");
  const users = (usersFile ? usersFile.data : []).filter(u => u.role !== "guest").sort((a, b) => (a.name || "").localeCompare(b.name || "", "de"));
  window._adminUsers = users;
  await loadGuestTok();

  main.innerHTML = `
    <h2>Admin</h2>
    <details class="card ud"><summary><span class="un">Benutzer</span></summary>
    ${users.map((u, i) => `<details class="ud sub-ud">
      <summary><span class="un">${esc(u.name)}</span><span class="ur">${ROLE_LABEL[u.role] || ""}</span><span class="ub ${balClass(u.balance)}">${eur(u.balance)}</span></summary>
      <div class="two">
        <div><label for="name-${i}">Name (Login-Name)</label><input id="name-${i}" value="${esc(u.name)}"></div>
        <div><label for="role-${i}">Rolle</label><select id="role-${i}">
          ${["user", "kassenwart", "admin"].map(r => `<option value="${r}" ${u.role === r ? "selected" : ""}>${ROLE_LABEL[r]}</option>`).join("")}
        </select></div>
      </div>
      <button class="primary" onclick="saveUser(${i})">Speichern</button>
      <div class="mut" style="margin-top:14px">${u.pin ? "PIN: eigene PIN gesetzt ✔" : "PIN: Start-PIN 0000 – wird beim ersten Login geändert"}</div>
      ${u.pin ? `<button onclick="resetPin(${i})">PIN auf 0000 zurücksetzen</button>` : ""}
      ${u.github === session.github ? "" : `<button class="bad" onclick="deleteUser(${i})">Benutzer löschen</button>`}
    </details>`).join("")}
    <details class="ud sub-ud">
      <summary><span class="un">Neuer Benutzer</span></summary>
      <label for="nu-name">Name (zugleich Login-Name)</label><input id="nu-name">
      <label for="nu-role">Rolle</label>
      <select id="nu-role"><option value="user">Benutzer</option><option value="kassenwart">Kassierer</option><option value="admin">Admin</option></select>
      <div class="mut" style="margin-top:12px">Neue Benutzer starten mit der PIN 0000 und vergeben beim ersten Login ihre eigene.</div>
      <button class="primary" onclick="addUser()">Anlegen</button>
    </details>
    </details>
    <details class="card ud">
      <summary><span class="un">Gastzugang Token</span></summary>
      <div class="mut" style="margin:-6px 0 8px">Eigener Token (fine-grained, nur <b>${CFG.guestRepo}</b>, Contents: Read and write). Den Gast-QR-Code zeigt der Kassierer im Tab Kasse. Gäste gelten bis zum Schichtende (Folgetag 08:00), gerechnet ab Anmeldung.</div>
      <div class="mut">${window._gtok ? "Gast-Token hinterlegt ✔" : "Noch kein Gast-Token hinterlegt."}</div>
      <input id="gt-tok" type="password" placeholder="github_pat_…" autocomplete="off">
      <button class="primary" onclick="saveGuestTok()">Gast-Token speichern</button>
      ${window._gtok ? `<button class="bad" onclick="removeGuestTok()">Token entfernen</button>` : ""}
    </details>
    <details class="card ud">
      <summary><span class="un">Zugang für Dienstgruppe</span></summary>
      <div class="mut" style="margin:-6px 0 8px">Wer den Code scannt, bekommt den Token auf sein Gerät und meldet sich danach nur mit Name und PIN an. Zeige ihn nur Kollegen, die Zugang erhalten sollen.</div>
      <button id="qr-btn" onclick="toggleQr()">Token als QR-Code anzeigen</button>
      <div id="qr-box" style="text-align:center"></div>
    </details>
    <details class="card ud">
      <summary><span class="un">Zurücksetzen</span></summary>
      <div class="mut" style="margin:-6px 0 8px">Löscht endgültig. Wähle, was zurückgesetzt werden soll.</div>
      <label class="chk"><input type="checkbox" id="rs-days" checked> Alle Buchungen &amp; Tagesabschlüsse</label>
      <label class="chk"><input type="checkbox" id="rs-inv" checked> Alle Rechnungen</label>
      <label class="chk"><input type="checkbox" id="rs-bal" checked> Alle Guthaben auf 0,00 €</label>
      <button class="bad" onclick="resetAll()">Alles zurücksetzen</button>
    </details>`;
}

// ===== WISCHEN: Swipe nach links/rechts wechselt den Tab =====
let touch = null;
document.addEventListener("touchstart", e => {
  if (!session || session.mustChangePin || e.touches.length !== 1) { touch = null; return; }
  const t = e.touches[0];
  const tag = ((e.target && e.target.tagName) || "").toLowerCase();
  if (["input", "textarea", "select"].includes(tag) || t.clientX < 24 || t.clientX > window.innerWidth - 24) { touch = null; return; }
  touch = { x: t.clientX, y: t.clientY };
}, { passive: true });
document.addEventListener("touchend", e => {
  if (!touch) return;
  const t = e.changedTouches[0];
  const dx = t.clientX - touch.x, dy = t.clientY - touch.y;
  touch = null;
  if (Math.abs(dx) < 70 || Math.abs(dx) < Math.abs(dy) * 1.6) return;
  const tabs = window._tabs || [];
  const i = tabs.indexOf(activeTab);
  const n = dx < 0 ? i + 1 : i - 1;
  if (i < 0 || n < 0 || n >= tabs.length) return;
  window._dir = dx < 0 ? 1 : -1;
  setTab(tabs[n]);
}, { passive: true });

// ===== BOOT =====
async function boot() {
  // Token aus QR-Code-Link (…/#t=TOKEN) übernehmen und aus der Adresszeile entfernen
  try {
    const m = /[#&]t=([A-Za-z0-9_\-]+)/.exec(location.hash || "");
    if (m) {
      localStorage.setItem("kasse_token", m[1]);
      history.replaceState(null, "", location.pathname + location.search);
    }
    // Gast-QR-Code (…/#g=GASTTOKEN): Gast-Token speichern und Gast-Anmeldung zeigen
    const g = /[#&]g=([A-Za-z0-9_\-]+)/.exec(location.hash || "");
    if (g) {
      if (g[1] !== guestToken()) localStorage.removeItem("kasse_guest");
      localStorage.setItem("kasse_gtoken", g[1]);
      guestMode = true;
      history.replaceState(null, "", location.pathname + location.search);
    }
  } catch (e) {}
  let gid = "";
  try { gid = localStorage.getItem("kasse_guest") || ""; } catch (e) {}
  if (guestMode || gid) {
    busyN++; showBusy("Anmeldung …");
    const ok = await restoreGuest();
    busyN--; hideBusy();
    if (ok) { guestMode = true; return render(); }
    if (guestMode) return render();
  }
  const t = storedToken();
  let n = "", p = "";
  try { n = localStorage.getItem("kasse_user") || ""; p = localStorage.getItem("kasse_pin") || ""; } catch (e) {}
  if (!t || !n || !p) return render();
  try {
    await establishSession(t, n, p);
    render();
  } catch (e) {
    session = null;
    render();
  }
}

window.onload = boot;
