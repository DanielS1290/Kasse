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
const VERSION = "26.12.31-3";

// ===== STATE =====
let session = null;        // { token, github, role, name, user }
let config = null;         // config.json
let todayFile = null;      // days/YYYY-MM-DD.json (aktueller Dienst) { date, entries }
let openDays = [];         // frühere Dienste, in denen noch etwas offen ist [{ date, entries }]
let allUsers = [];         // users.json
let allInv = [];           // invoices.json
let activeTab = "eintragen";
const dayCache = {};       // Cache für geladene Tage: Dateiname -> { sha, day }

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
const r2 = n => Math.round(n * 100) / 100;
const sum = e => r2((e.items || []).reduce((s, i) => s + i.price * i.qty, 0));
const statusLabel = s => ({ open:"offen", pushed:"wartet auf Zustimmung", approved:"✔ bezahlt", declined:"✘ abgelehnt", pending:"wartet auf Bestätigung", withdrawn:"zurückgezogen" }[s] || s);
const shiftOf = iso => shiftInfoAt(Date.parse(iso)).date;   // zu welchem Dienst gehört ein Zeitpunkt
const dLabel = date => date.slice(8, 10) + "." + date.slice(5, 7) + "." + date.slice(2, 4);
const wait = ms => new Promise(r => setTimeout(r, ms));

// ===== GITHUB API =====
// Fehlerarten: biz = fachlich (nicht wiederholen), net = Verbindung/GitHub (e.unsure: evtl. trotzdem gespeichert)
const NET_TIMEOUT = 15000;
const bizErr = m => Object.assign(new Error(m), { biz: true });
const netErr = (m, status = 0) => Object.assign(new Error(m), { net: true, status });
const HTTP_HINT = { 401: "Token ungültig oder abgelaufen", 403: "Limit erreicht oder Rechte fehlen, bitte in ein paar Minuten nochmal", 404: "kein Schreibzugriff", 429: "Limit erreicht, bitte in ein paar Minuten nochmal" };
async function gh(path, { method = "GET", body } = {}) {
  if (!session) throw netErr("Nicht angemeldet");
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), NET_TIMEOUT);
  try {
    const res = await fetch(CFG.api + path, {
      method,
      signal: ctl.signal,
      cache: "no-cache",   // immer den aktuellen Stand holen (GitHub erlaubt sonst 60 s Browser-Cache)
      headers: {
        "Authorization": "Bearer " + session.token,
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body ? { "Content-Type": "application/json" } : {})
      },
      body: body ? JSON.stringify(body) : undefined
    });
    if (res.status === 404 && method === "GET") return null;
    if (!res.ok) throw netErr("GitHub-Fehler " + res.status + (HTTP_HINT[res.status] ? " – " + HTTP_HINT[res.status] : ""), res.status);
    return res.status === 204 ? true : await res.json();
  } catch (e) {
    if (e.net) throw e;
    const x = netErr(ctl.signal.aborted ? "Keine Antwort vom Server" : "Keine Verbindung");
    x.timeout = ctl.signal.aborted;
    throw x;
  } finally { clearTimeout(t); }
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

// Lesen → ändern → schreiben. Bei Konflikt (mehrere speichern gleichzeitig) bis 45 s mit wachsender Pause wiederholen.
// Der Mutator bekommt als 2. Wert "unsure" (ein früherer Versuch wurde evtl. schon gespeichert) und gibt SKIP zurück,
// wenn nichts (mehr) zu tun ist. Dadurch wird auch bei Funkloch nichts doppelt gebucht. Ergebnis: der gespeicherte Stand.
const SKIP = Symbol("nichts zu tun");
let writeSeq = 0;   // zählt eigene Schreibvorgänge (damit ein gleichzeitiges Neuladen keinen alten Stand anzeigt)
async function updateJsonRaw(path, mutator, message, repo = repoOf()) {
  const end = Date.now() + 45000;
  let fails = 0, unsure = false;
  for (let i = 0; ; i++) {
    let put = false;
    try {
      const cur = await readJson(path, repo);
      const next = mutator(cur ? cur.data : null, unsure);
      if (next === SKIP) { if (unsure) writeSeq++; return cur ? cur.data : null; }
      put = true;
      await writeJson(path, next, message, cur ? cur.sha : undefined, repo);
      writeSeq++;
      return next;
    } catch (e) {
      if (!e.net) throw e;   // fachlicher Fehler aus dem Mutator → direkt melden
      const conflict = e.status === 409 || e.status === 422;
      if (put && (e.status === 0 || e.status >= 500)) unsure = true;
      if (!conflict) fails += e.timeout ? 2 : 1;
      if ([401, 403, 404, 429].includes(e.status) || fails >= 3 || Date.now() > end) {
        if (conflict) e.message = "Gerade speichern sehr viele gleichzeitig – bitte gleich nochmal versuchen.";
        e.unsure = unsure;
        throw e;
      }
      await wait(conflict ? 50 + Math.random() * Math.min(300 * 2 ** i, 2500) : 700 * fails);
    }
  }
}
async function updateJson(path, mutator, message, repo) {
  busyN++; showBusy();
  try { return await updateJsonRaw(path, mutator, message, repo); }
  finally { busyN--; hideBusy(); }
}

// Aktion ausführen, jeden Fehler melden, danach Anzeige auffrischen
async function act(what, fn) {
  try { await fn(); }
  catch (e) {
    alert(e.biz ? e.message : what + " fehlgeschlagen: " + e.message + (e.unsure ? "\nOb es gespeichert wurde, ist unklar. Bitte die Anzeige prüfen, sobald wieder Verbindung besteht." : ""));
    try { await loadData(); } catch (x) {}
  }
  if (session) render();
}

// ===== AUSGANG: jede Buchung/Geldbewegung hat eine feste Vorgangsnummer und liegt bis zur Bestätigung auf dem Gerät =====
// Bricht die Verbindung ab oder wird die App geschlossen, wird sie später genau einmal nachgeholt.
const newId = () => Date.now() * 1000 + Math.floor(Math.random() * 1000);
let obMem = [];
const obAll = () => { try { return JSON.parse(localStorage.getItem("kasse_outbox") || "[]"); } catch (e) { return obMem; } };
const obSave = l => { obMem = l; try { localStorage.setItem("kasse_outbox", JSON.stringify(l)); } catch (e) {} };
const obDel = id => obSave(obAll().filter(o => o.id !== id));
const obWait = () => obAll().filter(o => !obBusy.has(o.id));   // noch unbestätigt
const obBusy = new Set();
async function sendOp(op, again) {
  if (op.kind === "book") return updateJsonRaw(`days/${op.date}.json`, day => addToDay(day, op), op.msg, CFG.dataRepo);
  if (op.kind === "gast") return updateJsonRaw("guests.json", list => addToGuest(list, op), op.msg, CFG.guestRepo);
  if (op.kind === "inv") return updateJsonRaw("invoices.json", list => {
    list = Array.isArray(list) ? list : [];
    if (list.some(x => x.id === op.inv.id)) return SKIP;
    if (op.inv.ref && list.some(x => x.ref === op.inv.ref)) throw bizErr("Dafür gibt es schon eine korrigierte Rechnung.");
    list.push(op.inv);
    return list;
  }, op.msg, CFG.dataRepo);
  if (op.kind === "gpos") return updateJsonRaw("guests.json", list => {   // Rechnung (+) oder Gutschrift (−) für NFS-Schüler / Dauergast
    const g = (list || []).find(x => "gast-" + x.id === op.user);
    if (!isExt(g)) throw bizErr("Konto nicht gefunden – es wurde nichts gebucht.");
    g.orders = g.orders || [];
    if (g.orders.some(o => (o.ops || []).includes(op.id))) return SKIP;
    g.orders.push({ date: op.date, items: [{ article: "pos-" + op.id, name: op.text, price: op.amount, qty: 1 }], status: "open", createdAt: op.at, ops: [op.id], pos: true, by: op.by });
    return list;
  }, op.msg, CFG.guestRepo);
  if (op.kind === "bar") return updateJsonRaw("cash.json", list => {
    list = Array.isArray(list) ? list : [];
    if (list.some(x => x.id === op.rec.id)) return SKIP;
    list.push(op.rec);
    return list;
  }, op.msg, CFG.dataRepo);
  if (op.kind === "korr") {   // Artikel beim Kollegen löschen; war er schon abgebucht, zurück aufs Guthaben
    const u0 = await readJson("users.json", CFG.dataRepo), charged = new Set((((u0 && u0.data) || []).find(v => v.github === op.user) || {}).charged || []);
    const day = await updateJsonRaw(`days/${op.date}.json`, day => {
      if (!day) throw bizErr("Buchung nicht gefunden.");
      day.korr = day.korr || [];
      if (day.korr.some(k => k.id === op.id)) return SKIP;
      const paid = e => e.status === "approved" || charged.has(dayKey(op.date, e)), same = i => i.article === op.article && i.price === op.price;
      // zuerst noch nicht bezahlte, davon die neueste
      const e = day.entries.filter(e => e.user === op.user && (!op.src || e.createdAt === op.src) && itemRemovable(e) && e.items.some(same))
        .sort((a, b) => paid(a) - paid(b) || String(b.createdAt).localeCompare(String(a.createdAt)))[0];
      if (!e) throw bizErr("Der Artikel ist nicht mehr gebucht.");
      const it = e.items.find(same);
      it.qty -= 1; e.items = e.items.filter(i => i.qty > 0);
      if (e.total !== undefined) e.total = sum(e);
      day.korr = [...day.korr, { id: op.id, user: op.user, refund: paid(e) ? op.price : 0 }].slice(-100);
      if (!e.items.length) day.entries = day.entries.filter(x => x !== e);
      return day;
    }, op.msg, CFG.dataRepo);
    const refund = (day.korr.find(k => k.id === op.id) || {}).refund || 0;
    if (!refund) return null;
    try {
      return await updateJsonRaw("users.json", users => {
        const u = (users || []).find(x => x.github === op.user);
        if (!u || (u.refunds || []).includes(op.id)) return SKIP;
        u.balance = r2((u.balance || 0) + refund);
        u.refunds = [...(u.refunds || []), op.id].slice(-30);
        return users;
      }, "Erstattung " + eur(refund) + " – " + op.msg, CFG.dataRepo);
    } catch (e) { e.unsure = true; throw e; }   // Artikel ist schon weg: Erstattung im Ausgang behalten und nachholen
  }
  if (op.kind === "geld") {   // Guthaben + Journal in EINEM Schritt, danach Protokoll (wird sonst von heal() nachgeholt)
    if (again && (await loadCredits()).some(c => c.id === op.rec.id)) return null;
    const us = await updateJsonRaw("users.json", users => {
      const u = (users || []).find(x => x.github === op.rec.user);
      if (!u) throw bizErr("Benutzer nicht gefunden – es wurde nichts gebucht.");
      u.journal = u.journal || [];
      if (u.journal.some(j => j.id === op.rec.id)) return SKIP;
      u.balance = r2((u.balance || 0) + op.rec.amount);
      u.journal = [...u.journal, op.rec].slice(-10);
      return users;
    }, op.msg, CFG.dataRepo);
    try { await logCredits([op.rec]); } catch (e) {}
    return us;
  }
}
async function commitOp(op) {
  obBusy.add(op.id);
  obSave([...obAll().filter(o => o.id !== op.id), op]);
  busyN++; showBusy();
  try { const r = await sendOp(op); obDel(op.id); return r; }
  catch (e) { if (!e.unsure) obDel(op.id); throw e; }   // sicher nicht gespeichert → raus; unklar → bleibt liegen
  finally { obBusy.delete(op.id); busyN--; hideBusy(); }
}
let flushing = false;
async function flushOutbox() {
  if (flushing || !session) return;
  flushing = true;
  try {
    for (const op of obWait()) {
      if (session.role === "guest" && op.kind !== "gast") continue;
      try { await sendOp(op, true); obDel(op.id); }
      catch (e) {
        if (e.net) break;
        obDel(op.id);
        alert("Ein früherer Vorgang konnte nicht nachgeholt werden (" + op.msg + "): " + e.message);
      }
    }
  } finally { flushing = false; }
}
const obBanner = () => { const l = obWait(); return l.length ? `<div class="card warnbox"><b>Noch nicht bestätigt</b><div style="margin-top:4px">${l.map(o => esc(o.msg)).join("<br>")}</div><div class="mut" style="margin-top:4px">Keine Verbindung. Wird automatisch geprüft und nachgeholt, bitte nicht nochmal eingeben.</div><button class="sm" style="margin-top:10px" onclick="retryOutbox()">Jetzt prüfen</button></div>` : ""; };
async function retryOutbox() {
  busyN++; showBusy("Wird geprüft …");
  try { await loadData(); } catch (e) { alert(e.message); }
  finally { busyN--; hideBusy(); }
  if (session) render();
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

async function loadData(again) {
  await flushOutbox();
  const s = session, w = writeSeq, date = dayStr();
  if (s.role === "guest") {
    const [c] = await Promise.all([readJson("config.json"), loadGuestData()]);
    if (session !== s) return;
    setConfig(c);
    lastLoad = lastFull = Date.now();
    return;
  }
  const [c, t, u, inv, old] = await Promise.all([readJson("config.json"), readJson(`days/${date}.json`), readJson("users.json"), loadInvoices(), loadOpenDays(date), loadGuests(), loadBackupState()]);
  if (session !== s) return;
  if (w !== writeSeq && !again) return loadData(true);   // währenddessen wurde gespeichert → nochmal frisch lesen
  setConfig(c);
  todayFile = { date, entries: (t && t.data.entries) || [] };
  openDays = old;
  allInv = inv;
  if (u) {
    allUsers = u.data;
    const me = u.data.find(x => x.github === session.github);
    if (!me) { alert("Dein Zugang wurde entfernt. Bitte beim Admin melden."); logout(); return; }
    session.user = me; session.name = me.name; session.role = me.role;
  }
  lastLoad = lastFull = Date.now();
  guestHousekeeping();
  heal();
}
function setConfig(c) {
  config = c && c.data && c.data.rolls && c.data.meals ? c.data : defaultConfig();
  config.snacks = config.snacks || [];
  config.drinks = config.drinks || [];
}
let lastLoad = 0, lastFull = 0;
// Kleiner Takt zwischendurch: nur Buchungen und Rechnungen (Kasse: auch Gäste), schont das gemeinsame GitHub-Limit
async function loadLight() {
  const s = session, w = writeSeq, date = dayStr();
  if (activeTab === "broetchen") {   // Übersicht: nur Tagesdatei und Gäste, spart Abfragen
    const [t] = await Promise.all([readJson(`days/${date}.json`), loadGuests()]);
    if (session !== s || w !== writeSeq) return;
    todayFile = { date, entries: (t && t.data.entries) || [] };
    lastLoad = Date.now();
    return;
  }
  const [t, inv, , cr] = await Promise.all([readJson(`days/${date}.json`), loadInvoices(), activeTab === "kasse" ? loadGuests() : null, activeTab === "kasse" ? loadCredits() : null]);
  if (session !== s || w !== writeSeq) return;
  if (cr) creditList = cr;
  todayFile = { date, entries: (t && t.data.entries) || [] };
  allInv = inv;
  lastLoad = Date.now();
}

// ----- Frühere Dienste: alles, was noch nicht erledigt ist, bleibt sichtbar (auch nach 08:00) -----
// Pro Tagesdatei merkt sich das Gerät (über die Prüfsumme sha), ob noch etwas offen ist; nur geänderte Dateien werden geladen.
const DAYS_BACK = 60;
const unresolved = e => !e.guest && (e.items || []).length > 0 && (e.status === "open" || e.status === "pushed" || (e.status === "declined" && !e.resolved));
const dayMeta = () => { try { return JSON.parse(localStorage.getItem("kasse_days") || "{}"); } catch (e) { return {}; } };
const cashOf = day => (day.entries || []).filter(e => e.paidCash).map(e => [e.respondedAt, sum(e)]);
const chargedOf = day => (day.entries || []).filter(e => !e.guest && e.status === "approved").map(e => [e.respondedAt, sum(e)]);   // vom Guthaben abgebucht
let dayCharged = [];
let dayCash = [];   // Barzahlungen der Gäste aus früheren Diensten [[Zeitpunkt, Betrag]]
async function loadOpenDays(today) {
  const files = (await listDayFiles()).filter(f => f.name !== today + ".json"), old = dayMeta(), meta = {}, out = [];
  const load = files.filter((f, i) => { const m = old[f.name]; if (m && m.sha === f.sha && !m.open && m.ab) { meta[f.name] = m; return false; } return m || i < DAYS_BACK; });
  for (let i = 0; i < load.length; i += 6) {
    const part = await Promise.all(load.slice(i, i + 6).map(loadDayFile));
    part.forEach((d, k) => {
      if (!d) return;
      const f = load[i + k], open = d.entries.some(unresolved);
      meta[f.name] = { sha: f.sha, open, cash: cashOf(d), ab: chargedOf(d) };
      if (open) out.push(d);
    });
  }
  try { localStorage.setItem("kasse_days", JSON.stringify(meta)); } catch (e) {}
  dayCash = Object.values(meta).flatMap(m => m.cash || []);
  dayCharged = Object.values(meta).flatMap(m => m.ab || []);
  return out.sort((a, b) => a.date.localeCompare(b.date));
}
const allDays = () => [...openDays, todayFile];
// gespeicherten Stand eines Tages direkt übernehmen (ohne neu zu laden)
function setDay(date, data) {
  const d = { date, entries: (data && data.entries) || [] };
  if (todayFile && todayFile.date === date) todayFile = d;
  else openDays = [...openDays.filter(x => x.date !== date), ...(d.entries.some(unresolved) ? [d] : [])].sort((a, b) => a.date.localeCompare(b.date));
}
const dayKey = (date, e) => "day:" + date + ":" + (e.createdAt || "") + ":" + (e.pushedAt || "");
const listBy = f => allDays().flatMap(d => d.entries.filter(e => !e.guest && f(e)).map(e => ({ e, user: e.user, date: d.date, key: dayKey(d.date, e) })));
const myPushed = () => listBy(e => e.user === session.github && e.status === "pushed");
const pushedList = () => listBy(e => e.status === "pushed");
const openList = () => listBy(e => e.status === "open" && (e.items || []).length);
const myPendingInv = () => allInv.filter(i => i.user === session.github && i.status === "pending");
const isStaff = () => session.role === "kassenwart" || session.role === "admin";
const userBy = id => allUsers.find(u => u.github === id) || extUsers().find(u => u.github === id);

// Abgelehntes, um das sich der Kassierer noch kümmern muss (Tagesabschluss und Rechnungen)
const declinedList = () => [
  ...listBy(e => e.status === "declined" && !e.resolved).map(x => ({ ref: x.e.user + "|" + x.key, key: x.key, date: x.date, user: x.e.user, name: x.e.name || x.e.user, amount: sum(x.e), text: itemsText(x.e), reason: x.e.reason, title: "24er " + dLabel(x.date), at: x.e.respondedAt })),
  ...allInv.filter(i => i.status === "declined" && !i.resolved).map(i => ({ ref: i.user + "|inv:" + i.id, key: "inv:" + i.id, inv: i.id, user: i.user, name: i.name, amount: i.amount, text: esc(i.text), reason: i.reason, title: "Rechnung", at: i.respondedAt }))
];

// Selbstheilung nach Abbrüchen: maßgeblich ist, was wirklich abgebucht wurde (users.json → charged / journal)
let healing = false;
async function heal() {
  if (healing || !session || session.role === "guest") return;
  healing = true;
  const s = session, w = writeSeq;
  try {
    const staff = isStaff(), us = allUsers.filter(u => staff || u.github === s.github);
    for (const u of us) {
      const paid = new Set(u.charged || []);
      for (const x of listBy(e => e.user === u.github && (e.status === "pushed" || e.status === "declined"))) if (paid.has(x.key)) setDay(x.date, await markEntry(x.date, u.github, x.key, "approved", u.name));
      for (const i of allInv.filter(v => v.user === u.github && v.status !== "approved")) if (paid.has("inv:" + i.id)) allInv = await markInvoice(i.id, u.github, "approved", u.name);
    }
    if (staff) {
      const jr = us.flatMap(u => u.journal || []);
      if (jr.length) { const cr = await loadCredits(), miss = jr.filter(j => !cr.some(c => c.id === j.id)); if (miss.length) await logCredits(miss); }
      for (const d of declinedList()) if (allInv.some(i => i.ref === d.ref)) await markResolved(d, "corrected");
    }
  } catch (e) { /* beim nächsten Laden erneut */ }
  healing = false;
  if (session === s && w !== writeSeq && !busyN && !modalOpen()) { if (activeTab === "kasse") updateKasse(); else render(); }
}

// ===== GÄSTE (Repo Kasse_Gast_data: config.json = Spiegel der Artikel/Preise, guests.json = Gäste + Bestellungen) =====
// NFS-Schüler und Dauergäste stehen auch in guests.json, zusätzlich mit kind, pin und ohne Ablauf.
// Ihre Beträge sammeln sich über mehrere Dienste an, der Tagesabschluss lässt sie aus. Der Kassierer fordert einzeln an oder kassiert bar.
// Rechnungen (+) und Gutschriften (−) sind eigene Einträge in orders mit pos: true und zählen einfach in die Summe.
// guests.json: [{ id, name, createdAt, until, orders: [{ date, items, status: "open"|"paid", createdAt, paidAt, paidBy, logged }] }]
let guests = [], guestRepoOk = false, guestHk = false, guestMode = null;   // guestMode null: Anmeldeseite passend zum gespeicherten Token
const guestToken = () => { try { return localStorage.getItem("kasse_gtoken") || ""; } catch (e) { return ""; } };
const KIND = { nfs: { label: "NFS-Schüler", pre: "NFS-S-" }, dauer: { label: "Dauergast / Azubi", pre: "D-Gast-" } };
const isExt = g => !!(g && KIND[g.kind]);
const shiftWord = g => g && g.kind === "nfs" ? "Dienst am " : "24er ";   // Schüler sind keine 24 Stunden da
const extMe = () => !!session && session.role === "guest" && isExt(session.user);
const gName = g => (isExt(g) ? KIND[g.kind].pre : "Gast_") + g.name;
const extUsers = () => guests.filter(isExt).map(g => ({ github: "gast-" + g.id, name: gName(g), open: gOpenSum(g) })).sort((a, b) => a.name.localeCompare(b.name, "de"));   // für Rechnung, Gutschrift und Admin
const gActive = g => Date.parse(g.until) > Date.now();
const gOpenOrders = g => (g.orders || []).filter(o => o.status === "open" && sum(o) > 0);
const gOpenSum = g => Math.round(gOpenOrders(g).reduce((a, o) => a + sum(o), 0) * 100) / 100;
const gPaid = g => !isExt(g) && !gOpenOrders(g).length && (g.orders || []).some(o => o.status === "paid");   // alles bar abkassiert
const gBusy = g => gOpenOrders(g).length > 0 || (g.orders || []).some(o => o.status === "paid" && !o.logged);

async function loadGuestData() {
  const w = writeSeq, f = await readJson("guests.json");
  if (w !== writeSeq) return;
  const me = f && Array.isArray(f.data) && f.data.find(x => x.id === session.github);
  if (!me) throw bizErr("Gastzugang nicht mehr vorhanden.");
  setGuest(me);
}
function setGuest(me) {
  session.user = me;
  session.name = me.name;
  todayFile = { date: dayStr(), entries: (me.orders || []).filter(o => o.date === dayStr() && !o.pos).map(o => ({ user: me.id, name: me.name, items: o.items, status: o.status === "paid" ? "approved" : "open", createdAt: o.createdAt })) };
}


// Tagesabschluss: Gäste mit offenem Betrag zum Bezahlen auffordern (Meldung in der Gast-Ansicht, je Aufforderung einmal bis OK)
const uncalledGuests = () => guests.filter(g => !isExt(g) && gOpenOrders(g).some(o => !o.payCallAt));
async function callGuestsToPay() {
  if (!guests.some(g => !isExt(g) && gOpenOrders(g).length)) return;
  const now = new Date().toISOString();
  guests = await updateJson("guests.json", list => {
    const o = (list || []).filter(g => !isExt(g)).flatMap(gOpenOrders);
    if (!o.length || o.every(x => x.payCallAt === now)) return SKIP;
    o.forEach(x => { x.payCallAt = now; });
    return list;
  }, "Gäste zum Bezahlen aufgefordert von " + session.name, CFG.guestRepo) || [];
}
let payCallSeen = "";
function ackPayCall(key) { payCallSeen = key; try { localStorage.setItem("kasse_paycall", key); } catch (e) {} }
function closePayCall() { const n = document.querySelector("#notice.paycall"); if (n) n.remove(); return !!n; }
function showPayCall() {
  if (extMe() && extDue().length) return showExtPay();
  const at = extMe() ? "" : gOpenOrders(session.user).map(o => o.payCallAt || "").sort().pop();
  if (!at) { if (closePayCall()) render(); return; }   // inzwischen kassiert: Meldung weg, "bezahlt" zeigen
  if (document.querySelector("#notice")) return;
  const key = session.github + ":" + at;
  let seen = payCallSeen;
  try { seen = localStorage.getItem("kasse_paycall") || seen; } catch (e) {}
  if (seen === key) return;
  showNotice("", "");
  const n = document.querySelector("#notice"), items = [];
  for (const i of gOpenOrders(session.user).flatMap(o => o.items || [])) { const x = items.find(v => v.article === i.article && v.price === i.price); if (x) x.qty += i.qty; else items.push({ ...i }); }
  n.classList.add("paycall");
  n.querySelector(".card").outerHTML = bon({ title: "BITTE BEZAHLEN", sub: "Gast " + esc(session.name), body: bItems(items), total: gOpenSum(session.user), at, foot: "Suchen Sie den Kassierer<br>zum Bezahlen auf." }) + `<button class="primary" onclick="ackPayCall('${esc(key)}');closePayCall()">OK</button>`;
}

// ----- NFS-Schüler / Dauergast: Betrag sammelt sich an, bis der Kassierer ihn anfordert oder bar kassiert -----
const extCalled = g => gOpenOrders(g).some(o => o.payCallAt);
const extDue = () => extCalled(session.user) && gOpenSum(session.user) > 0 ? gOpenOrders(session.user) : [];   // angefordert wird immer alles Offene
const extOrderRow = o => o.pos ? `<div class="row"><span class="l">${itemsText(o).replace(/^1× /, "")}<small>vom ${dLabel(isoDay(new Date(o.createdAt)))}</small></span><b class="${sum(o) < 0 ? "pos" : ""}">${eur(sum(o))}</b></div>` : `<div class="row"><span class="l">${shiftWord(session.user)}${dLabel(o.date)}<small>${itemsText(o)}</small></span><b>${eur(sum(o))}</b></div>`;
const extDueSum = () => r2(extDue().reduce((a, o) => a + sum(o), 0));
const extBonRow = o => o.pos ? bRow(itemsText(o).replace(/^1× /, ""), num(sum(o))) + `<div class="b-qty">vom ${dLabel(isoDay(new Date(o.createdAt)))}</div>` : bRow(shiftWord(session.user) + dLabel(o.date), num(sum(o))) + `<div class="b-qty">${itemsText(o).replace(/×/g, " x")}</div>`;
function extPayCard(short) {
  const due = extDue();
  if (!due.length) return "";
  return bon({ title: "BITTE BEZAHLEN", body: bRow("", "EUR") + due.map(extBonRow).join(""), total: extDueSum(), at: due.map(o => o.payCallAt).sort().pop(), short, foot: "Bitte beim Kassierer bezahlen." });
}
function showExtPay() {
  const key = session.github + ":" + extDue().map(o => o.payCallAt).sort().pop();
  if (document.querySelector("#notice") || payCallSeen === key) return;
  payCallSeen = key;   // bis zum nächsten App-Start nur einmal, die Karte bleibt stehen
  showNotice("", "");
  const n = document.querySelector("#notice");
  n.classList.add("paycall");
  n.querySelector(".card").outerHTML = extPayCard() + `<button onclick="closePayCall()">OK</button>`;
}
function renderExtKonto() {
  const u = session.user;
  document.querySelector("#main").innerHTML = `
    <h2>Mein Konto</h2>
    <div class="kpi big hero"><b class="${gOpenSum(u) < 0 ? "pos" : ""}">${eur(Math.abs(gOpenSum(u)))}</b><span>${gOpenSum(u) < 0 ? "bekommst du zurück" : "noch zu bezahlen"}</span></div>
    <div class="mut" style="text-align:center;margin:8px 0 14px">Deine Beträge sammeln sich an. Der Kassierer meldet sich, wenn du bezahlen sollst.</div>
    ${extPayCard() || (gOpenOrders(u).length ? `<div class="card"><h3>Offene Buchungen</h3>${gOpenOrders(u).map(extOrderRow).join("")}</div>` : "")}
    <div class="card" style="margin-top:26px"><h3>${si("lock")}Meine PIN</h3>
      <button style="margin-top:0" onclick="startPinChange()">PIN ändern</button>
    </div>
    <div class="card"><h3>${si("user")}Angemeldet als ${esc(gName(u))}</h3>
      <button class="bad" style="margin-top:0" onclick="logout(true)">Abmelden</button>
    </div>`;
}

async function loadGuests(strict) {
  try {
    const f = await readJson("guests.json", CFG.guestRepo);
    guests = f && Array.isArray(f.data) ? f.data : [];
    guestRepoOk = true;
  } catch (e) {
    if (strict) throw e;
    if (!guestRepoOk || [401, 403].includes(e.status)) { guests = []; guestRepoOk = false; }   // kurzer Aussetzer: letzten Stand behalten
  }
}

// Offene Gast-Bestellungen von heute (für Übersicht / Brötchenzählung beim Personal)
// Gast-Bestellungen, die noch nicht im Kassenbuch stehen (offen oder gerade kassiert); nach dem Tagesabschluss "wartet"
const guestPending = (logged = []) => { const has = new Set(logged.map(e => e.cashKey).filter(Boolean)); return guests.flatMap(g => (g.orders || []).filter(o => (o.items || []).length && !o.logged && !has.has("gast:" + g.id + ":" + o.createdAt)).map(o => ({ ...o, user: g.id, name: gName(g), guest: true, status: o.status === "paid" ? "approved" : o.payCallAt ? "pushed" : "open" }))); };
const guestTodayEntries = () => guests.flatMap(g => gOpenOrders(g).filter(o => o.date === dayStr() && !o.pos).map(o => ({ user: g.id, name: gName(g), items: o.items, status: "open", guest: true })));

// Artikel & Preise ins Gast-Repo spiegeln (nur wenn sich etwas geändert hat)
async function syncGuestConfig() {
  const want = JSON.parse(JSON.stringify({ breakfast: config.breakfast, rolls: config.rolls, meals: config.meals, snacks: config.snacks || [], drinks: config.drinks || [], extras: config.extras, sunday: config.sunday, dinner: config.dinner }));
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
      if (day.entries.some(e => e.cashKey === key)) return SKIP;
      day.entries.push({ user: "gast-" + g.id, name: gName(g), items: o.items, log: o.log, status: "approved", guest: true, paidCash: true, ...(o.pos ? { pos: true } : {}), cashKey: key, total: sum(o), createdAt: o.createdAt, respondedAt: o.paidAt, pushedBy: o.paidBy });
      return day;
    }, "Gast bar bezahlt: " + gName(g) + " " + eur(sum(o)), CFG.dataRepo);
    done.add(key);
  }
  await updateJsonRaw("guests.json", list => {
    let n = 0;
    (list || []).forEach(g => (g.orders || []).forEach(o => { if (!o.logged && done.has("gast:" + g.id + ":" + o.createdAt)) { o.logged = true; n++; } }));
    return n ? list : SKIP;
  }, "Gast-Zahlungen protokolliert", CFG.guestRepo);
  await loadGuests();
}

// Einmal pro Sitzung: Preise spiegeln, abgelaufene + erledigte Gäste löschen. Zahlungen werden immer nachprotokolliert.
async function guestHousekeeping() {
  if (hkRun || !guestRepoOk || (guestHk && !guests.some(g => (g.orders || []).some(o => o.status === "paid" && !o.logged)))) return;
  hkRun = true; guestHk = true;
  try {
    await syncGuestConfig();
    await logPaidGuests();
    if (guests.some(g => !gActive(g) && !gBusy(g))) {
      await updateJsonRaw("guests.json", list => (list || []).filter(g => gActive(g) || gBusy(g)), "Abgelaufene Gäste gelöscht", CFG.guestRepo);
      await loadGuests();
    }
  } catch (e) { guestHk = false; }
  hkRun = false;
}
let hkRun = false;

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
  const norm = n => (n || "").replace(/\s+/g, "").toLowerCase(), wanted = norm(nameInput);   // Leerzeichen egal: „DanielS“ = „Daniel S“
  const u = wanted && users.find(x => norm(x.name) === wanted);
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
    if (stored && /GitHub-Fehler 401|nicht lesbar/.test(e.message)) {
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

function logout(ask) {
  if (ask && session && session.role === "guest" && !extMe() && gOpenSum(session.user) > 0 && !confirm("Du hast noch " + eur(gOpenSum(session.user)) + " offen. Bitte bar beim Kassierer bezahlen.\nJetzt abmelden?")) return;
  if (ask && obWait().length && !confirm("Eine Buchung ist noch nicht bestätigt (keine Verbindung). Sie wird erst nachgeholt, wenn die App auf diesem Gerät wieder geöffnet und angemeldet ist.\nTrotzdem abmelden?")) return;
  if (session && session.role === "guest") guestMode = true;   // nächster Gast auf demselben Handy
  closePayCall();
  session = null;
  cart = {}; payDraft = { a: "", t: "" }; altDraft = {};
  popupLater.clear();
  removePopup();
  try { localStorage.removeItem("kasse_user"); localStorage.removeItem("kasse_pin"); localStorage.removeItem("kasse_guest"); } catch (e) {}
  render();
}

// ===== EINTRAGEN =====
// Buchung in den Tag eintragen (genau einmal je Vorgangsnummer); "once"-Artikel (Mittagessen, Kaffee …) nur 1× pro Dienst
function mergeItems(o, items, op) {
  for (const { once, ...it } of items) {
    const ex = o.items.find(i => i.article === it.article && i.price === it.price);
    if (ex) ex.qty += it.qty; else o.items.push({ ...it });
  }
  o.ops = [...(o.ops || []), op.id].slice(-30);
  o.log = [...(o.log || []), { id: op.id, at: op.at || new Date().toISOString(), items: items.map(({ once, ...it }) => it) }];   // für die Historie
}
// Eintrag in seine einzelnen Buchungen zerlegen. Mengen kommen aus items (Storno trifft so die letzte Buchung),
// alles ohne Protokoll (ältere Einträge) bleibt eine Zeile.
function bookings(e) {
  const left = (e.items || []).map(i => ({ ...i })), rows = [];
  for (const l of e.log || []) {
    const items = [];
    for (const it of l.items) {
      const x = left.find(i => i.article === it.article && i.price === it.price), qty = Math.min(it.qty, x ? x.qty : 0);
      if (qty > 0) { items.push({ ...x, qty }); x.qty -= qty; }
    }
    if (items.length) rows.push({ ...e, createdAt: l.at, items });
  }
  const rest = left.filter(i => i.qty > 0);
  if (rest.length) rows.push({ ...e, items: rest });
  return rows;
}
function newItems(op, booked) {
  const had = new Set(booked.flatMap(e => (e.items || []).map(i => i.article)));
  const items = op.items.filter(i => !(i.once && had.has(i.article)));
  op.dup = op.items.filter(i => !items.includes(i)).map(i => i.name);
  if (!items.length) throw bizErr("Schon gebucht: " + op.dup.join(", "));
  return items;
}
function addToDay(day, op) {
  day = day || { date: op.date, entries: [] };
  day.entries = day.entries || [];
  const mine = day.entries.filter(e => e.user === op.user);
  if (mine.some(e => (e.ops || []).includes(op.id))) return SKIP;
  const items = newItems(op, mine.filter(e => e.status !== "declined"));
  let e = mine.find(x => x.status === "open");
  if (!e) { e = { user: op.user, name: op.name, items: [], status: "open", createdAt: new Date().toISOString() }; day.entries.push(e); }
  mergeItems(e, items, op);
  return day;
}
function addToGuest(list, op) {
  const g = (list || []).find(x => x.id === op.user);
  if (!g) throw bizErr("Gastzugang nicht mehr vorhanden.");
  g.orders = g.orders || [];
  if (g.orders.some(o => (o.ops || []).includes(op.id))) return SKIP;
  if (Date.parse(op.at) >= Date.parse(g.until)) throw bizErr("Dein Gastzugang ist abgelaufen.");
  const day = g.orders.filter(o => o.date === op.date), items = newItems(op, day);
  let o = day.find(x => x.status === "open" && !x.pos);
  if (!o) { o = { date: op.date, items: [], status: "open", createdAt: new Date().toISOString() }; g.orders.push(o); }
  if (isExt(g) && g.orders.length > 60) g.orders = g.orders.filter((x, i) => !x.logged || i >= g.orders.length - 60);   // Historie begrenzen
  mergeItems(o, items, op);
  if (!isExt(g)) delete o.payCallAt;   // neu gebucht → beim nächsten Tagesabschluss wieder auffordern
  return list;
}

// Storno in der offenen Buchung von heute: Mitarbeiter in der Tagesdatei, Gäste in ihren Bestellungen (guests.json)
function storno(change, msg) {
  const date = todayFile.date, me = session.github, guest = session.role === "guest", id = newId();
  return act("Storno", async () => {
    const res = await updateJson(guest ? "guests.json" : `days/${date}.json`, (data, unsure) => {
      const box = guest ? (data || []).find(g => g.id === me) : data, key = guest ? "orders" : "entries", all = (box && box[key]) || [];
      const mine = all.filter(x => guest ? x.date === date && !x.pos : x.user === me), e = mine.find(x => x.status === "open");
      if (mine.some(x => (x.ops || []).includes(id))) return SKIP;
      if (!e || !change(e)) { if (unsure) return SKIP; throw bizErr("Nichts zu stornieren (schon abgeschlossen oder bezahlt?)."); }
      e.ops = [...(e.ops || []), id].slice(-30);
      if (!e.items.length) box[key] = all.filter(x => x !== e);
      return data;
    }, msg + " – " + (guest ? "Gast " : "") + session.name);
    if (guest) setGuest((res || []).find(g => g.id === me) || session.user); else setDay(date, res);
  });
}
async function removeOne(article, price) {
  const key = String(article), same = i => i.article === key && i.price === price;
  const it = todayFile.entries.filter(e => e.user === session.github).flatMap(e => e.items).find(same);
  if (!confirm("1× " + (it ? it.name : key) + " stornieren?")) return;
  await storno(e => {
    const ex = e.items.find(same);
    if (!ex) return false;
    ex.qty -= 1;
    e.items = e.items.filter(i => i.qty > 0);
    return true;
  }, "Storno 1 Artikel");
}
async function cancelAll() {
  if (!confirm("Alle heutigen offenen Buchungen stornieren?")) return;
  await storno(e => { e.items = []; return true; }, "Storno alles");
}

// ----- WARENKORB: erst alles antippen, dann unten buchen -----
let cart = {};          // key -> Anzahl; r:<id> Brötchen, m:<id> Mahlzeit, x:<betrag> Sonstiges
let booking = false;
const openG = { sd: false };
const extraList = () => (config.extras && config.extras.length ? config.extras : [0.3, 0.5, 0.8, 1]);
const sundayRaw = () => (config.sunday && config.sunday.items && config.sunday.items.length ? config.sunday.items : [{ id: "knobi", name: "Knobibaguette", price: 2 }, { id: "kraeuter", name: "Kräuterbaguette", price: 2 }]);
// Spender (für das ganze Essen): dann kostet es nichts, auf der Startseite steht sein Name statt des Betrags
const donorOf = pre => String(((pre === "din" ? config.dinner : config.sunday) || {}).donor || "");
const donated = (pre, list) => donorOf(pre) ? list.map(i => ({ ...i, price: 0 })) : list;
const sundayItems = () => donated("alt", sundayRaw());
const altPrice = (pre, price) => donorOf(pre) ? "Spende: " + esc(donorOf(pre)) : price ? eur(price) : "";
const sundayOn = () => !!(config.sunday && config.sunday.active && (!config.sunday.until || Date.now() < Date.parse(config.sunday.until)));
// Alternatives Abendessen (Kasse, bis zu 3 Möglichkeiten): ersetzt bis Schichtende 08:00 die Abendessen-Kachel
const dinnerOn = () => !!(config.dinner && config.dinner.active && (config.dinner.items || []).length && Date.now() < Date.parse(config.dinner.until));
const dinnerItems = () => (dinnerOn() ? donated("din", config.dinner.items) : []);
const isAbend = m => m.id === "abendessen" || /abend/i.test(m.name || "");
const mealList = () => (dinnerOn() ? config.meals.filter(m => !isAbend(m)) : config.meals);
const rollPrice = r => r.price ?? config.breakfast.price;
function cartItems() {
  const items = [];
  for (const [key, qty] of Object.entries(cart)) {
    if (!(qty > 0)) continue;
    const [kind, id] = [key.slice(0, 1), key.slice(2)];
    if (kind === "r") { const r = config.rolls.find(x => x.id === id); if (r && !r.hidden) items.push({ article: r.id, name: r.name, price: rollPrice(r), qty, countOnly: true }); }
    else if (kind === "b") { const r = sundayItems().find(x => x.id === id); if (r && sundayOn()) items.push({ article: "b-" + r.id, name: r.name, price: r.price, qty, countOnly: true }); }
    else if (kind === "a") { const a = dinnerItems().find(x => x.id === id); if (a) items.push({ article: "a-" + a.id, name: a.name, price: a.price, qty, once: true, dinner: true }); }
    else if (kind === "m") { const m = mealList().find(x => x.id === id); if (m && !m.hidden) items.push({ article: m.id, name: m.name, price: m.price, qty, once: true }); }
    else if (kind === "s" || kind === "d") { const a = (kind === "s" ? config.snacks : config.drinks).find(x => x.id === id); if (a && !a.hidden) items.push({ article: a.id, name: a.name, price: a.price, qty }); }
    else if (kind === "x") { const v = parseFloat(id); items.push({ article: "extra-" + Math.round(v * 100), name: eur(v), price: v, qty }); }
  }
  return items;
}
const cartTotal = () => Math.round(cartItems().reduce((a, i) => a + i.price * i.qty, 0) * 100) / 100;
function cartAdd(key) {
  if (/^[mab]:/.test(key)) { if (cart[key]) delete cart[key]; else cart[key] = 1; }  // Einfachwahl: Antippen wählt an/ab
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
  if (booking) return;
  if (todayFile.date !== dayStr()) {
    try { await loadData(); } catch (e) { todayFile = { date: dayStr(), entries: [] }; }
    alert("Inzwischen hat der Dienst gewechselt. Bitte Auswahl prüfen und nochmal auf Buchen tippen.");
    return session && render();
  }
  const items = cartItems();
  if (!items.length) return;
  booking = true;
  const btn = document.querySelector("#book-btn");
  if (btn) { btn.disabled = true; btn.textContent = "Buche …"; }
  const guest = session.role === "guest", label = "Buchung: " + items.map(i => i.qty + "× " + i.name).join(", ");
  const op = { id: newId(), kind: guest ? "gast" : "book", date: dayStr(), user: session.github, name: session.name, items, at: new Date().toISOString(), msg: label + (guest ? " – Gast " : " – ") + session.name };
  let msg = "";
  try {
    const res = await commitOp(op);
    cart = {};
    if (guest) setGuest((res || []).find(g => g.id === op.user) || session.user); else setDay(op.date, res);
    if (op.dup && op.dup.length) msg = "Gebucht. Nicht nochmal gebucht, weil schon vorhanden: " + op.dup.join(", ");
  } catch (e) {
    if (e.unsure) { cart = {}; msg = "Die Verbindung ist abgebrochen. Ob gebucht wurde, prüft die App automatisch und holt es sonst nach. Bitte nicht nochmal buchen."; }
    else { msg = e.biz ? e.message : "Nicht gebucht: " + e.message + "\nDeine Auswahl bleibt erhalten, bitte nochmal versuchen."; if (e.biz) try { await loadData(); } catch (x) {} }
  }
  booking = false;
  if (msg) alert(msg);
  if (session) render();
}

// ----- AN DIE KASSE ZAHLEN: Mitarbeiter sofort vom Guthaben (Protokoll in credits.json, kind "pay"),
// NFS-Schüler / Dauergast als Posten in der offenen Bestellung (Artikel "pay-…") -----
let payDraft = { a: "", t: "" };
async function payKasse() {
  if (booking) return;
  const amount = r2(parseFloat(payDraft.a.replace(",", "."))), text = payDraft.t.trim().replace(/\s+/g, " ");
  if (!(amount > 0)) return alert("Bitte gültigen Betrag eingeben.");
  if (!text) return alert("Bitte einen Betreff eingeben (z.B. Joghurt).");
  const guest = session.role === "guest", rest = guest ? 0 : r2((session.user.balance || 0) - amount), id = newId(), draft = payDraft;
  if (!confirm(`${text}: ${eur(amount)} ` + (guest ? "zu deinem offenen Betrag dazurechnen?" : `an die Kasse zahlen?\nNeues Guthaben: ${eur(rest)}` + (rest < 0 ? "\nACHTUNG: Dein Konto geht ins Minus." : "")))) return;
  const at = new Date().toISOString(), msg = `An Kasse ${eur(amount)} (${text}) – ` + (guest ? "Gast " : "") + session.name;
  booking = true;
  payDraft = { a: "", t: "" };
  let ok = false;
  try {
    if (!guest) ok = await moveMoney({ id, user: session.github, name: session.name, text, kind: "pay", amount: -amount, by: session.name, at, seenAt: at }, msg, "An die Kasse bezahlt");
    else {
      const res = await commitOp({ id, kind: "gast", date: dayStr(), user: session.github, name: session.name, items: [{ article: "pay-" + id, name: text, price: amount, qty: 1 }], at, msg });
      setGuest((res || []).find(g => g.id === session.github) || session.user);
      ok = true;
    }
  } catch (e) {
    alert(e.unsure ? "Die Verbindung ist abgebrochen. Ob gebucht wurde, prüft die App automatisch und holt es sonst nach.\nBitte NICHT nochmal eingeben." : e.biz ? e.message : "Nicht gebucht: " + e.message + "\nBitte nochmal versuchen.");
  }
  booking = false;
  if (!ok && !obAll().some(o => o.id === id)) payDraft = draft;   // sicher nicht gebucht: Eingabe behalten
  if (!session) return;
  render();
  if (ok && guest) showNotice("An die Kasse gemeldet", `${esc(text)}: <b>${eur(amount)}</b><br>Noch zu bezahlen: <b>${eur(gOpenSum(session.user))}</b>`);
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
  await act("Tagesabschluss", async () => {
    busyN++; showBusy("Wird geprüft …");
    try { await loadData(); } finally { busyN--; hideBusy(); }   // neueste Buchungen, auch aus früheren Diensten
    const list = openList();
    const gs = guests.filter(g => !isExt(g) && gOpenOrders(g).length), gt = gs.length ? `${gs.length} ${gs.length === 1 ? "Gast wird" : "Gäste werden"} zum Bezahlen aufgefordert (${eur(gs.reduce((a, g) => a + gOpenSum(g), 0))}).` : "";
    if (!list.length && !gs.length) throw bizErr("Es ist nichts offen.");
    const old = list.filter(x => x.date !== todayFile.date);
    if (!confirm(!list.length ? gt : `Tagesabschluss für ${list.length} offene ${list.length === 1 ? "Buchung" : "Buchungen"} über ${eur(list.reduce((a, x) => a + sum(x.e), 0))}?` + (old.length ? `\nDavon ${old.length} aus früheren Diensten.` : "") + (gt ? "\n" + gt : "") + "\nDanach kannst du allen per WhatsApp den offenen Betrag schicken.")) return;
    window._sent = {};
    for (const date of [...new Set(list.map(x => x.date))]) {
      setDay(date, await updateJson(`days/${date}.json`, day => {
        const o = ((day && day.entries) || []).filter(e => e.status === "open" && !e.guest);
        if (!o.length) return SKIP;
        o.forEach(e => { e.status = sum(e) > 0 ? "pushed" : "approved"; e.pushedBy = session.github; e.pushedByName = session.name; e.pushedAt = new Date().toISOString(); });
        return day;
      }, "Tagesabschluss gepusht von " + session.name));
    }
    try { await callGuestsToPay(); }
    catch (e) { alert("Die Gäste konnten nicht benachrichtigt werden: " + e.message); }
  });
}

// Abbuchung genau einmal: Marker in u.charged verhindert Doppelabbuchung bei Wiederholung.
async function chargeOnce(key, amount, msg) {
  allUsers = await updateJson("users.json", users => {
    const u = (users || []).find(x => x.github === session.github);
    if (!u) throw bizErr("Benutzer nicht gefunden.");
    u.charged = u.charged || [];
    if (u.charged.includes(key)) return SKIP;
    u.balance = r2((u.balance || 0) - amount);
    u.charged.push(key);
    if (u.charged.length > 60) u.charged = u.charged.slice(-60);
    return users;
  }, msg);
  session.user = userBy(session.github) || session.user;
}
// Status setzen: "approved" gilt immer (es wurde abgebucht), "declined" nur solange noch auf Zustimmung gewartet wird
function markEntry(date, user, key, status, name, reason) {
  return updateJsonRaw(`days/${date}.json`, day => {
    const en = ((day && day.entries) || []).find(x => x.user === user && dayKey(date, x) === key);
    if (!en || en.status === status || (status === "declined" && en.status !== "pushed")) return SKIP;
    en.status = status; en.total = sum(en); en.respondedAt = new Date().toISOString();
    delete en.reason; delete en.resolved;
    if (reason) en.reason = reason;
    return day;
  }, (status === "approved" ? "Zustimmung " : "Ablehnung ") + name, CFG.dataRepo);
}
function markInvoice(id, user, status, name, reason) {
  return updateJsonRaw("invoices.json", list => {
    const inv = (list || []).find(x => x.id === id && x.user === user);
    if (!inv || inv.status === status || (status === "declined" && inv.status !== "pending")) return SKIP;
    inv.status = status; inv.respondedAt = new Date().toISOString();
    delete inv.reason; delete inv.resolved;
    if (reason) inv.reason = reason;
    return list;
  }, (status === "approved" ? "Rechnung bestätigt" : "Rechnung abgelehnt") + " – " + name, CFG.dataRepo);
}
let busyN = 0;
function showBusy(text) {
  const old = document.querySelector("#busy");
  if (old) { if (text) old.querySelector(".bt").textContent = text; return; }
  const d = document.createElement("div");
  d.id = "busy"; d.className = "modal"; d.style.zIndex = 70;
  d.innerHTML = `<div class="sheet" style="text-align:center"><div class="card"><div class="spin"></div><div class="bt" style="font-size:16px;margin-top:14px">${text || "Bitte warten …"}</div></div></div>`;
  document.body.appendChild(d);
}
const hideBusyNow = () => { const d = document.querySelector("#busy"); if (d) d.remove(); };
function hideBusy() { if (busyN) return; const d = document.querySelector("#busy"); if (d) d.remove(); }
let responding = false;
// Zustimmen/Ablehnen für genau diese Buchung bzw. Rechnung (key). Erst abbuchen (mit Marker), dann als bezahlt markieren.
async function respond(key, ok) {
  if (responding) return;
  const isInv = key.startsWith("inv:"), id = Number(key.slice(4)), date = key.slice(4, 14), me = session.github;
  let reason = "";
  if (!ok) {
    reason = prompt("Was stimmt nicht? Der Kassierer bekommt diesen Hinweis (darf leer bleiben).", "");
    if (reason === null) return;
    reason = reason.trim().slice(0, 120);
  }
  responding = true;
  busyN++; showBusy(ok ? "Zahlung wird verbucht …" : "Wird gemeldet …");
  let done = null, fail = "";
  try {
    const [f, u] = await Promise.all([readJson(isInv ? "invoices.json" : `days/${date}.json`), readJson("users.json")]);   // frischer Stand
    const x = isInv ? ((f && f.data) || []).find(i => i.id === id && i.user === me) : ((f && f.data.entries) || []).find(e => e.user === me && dayKey(date, e) === key);
    if (!x) throw bizErr("Dieser Betrag ist nicht mehr vorhanden.");
    const mine = ((u && u.data) || []).find(v => v.github === me), charged = !!mine && (mine.charged || []).includes(key);
    if (!charged && x.status !== (isInv ? "pending" : "pushed")) throw bizErr({ approved: "Das ist schon bezahlt.", declined: "Das wurde schon abgelehnt.", withdrawn: "Die Rechnung wurde vom Kassierer zurückgezogen." }[x.status] || "Das ist nicht mehr offen.");
    const total = isInv ? x.amount : sum(x), pay = ok || charged;   // schon abgebucht → immer als bezahlt abschließen
    if (pay) await chargeOnce(key, total, "Belastung " + (isInv ? "Rechnung " : "") + eur(total) + " (" + session.name + ")");
    if (isInv) allInv = await markInvoice(id, me, pay ? "approved" : "declined", session.name, reason);
    else setDay(date, await markEntry(date, me, key, pay ? "approved" : "declined", session.name, reason));
    done = { pay, late: pay && !ok, total, by: isInv ? allUsers.find(v => v.name === x.createdBy) : userBy(x.pushedBy) };
  } catch (e) {
    fail = e.biz ? e.message : "Es ist ein Fehler aufgetreten: " + e.message + (ok ? "\nBitte nochmal auf Zustimmen tippen – es wird nicht doppelt abgebucht." : "\nBitte nochmal versuchen.");
  }
  responding = false;
  busyN--; hideBusy();
  if (fail) { alert(fail); try { await loadData(); } catch (e) {} if (session) render(); return; }
  render();
  if (done.pay) showNotice("Betrag beglichen", `${done.late ? "Der Betrag war schon abgebucht und kann nicht mehr abgelehnt werden.<br>" : ""}<b>${eur(done.total)}</b> wurden abgebucht.<br>Aktuelles Guthaben: <b class="${balClass(session.user.balance)}">${eur(session.user.balance)}</b>`);
  else showNotice("Abgelehnt", `Der Kassierer sieht die Ablehnung in der App und schickt dir den Betrag bei Bedarf korrigiert neu.` + (hasPhone(done.by) && done.by.github !== me ? `<br><br>${waBtn(done.by, `Hallo ${done.by.name}, ich habe ${eur(done.total)} abgelehnt${reason ? ": " + reason : ""}. Bitte in der Kasse-App prüfen: ${appUrl()}`)}` : ""));
}

function fillAmt(github, a) { const el = document.getElementById("amt-" + github); if (el) { const cur = parseFloat(String(el.value).replace(",", ".")) || 0; el.value = (Math.round((cur + a) * 100) / 100).toFixed(2).replace(".", ","); el.focus(); } }
async function bookTopUp(github, out) {
  const el = document.getElementById("amt-" + github);
  const amount = r2(parseFloat(String((el && el.value) || "").replace(",", ".")));
  if (!(amount > 0)) return alert("Bitte gültigen Betrag eingeben.");
  const u = userBy(github), name = u ? u.name : github, rest = r2(((u && u.balance) || 0) - amount);
  if (!confirm(out ? `${eur(amount)} vom Konto von ${name} abziehen?\n(bar ausgezahlt oder zu viel aufgeladen)\nNeues Guthaben: ${eur(rest)}` + (rest < 0 ? "\nACHTUNG: Das Konto geht ins Minus." : "") : eur(amount) + " wirklich auf das Konto von " + name + " aufladen?")) return;
  await topUp(github, out ? -amount : amount);
}
async function topUp(github, amount) {
  if (!amount || isNaN(amount)) return alert("Bitte gültigen Betrag eingeben.");
  const u = userBy(github), name = u ? u.name : github, out = amount < 0, now = new Date().toISOString();
  const rec = { id: newId(), user: github, name, text: out ? "Abzug" : "Aufladung", kind: out ? "payout" : "topup", amount, by: session.name, at: now, ...(out ? {} : { seenAt: now }) };
  await moveMoney(rec, out ? "Abzug " + eur(-amount) + " bei " + name : "Guthaben +" + eur(amount) + " für " + name, out ? "Abgezogen" : "Aufgeladen");
}
// Geldbewegung auf einem Konto; bei Verbindungsabbruch wird sie automatisch genau einmal nachgeholt
async function moveMoney(rec, msg, title) {
  try {
    const us = await commitOp({ id: rec.id, kind: "geld", rec, msg });
    if (us) { allUsers = us; session.user = userBy(session.github) || session.user; }
  } catch (e) {
    alert(e.unsure ? "Die Verbindung ist abgebrochen. Ob gebucht wurde, prüft die App automatisch und holt es sonst nach.\nBitte NICHT nochmal eingeben." : e.biz ? e.message : "Nicht gebucht: " + e.message + "\nBitte nochmal versuchen.");
    if (session) render();
    return false;
  }
  render();
  const u = userBy(rec.user);
  showNotice(title, `${esc(rec.name)}: <b class="${rec.amount < 0 ? "neg" : "pos"}">${rec.amount < 0 ? "−" : "+"}${eur(Math.abs(rec.amount))}</b>${u ? `<br>Neues Guthaben: <b class="${balClass(u.balance)}">${eur(u.balance)}</b>` : ""}`);
  return true;
}
const logCredits = recs => updateJsonRaw("credits.json", list => {
  list = Array.isArray(list) ? list : [];
  const add = recs.filter(r => !list.some(c => c.id === r.id));
  if (!add.length) return SKIP;
  list.push(...add);
  return list;
}, "Protokoll: " + recs.map(r => r.text + " " + r.name).join(", "), CFG.dataRepo);
const isPay = c => c.kind === "pay";   // Zahlung an die Kasse
const crText = c => isPay(c) ? "An Kasse: " + c.text : c.kind === "topup" ? "Aufladung" : c.kind === "payout" ? "Abzug" : "Gutschrift: " + c.text;
const crAmt = c => (c.amount < 0 ? "−" : "+") + eur(Math.abs(c.amount));
// Aufladeverlauf des eigenen Kontos (Tipp auf das Guthaben)
async function showTopupHistory() {
  let list = [];
  try { list = (await loadCredits()).filter(c => c.user === session.github && !isPay(c)).reverse(); } catch (e) { return alert("Verlauf konnte nicht geladen werden: " + e.message); }
  const fmt = iso => { const d = new Date(iso); return d.toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit", year: "2-digit" }) + " " + d.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" }); };
  const body = list.length ? `<div style="max-height:50vh;overflow:auto;text-align:left">${list.slice(0, 40).map(c => `<div class="row"><span class="l">${esc(crText(c))}<small>${fmt(c.at)}${c.by ? " · " + esc(c.by) : ""}</small></span><b class="${c.amount < 0 ? "neg" : "pos"}">${crAmt(c)}</b></div>`).join("")}</div>` : "Noch keine Aufladungen oder Gutschriften.";
  showNotice("Aufladeverlauf", body);
}

// ----- RECHNUNGEN (Kassierer stellt in Rechnung, Benutzer bestätigt) -----
async function loadInvoices() {
  const f = await readJson("invoices.json");
  return f && Array.isArray(f.data) ? f.data : [];
}

async function createInvoice() {
  const user = $("#inv-user").value;
  const amount = r2(parseFloat(String($("#inv-amt").value).replace(",", ".")));
  const text = $("#inv-txt").value.trim();
  if (!user) return alert("Bitte Benutzer wählen.");
  if (!(amount > 0)) return alert("Bitte gültigen Betrag eingeben.");
  if (!text) return alert("Bitte einen Text eingeben.");
  if (user.startsWith("gast-")) return void await bookExtPos(user, amount, "Rechnung: " + text);
  const target = userBy(user), corr = window._corr && window._corr.user === user ? window._corr : null;
  const inv = { id: newId(), user, name: target ? target.name : user, text, amount, status: "pending", createdBy: session.name, createdAt: new Date().toISOString(), ...(corr ? { ref: corr.ref } : {}) };
  try {
    allInv = await commitOp({ id: inv.id, kind: "inv", inv, msg: (corr ? "Korrigierte Rechnung " : "Rechnung ") + eur(amount) + " für " + inv.name }) || allInv;
  } catch (e) {
    alert(e.unsure ? "Die Verbindung ist abgebrochen. Ob die Rechnung gespeichert wurde, prüft die App automatisch und holt es sonst nach.\nBitte NICHT nochmal eingeben." : e.biz ? e.message : "Rechnung nicht gespeichert: " + e.message + "\nBitte nochmal versuchen.");
    if (e.unsure || e.biz) { window._corr = null; try { await loadData(); } catch (x) {} render(); }
    return;
  }
  window._lastInv = inv;
  if (corr) { try { await markResolved(corr, "corrected"); } catch (e) { /* holt heal() nach */ } window._corr = null; }
  render();
  window.scrollTo(0, 0);
}
// ----- ABGELEHNT: Kassierer stellt eine korrigierte Rechnung oder hakt den Betrag ab -----
async function markResolved(d, how) {
  const set = x => { if (!x || x.status !== "declined" || x.resolved) return false; x.resolved = { how, by: session.name, at: new Date().toISOString() }; return true; };
  const msg = (how === "corrected" ? "Ablehnung korrigiert: " : "Ablehnung erledigt (nicht berechnet): ") + d.name + " " + eur(d.amount);
  if (d.inv) allInv = await updateJsonRaw("invoices.json", l => set((l || []).find(i => i.id === d.inv)) ? l : SKIP, msg, CFG.dataRepo);
  else setDay(d.date, await updateJsonRaw(`days/${d.date}.json`, day => set(((day && day.entries) || []).find(e => e.user === d.user && dayKey(d.date, e) === d.key)) ? day : SKIP, msg, CFG.dataRepo));
}
function correctDeclined(ref) {
  const d = declinedList().find(x => x.ref === ref);
  if (!d) return;
  window._corr = d;
  const det = document.querySelector("#inv-det");
  if (!det) return;
  det.open = true;
  $("#inv-user").value = d.user; $("#inv-user-b").textContent = d.name;
  $("#inv-amt").value = d.amount.toFixed(2).replace(".", ",");
  $("#inv-txt").value = d.inv ? "Korrektur: " + ((allInv.find(i => i.id === d.inv) || {}).text || "").replace(/^Korrektur: /, "") : "Korrektur 24er " + dLabel(d.date);
  $("#inv-corr").innerHTML = `Korrektur für <b>${esc(d.name)}</b>, ${esc(d.title)}, bisher ${eur(d.amount)}${d.reason ? `<br>Grund: „${esc(d.reason)}“` : ""}<br>Betrag anpassen und In Rechnung stellen.`;
  det.scrollIntoView({ block: "start" });
}
// Abgelehnte Buchung: Kassierer ändert die Artikel, der Benutzer bekommt sie neu zur Zustimmung
let fix = null;   // { d, was, items }
function fixCatalog() {
  const roll = r => ({ article: r.id, name: r.name, price: rollPrice(r), countOnly: true }), art = a => ({ article: a.id, name: a.name, price: a.price }), on = l => (l || []).filter(x => !x.hidden);
  return [...on(config.rolls).map(roll), ...(sundayOn() ? sundayItems().map(b => ({ article: "b-" + b.id, name: b.name, price: b.price, countOnly: true })) : []), ...on(config.meals).map(art), ...on(config.snacks).map(art), ...on(config.drinks).map(art), ...extraList().map(v => ({ article: "extra-" + Math.round(v * 100), name: eur(v), price: v }))];
}
function openFix(ref) {
  const d = declinedList().find(x => x.ref === ref), x = d && listBy(e => e.user === d.user && e.status === "declined").find(v => v.key === d.key);
  if (!x) return;
  fix = { d, was: sum(x.e), items: x.e.items.map(i => ({ ...i })) };
  showNotice("Artikel anpassen", "");
  drawFix();
}
function fixQty(k, n) { const i = fix.items[k]; i.qty = Math.max(0, i.qty + n); drawFix(); }
function fixAdd(k) { fix.items.push({ ...fixCatalog()[k], qty: 1 }); drawFix(); }
function drawFix() {
  const box = document.querySelector("#notice .card");
  if (!box || !fix) return;
  const { d, was, items } = fix, tot = sum({ items }), cat = fixCatalog(), sc = document.querySelector("#notice .sheet").scrollTop;
  box.innerHTML = `<h2 style="margin-top:0">Artikel anpassen</h2>
    <div class="mut"><b style="color:#fff">${esc(d.name)}</b> · ${esc(d.title)}${d.reason ? `<br>„${esc(d.reason)}“` : ""}</div>
    ${items.map((i, k) => `<div class="fixr ${i.qty ? "" : "off"}"><span>${esc(i.name || i.article)}<small>${eur(i.price)}</small></span><button aria-label="weniger" onclick="fixQty(${k},-1)" ${i.qty ? "" : "disabled"}>−</button><b>${i.qty}</b><button aria-label="mehr" onclick="fixQty(${k},1)">+</button></div>`).join("")}
    <div class="mut" style="margin:14px 0 6px">Artikel hinzufügen</div>
    <div class="fixa">${cat.map((c, k) => items.some(i => i.article === c.article && i.price === c.price) ? "" : `<button onclick="fixAdd(${k})">+ ${esc(c.name)}</button>`).join("")}</div>
    <div class="row sum"><span class="l" style="text-align:left"><b>Neue Summe</b><small>vorher ${eur(was)}</small></span><b>${eur(tot)}</b></div>
    <button class="primary" ${tot > 0 ? "" : "disabled"} onclick="sendFix()">Neu senden · ${eur(tot)}</button>
    ${tot > 0 ? "" : `<div class="mut" style="margin-top:6px">Ohne Artikel bitte „Nicht berechnen, erledigt“ benutzen.</div>`}
    <button onclick="closeNotice()">Abbrechen</button>`;
  document.querySelector("#notice .sheet").scrollTop = sc;
}
const closeNotice = () => { fix = null; const n = document.querySelector("#notice"); if (n) n.remove(); };
async function sendFix() {
  if (!fix) return;
  const { d, was } = fix, items = fix.items.filter(i => i.qty > 0), at = new Date().toISOString();
  if (!items.length) return;
  closeNotice();
  let ok = false;
  await act("Anpassen", async () => {
    const u = await readJson("users.json", CFG.dataRepo), me = ((u && u.data) || []).find(v => v.github === d.user);
    if (me && (me.charged || []).includes(d.key)) throw bizErr("Der Betrag wurde inzwischen schon abgebucht.");
    setDay(d.date, await updateJson(`days/${d.date}.json`, (day, unsure) => {
      const all = (day && day.entries) || [], e = all.find(x => x.user === d.user && dayKey(d.date, x) === d.key);
      if (!e || e.status !== "declined" || e.resolved) {
        if (unsure && all.some(x => x.user === d.user && x.pushedAt === at)) return SKIP;   // eigener Versuch wurde schon gespeichert
        throw bizErr("Diese Ablehnung wurde inzwischen schon bearbeitet.");
      }
      e.items = items; e.status = "pushed"; e.pushedAt = at; e.pushedBy = session.github; e.pushedByName = session.name;
      e.fixed = { by: session.name, at, was };
      delete e.log; delete e.reason; delete e.respondedAt; delete e.total;   // gilt jetzt als eine Buchung mit den neuen Artikeln
      return day;
    }, `Artikel angepasst für ${d.name}: ${eur(was)} → ${eur(sum({ items }))}`, CFG.dataRepo));
    ok = true;
  });
  if (ok) showNotice("Neu gesendet", `${esc(d.name)} bekommt <b>${eur(sum({ items }))}</b> zur Zustimmung.`);
}
async function dropDeclined(ref) {
  const d = declinedList().find(x => x.ref === ref);
  if (!d || !confirm(`${d.name}, ${d.title}: ${eur(d.amount)} nicht berechnen und als erledigt abhaken?`)) return;
  await act("Abhaken", async () => { busyN++; showBusy(); try { await markResolved(d, "dropped"); } finally { busyN--; hideBusy(); } });
}
async function withdrawInvoice(id) {
  const inv = allInv.find(i => i.id === id);
  if (!inv || !confirm(`Rechnung „${inv.text}“ über ${eur(inv.amount)} für ${inv.name} zurückziehen?`)) return;
  await act("Zurückziehen", async () => {
    allInv = await updateJson("invoices.json", list => {
      const x = (list || []).find(i => i.id === id);
      if (!x || x.status === "withdrawn") return SKIP;
      if (x.status !== "pending") throw bizErr("Die Rechnung wurde inzwischen " + (x.status === "approved" ? "bezahlt." : "abgelehnt."));
      x.status = "withdrawn"; x.respondedAt = new Date().toISOString();
      return list;
    }, "Rechnung zurückgezogen: " + inv.name + " " + eur(inv.amount));
  });
}
const declinedHtml = () => {
  const l = declinedList();
  return l.length ? `<div class="card pending"><h3>Abgelehnt – bitte prüfen</h3>${l.map(d => `<div class="dec"><div class="row" style="border:0;padding-bottom:2px"><span class="l"><b>${esc(d.name)}</b><small>${esc(d.title)} · ${d.text}</small>${d.reason ? `<small style="color:#fff">„${esc(d.reason)}“</small>` : ""}</span><b>${eur(d.amount)}</b></div><button class="primary" data-ref="${esc(d.ref)}" onclick="${d.inv ? "correctDeclined" : "openFix"}(this.dataset.ref)">${d.inv ? "Korrigierte Rechnung stellen" : "Artikel anpassen"}</button><button data-ref="${esc(d.ref)}" onclick="dropDeclined(this.dataset.ref)">Nicht berechnen, erledigt</button></div>`).join("")}</div>` : "";
};


// ----- WHATSAPP-ERINNERUNG (öffnet WhatsApp mit fertigem Text, Senden tippt der Kassierer) -----
const appUrl = () => location.origin + location.pathname;
// Handy: whatsapp:// öffnet die App direkt (wa.me landet je nach Browser erst auf der WhatsApp-Webseite). Computer: wa.me
const isPhone = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const waUrl = (p, text) => isPhone ? "whatsapp://send?" + (p ? "phone=" + p + "&" : "") + "text=" + encodeURIComponent(text) : "https://wa.me/" + p + "?text=" + encodeURIComponent(text);
const waTarget = isPhone ? "" : 'target="_blank" rel="noopener"';
const waOpen = url => { if (isPhone) location.href = url; else window.open(url, "_blank"); };
function waLink(user, text) {
  let p = ((user && user.phone) || "").replace(/[^0-9+]/g, "").replace(/^\+/, "");
  if (p.startsWith("00")) p = p.slice(2);
  else if (p.startsWith("0")) p = "49" + p.slice(1);
  return waUrl(p, text);
}
const hasPhone = user => !!(user && user.phone && user.phone.replace(/\D/g, "").length >= 6);
const waBtn = (user, text) => hasPhone(user)
  ? `<a class="wa" href="${waLink(user, text)}" ${waTarget}>WhatsApp</a>`
  : `<small style="color:var(--warn,#e0a030)">keine Handynummer</small>`;
const itemsPlain = e => (e.items || []).map(i => `${i.qty}× ${i.name || i.article}`).join(", ");
const dayMsg = (e, date) => `Hallo ${e.name || e.user}, vom 24er am ${dLabel(date)} sind bei dir ${eur(sum(e))} offen (${itemsPlain(e)}). Bitte in der Kasse-App bestätigen: ${appUrl()}`;
window._sent = window._sent || {};
// Nächste Nachricht des Tagesabschlusses öffnen (ein Tipp = eine Person, Browser erlauben nur ein Fenster pro Tipp)
function groupMsg() {
  const l = pushedList(), today = todayFile.date;
  const lines = l.map(x => `${x.e.name || x.e.user}: ${eur(sum(x.e))}` + (x.date !== today ? ` (vom ${dLabel(x.date)})` : ""));
  return `Essensliste FRW 10/1 – offene Beträge, 24er vom ${dLabel(today)}:\n${lines.join("\n")}\nSumme: ${eur(l.reduce((a, x) => a + sum(x.e), 0))}\nBitte in der App bestätigen: ${appUrl()}`;
}
function sendGroup() { waOpen(waUrl("", groupMsg())); }
async function copyGroup() {
  try { await navigator.clipboard.writeText(groupMsg()); alert("Text kopiert."); }
  catch (e) { prompt("Text zum Kopieren:", groupMsg()); }
}
function sendNext() {
  const x = pushedList().find(v => !window._sent[v.user + v.key] && hasPhone(userBy(v.e.user)));
  if (!x) return;
  window._sent[x.user + x.key] = true;
  waOpen(waLink(userBy(x.e.user), dayMsg(x.e, x.date)));
  updateKasse();
}

// ===== ADMIN =====
const slug = n => n.toLowerCase().replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "user";

async function addUser() {
  const name = $("#nu-name").value.trim();
  const role = $("#nu-role").value;
  if (!name) return alert("Name erforderlich.");
  const existing = window._adminUsers || [];
  if (existing.find(u => u.name.trim().toLowerCase() === name.toLowerCase())) return alert("Name existiert bereits.");
  const id = slug(name) + "-" + Date.now().toString(36).slice(-5);   // immer neu, damit keine alten Buchungen eines gelöschten Namensvetters auftauchen
  await updateJson("users.json", (users, unsure) => {
    users = users || [];
    if (unsure && users.find(u => u.github === id)) return SKIP;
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
  if (!/^[+0-9][0-9 ()\/.-]{5,}$/.test(phone)) return alert("Bitte eine gültige Handynummer eingeben, z.B. 0171 1234567.");
  await setMyPhone(phone);
}
async function removeMyPhone() {
  if (confirm("Handynummer entfernen?")) await setMyPhone("");
}
async function setMyPhone(phone) {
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
  await act("Löschen", async () => {
    await loadData();
    const id = target.github, u = userBy(id), bal = r2((u && u.balance) || 0);
    const open = r2(listBy(e => e.user === id && unresolved(e)).reduce((a, x) => a + sum(x.e), 0) + allInv.filter(v => v.user === id && (v.status === "pending" || (v.status === "declined" && !v.resolved))).reduce((a, v) => a + v.amount, 0));
    if (open > 0) throw bizErr(target.name + " hat noch " + eur(open) + " offen. Bitte erst kassieren, dann löschen.");
    if (!confirm("Benutzer „" + target.name + "“ wirklich löschen?" + (bal ? "\n\nACHTUNG: Auf dem Konto sind noch " + eur(bal) + ". " + (bal > 0 ? "Bitte vorher auszahlen (Tab Kasse → Guthaben → Abziehen), sonst ist das Geld weg." : "Diese Schulden verfallen.") : "") + "\nBisherige Buchungen bleiben in der Historie erhalten.")) return;
    await updateJson("users.json", users => users.filter(x => x.github !== id), "Benutzer gelöscht: " + target.name + " (Guthaben " + eur(bal) + ")");
    allUsers = allUsers.filter(x => x.github !== id);
  });
}


// ===== HISTORIE & STATISTIK =====
async function listDayFiles() {
  const res = await gh(`/repos/${CFG.owner}/${CFG.dataRepo}/contents/days`);
  if (!res) return [];
  return res.filter(f => f.name.endsWith(".json")).map(f => ({ name: f.name, sha: f.sha })).sort((a, b) => b.name.localeCompare(a.name));
}

async function loadDayFile(f) {   // über die Prüfsumme immer aktuell, unveränderte Tage kommen aus dem Speicher
  const hit = dayCache[f.name];
  if (hit && hit.sha === f.sha) return { date: hit.day.date, entries: JSON.parse(JSON.stringify(hit.day.entries)) };
  const r = await readJson(`days/${f.name}`);
  if (!r) return null;
  const day = { date: f.name.replace(".json", ""), entries: r.data.entries || [] };
  dayCache[f.name] = { sha: r.sha, day: JSON.parse(JSON.stringify(day)) };
  return day;
}

async function loadAllDays(limit = 90) {
  const files = await listDayFiles();
  const slice = files.slice(0, limit);
  const days = [];
  for (let i = 0; i < slice.length; i += 8) days.push(...await Promise.all(slice.slice(i, i + 8).map(loadDayFile)));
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
// Hinweis auf eigene Beträge aus früheren Diensten
const oldNotice = () => {
  const l = openDays.flatMap(d => d.entries.filter(e => e.user === session.github && !e.guest && sum(e) > 0 && (e.status === "open" || e.status === "pushed")).map(e => ({ e, date: d.date })));
  if (!l.length) return "";
  const wait = l.some(x => x.e.status === "pushed");
  return `<div class="card warnbox"><b>Noch offen: ${eur(l.reduce((a, x) => a + sum(x.e), 0))}</b><div class="mut" style="margin-top:2px">vom ${[...new Set(l.map(x => dLabel(x.date)))].join(", ")} · ${wait ? `<u onclick="setTab('konto')" style="cursor:pointer">im Konto bestätigen</u>` : "wird beim nächsten Tagesabschluss abgerechnet"}</div></div>`;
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
// Symbole der Abschnitte (Kasse, Konto, Statistik, Admin)
const SECT = {
  paid: "M21.1,12.5L22.5,13.91L15.97,20.5L12.5,17L13.9,15.59L15.97,17.67L21.1,12.5M10,17L13,20H3V18C3,15.79 6.58,14 11,14L12.89,14.11L10,17M11,4A4,4 0 0,1 15,8A4,4 0 0,1 11,12A4,4 0 0,1 7,8A4,4 0 0,1 11,4Z",
  wallet: "M21,18V19A2,2 0 0,1 19,21H5C3.89,21 3,20.1 3,19V5A2,2 0 0,1 5,3H19A2,2 0 0,1 21,5V6H12C10.89,6 10,6.9 10,8V16A2,2 0 0,0 12,18M12,16H22V8H12M16,13.5A1.5,1.5 0 0,1 14.5,12A1.5,1.5 0 0,1 16,10.5A1.5,1.5 0 0,1 17.5,12A1.5,1.5 0 0,1 16,13.5Z",
  school: "M12,3L1,9L12,15L21,10.09V17H23V9M5,13.18V17.18L12,21L19,17.18V13.18L12,17L5,13.18Z",
  guests: "M16 17V19H2V17S2 13 9 13 16 17 16 17M12.5 7.5A3.5 3.5 0 1 0 9 11A3.5 3.5 0 0 0 12.5 7.5M15.94 13A5.32 5.32 0 0 1 18 17V19H22V17S22 13.37 15.94 13M15 4A3.39 3.39 0 0 0 13.07 4.59A5 5 0 0 1 13.07 10.41A3.39 3.39 0 0 0 15 11A3.5 3.5 0 0 0 15 4Z",
  group: "M12,5.5A3.5,3.5 0 0,1 15.5,9A3.5,3.5 0 0,1 12,12.5A3.5,3.5 0 0,1 8.5,9A3.5,3.5 0 0,1 12,5.5M5,8C5.56,8 6.08,8.15 6.53,8.42C6.38,9.85 6.8,11.27 7.66,12.38C7.16,13.34 6.16,14 5,14A3,3 0 0,1 2,11A3,3 0 0,1 5,8M19,8A3,3 0 0,1 22,11A3,3 0 0,1 19,14C17.84,14 16.84,13.34 16.34,12.38C17.2,11.27 17.62,9.85 17.47,8.42C17.92,8.15 18.44,8 19,8M5.5,18.25C5.5,16.18 8.41,14.5 12,14.5C15.59,14.5 18.5,16.18 18.5,18.25V20H5.5V18.25M0,20V18.5C0,17.11 1.89,15.94 4.45,15.6C3.86,16.28 3.5,17.22 3.5,18.25V20H0M24,20H20.5V18.25C20.5,17.22 20.14,16.28 19.55,15.6C22.11,15.94 24,17.11 24,18.5V20Z",
  register: "M2,17H22V21H2V17M6.25,7H9V6H6V3H14V6H11V7H17.8C18.8,7 19.8,8 20,9L20.5,16H3.5L4.05,9C4.05,8 5.05,7 6.25,7M13,9V11H18V9H13M6,9V10H8V9H6M9,9V10H11V9H9M6,11V12H8V11H6M9,11V12H11V11H9M6,13V14H8V13H6M9,13V14H11V13H9M7,4V5H13V4H7Z",
  bill: "M3,22L4.5,20.5L6,22L7.5,20.5L9,22L10.5,20.5L12,22L13.5,20.5L15,22L16.5,20.5L18,22L19.5,20.5L21,22V2L19.5,3.5L18,2L16.5,3.5L15,2L13.5,3.5L12,2L10.5,3.5L9,2L7.5,3.5L6,2L4.5,3.5L3,2M18,9H6V7H18M18,13H6V11H18M18,17H6V15H18V17Z",
  credit: "M15 15V17H18V20H20V17H23V15H20V12H18V15M14.97 11.61C14.85 10.28 13.59 8.97 12 9C10.3 9.03 9 10.3 9 12C9 13.7 10.3 14.94 12 15C12.38 15 12.77 14.92 13.14 14.77C13.41 13.67 13.86 12.63 14.97 11.61M13 16H7C7 14.9 6.11 14 5 14V10C6.11 10 7 9.11 7 8H17C17 9.11 17.9 10 19 10V10.06C19.67 10.06 20.34 10.18 21 10.4V6H3V18H13.32C13.1 17.33 13 16.66 13 16Z",
  tag: "M5.5,7A1.5,1.5 0 0,1 4,5.5A1.5,1.5 0 0,1 5.5,4A1.5,1.5 0 0,1 7,5.5A1.5,1.5 0 0,1 5.5,7M21.41,11.58L12.41,2.58C12.05,2.22 11.55,2 11,2H4C2.89,2 2,2.89 2,4V11C2,11.55 2.22,12.05 2.59,12.41L11.58,21.41C11.95,21.77 12.45,22 13,22C13.55,22 14.05,21.77 14.41,21.41L21.41,14.41C21.78,14.05 22,13.55 22,13C22,12.44 21.77,11.94 21.41,11.58Z",
  wa: "M12.04 2C6.58 2 2.13 6.45 2.13 11.91C2.13 13.66 2.59 15.36 3.45 16.86L2.05 22L7.3 20.62C8.75 21.41 10.38 21.83 12.04 21.83C17.5 21.83 21.95 17.38 21.95 11.92C21.95 9.27 20.92 6.78 19.05 4.91C17.18 3.03 14.69 2 12.04 2M12.05 3.67C14.25 3.67 16.31 4.53 17.87 6.09C19.42 7.65 20.28 9.72 20.28 11.92C20.28 16.46 16.58 20.15 12.04 20.15C10.56 20.15 9.11 19.76 7.85 19L7.55 18.83L4.43 19.65L5.26 16.61L5.06 16.29C4.24 15 3.8 13.47 3.8 11.91C3.81 7.37 7.5 3.67 12.05 3.67M8.53 7.33C8.37 7.33 8.1 7.39 7.87 7.64C7.65 7.89 7 8.5 7 9.71C7 10.93 7.89 12.1 8 12.27C8.14 12.44 9.76 14.94 12.25 16C12.84 16.27 13.3 16.42 13.66 16.53C14.25 16.72 14.79 16.69 15.22 16.63C15.7 16.56 16.68 16.03 16.89 15.45C17.1 14.87 17.1 14.38 17.04 14.27C16.97 14.17 16.81 14.11 16.56 14C16.31 13.86 15.09 13.26 14.87 13.18C14.64 13.1 14.5 13.06 14.31 13.3C14.15 13.55 13.67 14.11 13.53 14.27C13.38 14.44 13.24 14.46 13 14.34C12.74 14.21 11.94 13.95 11 13.11C10.26 12.45 9.77 11.64 9.62 11.39C9.5 11.15 9.61 11 9.73 10.89C9.84 10.78 10 10.6 10.1 10.45C10.23 10.31 10.27 10.2 10.35 10.04C10.43 9.87 10.39 9.73 10.33 9.61C10.27 9.5 9.77 8.26 9.56 7.77C9.36 7.29 9.16 7.35 9 7.34C8.86 7.34 8.7 7.33 8.53 7.33Z",
  key: "M22,18V22H18V19H15V16H12L9.74,13.74C9.19,13.91 8.61,14 8,14A6,6 0 0,1 2,8A6,6 0 0,1 8,2A6,6 0 0,1 14,8C14,8.61 13.91,9.19 13.74,9.74L22,18M7,5A2,2 0 0,0 5,7A2,2 0 0,0 7,9A2,2 0 0,0 9,7A2,2 0 0,0 7,5Z",
  qr: "M3,11H5V13H3V11M11,5H13V9H11V5M9,11H13V15H11V13H9V11M15,11H17V13H19V11H21V13H19V15H21V19H19V21H17V19H13V21H11V17H15V15H17V13H15V11M19,19V15H17V19H19M15,3H21V9H15V3M17,5V7H19V5H17M3,3H9V9H3V3M5,5V7H7V5H5M3,15H9V21H3V15M5,17V19H7V17H5Z",
  db: "M12,3C7.58,3 4,4.79 4,7C4,9.21 7.58,11 12,11C16.42,11 20,9.21 20,7C20,4.79 16.42,3 12,3M4,9V12C4,14.21 7.58,16 12,16C16.42,16 20,14.21 20,12V9C20,11.21 16.42,13 12,13C7.58,13 4,11.21 4,9M4,14V17C4,19.21 7.58,21 12,21C16.42,21 20,19.21 20,17V14C20,16.21 16.42,18 12,18C7.58,18 4,16.21 4,14Z",
  reset: "M13,3A9,9 0 0,0 4,12H1L4.89,15.89L4.96,16.03L9,12H6A7,7 0 0,1 13,5A7,7 0 0,1 20,12A7,7 0 0,1 13,19C11.07,19 9.32,18.21 8.06,16.94L6.64,18.36C8.27,20 10.5,21 13,21A9,9 0 0,0 22,12A9,9 0 0,0 13,3Z",
  lock: "M12,17A2,2 0 0,0 14,15C14,13.89 13.1,13 12,13A2,2 0 0,0 10,15A2,2 0 0,0 12,17M18,8A2,2 0 0,1 20,10V20A2,2 0 0,1 18,22H6A2,2 0 0,1 4,20V10C4,8.89 4.9,8 6,8H7V6A5,5 0 0,1 12,1A5,5 0 0,1 17,6V8H18M12,3A3,3 0 0,0 9,6V8H15V6A3,3 0 0,0 12,3Z",
  phone: "M6.62,10.79C8.06,13.62 10.38,15.94 13.21,17.38L15.41,15.18C15.69,14.9 16.08,14.82 16.43,14.93C17.55,15.3 18.75,15.5 20,15.5A1,1 0 0,1 21,16.5V20A1,1 0 0,1 20,21A17,17 0 0,1 3,4A1,1 0 0,1 4,3H7.5A1,1 0 0,1 8.5,4C8.5,5.25 8.7,6.45 9.07,7.57C9.18,7.92 9.1,8.31 8.82,8.59L6.62,10.79Z",
  bread: "M5 22C3.68 22 3.15 19.64 3.04 18.7A5.56 5.56 0 0 1 3.36 16A2.5 2.5 0 0 1 5.23 14.38C6.4 14.18 7.23 14.88 8.29 15.12A1.21 1.21 0 0 0 9.85 13.75C9.41 12.03 6.28 12 5 12C5 10.14 7.04 9.9 8.5 10.04A10.8 10.8 0 0 1 11.04 10.6C11.54 10.77 12.12 11.2 12.67 11.16C13.5 11.09 13.67 10.23 13.31 9.6C12.44 8.12 9.97 8 8.5 8C8.5 6 10.23 5.62 11.89 5.92A11.58 11.58 0 0 1 14.38 6.71C14.89 6.93 15.5 7.35 16.06 7.16C17.5 6.72 16 5.18 15.36 4.81A6.6 6.6 0 0 0 13.94 4.23C13.4 4.07 12.74 4.13 13.23 3.5A5.13 5.13 0 0 1 15.96 2.26C17.85 1.82 20.46 1.74 20.92 4.12A5.3 5.3 0 0 1 20.07 7.7A38.96 38.96 0 0 1 13.22 16.33A36.6 36.6 0 0 1 8.62 20.32C7.62 21.04 6.3 22 5 22Z",
  food: "M11,9H9V2H7V9H5V2H3V9C3,11.12 4.66,12.84 6.75,12.97V22H9.25V12.97C11.34,12.84 13,11.12 13,9V2H11V9M16,6V14H18.5V22H21V2C18.24,2 16,4.24 16,6Z"
};
const si = n => `<span class="si"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${SECT[n] || ICON[n]}"/></svg></span>`;
const ico = n => `<svg class="i" viewBox="0 0 24 24"><path d="${ICON[n]}"/></svg>`;
const itemsText = e => (e.items || []).map(i => `${i.qty}× ${esc(i.name || i.article)}`).join(", ");
const chip = s => `<span class="chip ${s}">${statusLabel(s)}</span>`;
const itemRows = e => (e.items || []).map(i => `<div class="row"><span class="l">${i.qty}× ${esc(i.name || i.article)}</span><b>${eur(i.price * i.qty)}</b></div>`).join("");
const loading = t => `<div class="card mut">${t}</div>`;

// Umschalter über „Anmelden“: zwischen Mitarbeiter- und Gast-Anmeldung wechseln
const loginSeg = g => `<div class="seg"><button class="${g ? "" : "on"}" onclick="guestMode=false;renderLogin()">FRW 10/1</button><button class="${g ? "on" : ""}" onclick="guestMode=true;renderLogin()">Gast</button></div>`;
function renderLogin() {
  if (guestMode ?? (guestToken() && !storedToken())) return renderGuest();
  document.querySelector("#app").innerHTML = `
    <div class="login">
      <img class="logo" src="wappen.png" alt="Feuerwache 10">
      <h1>Essensliste FRW 10/1</h1>
      <div class="mut"><i>Hier wird noch kameradschaftlich abgezockt.</i></div>
      <input id="login-name" placeholder="Name" aria-label="Name" autocomplete="username" value="${esc(lastName())}">
      <input id="login-pin" placeholder="PIN" aria-label="PIN" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="current-password">
      ${storedToken() ? "" : `<input id="login-token" type="password" placeholder="Token" aria-label="Token" autocomplete="off">
      <button onclick="scanQr()">${ico("camera")} Token per QR-Code scannen</button>`}
      ${loginSeg(false)}
      <button class="primary" onclick="login()">Anmelden</button>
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
      <div class="mut" id="g-info" style="margin-top:6px">Gastzugang · bezahlt wird bar beim Kassierer</div>
      ${gt ? `<select id="g-kind" aria-label="Art des Zugangs" onchange="guestKind()"><option value="" disabled selected>Hier auswählen</option><option value="tag">Tagesgast</option>${Object.entries(KIND).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join("")}</select>
      <input id="g-name" placeholder="Name" aria-label="Name" autocomplete="off" onkeydown="if(event.key==='Enter')guestLogin()">
      <div id="g-ext" hidden><input id="g-pin" placeholder="PIN (4 Ziffern)" aria-label="PIN" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="off" onkeydown="if(event.key==='Enter')guestLogin()">
      <div class="mut" style="margin-top:8px">Beim ersten Mal denkst du dir die PIN selbst aus. Danach meldest du dich immer mit Name und PIN an.</div></div>
      ${loginSeg(true)}
      <button class="primary" onclick="guestLogin()">Anmelden</button>`
      : `<div class="card warnbox" style="margin-top:18px">Kein Gast-Zugang auf diesem Gerät. Bitte den Gast-QR-Code beim Kassierer mit der Handykamera scannen.</div>${loginSeg(true)}`}
      <div class="ver">Version ${VERSION}</div>
    </div>`;
}
function guestKind() {
  const k = KIND[$("#g-kind").value] ? $("#g-kind").value : "";   // Tagesgast: ohne PIN
  $("#g-ext").hidden = !k;
  $("#g-info").textContent = k ? KIND[k].label + " · Beträge sammeln sich an, bezahlt wird beim Kassierer" : "Gastzugang · bezahlt wird bar beim Kassierer";
}
// NFS-Schüler / Dauergast: mit Name + PIN anmelden oder beim ersten Mal ein Konto anlegen
async function extLogin(kind, name, gt) {
  const pin = $("#g-pin").value.trim(), full = KIND[kind].pre + name, same = g => g.kind === kind && g.name.toLowerCase() === name.toLowerCase();
  if (!PIN_RE.test(pin)) return alert("Die PIN muss aus genau 4 Ziffern bestehen.");
  session = { token: gt, repo: CFG.guestRepo, role: "guest" };
  const f = await readJson("guests.json");
  let me = ((f && f.data) || []).find(same);
  if (me && me.pin) {
    if (await hashPin(pin, me.pin.salt, me.id) !== me.pin.hash) throw new Error("Name oder PIN falsch. Gehört der Name schon jemand anderem, hänge bitte einen Buchstaben an.");
  } else {
    if (pin === DEFAULT_PIN) throw new Error("Bitte eine andere PIN als 0000 wählen.");
    hideBusyNow();
    if (!confirm(me ? `Deine PIN wurde zurückgesetzt. Diese PIN jetzt für „${full}“ festlegen?` : `„${full}“ gibt es noch nicht.\nNeues Konto mit dieser PIN anlegen?`)) { session = null; return false; }
    showBusy("Anmeldung …");
    const id = me ? me.id : "g" + Date.now().toString(36) + hex(crypto.getRandomValues(new Uint8Array(3))), pinObj = await makePin(pin, id);
    const list = await updateJsonRaw("guests.json", l => {
      l = Array.isArray(l) ? l : [];
      const x = l.find(same);
      if (x && x.pin) { if (x.pin.hash === pinObj.hash) return SKIP; throw bizErr("Der Name wurde gerade schon vergeben."); }
      if (x) x.pin = pinObj;
      else l.push({ id, kind, name, pin: pinObj, createdAt: new Date().toISOString(), until: "2099-12-31T00:00:00.000Z", orders: [] });
      return l;
    }, (me ? "PIN neu gesetzt: " : "Neues Konto: ") + full);
    me = list.find(same);
  }
  session = { token: gt, repo: CFG.guestRepo, role: "guest", github: me.id, name: me.name, user: me };
  try { localStorage.setItem("kasse_guest", me.id); } catch (e) {}
  activeTab = "eintragen";
  await loadData();
  render();
}
async function guestLogin() {
  const gt = guestToken(), kind = $("#g-kind") ? $("#g-kind").value : "";
  const name = ($("#g-name") ? $("#g-name").value : "").trim().replace(/\s+/g, " ").slice(0, 30);
  if (gt && !kind) return alert("Bitte oben erst auswählen: Tagesgast, NFS-Schüler oder Dauergast / Azubi.");
  if (!name) return alert("Bitte Namen eingeben.");
  if (!gt) return alert("Kein Gast-Token – bitte den QR-Code beim Kassierer scannen.");
  busyN++; showBusy("Anmeldung …");
  try {
    if (KIND[kind]) { await extLogin(kind, name, gt); return; }
    session = { token: gt, repo: CFG.guestRepo, role: "guest" };
    let me = null;
    await updateJsonRaw("guests.json", list => {
      list = Array.isArray(list) ? list : [];
      const taken = n => list.some(g => !isExt(g) && g.name.toLowerCase() === n.toLowerCase());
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
    if (e.net) throw e;   // nur keine Verbindung: Anmeldung behalten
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
  if (extMe()) await updateJson("guests.json", l => {
    const g = (l || []).find(x => x.id === session.github);
    if (!g) throw new Error("Konto nicht gefunden.");
    g.pin = pinObj;
    return l;
  }, "PIN geändert: " + gName(session.user));
  else await updateJson("users.json", users => {
    const u = users.find(x => x.github === session.github);
    if (!u) throw new Error("Benutzer nicht gefunden.");
    u.pin = pinObj;
    return users;
  }, "PIN geändert: " + session.name);
  session.user.pin = pinObj;
  session.mustChangePin = false;
  session.pinForced = false;
  if (!extMe()) try { localStorage.setItem("kasse_pin", p1); } catch (e) {}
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
  if (todayFile.date !== dayStr()) { todayFile = { date: dayStr(), entries: [] }; lastLoad = lastFull = 0; setTimeout(tick, 0); }   // neuer Dienst: alten Stand nicht mehr anzeigen
  lastPopupCheck = 0;
  const isGuest = session.role === "guest", ext = extMe();
  if (isGuest && activeTab !== "broetchen" && !(ext && ["historie", "konto"].includes(activeTab))) activeTab = "eintragen";

  const tabs = [
    ["eintragen", "Eintragen", "plus"],
    ["broetchen", "Übersicht", "list"],
    ["historie", "Historie", "history"],
    ["konto", "Konto", "euro"]
  ];
  if (session.role !== "user") tabs.push(["kasse", "Kasse", "cash"]);
  if (session.role === "admin" || session.role === "kassenwart") tabs.push(["statistik", "Statistik", "chart"]);
  if (session.role === "admin") tabs.push(["admin", "Admin", "tools"]);

  if (isGuest) tabs.length = ext ? 4 : 2;   // Gast: Eintragen und Übersicht; NFS-Schüler und Dauergast zusätzlich Historie und Konto
  window._tabs = tabs.map(t => t[0]);
  window._dir = window._dir || 0;
  document.querySelector("#app").innerHTML = `
    <div class="top">
      <div class="brand"><img src="wappen.png" alt=""><h1>Essensliste FRW 10/1</h1></div>
      <div class="who"><div>${isGuest && !ext ? `<span class="mut" style="font-size:15px;font-weight:700">Gast ${esc(session.name)}</span>` : ""}${ext ? `<span class="exo"><small>${gOpenSum(session.user) < 0 ? "Gutschrift" : "offen"}</small>${eur(Math.abs(gOpenSum(session.user)))}</span>` : ""}<span class="${balClass(session.user.balance)}" ${isGuest ? 'hidden' : ''} style="font-size:18px;font-weight:700">${(session.user.balance ?? 0) < lowLimit() ? "⚠ " : ""}${eur(session.user.balance)}</span></div></div>
    </div>
    ${backupProblem() ? `<div class="card warnbox bkw" onclick="setTab('admin')"><b>⚠ Problem mit dem Backup</b><div class="mut" style="margin-top:4px">${esc(backupProblem())}</div></div>` : ""}
    <main id="main" class="${window._dir === 1 ? "in-r" : window._dir === -1 ? "in-l" : ""}"></main>
    <div class="ver">Version ${VERSION}</div>
    <nav>${tabs.map(t => `<button class="${t[0] === activeTab ? "on" : ""}" onclick="setTab('${t[0]}')">${ico(t[2])}${t[1]}${t[0] === "kasse" ? `<i class="nb" hidden></i>` : ""}</button>`).join("")}</nav>`;
  updateBadge();

  window._dir = 0;
  const renderers = {
    eintragen: renderEintragen,
    broetchen: renderBroetchen,
    konto: ext ? renderExtKonto : renderKonto,
    historie: renderHistorie,
    statistik: renderStatistik,
    kasse: renderKasse,
    admin: renderAdmin
  };
  const main = document.querySelector("#main");
  Promise.resolve().then(renderers[activeTab] || renderEintragen).catch(e => {
    console.error(e);
    if (main.isConnected) main.innerHTML = `<div class="card warnbox"><b>Laden fehlgeschlagen</b><div class="mut" style="margin-top:4px">${esc(e.message)}</div><button class="primary" onclick="render()">Erneut versuchen</button></div>`;
  });
}
const modalOpen = () => !!document.querySelector("#popup,#notice,#scan,#busy");
function updateBadge() {
  const b = document.querySelector("nav .nb");
  if (!b || !session || !isStaff()) return;
  const n = declinedList().length;
  b.hidden = !n; b.textContent = n;
}

// ----- AUTOMATISCH AKTUELL: alle 60 s (Übersicht, Kasse und Gast mit offenem Betrag alle 15 s) und komplett beim Zurückkehren in die App -----
let ticking = false, stale = false;   // stale: Neues geladen, Anzeige folgt nach dem Tippen bzw. Schließen der Meldung
const stateSnap = () => JSON.stringify([config, todayFile, openDays, session.role === "guest" ? session.user : [session.user.balance, session.role, session.name, myPendingInv(), declinedList(), guests, backupProblem()], obWait().length]);
async function tick(force) {
  if (ticking || document.hidden || !session || !session.github || !session.user || !todayFile || session.mustChangePin || busyN || booking || responding || pressT) return;
  const guest = session.role === "guest", fast = guest ? gOpenOrders(session.user).length > 0 : ["kasse", "broetchen"].includes(activeTab);
  if (Date.now() - lastLoad < (force === true ? 3000 : fast || obWait().length ? 15000 : 60000)) return;
  ticking = true;
  const s = session, before = stateSnap();
  try {
    if (guest || force === true || obWait().length || todayFile.date !== dayStr() || Date.now() - lastFull > (activeTab === "kasse" ? 180000 : 300000)) { await loadData(); if (activeTab === "kasse") await cashLoad(); }
    else await loadLight();
    if (session === s && !busyN && !booking && !responding && !pressT) {
      if (activeTab === "kasse") updateKasse();
      else {
        stale = stale || before !== stateSnap();
        if (stale && !modalOpen() && !document.querySelector("#main input:focus") && (guest || ["eintragen", "broetchen"].includes(activeTab))) { stale = false; render(); }
      }
      updateBadge();
      checkPopups();
      checkUpdate();
    }
  } catch (e) { /* nächster Versuch beim nächsten Takt */ }
  ticking = false;
}
setInterval(tick, 5000);
document.addEventListener("visibilitychange", () => tick(true));
window.addEventListener("online", () => tick(true));
window.addEventListener("pageshow", () => tick(true));
// Sicherheitsnetz: kein Fehler bleibt ohne Meldung
window.addEventListener("unhandledrejection", e => { e.preventDefault(); hideBusy(); alert("Das hat nicht geklappt: " + ((e.reason && e.reason.message) || e.reason)); });
// Neue App-Version? Dann (nur bei leerer Auswahl) einmal neu laden, damit alle Handys denselben Stand haben
let lastUpd = Date.now();
async function checkUpdate() {
  if (Date.now() - lastUpd < 600000) return;
  lastUpd = Date.now();
  try {
    const m = /app\.js\?v=([\w.-]+)/.exec(await (await fetch("index.html", { cache: "no-cache" })).text());
    if (!m || m[1] === VERSION || sessionStorage.getItem("kasse_upd") === m[1] || activeTab !== "eintragen" || Object.keys(cart).length || payDraft.a || payDraft.t || modalOpen()) return;
    sessionStorage.setItem("kasse_upd", m[1]);
    location.reload();
  } catch (e) {}
}

function setTab(t) {
  if (t === "historie" && activeTab !== "historie") histScope = "mine";
  activeTab = t;
  render();
  window.scrollTo(0, 0);
}


// ----- TAB: EINTRAGEN -----
const rollImg = n => { const k = /roggen/i.test(n) ? "roggen" : /k(ö|oe)rner/i.test(n) ? "koerner" : /normal/i.test(n) ? "normal" : ""; return k ? `broetchen-${k}.png?v=4` : ""; };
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
    if (key.startsWith("r:")) {
      const img = rollImg(title);
      return img ? h.replace("<b>", `<img class="mug roll" src="${img}" alt=""><b>`) : h;
    }
    if (!key.startsWith("m:")) return h;
    if (/kaffee/i.test(title)) return h.replace("<b>", '<img class="mug" src="tasse.png?v=5" alt="">' + "<b>");
    if (/sirup/i.test(title)) return h.replace("<b>", '<img class="mug sirup" src="sirup.png?v=1" alt="">' + "<b>");
    if (/mittag/i.test(title)) return h.replace("<b>", '<img class="mug plate" src="mittag.png?v=1" alt="">' + "<b>");
    if (/abend/i.test(title)) return h.replace("<b>", '<img class="mug plate" src="abend.png?v=2" alt="">' + "<b>");
    return h;
  };
  const tile0 = (key, title, price, hid) => {
    const n = cart[key] || 0;
    if (hid) return `<button class="opt hid" disabled><b>${title}</b><small>${price}</small></button>`;
    if (/^[ma]:/.test(key)) {
      if (done.has((key[0] === "a" ? "a-" : "") + key.slice(2))) return `<button class="opt done" disabled><b>${title}</b><small>gebucht</small></button>`;
      return `<button class="opt ${n ? "sel" : ""}" onpointerdown="pressStart('${key}')" onpointerup="pressEnd('${key}')" onpointerleave="pressCancel()" onpointercancel="pressCancel()" oncontextmenu="return false"><b>${title}</b><small>${price}</small>${n ? `<span class="badge">✔</span>` : ""}</button>`;
    }
    return `<button class="opt ${n ? "sel" : ""}" onpointerdown="pressStart('${key}')" onpointerup="pressEnd('${key}')" onpointerleave="pressCancel()" onpointercancel="pressCancel()" oncontextmenu="return false"><b>${title}</b><small>${price}</small>${n ? `<span class="badge">${key.startsWith("b:") ? "✔" : n}</span>` : ""}</button>`;
  };
  const cols = l => `style="grid-template-columns:repeat(${Math.max(1, Math.min(3, l.length))},minmax(0,1fr))"`;
  const sdGroup = () => {
    const sn = config.snacks || [], dr = config.drinks || [];
    if (!sn.length && !dr.length) return "";
    const n = Object.entries(cart).filter(([k]) => k.startsWith("s:") || k.startsWith("d:")).reduce((a, [, q]) => a + q, 0);
    const part = (label, list, pre) => list.length ? `<div class="sub head">${label}</div><div class="grid3">${list.map(a => tile(pre + ":" + a.id, esc(a.name), eur(a.price), a.hidden)).join("")}</div>` : "";
    return `<details class="card ud" ${openG.sd ? "open" : ""} ontoggle="openG.sd=this.open"><summary class="ctr"><span class="un">Getränke &amp; Snacks${n ? " (" + n + ")" : ""}</span></summary>${part("Getränke", dr, "d")}${part("Snacks", sn, "s")}</details>`;
  };
  document.querySelector("#main").innerHTML = `
    <div class="testbanner"><span>Testbetrieb<small>(parallel in Papierliste eintragen)</small></span></div>
    <div class="daybar"><span>${shiftInfoAt(Date.now()).idle ? "heute kein Dienst" : `${extMe() && session.user.kind === "nfs" ? "Dienst" : "24er"} am ${d}.${m}.${y.slice(2)}`}</span><span class="amt">${session.role === "guest" ? "" : ico("cart") + " "}${session.role === "guest" && !booked && gPaid(session.user) ? `<b class="paid">bezahlt</b>` : eur(booked)}${add ? `<em> + ${eur(add)}</em>` : ""}</span></div>
    ${obBanner()}
    ${extMe() ? extPayCard(true) : session.role === "guest" ? "" : oldNotice() + lowNotice()}
    <div class="card">
      <div class="grid3" ${sundayOn() ? `style="grid-template-columns:repeat(${Math.min(3, sundayItems().length)},1fr)"` : ""}>${sundayOn() ? sundayItems().map(r => tile("b:" + r.id, esc(r.name), altPrice("alt", r.price), false)).join("") : config.rolls.map(r => tile("r:" + r.id, esc(r.name), eur(rollPrice(r)), r.hidden)).join("")}</div>
    </div>
    <div class="card"><div class="grid3 meals${mealList().length > 3 ? " four" : ""}" style="grid-template-columns:repeat(${dinnerOn() ? Math.min(4, mealList().length) : Math.max(3, Math.min(4, mealList().length))},minmax(0,1fr))">${mealList().map(x => tile("m:" + x.id, esc(x.name), eur(x.price), x.hidden)).join("")}</div>${dinnerOn() ? `<div class="sub title">Abendessen</div><div class="grid3" ${cols(dinnerItems())}>${dinnerItems().map(x => tile("a:" + x.id, esc(x.name), altPrice("din", x.price))).join("")}</div>` : ""}</div>
    <div class="diet"><button onclick="dietInfo('Vegan')">Vegan</button><button onclick="dietInfo('Vegetarisch')">Vegetarisch</button></div>
    ${sdGroup()}
    <div class="card"><div class="grid4">${extraList().map(v => tile("x:" + v, eur(v), "")).join("")}</div></div>
    <div class="mut" style="text-align:center;margin:0 0 8px">lange drücken = löschen${Object.keys(cart).length ? ` · <u onclick="cartClear()" style="cursor:pointer">Auswahl leeren</u>` : ""}</div>
    ${session.role === "guest" && !extMe() ? "" : `<details class="card ud" ${openG.pay ? "open" : ""} ontoggle="openG.pay=this.open"><summary class="ctr"><span class="un">An die Kasse zahlen</span></summary>
      <div class="mut">${extMe() ? "Der Betrag kommt zu deinem offenen Betrag dazu." : "Der Betrag wird sofort von deinem Guthaben abgebucht."}</div>
      <div class="eig payin"><input id="pk-amt" type="text" inputmode="numeric" placeholder="0,00 €" aria-label="Betrag in Euro" value="${esc(payDraft.a)}" oninput="fmtMoney(this);payDraft.a=this.value"><input id="pk-txt" placeholder="Betreff" aria-label="Betreff" maxlength="40" autocomplete="off" value="${esc(payDraft.t)}" oninput="payDraft.t=this.value"></div>
      <button class="primary" onclick="payKasse()">An Kasse senden</button>
    </details>`}
    ${session.role === "guest" ? "" : `<div class="paperinfo">ⓘ Betrag auf Papierliste verbindlich</div>`}
    <div class="bookbar">
      <button id="book-btn" class="primary" ${cartItems().length && !booking ? "" : "disabled"} onclick="bookCart()">Buchen${add ? " · " + eur(add) : ""}</button>
      ${session.role === "guest" && !extMe() ? `<button style="margin-top:8px" onclick="logout(true)">Abmelden</button>` : ""}
    </div>`;
  checkPopups();
}

// ----- TAB: BRÖTCHEN -----
function dayOverview() {
  const rolls = {};
  const people = [];
  const dinners = {};   // alternatives Abendessen je Möglichkeit
  let mittag = 0, abend = 0, brot = 0;
  for (const e of [...(todayFile.entries || []), ...(session.role === "guest" ? [] : guestTodayEntries())]) {
    if (e.status === "declined" || e.pos) continue;
    const p = { name: e.name || e.user, rolls: [], dinners: [], mittag: 0, abend: 0, other: 0, total: sum(e) };
    for (const i of e.items) {
      if (i.countOnly) {
        const n = i.name || i.article;
        rolls[n] = (rolls[n] || 0) + i.qty;
        for (let k = 0; k < i.qty; k++) p.rolls.push(n);
        brot += i.qty;
      } else if (String(i.article).startsWith("pay-")) {
        p.other += i.price * i.qty;   // Zahlung an die Kasse, egal wie der Betreff heißt
      } else if (i.dinner) {
        dinners[i.name] = (dinners[i.name] || 0) + i.qty;
        for (let k = 0; k < i.qty; k++) p.dinners.push(i.name);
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
    const key = String(e.user || p.name).replace(/^gast-/, "");   // schon kassierte und neue Bestellung desselben Gastes zusammen
    const ex = people.find(q => q._k === key);
    if (ex) { ex.rolls.push(...p.rolls); ex.dinners.push(...p.dinners); ex.mittag += p.mittag; ex.abend += p.abend; ex.other += p.other; ex.total += p.total; }
    else { p._k = key; people.push(p); }
  }
  people.sort((a, b) => a.name.localeCompare(b.name, "de"));
  return { rolls, people, mittag, abend, brot, dinners };
}

function renderBroetchen() {
  if (session.role === "guest") {   // Gäste sehen nur die eigene Bestellung, nicht die Dienstgruppe
    document.querySelector("#main").innerHTML = `<h2>Übersicht heute</h2><h3 style="margin:4px 0 10px">Meine Bestellung</h3>${myEntriesHtml()}`;
    return;
  }
  const { rolls, people, mittag, abend, dinners } = dayOverview();
  const [y, m, d] = dayStr().split("-");
  const names = (sundayOn() ? sundayItems() : config.rolls).map(r => r.name);
  Object.keys(rolls).forEach(n => { if (!names.includes(n)) names.push(n); });
  const short = n => n.replace(/\s*Brötchen\s*$/i, "");
  const lbl = n => /baguette/i.test(n) ? n : (/es\s+Brötchen\s*$/i.test(n) ? n : n.replace(/\s*Brötchen\s*$/i, "brötchen"));
  const full = n => /baguette/i.test(n) ? n : short(n) + " Brötchen";
  const cnt = (p, n) => p.rolls.filter(x => x === n).length;
  const dn = [...new Set([...dinnerItems().map(x => x.name), ...Object.keys(dinners)])];   // alternatives Abendessen: je Möglichkeit eine Spalte
  const oneAb = !dn.length || abend > 0;   // normales Abendessen, bei Alternativen nur wenn vorher schon gebucht
  const rr = l => `<div class="rr">${l.map(([t, n]) => `<div><span>${esc(t)}</span><b>${n}</b></div>`).join("")}</div>`;
  const x = n => n ? (n > 1 ? n + "×" : "✕") : "";
  document.querySelector("#main").innerHTML = `
    <h2>Übersicht heute</h2>
    <h3 style="margin:4px 0 10px">Meine Bestellung</h3>${myEntriesHtml()}${oldEntriesHtml()}<h3 style="margin:18px 0 10px">Dienstgruppe</h3>
    <div class="ov3 ${dn.length ? "alt" : ""}">
      <div class="box">${rr(names.map(n => [lbl(n), rolls[n] || 0]))}</div>
      <div class="box"><div class="n">${mittag}<small>Mittagessen</small></div></div>
      ${dn.length ? `<div class="box din"><small>Abendessen</small>${rr([...dn.map(n => [n, dinners[n] || 0]), ...(abend ? [["Abendessen normal", abend]] : [])])}</div>`
      : `<div class="box"><div class="n">${abend}<small>Abendessen</small></div></div>`}
    </div>
    <div class="card"><table class="tbl ov-t">
      <tr><th class="nm">${people.length ? `<span class="ppl"><b>${people.length}</b>${people.length === 1 ? "Person" : "Personen"}<br>eingetragen</span>` : ""}</th>${names.map(n => `<th class="c"><span class="v">${esc(short(n))}</span></th>`).join("")}<th class="c mt"><span class="v">Mittag</span></th>${dn.map(n => `<th class="c"><span class="v">${esc(n)}</span></th>`).join("")}${oneAb ? `<th class="c"><span class="v">Abend</span></th>` : ""}</tr>
      ${people.map(p => `<tr${p._k === session.github ? ' class="me"' : ""}><td class="nm">${esc(p.name).replace(/([_-])/g, "$1<wbr>")}</td>${names.map(n => `<td class="c">${cnt(p, n) || ""}</td>`).join("")}<td class="c mt">${x(p.mittag)}</td>${dn.map(n => `<td class="c">${x(p.dinners.filter(q => q === n).length)}</td>`).join("")}${oneAb ? `<td class="c">${x(p.abend)}</td>` : ""}</tr>`).join("") || `<tr><td colspan="${names.length + 2 + dn.length + (oneAb ? 1 : 0)}" class="mut" style="text-align:center">Noch keine Einträge</td></tr>`}
    </table></div>
    <button class="primary" onclick="shareList()">Liste teilen / kopieren</button>`;
}

async function shareList() {
  const { rolls, people, mittag, brot, dinners } = dayOverview();
  const [y, m, d] = dayStr().split("-");
  const text = `Essensliste FRW 10/1 – ${d}.${m}.${y.slice(2)}\n\nBrötchen:\n` +
    Object.entries(rolls).map(([n, q]) => `${n}: ${q}`).join("\n") + `\nGesamt: ${brot}\n\n` +
    `Mittagessen: ${mittag}` + (mittag ? " (" + people.filter(p => p.mittag).map(p => p.name).join(", ") + ")" : "") +
    (Object.keys(dinners).length ? "\n\nAbendessen:\n" + Object.entries(dinners).map(([n, q]) => `${n}: ${q} (${people.filter(p => p.dinners.includes(n)).map(p => p.name).join(", ")})`).join("\n") : "");
  try {
    if (navigator.share) await navigator.share({ text });
    else { await navigator.clipboard.writeText(text); alert("Liste kopiert."); }
  } catch (e) { if (e.name !== "AbortError") alert("Teilen nicht möglich: " + e.message); }
}

// ----- KASSENBON: so sehen alle Zahlungen aus, die man bestätigen oder leisten muss -----
const num = n => eur(n).replace(" €", "");
const bRow = (l, r, c = "") => `<div class="b-row ${c}"><span>${l}</span><b>${r}</b></div>`;
const bItems = items => bRow("", "EUR") + items.map(i => bRow(esc(i.name || i.article), num(i.price * i.qty)) + (i.qty > 1 ? `<div class="b-qty">${i.qty} x<span>${num(i.price)}</span></div>` : "")).join("");
// Strichcode "Interleaved 2 of 5" aus der Bon-Nummer (gerade Zahl an Ziffern)
function barcode(digits) {
  const P = ["nnwwn", "wnnnw", "nwnnw", "wwnnn", "nnwnw", "wnwnn", "nwwnn", "nnnww", "wnnwn", "nwnwn"];
  let x = 0, d = "";
  const add = (w, bar) => { if (bar) d += `M${x} 0h${w}v1h-${w}z`; x += w; }, w = c => c === "w" ? 2.5 : 1;
  [1, 0, 1, 0].forEach(b => add(1, b));
  for (let i = 0; i < digits.length; i += 2) for (let k = 0; k < 5; k++) { add(w(P[digits[i]][k]), 1); add(w(P[digits[i + 1]][k]), 0); }
  add(2.5, 1); add(1, 0); add(1, 1);
  return `<svg class="b-code" viewBox="0 0 ${x} 1" preserveAspectRatio="none" aria-hidden="true"><path d="${d}"/></svg>`;
}
// o: title, sub, body, total, after (Zeilen unter der Summe), at (Zeitpunkt), by (Kassierer), foot, short (ohne Wappen, Strichcode und Fuß)
// Treueprogramm auf dem Bon: reiner Spaß, es wird nichts gespeichert und nichts eingelöst. 10 Punkte je Euro, angezeigt wird die nächste noch nicht erreichte Prämie.
const LOYAL = [[50, "1 x Ordnungsdienst"], [100, "1 x Mitleid vom Kassierer"], [125, "1 warmer Händedruck"], [150, "1 Brötchen vom Vortag"], [200, "1 Kaffee, bereits kalt"], [300, "1 x beim Mittagessen vordrängeln"]];
const SPRUECHE = [...LOYAL.map(l => l[1]), "1 anerkennendes Nicken vom Wachleiter", "1 Alarm pünktlich zum Essen", "1 x Spülmaschine ausräumen", "1 Krümel vom letzten Kuchen", "1 x Nachtruhe, unverbindlich", "1 x Fehlalarm um 3 Uhr", "1 Gurke vom Frühstücksteller", "1 x dem Kassierer beim Zählen zuschauen", "1 lauwarmes Lob", "1 x freie Platzwahl am Tisch"];
function loyalty(total, at) {
  const pts = Math.max(0, Math.round(total * 10)), n = Math.floor(pts / 300) + 1;
  const need = (LOYAL.find(l => l[0] > pts) || [300 * n])[0];
  // Spruch je Person und Bon ausgelost, bleibt beim Neuladen gleich
  const h = [...(session.github + "|" + at)].reduce((a, c) => Math.imul(a ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261);
  const prize = SPRUECHE[(h >>> 8) % SPRUECHE.length];
  return `<div class="b-line"></div><h3>EINER-FÜR-ALLE-PUNKTE</h3><div class="b-mid">Das Treueprogramm ohne Vorteile</div>
    ${bRow("Heute gesammelt", pts + (pts === 1 ? " Punkt" : " Punkte"))}
    <div class="b-mid b-gap">Nächste Prämie bei ${need} Punkten:<br>${prize}</div>
    <div class="b-mid b-gap">Punkte verfallen bei Dienstende.</div>`;
}
function bon(o) {
  const t = Date.parse(o.at), nr = Number.isFinite(t) ? "112104610301083169" : "";   // feste Bon-Nummer
  return `<div class="bon">
    ${o.short ? `<h3>${o.title}</h3>${o.sub ? `<div class="b-mid">${o.sub}</div>` : ""}` : `<div class="b-head"><img class="b-logo" src="wappen-bon.png?v=1" alt=""><div><small>FRW 10/1<br>Deuil-la-Barre-Straße 69<br>60437 Frankfurt am Main</small><h3>${o.title}</h3>${o.sub || ""}</div></div>`}
    ${o.body}
    ${bRow(o.total < 0 ? "Gutschrift" : "zu zahlen", num(Math.abs(o.total)), "b-sum")}
    ${o.after || ""}
    ${o.short || !nr ? "" : `<div class="b-line"></div><div class="b-mid">${nr}</div>${nr.length % 2 ? "" : barcode(nr)}`}
    ${nr && !o.short ? `<div class="b-row"><span>${new Date(t).toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit", year: "2-digit" })}</span><span>${hhmm(o.at)} Uhr</span></div>` : ""}
    ${o.by ? `<div>Es kassierte Sie: ${esc(o.by)}</div>` : ""}
    <div class="b-star" aria-hidden="true">${"*".repeat(60)}</div>
    <div class="b-mid">${o.foot || "Vielen Dank für Ihr Vertrauen<br>und beehren Sie uns bald wieder!"}</div>
    ${o.short || !nr ? "" : loyalty(o.total, o.at)}
  </div>`;
}
const bBal = amount => bRow("Guthaben nach Zustimmung", num(r2((session.user.balance || 0) - amount)));

// ----- TAB: KONTO -----
const payBtns = (key, yes) => `<div class="b-btns">
      <button class="bad" onclick="respond('${esc(key)}', false)">✘ Ablehnen</button>
      <button class="ok" onclick="respond('${esc(key)}', true)">✔ ${yes} &amp; bezahlen</button></div>`;
const pendingDayCard = ({ e, date, key }) => `<div class="b-wrap">${bon({
  title: "TAGESABSCHLUSS", sub: "24er vom " + dLabel(date) + (e.fixed ? `<br><span class="b-fix">* Vom Kassierer angepasst *</span><br>vorher ${num(e.fixed.was)}` : ""),
  body: bItems(e.items || []), total: sum(e), after: bBal(sum(e)), at: e.pushedAt || e.createdAt, by: e.pushedByName || (userBy(e.pushedBy) || {}).name || e.pushedBy
})}${payBtns(key, "Zustimmen")}</div>`;
const invoiceCard = i => `<div class="b-wrap">${bon({
  title: i.ref ? "KORRIGIERTE RECHNUNG" : "RECHNUNG",
  body: bRow("", "EUR") + bRow(esc(i.text), num(i.amount)), total: i.amount, after: bBal(i.amount), at: i.createdAt, by: i.createdBy
})}${payBtns("inv:" + i.id, "Bestätigen")}</div>`;

// Pop-up auf der Startseite: offene Zahlungen (Tagesabschluss / Rechnungen)
function pickUser(id) {
  const old = document.querySelector("#notice"); if (old) old.remove();
  const div = document.createElement("div");
  div.id = "notice"; div.className = "modal"; div.style.zIndex = 60;
  div.onclick = e => { if (e.target === div) div.remove(); };
  div.innerHTML = `<div class="sheet"><div class="card"><h2 style="margin-top:0;text-align:center">Benutzer wählen</h2><div class="pkg">${[...allUsers].filter(u => u.role !== "guest").sort((a, b) => (a.name || "").localeCompare(b.name || "", "de")).concat(extUsers()).map(u => `<button class="pk" data-g="${esc(u.github)}" data-n="${esc(u.name)}">${esc(u.name)}</button>`).join("")}</div><button class="bad" onclick="document.querySelector('#notice').remove()">Abbrechen</button></div></div>`;
  div.querySelectorAll(".pk").forEach(b => b.onclick = () => { document.getElementById(id).value = b.dataset.g; document.getElementById(id + "-b").textContent = b.dataset.n; div.remove(); });
  document.body.appendChild(div);
}
const dietInfo = what => showNotice(what, "Derzeit dauerhaft nicht verfügbar.");
function showNotice(title, text, okJs = "") {
  const old = document.querySelector("#notice"); if (old) old.remove();
  const div = document.createElement("div");
  div.id = "notice"; div.className = "modal"; div.style.zIndex = 60;
  div.innerHTML = `<div class="sheet"><div class="card" style="text-align:center"><h2 style="margin-top:0">${title}</h2><div style="font-size:17px;line-height:1.6">${text}</div><button class="primary" onclick="${okJs}document.querySelector('#notice').remove();showPendingPopup()">OK</button></div></div>`;
  document.body.appendChild(div);
}
// Gutschriften beim Begünstigten: einmal als Pop-up anzeigen, dann als gesehen markieren
async function ackCredits(ids) {
  try {
    await updateJsonRaw("credits.json", list => { (Array.isArray(list) ? list : []).forEach(c => { if (ids.includes(c.id)) c.seenAt = new Date().toISOString(); }); return list; }, "Gutschrift gesehen – " + session.name);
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
  showNotice(list.some(c => c.amount < 0) ? "Kontobewegung" : "Gutschrift", list.map(c => `<b class="${c.amount < 0 ? "neg" : "pos"}">${crAmt(c)}</b><br><span class="mut">${esc(c.text)}</span>`).join("<br><br>") + `<br><br>Aktuelles Guthaben: <b class="${balClass(bal)}">${eur(bal)}</b>`, `ackCredits([${list.map(c => c.id).join(",")}]);`);
}
let lastPopupCheck = 0;
function checkPopups() {
  if (session.role === "guest") return showPayCall();
  if (Date.now() - lastPopupCheck < 30000) return;
  lastPopupCheck = Date.now();
  showPendingPopup();
  showCreditNotice();
}
const popupLater = new Set();   // mit "Später" weggeklickt; Neues erscheint trotzdem
let popupKeys = [];
function removePopup() { const p = document.querySelector("#popup"); if (p) p.remove(); }
function closePopup() { popupKeys.forEach(k => popupLater.add(k)); removePopup(); }
function showPendingPopup() {
  if (!session || session.role === "guest" || session.mustChangePin || modalOpen()) return;
  const mine = activeTab === "eintragen" ? myPushed().filter(x => !popupLater.has(x.key)) : [];
  const inv = activeTab === "eintragen" ? myPendingInv().filter(i => !popupLater.has("inv:" + i.id)) : [];
  const dec = isStaff() && activeTab !== "kasse" && !document.querySelector("input:focus") ? declinedList().filter(d => !popupLater.has(d.ref)) : [];   // Meldung an den Kassierer
  if (!mine.length && !inv.length && !dec.length) return;
  popupKeys = [...mine.map(x => x.key), ...inv.map(i => "inv:" + i.id), ...dec.map(d => d.ref)];
  const div = document.createElement("div");
  div.id = "popup"; div.className = "modal";
  div.innerHTML = `<div class="sheet">${dec.length ? `<div class="card pending"><h3>Abgelehnt</h3>${dec.map(d => `<div class="row"><span class="l"><b>${esc(d.name)}</b><small>${esc(d.title)} · ${d.text}</small>${d.reason ? `<small style="color:#fff">„${esc(d.reason)}“</small>` : ""}</span><b>${eur(d.amount)}</b></div>`).join("")}<button class="primary" onclick="closePopup();setTab('kasse')">Zur Kasse: korrigieren</button></div>` : ""}${mine.length || inv.length ? `<h2 class="sr">Offene Zahlung</h2>` : ""}${mine.map(pendingDayCard).join("")}${inv.map(invoiceCard).join("")}<button onclick="closePopup()">Später</button></div>`;
  document.body.appendChild(div);
}

const oldEntriesHtml = () => listBy(e => e.user === session.github && unresolved(e)).filter(x => x.date !== todayFile.date).map(({ e, date }) => `
    <div class="card">
      <div class="row" style="padding-top:0"><span class="l"><b>24er ${dLabel(date)}</b></span>${chip(e.status)}</div>
      ${itemRows(e)}
      <div class="row sum" style="border-top:1px solid #fff;border-bottom:0"><b>Summe</b><b>${eur(sum(e))}</b></div>
    </div>`).join("");
function myEntriesHtml() {
  const my = (todayFile.entries || []).filter(e => e.user === session.github).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));   // neueste oben
  return my.length ? my.map(e => `
    <div class="card">
      <div class="row mid" style="padding-top:0"><span class="ms">${chip(e.status)}</span>${e.status === "open" ? `<button class="sm bad xbtn" title="Alles stornieren" onclick="cancelAll()">${mdi(MDI.close, 18)}</button>` : ""}</div>
      ${(e.items || []).map(i => `<div class="row"><span class="l">${i.qty}× ${esc(i.name || i.article)}</span><b>${eur(i.price * i.qty)}</b>${e.status === "open" ? `<button class="sm bad" title="einen stornieren" onclick="removeOne('${esc(i.article)}', ${i.price})">−1</button>` : ""}</div>`).join("")}
      <div class="row sum" style="border-top:1px solid #fff;border-bottom:0"><span class="l"><b>Summe</b></span><b>${eur(sum(e))}</b>${e.status === "open" ? `<button class="sm" style="visibility:hidden" tabindex="-1">−1</button>` : ""}</div>
    </div>`).join("") : `<div class="card mut">Noch nichts bestellt.</div>`;
}
function renderKonto() {
  const bal = session.user.balance;
  document.querySelector("#main").innerHTML = `
    <h2>Mein Konto</h2>
    <div class="kpi big hero" style="cursor:pointer" onclick="showTopupHistory()"><b class="${balClass(bal)}">${eur(bal)}</b><span>Guthaben</span><small class="more">Aufladeverlauf</small></div>
    ${myPendingInv().map(invoiceCard).join("")}
    ${myPushed().map(pendingDayCard).join("")}
    <div class="card" style="margin-top:26px"><h3>${si("lock")}Meine PIN</h3>
      <button style="margin-top:0" onclick="startPinChange()">PIN ändern</button>
    </div>
    <div class="card"><h3>${si("phone")}Handynummer (optional)</h3>
      <div class="mut" style="margin:-6px 0 8px;text-align:center">Für Erinnerungen per WhatsApp vom Kassierer.</div>
      <input id="my-phone" type="tel" value="${esc(session.user.phone || "")}" placeholder="z.B. 0171 1234567"${session.user.phone ? " readonly" : ""}>
      ${session.user.phone ? `<button class="primary" onclick="removeMyPhone()">Entfernen</button>` : `<button class="primary" onclick="saveMyPhone()">Speichern</button>`}
    </div>
    <div class="card"><h3>${si("user")}Angemeldet als ${esc(session.name)}</h3>
      <button class="bad" style="margin-top:0" onclick="logout(true)">Abmelden</button>
    </div>`;
}

// ----- TAB: HISTORIE -----
const hhmm = iso => { try { return iso ? new Date(iso).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" }) : ""; } catch (e) { return ""; } };
const isoDay = d => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
const resLabel = r => r.how === "corrected" ? "neu berechnet" : "erledigt";
let histScope = "mine";

// Jemand muss nach Dienstantritt auf eine andere Wache: heutige, noch nicht bezahlte Buchungen dieser Person entfernen.
// Bezahltes, Rechnungen/Gutschriften und Zahlungen an die Kasse bleiben stehen.
const dayOpen = e => !e.pos && !e.resolved && ["open", "pushed", "declined"].includes(e.status);
const isPayItem = i => String(i.article).startsWith("pay-");
const foodOrder = o => o.status === "open" && !o.pos && o.date === dayStr() && (o.items || []).some(i => !isPayItem(i));
function dayPeople() {
  const list = [];
  for (const e of (todayFile.entries || []).filter(e => dayOpen(e) && !e.guest)) {
    let p = list.find(x => x.key === e.user);
    if (!p) list.push(p = { key: e.user, name: e.name || e.user, sum: 0 });
    p.sum = r2(p.sum + sum(e));
  }
  for (const g of guests) {
    const items = (g.orders || []).filter(foodOrder).flatMap(o => o.items.filter(i => !isPayItem(i)));
    if (items.length) list.push({ key: g.id, guest: true, name: gName(g), sum: r2(sum({ items })) });
  }
  return list.sort((a, b) => a.name.localeCompare(b.name, "de"));
}
const itemRemovable = e => !e.guest && !e.pos && !e.resolved;
// "löschen"-Blase hinter "gebucht" (Kassierer, nur Buchungen dieses Dienstes); schon Bezahltes wird erstattet
function delBubble(e) {
  if (!e.src || !(e.items || []).length) return "";
  const id = e.user + "|" + e.createdAt;
  let body;
  if (e.guest) {
    const g = dayPeople().find(p => p.guest && (p.key === e.user || "gast-" + p.key === e.user));
    if (!g || e.status !== "open") return "";
    body = `<div><button class="sm bad" onclick="removeFromDay('${esc(g.key)}')">Alles offene (${eur(g.sum)})</button></div>`;
  } else {
    if (!itemRemovable(e)) return "";
    body = e.items.map(i => `<div class="hdel-row"><span>${i.qty}× ${esc(i.name || i.article)}</span><button class="sm bad" onclick="removeItemFor('${esc(e.user)}','${esc(e.src)}','${esc(i.article)}',${i.price})">−1</button></div>`).join("");
  }
  return `<details class="hbk hdel" ${openG.del === id ? "open" : ""} ontoggle="if(this.open)openG.del='${esc(id)}';else if(openG.del==='${esc(id)}')openG.del=''"><summary>löschen</summary>${body}</details>`;
}
async function removeItemFor(user, src, article, price) {
  const same = x => x.article === article && x.price === price;
  const e = (todayFile.entries || []).find(e => e.user === user && e.createdAt === src && itemRemovable(e) && e.items.some(same)), i = e && e.items.find(same);
  const name = (userBy(user) || {}).name || (e && e.name) || user;
  if (!i || !confirm(`1× ${i.name || i.article} bei ${name} löschen?${e.status === "approved" ? `\n${eur(price)} gehen zurück aufs Guthaben.` : ""}`)) return;
  const op = { id: newId(), kind: "korr", date: todayFile.date, user, src, article, price, msg: `Gelöscht: 1× ${i.name || i.article} bei ${name} – von ${session.name}` };
  await act("Löschen", async () => {
    const us = await commitOp(op);
    if (us) { allUsers = us; session.user = userBy(session.github) || session.user; }
    await loadData();
  });
}
async function removeFromDay(key) {
  const p = dayPeople().find(x => x.key === key), date = todayFile.date;
  if (!p || !confirm(`${p.name} für heute entfernen?\nNoch nicht bezahlte Buchungen über ${eur(p.sum)} werden gelöscht.`)) return;
  const msg = `Für den Tag entfernt: ${p.name} (${eur(p.sum)}) – von ${session.name}`;
  await act("Entfernen", async () => {
    if (p.guest) {
      guests = await updateJson("guests.json", list => {
        const g = (list || []).find(x => x.id === key);
        if (!g || !(g.orders || []).some(foodOrder)) return SKIP;
        g.orders = g.orders.map(o => foodOrder(o) ? { ...o, items: o.items.filter(isPayItem) } : o).filter(o => (o.items || []).length);
        return list;
      }, msg, CFG.guestRepo) || guests;
      return;
    }
    const u = await readJson("users.json"), me = ((u && u.data) || []).find(v => v.github === key), paid = new Set((me && me.charged) || []);   // schon abgebucht → bleibt
    setDay(date, await updateJson(`days/${date}.json`, day => {
      const all = (day && day.entries) || [], keep = all.filter(e => !(e.user === key && !e.guest && dayOpen(e) && !paid.has(dayKey(date, e))));
      if (keep.length === all.length) return SKIP;
      day.entries = keep;
      return day;
    }, msg));
  });
}
async function renderHistorie() {
  const main = document.querySelector("#main");
  const isGuest = session.role === "guest";   // Gast: nur die eigenen Bestellungen aus dem Gast-Repo
  const scopeBar = session.role === "user" || isGuest ? "" : `<div class="seg"><button class="${histScope === "mine" ? "on" : ""}" onclick="histScope='mine';renderHistorie()">Eigene</button><button class="${histScope === "all" ? "on" : ""}" onclick="histScope='all';renderHistorie()">Gesamte DG</button></div>`;
  main.innerHTML = `<h2>Historie</h2>${scopeBar}${loading("Lade Daten …")}`;
  const files = isGuest ? [] : await listDayFiles();
  const isUser = session.role === "user" || isGuest || histScope === "mine";
  let credits = [];
  if (!isGuest) try { credits = (await loadCredits()).filter(c => !isUser || c.user === session.github); } catch (e) {}
  let invs = [];
  if (!isGuest) try { invs = (await loadInvoices()).filter(i => i.status !== "pending" && (!isUser || i.user === session.github)); } catch (e) {}

  // Tage zusammenführen: Buchungen aus den Tagesdateien + Gutschriften
  const days = {};
  const dayFiles = isGuest
    ? (session.user.orders || []).filter(o => (o.items || []).length).map(o => ({ date: o.date, entries: [{ ...o, user: session.github, name: session.name, status: o.status === "paid" ? "approved" : extMe() && extCalled(session.user) ? "pushed" : "open" }] }))
    : (await Promise.all(files.slice(0, 30).map(loadDayFile))).filter(Boolean);
  for (const day of dayFiles) {
    const src = !isUser && day.date === todayFile.date;   // nur in diesem Dienst kann gelöscht werden
    for (const e of day.entries.filter(e => !isUser || e.user === session.github).map(e => src ? { ...e, src: e.createdAt } : e).flatMap(bookings)) {
      const k = e.createdAt ? isoDay(new Date(e.createdAt)) : day.date;   // Datum der Buchung, nicht des Dienstes
      (days[k] = days[k] || { entries: [], credits: [] }).entries.push(e);
    }
  }
  if (!isUser) for (const e of guestPending(dayFiles.flatMap(d => d.entries)).map(e => ({ ...e, src: e.createdAt })).flatMap(bookings)) {   // Gäste, die noch nicht bezahlt haben
    const k = isoDay(new Date(e.createdAt));
    (days[k] = days[k] || { entries: [], credits: [] }).entries.push(e);
  }
  for (const c of credits) {
    const k = isoDay(new Date(c.at));
    (days[k] = days[k] || { entries: [], credits: [] }).credits.push(c);
  }

  for (const iv of invs) {
    const k = isoDay(new Date(iv.respondedAt || iv.createdAt));
    (days[k] = days[k] || { entries: [], credits: [] }).invs = (days[k].invs || []).concat(iv);
  }
  // Zeile: (Name) | Text | Uhrzeit | Status bzw. Betrag, darunter der Betrag der Buchung
  const booked = e => e.pos ? esc(e.items[0].name) : (e.items || []).length ? `<details class="hbk"><summary>gebucht</summary>${e.items.map(i => `<div>${i.qty}× ${esc(i.name || i.article)}</div>`).join("")}</details>` : "–";   // Artikel erst nach Antippen
  const hn = n => /^(NFS-S|D-Gast)-/.test(n) ? `<b class="hn gn">${esc(n)}</b>` : String(n).startsWith("Gast_") ? `<b class="hn gn">Gast ${esc(n.slice(5))}</b>` : `<b class="hn">${esc(n)}</b>`;   // Gäste ohne Unterstrich
  // vier Spalten: Text (in der DG mit Name darüber) | Uhrzeit | Statusblase | Betrag; cls "pos"/"neg" = Kontobewegung ohne Blase
  const row = (t, name, text, cls, label, amount, res, del) => { const mv = cls === "pos" || cls === "neg"; return { t, html: `<div class="hrow ${isUser ? "own" : ""}"><span class="hi">${isUser ? "" : hn(name)}${del ? "" : text}</span><small class="tm">${hhmm(t)}</small><span class="hr">${mv ? "" : `<span class="chip ${cls}">${label}</span>`}${res ? `<small class="mut">${resLabel(res)}</small>` : ""}</span><b class="ha ${mv ? cls : ""}">${mv ? label : eur(amount)}</b>${del ? `<div class="hbks">${text}${del}</div>` : ""}</div>` }; };
  let html = `<h2>Historie</h2>${scopeBar}`, any = false;
  for (const date of Object.keys(days).sort().reverse().slice(0, 30)) {
    const { entries, credits: cr } = days[date]; const ivs = days[date].invs || [];
    if (!entries.length && !cr.length && !ivs.length) continue;
    any = true;
    const [y, m, d] = date.split("-");
    const rows = [
      ...entries.map(e => row(e.createdAt || e.respondedAt || "", e.name || e.user, booked(e), e.status, e.status === "pushed" ? "wartet" : statusLabel(e.status), sum(e), e.resolved, delBubble(e))),
      ...ivs.map(iv => row(iv.respondedAt || iv.createdAt, iv.name || iv.user, "Rechnung: " + esc(iv.text), iv.status, statusLabel(iv.status), iv.amount, iv.resolved)),
      ...cr.map(c => row(c.at, c.name || c.user, esc(crText(c)), c.amount < 0 ? "neg" : "pos", crAmt(c)))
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
  if (!main.isConnected) return;   // Tab inzwischen gewechselt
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
      if (e.status === "declined" || e.guest) continue;   // Gäste zählen in der Statistik nicht mit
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
    <div class="card"><h3>${si("group")}Pro Benutzer</h3>${bars(users, u => u.total, u => eur(u.total))}</div>
    <div class="card arts"><h3>${si("food")}Pro Artikel</h3>${bars(arts, a => a.count, a => a.count + "×")}</div>`;
}

// ----- TAB: KASSIERER -----
// Betragsfeld wie an der Kasse: die letzten zwei Ziffern sind immer Cent (5 → 0,05 · 150 → 1,50 · 2000 → 20,00)
function fmtMoney(el) {
  const z = el.value.replace(/\D/g, ""), d = z.replace(/^0+/, "").slice(0, 7);
  el.value = d ? d.padStart(3, "0").replace(/(\d\d)$/, ",$1") : z && el.value.length !== 3 ? "0,00" : "";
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
    config = await updateJson("config.json", c => ({ ...(c || {}), rolls: out.rolls, meals: out.meals, snacks: out.snacks, drinks: out.drinks, extras: out.extras }), "Artikel & Preise geändert von " + session.name);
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
async function bookExtPos(user, amount, text) {
  const u = userBy(user), out = amount < 0, id = newId();
  if (!u) return alert("Konto nicht gefunden.");
  if (!confirm(`${text}\n${eur(Math.abs(amount))} ${out ? "vom gesammelten Betrag von " + u.name + " abziehen?" : "zum gesammelten Betrag von " + u.name + " dazurechnen?"}`)) return;
  try {
    guests = await commitOp({ id, kind: "gpos", user, date: dayStr(), text, amount, by: session.name, at: new Date().toISOString(), msg: text + " " + eur(Math.abs(amount)) + " für " + u.name }) || guests;
  } catch (e) {
    alert(e.unsure ? "Die Verbindung ist abgebrochen. Ob gebucht wurde, prüft die App automatisch und holt es sonst nach.\nBitte NICHT nochmal eingeben." : e.biz ? e.message : "Nicht gebucht: " + e.message + "\nBitte nochmal versuchen.");
    return;
  }
  window._corr = null;
  render();
  const now = userBy(user), sm = now ? now.open : 0;
  showNotice(out ? "Gutgeschrieben" : "Rechnung dazugerechnet", `${esc(u.name)}: <b>${eur(Math.abs(amount))}</b><br>${sm < 0 ? "Bekommt zurück" : "Offen gesamt"}: <b>${eur(Math.abs(sm))}</b>`);
}
async function creditUser() {
  const id = $("#cr-user").value;
  const amount = r2(parseFloat(String($("#cr-amt").value).replace(",", ".")));
  const text = $("#cr-txt").value.trim();
  if (!id) return alert("Bitte einen Benutzer wählen.");
  if (!(amount > 0)) return alert("Bitte einen gültigen Betrag eingeben.");
  if (!text) return alert("Bitte einen Text eingeben (z. B. Einkauf Edeka).");
  if (id.startsWith("gast-")) return void await bookExtPos(id, -amount, "Gutschrift: " + text);
  const u = userBy(id), name = u ? u.name : id;
  if (!confirm(eur(amount) + " dem Konto von " + name + " gutschreiben?\n(" + text + ")")) return;
  await moveMoney({ id: newId(), user: id, name, text, amount, by: session.name, at: new Date().toISOString() }, "Gutschrift " + eur(amount) + " für " + name + " (" + text + ")", "Gutgeschrieben");
}

// ----- LIVE-STATUS (Kassierer): wer hat bezahlt? Aktualisiert sich über tick() alle 15 s -----
function liveHtml() {
  const today = todayFile.date;
  const invs = allInv.filter(i => i.status === "pending" || (i.status !== "withdrawn" && shiftOf(i.respondedAt || i.createdAt) === today));
  // Gäste: je Gast eine Zeile mit allem Offenen, "Bar kassiert" gilt für den ganzen Betrag
  const gp = guestPending(todayFile.entries).filter(o => o.status === "approved" || !isExt(guests.find(g => g.id === o.user))), gRows = [...new Set(gp.map(o => o.user + "|" + (o.status === "approved")))].map(k => {
    const l = gp.filter(o => o.user + "|" + (o.status === "approved") === k), paid = l[0].status === "approved", old = [...new Set(l.filter(o => o.date !== today).map(o => dLabel(o.date)))];
    return { guest: true, name: l[0].name, text: old.length ? "24er " + old.join(", ") : "", amount: r2(l.reduce((a, o) => a + sum(o), 0)), status: paid ? "approved" : l.some(o => o.status === "open") ? "open" : "pushed", btn: paid ? "" : `<button class="sm ok gk" onclick="settleGuest('${esc(l[0].user)}')">Bar kassiert</button>` };
  });
  const rows = [
    ...gRows,
    ...(todayFile.entries || []).filter(e => e.guest).map(e => ({ guest: true, name: e.name, text: "", amount: sum(e), status: e.status })),   // schon kassierte Gäste
    ...listBy(e => sum(e) > 0).filter(x => x.date === today || x.e.status === "open" || x.e.status === "pushed").map(({ e, date }) => ({ name: e.name || e.user, text: date !== today ? "24er " + dLabel(date) : "", amount: sum(e), status: e.status, res: e.resolved, wa: e.status === "pushed" ? waBtn(userBy(e.user), dayMsg(e, date)) : "" })),
    ...creditList.filter(c => isPay(c) && shiftOf(c.at) === today).map(c => ({ name: c.name, text: crText(c), amount: -c.amount, status: "approved" })),
    ...invs.map(i => ({ name: i.name, text: "Rechnung: " + i.text, amount: i.amount, status: i.status, res: i.resolved }))
  ];
  if (!rows.length) return `<div class="mut">Heute noch keine Buchungen.</div>`;
  const tot = (...st) => rows.filter(r => st.includes(r.status)).reduce((a, r) => a + r.amount, 0);
  const order = { pushed: 0, pending: 0, open: 1, declined: 2, approved: 3 };
  rows.sort((a, b) => !!a.guest - !!b.guest || (order[a.status] ?? 9) - (order[b.status] ?? 9) || a.name.localeCompare(b.name, "de"));
  const rw = r => `<div class="row live"><span class="l"><b>${r.guest && r.name.startsWith("Gast_") ? "Gast<br>" + esc(r.name.replace(/^Gast_/, "")) : esc(r.name)}</b>${r.text ? `<small>${esc(r.text)}</small>` : ""}${r.wa || ""}</span><span class="st">${r.btn ? r.btn : r.status === "pushed" || r.status === "pending" ? `<span class="chip pushed">wartet</span>` : chip(r.status)}${r.res ? `<small class="mut" style="display:block">${resLabel(r.res)}</small>` : ""}</span><b class="am">${eur(r.amount)}</b></div>`;
  const pd = rows.filter(r => r.status === "approved");
  return `<div class="kpis three-k" style="margin:0 0 6px">
      <div class="kpi" title="bezahlt" aria-label="bezahlt"><b class="pos">${eur(tot("approved"))}</b></div>
      <div class="kpi" title="wartet" aria-label="wartet"><b class="warn">${eur(tot("pushed", "pending"))}</b></div>
      <div class="kpi" title="noch offen" aria-label="noch offen"><b>${eur(tot("open"))}</b></div></div>
    <div class="pbar" aria-hidden="true">${[["pos", tot("approved")], ["warn", tot("pushed", "pending")], ["rest", tot("open")]].map(([c, v]) => v > 0 ? `<i class="${c}" style="flex:${r2(v)} 1 0"></i>` : "").join("")}</div>` +
    rows.filter(r => r.status !== "approved").map(rw).join("") + (pd.length ? `<details class="ud sub-ud" ${openG.pd ? "open" : ""} ontoggle="openG.pd=this.open"><summary><span class="un">Bezahlt (${pd.length})</span></summary>${pd.map(rw).join("")}</details>` : "") +
    `<div class="mut" style="margin-top:8px;font-size:12px;text-align:center">Stand ${new Date(lastLoad || Date.now()).toLocaleTimeString("de-DE")} · aktualisiert sich automatisch</div>`;
}
const pushHtml = () => { const n = openList().length + uncalledGuests().length; return `<button class="primary" style="margin-top:0" ${n ? 'onclick="pushDay()"' : "disabled"}>Tagesabschluss senden (${n} offen)</button>`; };
function waHtml() {
  const pushed = pushedList(), today = todayFile.date;
  if (!pushed.length) return "";
  const sent = x => window._sent[x.user + x.key], lab = x => esc(x.e.name || x.user) + (x.date !== today ? " (" + dLabel(x.date) + ")" : "");
  const todo = pushed.filter(x => !sent(x) && hasPhone(userBy(x.user))), nophone = pushed.filter(x => !hasPhone(userBy(x.user)));
  return `<div class="card" style="margin-top:18px"><h3>${si("wa")}Offene Beträge per WhatsApp senden</h3>
        <button class="primary" style="margin-top:0" onclick="sendGroup()">An Gruppe / Chat senden (eine Nachricht für alle)</button>
        <div class="mut" style="margin:6px 0 12px">WhatsApp öffnet sich, dort wählst du die Gruppe. In der Nachricht stehen alle Namen mit Beträgen. <u onclick="copyGroup()" style="cursor:pointer">Text kopieren</u></div>
        <div class="mut" style="margin-bottom:6px">Oder einzeln:</div>
        <button ${todo.length ? 'onclick="sendNext()"' : "disabled"}>${todo.length ? "Nächste Nachricht: " + lab(todo[0]) + " (" + eur(sum(todo[0].e)) + ") – " + todo.length + " offen" : "Alle Nachrichten geöffnet"}</button>
        <div class="mut" style="margin:6px 0">Pro Tipp öffnet sich WhatsApp für eine Person. Dort nur noch auf Senden tippen, zurück zur App und erneut tippen.</div>
        ${pushed.map(x => `<div class="row"><span class="l"><b>${lab(x)}</b><small>${eur(sum(x.e))}${sent(x) ? " · geöffnet ✔" : ""}</small></span><span>${waBtn(userBy(x.user), dayMsg(x.e, x.date))}</span></div>`).join("")}
        ${nophone.length ? `<div class="mut">Ohne Handynummer: ${nophone.map(lab).join(", ")}</div>` : ""}</div>`;
}
// Nur die Anzeigen im Kasse-Tab auffrischen (Eingabefelder und aufgeklappte Bereiche bleiben unberührt)
const kasseBox = { "ob-box": () => obBanner(), "dec-box": () => declinedHtml(), "live-box": () => liveHtml(), "guest-box": () => guestCard(), "push-box": () => pushHtml(), "ext-box": () => extHtml(), "wa-box": () => waHtml(), "cash-kpi": () => cashKpi() };
const boxHtml = {};
function updateKasse() {
  for (const id in kasseBox) {
    const b = document.getElementById(id);
    if (!b || (id === "guest-box" && b.querySelector("#gqr-box svg"))) continue;   // angezeigten QR-Code nicht zuklappen
    const h = kasseBox[id]();
    if (boxHtml[id] !== h) { b.innerHTML = h; boxHtml[id] = h; }
  }
  updateBadge();
}

// ----- BARKASSE: Soll-Bestand = letzte Zählung + Aufladungen + Gäste bar − Abzüge ± Entnahmen/Einlagen (cash.json) -----
let cashList = [], creditList = [];
const cashLoad = async () => { const [f, c] = await Promise.all([readJson("cash.json"), loadCredits()]); cashList = f && Array.isArray(f.data) ? f.data : []; creditList = c; };
function cashState() {
  const base = cashList.filter(x => x.kind === "count").sort((a, b) => String(a.at).localeCompare(String(b.at))).pop();
  if (!base) return null;
  const after = t => String(t) > base.at, add = (l, f) => r2(l.reduce((a, x) => a + f(x), 0));
  const up = add(creditList.filter(c => c.kind === "topup" && after(c.at)), c => c.amount);
  const out = add(creditList.filter(c => c.kind === "payout" && after(c.at)), c => c.amount);
  const guest = add([...dayCash, ...cashOf(todayFile)].filter(x => after(x[0])), x => x[1]);
  const move = add(cashList.filter(c => c.kind === "move" && after(c.at)), c => c.amount);
  return { base, up, out, guest, move, soll: r2(base.amount + up + out + guest + move) };
}
// Statistik: wem gehört das Bargeld, und was wurde diesen Monat verrechnet (vom Guthaben, ohne neues Bargeld)
function cashStats(c) {
  const staff = allUsers.filter(u => u.role !== "guest"), add = l => r2(l.reduce((a, x) => a + x, 0));
  const credit = add(staff.map(u => Math.max(0, u.balance || 0)));
  const owed = add([...staff.map(u => Math.max(0, -(u.balance || 0))), ...guests.map(g => Math.max(0, gOpenSum(g)))]);
  const month = t => !!t && dayStr().slice(0, 7) === new Date(t).toLocaleDateString("sv-SE").slice(0, 7);
  const kinds = [
    ["Tagesabschluss", add([...dayCharged, ...chargedOf(todayFile)].filter(x => month(x[0])).map(x => x[1]))],
    ["Rechnungen", add(allInv.filter(i => i.status === "approved" && month(i.respondedAt)).map(i => i.amount))],
    ["An die Kasse", add(creditList.filter(x => isPay(x) && month(x.at)).map(x => -x.amount))],
    ["Gutschriften", -add(creditList.filter(x => !x.kind && month(x.at)).map(x => x.amount))]
  ];
  const row = (t, n, cls = "") => `<div class="row"><span class="l">${t}</span><b class="${cls}">${n < 0 ? "−" : ""}${eur(Math.abs(n))}</b></div>`;
  return `<div class="mut" style="margin:14px 0 4px;text-align:center"><b>Statistik</b></div>`
    + (c ? row("Guthaben der Kollegen", -credit) + row("<b>Gehört der Kasse</b>", r2(c.soll - credit), c.soll < credit ? "neg" : "pos") : row("Guthaben der Kollegen", credit))
    + (owed ? row("Noch zu bekommen", owed, "warn") : "")
    + `<div class="mut" style="margin:10px 0 2px">Diesen Monat verrechnet</div>` + kinds.map(k => row(k[0], k[1], k[1] < 0 ? "neg" : "")).join("");
}
function cashKpi() {
  const c = cashState(), sg = n => (n < 0 ? "−" : "+") + eur(Math.abs(n));
  if (!c) return `<div class="mut" style="margin:6px 0">Noch nicht gezählt. Bargeld zählen und eintragen, ab dann rechnet die App den Soll-Bestand mit.</div>` + cashStats(c);
  const row = (t, n) => n ? `<div class="row"><span class="l">${t}</span><b class="${n < 0 ? "neg" : "pos"}">${sg(n)}</b></div>` : "";
  return `<div class="kpi" style="background:none;padding:8px"><b>${eur(c.soll)}</b><span>müssten in der Kasse sein</span></div>
    <div class="row"><span class="l">Gezählt am ${dm(c.base.at)}<small>${esc(c.base.by)}</small></span><b>${eur(c.base.amount)}</b></div>${row("Aufladungen", c.up)}${row("Gäste bar", c.guest)}${row("Abzüge", c.out)}${row("Entnahmen / Einlagen", c.move)}${cashStats(c)}`;
}
const cashHtml = () => `<details class="card ud"><summary>${si("register")}<span class="un">Barkasse</span></summary><div id="cash-kpi">${cashKpi()}</div>
      <label for="ca-amt">Gezählter Bestand in €</label>
      <div class="eig"><input id="ca-amt" type="text" inputmode="numeric" placeholder="0,00" oninput="fmtMoney(this)"><button class="primary" onclick="saveCount()">Zählung speichern</button></div>
      <label for="cm-txt">Entnahme oder Einlage (z.B. Einkauf aus der Barkasse)</label>
      <input id="cm-txt" placeholder="Zweck">
      <div class="eig duo"><input id="cm-amt" type="text" inputmode="numeric" placeholder="0,00" oninput="fmtMoney(this)"><button onclick="saveMove(-1)">Entnahme</button><button onclick="saveMove(1)">Einlage</button></div>
      ${cashList.length ? `<div class="mut" style="margin:16px 0 4px;text-align:center"><b>Letzte Einträge</b></div>` + cashList.slice(-5).reverse().map(x => `<div class="row one"><b class="n">${x.kind === "count" ? "Zählung" : x.amount < 0 ? "Entnahme" : "Einlage"}</b><small class="t">${x.kind === "count" ? (x.diff == null ? "erste Zählung" : x.diff ? "Differenz " + (x.diff < 0 ? "−" : "+") + eur(Math.abs(x.diff)) : "stimmt") : esc(x.text)} · ${dm(x.at)}</small><b>${eur(Math.abs(x.amount))}</b></div>`).join("") : ""}
    </details>`;
async function saveCash(rec, msg) {
  try { cashList = await commitOp({ id: rec.id, kind: "bar", rec, msg }) || cashList; }
  catch (e) { alert(e.unsure ? "Die Verbindung ist abgebrochen. Der Eintrag wird automatisch geprüft und nachgeholt, bitte nicht nochmal eingeben." : "Nicht gespeichert: " + e.message); if (!e.unsure) return; }
  render();
}
async function saveCount() {
  const raw = $("#ca-amt").value.trim(), amount = raw === "" ? NaN : r2(parseFloat(raw.replace(",", ".")));
  if (isNaN(amount)) return alert("Bitte den gezählten Bestand eintragen.");
  busyN++; showBusy("Wird geprüft …");
  try { await loadData(); await cashLoad(); } catch (e) { return alert("Nicht gespeichert: " + e.message); } finally { busyN--; hideBusy(); }
  const c = cashState(), diff = c ? r2(amount - c.soll) : null;
  if (!confirm(`Gezählt: ${eur(amount)}` + (c ? `\nSoll: ${eur(c.soll)}\nDifferenz: ${diff < 0 ? "−" : diff > 0 ? "+" : ""}${eur(Math.abs(diff))}` : "") + "\nAls neuen Stand speichern?")) return;
  await saveCash({ id: newId(), kind: "count", amount, ...(c ? { soll: c.soll, diff } : {}), by: session.name, at: new Date().toISOString() }, "Barkasse gezählt: " + eur(amount));
}
async function saveMove(sign) {
  const amount = r2(parseFloat($("#cm-amt").value.replace(",", "."))), text = $("#cm-txt").value.trim();
  if (!(amount > 0)) return alert("Bitte gültigen Betrag eingeben.");
  if (!text) return alert("Bitte den Zweck eingeben (z.B. Einkauf Netto).");
  if (!confirm(`${sign < 0 ? "Entnahme" : "Einlage"} ${eur(amount)} (${text}) buchen?`)) return;
  await saveCash({ id: newId(), kind: "move", amount: sign * amount, text, by: session.name, at: new Date().toISOString() }, `Barkasse ${sign < 0 ? "Entnahme" : "Einlage"} ${eur(amount)}: ${text}`);
}

// ----- GÄSTE beim Kassierer: offene Beträge bar kassieren, Gast-QR-Code -----
const dm = iso => new Date(iso).toLocaleString("de-DE", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
function guestCard() {
  if (!guestRepoOk) return `<div class="card"><h3>${si("guests")}Gäste</h3><div class="mut">Repo ${CFG.guestRepo} nicht erreichbar. Das Zugangs-Token der Kollegen braucht Lese-/Schreibrecht auf ${CFG.guestRepo}.</div></div>`;
  const list = guests.filter(g => gActive(g) && !isExt(g)).sort((a, b) => a.name.localeCompare(b.name, "de"));   // nur normale Gäste, nur die Namen
  const rows = list.length ? `<div style="text-align:center;font-weight:700;overflow-wrap:anywhere">${list.map(g => esc(g.name)).join(", ")}</div>` : "";
  const wrapO = `<details class="card ud" ${openG.guests ? "open" : ""} ontoggle="openG.guests=this.open"><summary>${si("guests")}<span class="un">Gäste</span></summary>`, wrapC = `</details>`;
  return `${wrapO}${rows || `<div class="mut">Keine Gäste angemeldet.</div>`}
    ${window._gtok ? `<button id="gqr-btn" onclick="toggleGuestQr()">Gast-QR-Code anzeigen</button><div id="gqr-box" style="text-align:center"></div>` : `<div class="mut" style="margin-top:8px">Für den Gast-QR-Code muss der Admin den Gast-Token im Tab Admin hinterlegen.</div>`}${wrapC}`;
}
// NFS-Schüler und Dauergäste: stehen hier, bis Kassierer oder Admin sie löschen (nur ohne offenen Betrag); gesammelte Beträge, unabhängig vom Tagesabschluss
function extHtml() {
  const l = guests.filter(isExt).sort((a, b) => gName(a).localeCompare(gName(b), "de"));
  if (!l.length) return "";
  return `<div class="card"><h3>${si("school")}NFS-Schüler &amp; Dauergäste</h3>${l.map(g => {
    const o = gOpenOrders(g), at = o.map(x => x.payCallAt || "").sort().pop(), days = [...new Set(o.filter(x => !x.pos).map(x => x.date))].sort(), pos = o.filter(x => x.pos), tot = gOpenSum(g);
    const info = [!days.length ? "" : days.length === 1 ? shiftWord(g) + dLabel(days[0]) : `${days.length} Dienste seit ${dLabel(days[0])}`, ...pos.map(x => esc(x.items[0].name) + " " + eur(sum(x))), at ? "angefordert " + dm(at) : ""].filter(Boolean).join(" · ") || "nichts offen";
    return `<div class="xr"><div class="row"><span class="l"><b>${esc(gName(g))}</b><small>${info}</small></span><b class="${tot < 0 ? "pos" : ""}">${eur(tot)}</b></div>
      ${!o.length ? "" : `<div class="xb"><button class="sm" ${tot > 0 ? "" : "disabled"} onclick="callExt('${esc(g.id)}')">${at ? "Erneut anfordern" : "Zahlung anfordern"}</button><button class="sm ok" onclick="settleGuest('${esc(g.id)}')">${tot < 0 ? "Bar ausgezahlt" : tot ? "Bar kassiert" : "Ausgeglichen"}</button></div>`}
      ${gBusy(g) ? "" : `<div class="xb"><button class="sm bad" onclick="extDelete('gast-${esc(g.id)}')">Konto löschen</button></div>`}</div>`;
  }).join("")}</div>`;
}
async function callExt(id) {
  const g = guests.find(x => x.id === id);
  if (!g || !confirm(gName(g) + " zum Bezahlen auffordern?\nOffener Betrag: " + eur(gOpenSum(g)))) return;
  let total = 0;
  await act("Anfordern", async () => {
    const now = new Date().toISOString();
    guests = await updateJson("guests.json", l => {
      const x = (l || []).find(v => v.id === id), o = x ? gOpenOrders(x) : [];
      if (!o.length) throw bizErr(gName(g) + " hat nichts mehr offen.");
      total = gOpenSum(x);
      if (o.every(v => v.payCallAt === now)) return SKIP;
      o.forEach(v => { v.payCallAt = now; });
      return l;
    }, "Zahlung angefordert: " + gName(g) + " " + eur(gOpenSum(g)), CFG.guestRepo);
  });
  if (total) showNotice("Angefordert", `${esc(gName(g))} sieht jetzt <b>${eur(total)}</b> in der App, sobald sie geöffnet ist.`);
}
async function settleGuest(id) {
  const again = "\nBeim nächsten Laden wird das Kassenbuch automatisch nachgetragen.";
  let paid = false;
  await act("Kassieren", async () => {
    busyN++; showBusy("Wird geprüft …");
    try { await loadGuests(true); } finally { busyN--; hideBusy(); }   // neueste Bestellungen
    const g = guests.find(x => x.id === id);
    if (!g) throw bizErr("Gast nicht mehr vorhanden.");
    const total = gOpenSum(g), key = o => o.createdAt, was = gOpenOrders(g).map(key);
    if (!was.length) throw bizErr(gName(g) + " hat nichts mehr offen – wurde schon kassiert.");
    if (!confirm(gName(g) + ": " + (total < 0 ? eur(-total) + " bar ausgezahlt?" : total ? eur(total) + " bar kassiert?" : "Betrag ist ausgeglichen. Alles als erledigt markieren?"))) return;
    busyN++; showBusy("Zahlung wird verbucht …");
    try {
      const now = new Date().toISOString();
      // 1. im Gast-Repo als bezahlt markieren (danach bucht der Gast in eine neue Bestellung)
      guests = await updateJsonRaw("guests.json", list => {
        const x = (list || []).find(v => v.id === id);
        if (!x) throw bizErr("Gast nicht mehr vorhanden.");
        if ((x.orders || []).some(o => o.paidAt === now)) return SKIP;   // eigener Versuch wurde schon gespeichert
        const open = gOpenOrders(x);
        if (!open.length) throw bizErr(gName(g) + " hat nichts mehr offen: gerade storniert oder schon von jemand anderem kassiert.");
        if (gOpenSum(x) !== total || open.some(o => !was.includes(key(o)))) throw bizErr(gName(g) + " hat gerade nachbestellt oder storniert: jetzt " + eur(gOpenSum(x)) + " statt " + eur(total) + ". Es wurde noch nichts verbucht, bitte neu kassieren.");
        open.forEach(o => { o.status = "paid"; o.paidAt = now; o.paidBy = session.name; o.logged = false; });
        return list;
      }, "Gast bar bezahlt: " + gName(g) + " " + eur(total), CFG.guestRepo) || guests;
      paid = true;
      // 2. im Kassenbuch Kasse_data protokollieren
      await logPaidGuests();
      await loadData();
    } catch (e) {
      if (paid) throw bizErr("Bezahlt ist gespeichert, aber das Kassenbuch fehlt noch (" + e.message + ")." + again);
      throw e;
    } finally { busyN--; hideBusy(); }
  });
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
  try { const f = await readJson("guest.json", CFG.dataRepo); window._gtok = (f && f.data && f.data.token) || ""; window._gtokErr = false; } catch (e) { window._gtok = ""; window._gtokErr = true; }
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
// Alternatives Frühstück: genau eine Variante gleichzeitig (Baguette, Rührei oder Freitext); bis Schichtende 08:00
const ALT = { baguette: { label: "Knoblauch-/Kräuterbaguette", items: () => [{ id: "knobi", name: "Knobibaguette", price: 2 }, { id: "kraeuter", name: "Kräuterbaguette", price: 2 }] }, ruehrei: { label: "Rühreier", items: () => [{ id: "ruehrei", name: "Rühreier", price: 2 }] }, free: { label: "Eigene Auswahl (bis 5)" } };
// Eigene Auswahl: bis zu 5 Zeilen mit Name und Preis, für Frühstück (alt-…) und Abendessen (din-…)
const ALT_MAX = 5;
const ALT_LABEL = { alt: "Frühstück", din: "Abendessen" };
let altDraft = {};   // Eingaben, die noch nicht gespeichert sind (überstehen ein Neuzeichnen)
// zuletzt gespeicherte Liste, auch wenn gerade ausgeschaltet
const altSaved = pre => pre === "din" ? (config.dinner && config.dinner.items) || []
  : (config.sunday && (config.sunday.free || (config.sunday.items || []).filter(i => String(i.id).startsWith("frei")))) || [];
function altVals(pre) {
  if (!altDraft[pre]) altDraft[pre] = altSaved(pre).map(i => ({ n: i.name, p: i.price ? String(i.price).replace(".", ",") : "" }));
  if (!altDraft[pre].length) altDraft[pre] = [{ n: "", p: "" }];
  return altDraft[pre];
}
function altRows(pre) {
  const l = altVals(pre);
  return l.map((v, k) => `<div style="display:flex;gap:8px;margin:6px 0"><input id="${pre}-n${k}" placeholder="${ALT_LABEL[pre]} ${k + 1}" maxlength="40" style="flex:1;min-width:0" value="${esc(v.n)}" oninput="altDraft.${pre}[${k}].n=this.value"><input id="${pre}-p${k}" placeholder="€" aria-label="Preis (freiwillig)" inputmode="decimal" style="width:64px;text-align:center" value="${esc(v.p)}" oninput="altDraft.${pre}[${k}].p=this.value">${l.length > 1 ? `<button class="altx" title="Zeile entfernen" onclick="altDel('${pre}',${k})">${mdi(MDI.close, 18)}</button>` : ""}</div>`).join("") +
    (l.length < ALT_MAX ? `<button onclick="altAdd('${pre}')">+ Hinzufügen</button>` : "");
}
const altDraw = pre => { $(`#${pre}-rows`).innerHTML = altRows(pre); };
function altAdd(pre) { if (altDraft[pre].length < ALT_MAX) altDraft[pre].push({ n: "", p: "" }); altDraw(pre); $(`#${pre}-n${altDraft[pre].length - 1}`).focus(); }
function altDel(pre, k) { altDraft[pre].splice(k, 1); altDraw(pre); }
const altInputs = pre => `<div id="${pre}-rows">${altRows(pre)}</div><button class="primary" onclick="altSave('${pre}')">Speichern</button>`;
function altRead(pre, idPre, what) {
  const items = [], old = altSaved(pre), low = n => n.toLowerCase();
  for (const [k, v] of altVals(pre).entries()) {
    const name = v.n.trim().slice(0, 40), raw = v.p.trim();
    if (!name && !raw) continue;
    const price = raw ? parseFloat(raw.replace(",", ".")) : 0;
    if (!name || !(price >= 0 && price <= 50)) return void alert("Zeile " + (k + 1) + ": bitte einen Namen und höchstens 50 € eingeben.");
    if (items.some(i => low(i.name) === low(name))) return void alert("Bitte jede Möglichkeit nur einmal eintragen.");
    // gleicher Name behält seine Kennung, damit Gebuchtes auch nach dem Speichern als gebucht gilt
    const same = old.find(i => low(i.name) === low(name)), base = idPre + "-" + (low(name).replace(/[^a-z0-9äöüß]+/g, "-").replace(/^-|-$/g, "") || "x");
    let id = same ? same.id : base;
    for (let n = 2; items.some(i => i.id === id) || (!same && old.some(i => i.id === id)); n++) id = base + "-" + n;
    items.push({ id, name, price: Math.round(price * 100) / 100 });
  }
  if (!items.length) return void alert(`Bitte mindestens ${what} eintragen.`);
  return items;
}
const donorDraft = {};   // noch nicht gespeicherte Eingabe
const altOn = pre => (pre === "din" ? dinnerOn() : !!altMode());
const donorVal = pre => (donorDraft[pre] ?? (altOn(pre) ? donorOf(pre) : "")).trim().slice(0, 30);
const donorRow = pre => `<div style="display:flex;gap:8px;margin:6px 0"><input id="${pre}-donor" placeholder="Spender (freiwillig)" maxlength="30" autocomplete="off" style="flex:1;min-width:0" value="${esc(donorDraft[pre] ?? (altOn(pre) ? donorOf(pre) : ""))}" oninput="donorDraft.${pre}=this.value">${altOn(pre) ? `<button class="sm" onclick="donorSave('${pre}')">OK</button>` : ""}</div><div class="mut" style="margin:-2px 0 6px">Mit Spender kostet das Essen nichts, sein Name steht statt des Betrags.</div>`;
async function donorSave(pre) {
  const donor = donorVal(pre);
  try {
    await updateJson("config.json", c => { c = c || defaultConfig(); const k = pre === "din" ? "dinner" : "sunday"; c[k] = { ...(c[k] || {}), donor }; return c; }, "Spender " + ALT_LABEL[pre] + ": " + (donor || "keiner") + " – " + session.name);
    delete donorDraft[pre];
    cart = {};
    await loadData();
    try { await syncGuestConfig(); } catch (e) {}
    render();
    showNotice("Gespeichert", donor ? `Auf der Startseite steht „Spende: ${esc(donor)}“.` : "Kein Spender eingetragen.");
  } catch (e) { alert("Fehler: " + e.message); }
}
// Speichern ändert nur die Liste; eingeschaltet oder ausgeschaltet bleibt, wie es ist
async function altSave(pre) {
  const items = altRead(pre, pre === "alt" ? "frei" : "ab", pre === "alt" ? "ein Frühstück" : "ein Abendessen");
  if (!items) return;
  const on = pre === "alt" ? altMode() === "free" : dinnerOn(), donor = altOn(pre) ? donorVal(pre) : null;
  try {
    await updateJson("config.json", c => {
      c = c || defaultConfig();
      if (pre === "din") c.dinner = { ...(c.dinner || { active: false }), items };
      else { c.sunday = c.sunday || {}; c.sunday.free = items; if (c.sunday.mode === "free") c.sunday.items = items; }
      if (donor !== null) c[pre === "din" ? "dinner" : "sunday"].donor = donor;
      return c;
    }, "Alternatives " + ALT_LABEL[pre] + " gespeichert – " + session.name);
    delete altDraft[pre];
    cart = {};
    await loadData();
    try { await syncGuestConfig(); } catch (e) {}
    render();
    showNotice("Gespeichert", on ? "Die Auswahl auf der Startseite ist aktualisiert." : "Noch nicht eingeschaltet.");
  } catch (e) { alert("Fehler: " + e.message); }
}
const altMode = () => (sundayOn() ? (config.sunday.mode || "baguette") : null);
async function setAlt(mode) {
  const cur = altMode(), on = mode !== cur;
  let items = null;
  if (on && mode === "free") {
    items = altRead("alt", "frei", "ein Frühstück");
    if (!items) return;
  } else if (on) items = ALT[mode].items();
  const donor = on ? donorVal("alt") : "";
  try {
    await updateJson("config.json", c => { c = c || defaultConfig(); c.sunday = c.sunday || {}; c.sunday.active = on; c.sunday.donor = donor; c.sunday.mode = on ? mode : null; c.sunday.until = on ? new Date(shiftInfoAt(Date.now()).end).toISOString() : null; if (on) c.sunday.items = items; if (on && mode === "free") c.sunday.free = items; return c; }, "Alternatives Frühstück " + (on ? "an (" + mode + ")" : "aus") + " – " + session.name);
    if (on && mode === "free") delete altDraft.alt;
    delete donorDraft.alt;
    cart = {};
    await loadData();
    try { await syncGuestConfig(); } catch (e) {}
    render();
  } catch (e) { alert("Fehler: " + e.message); }
}
async function setDinner() {
  const on = !dinnerOn(), items = on ? altRead("din", "ab", "ein Abendessen") : null, donor = on ? donorVal("din") : "";
  if (on && !items) return;
  try {
    await updateJson("config.json", c => { c = c || defaultConfig(); c.dinner = on ? { active: true, until: new Date(shiftInfoAt(Date.now()).end).toISOString(), items, donor } : { active: false, items: (c.dinner && c.dinner.items) || [] }; return c; }, "Alternatives Abendessen " + (on ? "an" : "aus") + " – " + session.name);
    if (on) delete altDraft.din;
    delete donorDraft.din;
    cart = {};
    await loadData();
    try { await syncGuestConfig(); } catch (e) {}
    render();
  } catch (e) { alert("Fehler: " + e.message); }
}
const dinnerCard = () => `<details class="card ud" ${openG.din ? "open" : ""} ontoggle="openG.din=this.open"><summary>${si("food")}<span class="un">Alternatives Abendessen</span></summary><div class="row" style="border:0;padding:0"><span class="l" style="text-align:left"><b>Eigene Auswahl (bis 5)</b></span><button class="sm ${dinnerOn() ? "bad" : "ok"}" onclick="setDinner()">${dinnerOn() ? "Ausschalten" : "Einschalten"}</button></div><div class="mut" style="margin-top:4px">Bis zu 5 Möglichkeiten, Preis freiwillig. Eingeschaltet ersetzen sie „Abendessen“ auf der Startseite, bis zum Dienstende um 08:00.</div>${donorRow("din")}${altInputs("din")}</details>`;
const altCard = () => {
  const cur = altMode();
  const row = (m, lbl) => `<div class="row"><span class="l" style="text-align:left"><b>${lbl}</b></span><button class="sm ${cur === m ? "bad" : "ok"}" onclick="setAlt('${m}')">${cur === m ? "Ausschalten" : "Einschalten"}</button></div>`;
  const inputs = altInputs("alt");
  return `<details class="card ud" ${openG.kb ? "open" : ""} ontoggle="openG.kb=this.open"><summary>${si("bread")}<span class="un">Alternatives Frühstück</span></summary>${donorRow("alt")}${row("baguette", ALT.baguette.label)}${row("ruehrei", ALT.ruehrei.label)}<div class="row" style="flex-direction:column;align-items:stretch;gap:0"><div class="row" style="border:0;padding:0"><span class="l" style="text-align:left"><b>${ALT.free.label}</b></span><button class="sm ${cur === "free" ? "bad" : "ok"}" onclick="setAlt('free')">${cur === "free" ? "Ausschalten" : "Einschalten"}</button></div><div class="mut" style="margin-top:4px">Bis zu 5 Möglichkeiten, Preis freiwillig, alle gleichzeitig wählbar.</div>${inputs}</div></details>`;
};
async function renderKasse() {
  const main = document.querySelector("#main");
  main.innerHTML = `<h2>Kasse</h2>${loading("Lade …")}`;
  await Promise.all([loadGuestTok(), cashLoad(), Date.now() - lastFull > 3000 ? loadData() : null]);
  if (!main.isConnected || !session) return;
  const users = allUsers.filter(u => u.role !== "guest").sort((a, b) => (a.name || "").localeCompare(b.name || "", "de"));
  window._users = users;
  const invoices = [...allInv].reverse(), byId = userBy;

  main.innerHTML = `
    <h2>Kasse</h2>
    <div id="ob-box"></div>
    <div id="dec-box"></div>
    <div class="card"><h3>${si("paid")}Wer hat bezahlt?</h3><div id="live-box"></div></div>
    <div id="push-box"></div>
    ${altCard()}
    ${dinnerCard()}
    <div id="ext-box"></div>
    <div id="guest-box"></div>
    <div id="wa-box"></div>
    ${window._lastInv ? `<div class="card"><h3>Rechnung gestellt ✔</h3>
      <div>${esc(window._lastInv.name)}: ${eur(window._lastInv.amount)} – ${esc(window._lastInv.text)}</div>
      ${hasPhone(byId(window._lastInv.user)) ? `<a class="wa" style="display:block;margin-top:10px;text-align:center" href="${waLink(byId(window._lastInv.user), `Hallo ${window._lastInv.name}, du hast eine Rechnung "${window._lastInv.text}" über ${eur(window._lastInv.amount)}. Bitte in der Kasse-App bestätigen: ${appUrl()}`)}" ${waTarget}>Jetzt per WhatsApp benachrichtigen</a>` : ""}
    </div>` : ""}
    <details class="card ud" id="gh-det" ${openG.gh ? "open" : ""} ontoggle="openG.gh=this.open"><summary>${si("wallet")}<span class="un">Guthaben</span></summary>
      <div class="kpis two" style="margin:0 0 8px">
        <div class="kpi"><b>${eur(users.reduce((a, u) => a + (u.balance || 0), 0))}</b><span>Summe</span></div>
        <div class="kpi"><b class="${users.some(u => (u.balance || 0) < lowLimit()) ? "warn" : "pos"}">${users.filter(u => (u.balance || 0) < lowLimit()).length}</b><span>unter ${lowLimit()} €</span></div>
      </div>
    <div class="mut" style="margin:0 0 10px">Mitarbeiter aufklappen, Betrag antippen oder eintippen, dann „Aufladen“. „Abziehen“, wenn Guthaben bar ausgezahlt oder zu viel aufgeladen wurde.</div>
    ${users.map(u => `<details class="ud sub-ud">
      <summary><span class="un">${esc(u.name)}</span><span class="ub ${balClass(u.balance)}">${eur(u.balance)}</span></summary>
      <div class="amts">${[10, 15, 30, 50].map(a => `<button class="primary" onclick="fillAmt('${u.github}',${a})">${a} €</button>`).join("")}</div>
      <div class="eig duo"><input id="amt-${u.github}" type="text" inputmode="numeric" placeholder="z.B. 2000 = 20,00" oninput="fmtMoney(this)">
        <button onclick="bookTopUp('${u.github}', true)">Abziehen</button><button class="primary" onclick="bookTopUp('${u.github}')">Aufladen</button></div>
    </details>`).join("")}
    <div id="tu-list"></div>
    </details>
    ${cashHtml()}
    <details class="card ud" id="inv-det"><summary>${si("bill")}<span class="un">Rechnung</span></summary>
      <div class="mut" id="inv-corr" style="margin:-6px 0 4px">Der Benutzer muss die Rechnung in seinem Konto bestätigen.</div>
      <label for="inv-user">Benutzer</label>
      <input type="hidden" id="inv-user" value=""><button type="button" class="pickbtn" id="inv-user-b" onclick="pickUser('inv-user')">– wählen –</button>
      <label for="inv-amt">Betrag in €</label>
      <input id="inv-amt" type="text" inputmode="numeric" placeholder="z.B. 250 = 2,50" oninput="fmtMoney(this)">
      <label for="inv-txt">Betreff</label>
      <input id="inv-txt" placeholder="z.B. Kaffeekasse Dezember">
      <button id="inv-btn" class="primary" onclick="createInvoice()">In Rechnung stellen</button>
      <div class="mut" style="margin:16px 0 4px;text-align:center"><b>Letzte Rechnungen</b></div>
      ${invoices.filter((i, k) => k < 5 || i.status === "pending").map(i => { const u = byId(i.user); const st = { pending: ["pushed", "wartet"], approved: ["approved", "✔"], declined: ["declined", "✕"], withdrawn: ["", "zurück"] }[i.status] || ["", i.status]; return `<div class="row one"><b class="n">${esc(i.name)}</b><small class="t">${esc(i.text)} · ${new Date(i.createdAt).toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit", year: "2-digit" })}</small><b>${eur(i.amount)}</b><span class="chip ${st[0]}">${st[1]}</span>${i.status === "pending" ? (hasPhone(u) ? `<a class="wa" href="${waLink(u, `Hallo ${i.name}, du hast eine Rechnung "${i.text}" über ${eur(i.amount)}. Bitte in der Kasse-App bestätigen: ${appUrl()}`)}" ${waTarget}>WA</a>` : `<small title="keine Handynummer">kein Tel.</small>`) + `<button class="sm bad xbtn" style="margin:0" title="Rechnung zurückziehen" onclick="withdrawInvoice(${i.id})">${mdi(MDI.close, 16)}</button>` : ""}</div>`; }).join("") || `<div class="mut" style="text-align:center">Keine Rechnungen</div>`}
        </details>
    <details class="card ud"><summary>${si("credit")}<span class="un">Gutschrift</span></summary>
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
    <details class="card ud"><summary>${si("tag")}<span class="un">Artikel &amp; Preise</span></summary><div id="cfg-box"></div></details>`;
  for (const k in boxHtml) delete boxHtml[k];
  updateKasse();
  cfgInit(); cfgRefresh();
  const cr = creditList.filter(x => x.kind !== "topup" && x.kind !== "payout" && !isPay(x)).slice(-5).reverse(), tp = creditList.filter(x => x.kind === "topup" || x.kind === "payout").slice(-5).reverse();
  const day = iso => new Date(iso).toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit", year: "2-digit" });
  if (cr.length) $("#cr-list").innerHTML = `<div class="mut" style="margin:16px 0 4px;text-align:center"><b>Letzte Gutschriften</b></div>` + cr.map(x => `<div class="row one"><b class="n">${esc(x.name)}</b><small class="t">${esc(x.text)} · ${day(x.at)}</small><b>${eur(x.amount)}</b></div>`).join("");
  if (tp.length) $("#tu-list").innerHTML = `<div class="mut" style="margin:16px 0 4px;text-align:center"><b>Letzte Aufladungen und Abzüge</b></div>` + tp.map(x => `<div class="row one tu"><b class="n">${esc(x.name)}</b><small class="t" style="text-align:center">${day(x.at)}</small><b class="${x.amount < 0 ? "neg" : "pos"}">${crAmt(x)}</b></div>`).join("");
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
const tokState = (ok, text) => `<div class="tokst ${ok ? "pos" : "neg"}">${text}${ok ? " ✔" : ""}</div>`;
// Token für den QR-Code der Dienstgruppe: ohne eigene Angabe der Token dieses Geräts. Ein anderer Token (oder "" = entfernt) steht nur
// auf diesem Gerät, nicht in Kasse_data: dort könnte ihn jeder lesen, der noch den alten Token hat.
const teamTok = () => { try { const t = localStorage.getItem("kasse_teamtok"); return t === null ? session.token : t; } catch (e) { return session.token; } };
const teamHtml = () => teamTok()
  ? tokState(true, "Token hinterlegt") + `<button id="qr-btn" onclick="toggleQr()">Token als QR-Code anzeigen</button><div id="qr-box" style="text-align:center"></div><button class="bad" onclick="removeTeamTok()">Token entfernen</button>`
  : tokState(false, "Kein Token hinterlegt") + `<input id="tm-tok" type="password" placeholder="github_pat_…" autocomplete="off"><button class="primary" onclick="saveTeamTok()">Token speichern</button>`;
const drawTeam = () => { const b = document.querySelector("#team-box"); if (b) b.innerHTML = teamHtml(); };
function removeTeamTok() {
  if (!confirm("Token für den QR-Code entfernen? Danach kannst du einen anderen eingeben. Angemeldete Geräte bleiben angemeldet.")) return;
  try { localStorage.setItem("kasse_teamtok", ""); } catch (e) { return alert("Kann auf diesem Gerät nicht gespeichert werden."); }
  drawTeam();
}
async function saveTeamTok() {
  const t = $("#tm-tok").value.trim();
  if (!t) return alert("Bitte zuerst einen Token eingeben.");
  if (!/^[A-Za-z0-9_\-]{20,}$/.test(t)) return alert("Das sieht nicht wie ein gültiger Token aus.");
  try {
    for (const [repo, file] of [[CFG.dataRepo, "users.json"], [CFG.guestRepo, "guests.json"]]) {
      const res = await fetch(CFG.api + `/repos/${CFG.owner}/${repo}/contents/${file}`, { cache: "no-store", headers: { "Authorization": "Bearer " + t, "Accept": "application/vnd.github+json" } });
      if (!res.ok) return alert("Mit diesem Token ist " + repo + " nicht erreichbar (Fehler " + res.status + ").");
    }
  } catch (e) { return alert("Prüfung fehlgeschlagen: " + e.message); }
  try { localStorage.setItem("kasse_teamtok", t); } catch (e) { return alert("Kann auf diesem Gerät nicht gespeichert werden."); }
  drawTeam();
}
function toggleQr() {
  const box = document.querySelector("#qr-box"), btn = document.querySelector("#qr-btn");
  if (!box) return;
  if (box.innerHTML) { box.innerHTML = ""; btn.textContent = "Token als QR-Code anzeigen"; return; }
  try {
    const qr = qrcode(0, "M");
    qr.addData(appUrl() + "#t=" + teamTok());
    qr.make();
    box.innerHTML = `<div style="background:#fff;display:inline-block;padding:10px;border-radius:12px;margin-top:12px;max-width:100%">${qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true })}</div>`;
    const svg = box.querySelector("svg"); if (svg) { svg.style.width = "min(72vw, 280px)"; svg.style.height = "auto"; svg.style.display = "block"; }
    btn.textContent = "QR-Code ausblenden";
  } catch (e) { alert("QR-Code konnte nicht erstellt werden: " + e.message); }
}

async function resetAll() {
  const days = $("#rs-days").checked, inv = $("#rs-inv").checked, bal = $("#rs-bal").checked, crd = $("#rs-crd").checked;
  if (!days && !inv && !bal && !crd) return alert("Nichts ausgewählt.");
  const what = [days && "alle Buchungen und Tagesabschlüsse", inv && "alle Rechnungen", bal && "alle Guthaben (auf 0,00 €)", crd && "Aufladeverlauf und Barkasse"].filter(Boolean).join(", ");
  const left = r2((days ? listBy(unresolved).reduce((a, x) => a + sum(x.e), 0) : 0) + (inv ? allInv.filter(i => i.status === "pending").reduce((a, i) => a + i.amount, 0) : 0));
  if (!confirm("Wirklich löschen: " + what + "?" + (left > 0 ? "\nACHTUNG: Es sind noch " + eur(left) + " offen, die damit verloren gehen." : "") + "\nDas kann nicht rückgängig gemacht werden.")) return;
  if ((prompt("Zur Bestätigung RESET eingeben:") || "").trim().toUpperCase() !== "RESET") return alert("Abgebrochen.");
  try {
    if (days) {
      const res = await gh(`/repos/${CFG.owner}/${CFG.dataRepo}/contents/days`);
      for (const f of (res || []).filter(x => x.name.endsWith(".json"))) {
        await gh(`/repos/${CFG.owner}/${CFG.dataRepo}/contents/days/${f.name}`, { method: "DELETE", body: { message: "Reset: " + f.name + " gelöscht", sha: f.sha } });
      }
    }
    if (inv) await updateJson("invoices.json", () => [], "Reset: Rechnungen gelöscht");
    if (bal) await updateJson("users.json", users => { users.forEach(u => { u.balance = 0; }); return users; }, "Reset: Guthaben auf 0");
    if (crd) {
      await updateJson("users.json", users => { users.forEach(u => { delete u.journal; }); return users; }, "Reset: Journal gelöscht");
      await updateJson("credits.json", () => [], "Reset: Aufladeverlauf gelöscht");
      await updateJson("cash.json", () => [], "Reset: Barkasse gelöscht");
    }
    await loadData();
    alert("Zurückgesetzt.");
    render();
  } catch (e) { alert("Reset fehlgeschlagen: " + e.message); }
}

// ===== BACKUP =====
// Das Repo Kasse_Backup sichert am Tag nach jedem Dienst ab 8:30 Uhr und schreibt das Ergebnis nach Kasse_data/backup.json.
// Fehlt bis 22 Uhr ein erfolgreiches Backup, warnt die App den Admin (auch wenn gar keine Rückmeldung kommt).
const BK_FROM = "2026-12-23", BK_WARN_HOUR = 22;   // erster überwachter Dienst
let bkState, bkAt = 0;   // undefined = noch nicht gelesen, null = Datei fehlt
async function loadBackupState(force) {
  if (!session || session.role !== "admin" || (!force && Date.now() - bkAt < 600000)) return;
  try { const f = await readJson("backup.json", CFG.dataRepo); bkState = f ? f.data : null; bkAt = Date.now(); } catch (e) { /* kein Netz: letzten Stand behalten */ }
}
function backupProblem() {
  if (!session || session.role !== "admin" || bkState === undefined) return "";
  const last = bkState && bkState.lastOk ? "Letztes Backup: " + dm(bkState.lastOk) + "." : "Bisher keine Rückmeldung.";
  if (bkState && bkState.ok === false) return `Das Backup vom ${dm(bkState.at)} ist fehlgeschlagen: ${bkState.error || "unbekannter Fehler"}. ${last}`;
  const now = new Date();
  for (let k = 1; k <= 10; k++) {   // letzter Dienst, dessen Backup schon da sein müsste
    const noon = new Date(now.getFullYear(), now.getMonth(), now.getDate() - k, 12), day = isoDay(noon), at = h => new Date(noon.getFullYear(), noon.getMonth(), noon.getDate() + 1, h).getTime();
    if (shiftInfoAt(noon.getTime()).date !== day || now.getTime() < at(BK_WARN_HOUR)) continue;
    return day < BK_FROM || (bkState && Date.parse(bkState.lastOk) >= at(SHIFT_END_HOUR)) ? "" : `Das Backup nach dem Dienst vom ${dLabel(day)} fehlt. ${last}`;
  }
  return "";
}

const BK_PATHS = { Kasse_data: /^((users|config|cash|credits|invoices)\.json|days\/\d{4}-\d\d-\d\d\.json)$/, Kasse_Gast_data: /^(guests|config)\.json$/ };
const bkRepo = r => `/repos/${CFG.owner}/${r}`;
async function bkSnapshot() {   // beide Datenrepos zu einem festen Stand lesen
  const out = {};
  for (const r of Object.keys(BK_PATHS)) {
    const ref = await gh(bkRepo(r) + "/git/ref/heads/main");
    if (!ref) throw new Error(r + " ist nicht erreichbar");
    const head = ref.object.sha, tree = await gh(`${bkRepo(r)}/git/trees/${head}?recursive=1`), files = {};
    const paths = tree.tree.filter(f => f.type === "blob" && BK_PATHS[r].test(f.path)).map(f => f.path);
    for (let i = 0; i < paths.length; i += 6) (await Promise.all(paths.slice(i, i + 6).map(p => readJson(p + "?ref=" + head, r)))).forEach((f, k) => {
      if (!f) throw new Error(paths[i + k] + " konnte nicht gelesen werden");
      files[paths[i + k]] = f.data;
    });
    out[r] = { head, files };
  }
  return out;
}
const bkBusy = t => { closeNotice(); showNotice(t, "Bitte warten …"); const b = document.querySelector("#notice button"); if (b) b.remove(); };
let bkFile = null;
async function makeBackup() {
  bkBusy("Backup wird erstellt");
  try {
    const snap = await bkSnapshot(), now = new Date();
    const data = { app: "kasse", format: 1, at: now.toISOString(), repos: Object.fromEntries(Object.entries(snap).map(([r, v]) => [r, v.files])) };
    bkFile = new File([JSON.stringify(data)], `Kasse_Backup_${isoDay(now)}_${hhmm(now.toISOString()).replace(":", "")}.json`, { type: "application/json" });
    closeNotice();
    showNotice("Backup fertig", `${esc(bkFile.name)}<br><button class="primary" onclick="saveBackupFile()">Datei speichern</button>`);
  } catch (e) { closeNotice(); alert("Backup fehlgeschlagen: " + e.message); }
}
async function saveBackupFile() {
  if (/iPhone|iPad|iPod/.test(navigator.userAgent) && navigator.canShare && navigator.canShare({ files: [bkFile] })) {   // iPhone: „In Dateien sichern“
    try { await navigator.share({ files: [bkFile] }); return; } catch (e) { if (e.name === "AbortError") return; }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(bkFile); a.download = bkFile.name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

let bkPlan = null;   // geprüftes Backup + aktueller Stand
function checkBackup(d) {
  const bad = t => { throw new Error(t); };
  if (!d || d.app !== "kasse" || d.format !== 1 || !d.repos) bad("Das ist keine Backup-Datei der Kasse.");
  const files = {};
  for (const r of Object.keys(BK_PATHS)) files[r] = Object.fromEntries(Object.entries(d.repos[r] || {}).filter(([p]) => BK_PATHS[r].test(p)));
  const m = files.Kasse_data, u = m["users.json"], g = files.Kasse_Gast_data["guests.json"];
  if (!Array.isArray(u) || !u.length || u.some(x => !x.github || !x.name || typeof (x.balance ?? 0) !== "number")) bad("Die Benutzer im Backup sind unvollständig.");
  if (!u.some(x => x.github === session.github && x.role === "admin")) bad("Du bist in diesem Backup kein Admin und würdest dich aussperren.");
  if (!m["config.json"] || !m["config.json"].rolls || !m["config.json"].meals) bad("Artikel und Preise fehlen im Backup.");
  for (const [p, v] of Object.entries(m)) if (p.startsWith("days/") ? !v || !Array.isArray(v.entries) : /cash|credits|invoices/.test(p) && !Array.isArray(v)) bad(p + " ist beschädigt.");
  if (!Array.isArray(g)) bad("Die Gäste fehlen im Backup.");
  return files;
}
async function pickBackup(inp) {
  const file = inp.files[0];
  inp.value = "";
  if (!file) return;
  try {
    let d; try { d = JSON.parse(await file.text()); } catch (e) { throw new Error("Die Datei ist nicht lesbar."); }
    const files = checkBackup(d);
    bkBusy("Backup wird geprüft");
    bkPlan = { at: d.at, files, cur: await bkSnapshot() };
    closeNotice();
    showBackupPlan();
  } catch (e) { closeNotice(); alert("Backup kann nicht eingespielt werden: " + e.message); }
}
function showBackupPlan() {
  const { at, files, cur } = bkPlan, N = files.Kasse_data, C = cur.Kasse_data.files;
  const ents = f => Object.keys(f).filter(p => p.startsWith("days/")).flatMap(p => f[p].entries.map(e => [p + e.user + e.createdAt, JSON.stringify([e.items, e.status])]));
  const a = new Map(ents(C)), b = new Map(ents(N)), lost = [...a.keys()].filter(k => !b.has(k)).length, back = [...b.keys()].filter(k => !a.has(k)).length, diff = [...a.keys()].filter(k => b.has(k) && a.get(k) !== b.get(k)).length;
  const cu = new Map((C["users.json"] || []).map(u => [u.github, u])), nu = new Map(N["users.json"].map(u => [u.github, u])), line = (n, t) => `<div class="row bkl"><span class="l">${esc(n)}</span><span>${t}</span></div>`;
  const users = [...new Set([...cu.keys(), ...nu.keys()])].map(k => {
    const x = cu.get(k), y = nu.get(k);
    return !y ? line(x.name, `<b class="neg">wird entfernt</b>`) : !x ? line(y.name, `<b class="pos">kommt zurück</b> · ${eur(y.balance)}`) : r2(x.balance || 0) !== r2(y.balance || 0) ? line(y.name, `${eur(x.balance)} → <b>${eur(y.balance)}</b>`) : "";
  }).join("");
  const same = ["config.json", "cash.json", "credits.json", "invoices.json"].filter(p => JSON.stringify(C[p] || []) !== JSON.stringify(N[p] || [])).map(p => ({ "config.json": "Artikel und Preise", "cash.json": "Barkasse", "credits.json": "Aufladeverlauf", "invoices.json": "Rechnungen" })[p]);
  if (JSON.stringify(cur.Kasse_Gast_data.files["guests.json"] || []) !== JSON.stringify(files.Kasse_Gast_data["guests.json"])) same.push("Gäste");
  showNotice("Backup einspielen", "");
  document.querySelector("#notice .card").innerHTML = `<h2 style="margin-top:0">Backup einspielen</h2>
    <div class="mut">Stand der Datei: <b style="color:#fff">${dm(at)}</b></div>
    ${lost || back || diff ? `${line("Buchungen gehen verloren", `<b class="${lost ? "neg" : ""}">${lost}</b>`)}${line("Buchungen kommen zurück", `<b>${back}</b>`)}${line("Buchungen ändern sich", `<b>${diff}</b>`)}` : `<div class="row"><span class="l">Buchungen sind gleich</span></div>`}
    <div class="mut" style="margin:14px 0 0"><b>Guthaben jetzt → danach</b></div>
    ${users || `<div class="row"><span class="l">Alle Guthaben sind gleich</span></div>`}
    ${same.length ? `<div class="mut" style="margin:12px 0">Wird außerdem ersetzt: ${same.join(", ")}</div>` : ""}
    <button class="bad" onclick="applyBackup()">Jetzt einspielen</button>
    <button onclick="closeNotice()">Abbrechen</button>`;
}
// Schreibt alles in einem Schritt. Wurde seit der Vorschau etwas gespeichert, lehnt GitHub ab und nichts ändert sich.
async function bkWrite(r, head, cur, files, msg) {
  const tree = [...Object.entries(files).filter(([p, v]) => JSON.stringify(v) !== JSON.stringify(cur[p])).map(([path, v]) => ({ path, mode: "100644", type: "blob", content: JSON.stringify(v, null, 2) })),
    ...Object.keys(cur).filter(p => !(p in files) && p !== "config.json").map(path => ({ path, mode: "100644", type: "blob", sha: null }))];
  if (!tree.length) return;
  const base = await gh(`${bkRepo(r)}/git/commits/${head}`);
  const t = await gh(bkRepo(r) + "/git/trees", { method: "POST", body: { base_tree: base.tree.sha, tree } });
  const c = await gh(bkRepo(r) + "/git/commits", { method: "POST", body: { message: msg, tree: t.sha, parents: [head] } });
  try { await gh(bkRepo(r) + "/git/refs/heads/main", { method: "PATCH", body: { sha: c.sha, force: false } }); }
  catch (e) {
    if (e.status === 409 || e.status === 422) throw bizErr("Inzwischen wurde etwas gebucht oder geändert. Bitte das Backup neu auswählen und die Vorschau prüfen.");
    const now = await gh(bkRepo(r) + "/git/ref/heads/main").catch(() => null);   // Antwort verloren: nachsehen, ob es gespeichert wurde
    if (!now || now.object.sha !== c.sha) throw e;
  }
}
async function applyBackup() {
  if (!bkPlan) return;
  if ((prompt("Der jetzige Stand wird ersetzt. Zur Bestätigung BACKUP eingeben:") || "").trim().toUpperCase() !== "BACKUP") return;
  const { at, files, cur } = bkPlan, msg = `Backup vom ${dm(at)} eingespielt von ${session.name}`;
  bkPlan = null;
  bkBusy("Backup wird eingespielt");
  let part = false;
  try {
    await bkWrite("Kasse_data", cur.Kasse_data.head, cur.Kasse_data.files, files.Kasse_data, msg);
    part = true;
    await bkWrite("Kasse_Gast_data", cur.Kasse_Gast_data.head, cur.Kasse_Gast_data.files, files.Kasse_Gast_data, msg);
    writeSeq++;
    await loadData();
    closeNotice(); render();
    showNotice("Backup eingespielt", `Stand vom <b>${dm(at)}</b> ist wieder aktiv.`);
  } catch (e) {
    closeNotice();
    alert((part ? "Die Hauptdaten sind eingespielt, die Gäste aber nicht: " : "Einspielen fehlgeschlagen, es wurde nichts geändert: ") + e.message);
    if (session) render();
  }
}

async function extPinReset(id) {
  const u = userBy(id);
  if (!u || !confirm("PIN von " + u.name + " zurücksetzen? Bei der nächsten Anmeldung wird eine neue PIN festgelegt.")) return;
  await act("PIN zurücksetzen", async () => { guests = await updateJson("guests.json", l => { const g = (l || []).find(x => "gast-" + x.id === id); if (!g) throw bizErr("Konto nicht gefunden."); delete g.pin; return l; }, "PIN zurückgesetzt: " + u.name, CFG.guestRepo); });
}
async function extDelete(id) {
  await act("Löschen", async () => {
    await loadGuests(true);
    const g = guests.find(x => "gast-" + x.id === id);
    if (!g) throw bizErr("Konto nicht mehr vorhanden.");
    const check = x => {
      if (gBusy(x)) throw bizErr(gName(x) + " hat noch " + eur(gOpenSum(x)) + " offen. Bitte erst kassieren, dann löschen.");
    };
    check(g);
    if (!confirm("Konto „" + gName(g) + "“ wirklich löschen?\nBisherige Buchungen bleiben in der Historie erhalten.")) return;
    guests = await updateJson("guests.json", l => { const x = (l || []).find(v => v.id === g.id); if (!x) return SKIP; check(x); return l.filter(v => v.id !== g.id); }, "Konto gelöscht: " + gName(g), CFG.guestRepo) || [];
  });
}

async function renderAdmin() {
  const main = document.querySelector("#main");
  main.innerHTML = `<h2>Admin</h2>${loading("Lade …")}`;
  const usersFile = await readJson("users.json");
  const users = (usersFile ? usersFile.data : []).filter(u => u.role !== "guest").sort((a, b) => (a.name || "").localeCompare(b.name || "", "de"));
  window._adminUsers = users;
  await Promise.all([loadGuestTok(), loadBackupState(true)]);

  main.innerHTML = `
    <h2>Admin</h2>
    <details class="card ud"><summary>${si("group")}<span class="un">Benutzer</span></summary>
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
    <details class="card ud"><summary>${si("school")}<span class="un">NFS-Schüler &amp; Dauergäste</span></summary>
      ${extUsers().map(u => `<details class="ud sub-ud"><summary><span class="un">${esc(u.name)}</span><span class="ub">${eur(u.open)} offen</span></summary>
        <button onclick="extPinReset('${esc(u.github)}')">PIN zurücksetzen</button>
        <button class="bad" onclick="extDelete('${esc(u.github)}')">Konto löschen</button></details>`).join("") || `<div class="mut">Noch keine. Sie legen ihr Konto selbst über den Gast-QR-Code an.</div>`}
    </details>
    <details class="card ud">
      <summary>${si("key")}<span class="un">Gastzugang Token</span></summary>
      <div class="mut" style="margin:-6px 0 8px">Eigener Token (fine-grained, nur <b>${CFG.guestRepo}</b>, Contents: Read and write). Den Gast-QR-Code zeigt der Kassierer im Tab Kasse. Gäste gelten bis zum Schichtende (Folgetag 08:00), gerechnet ab Anmeldung.</div>
      ${window._gtokErr ? tokState(false, "Gast-Token konnte nicht geladen werden") : window._gtok ? tokState(true, "Gast-Token hinterlegt") + `<button class="bad" onclick="removeGuestTok()">Token entfernen</button>` : tokState(false, "Kein Gast-Token hinterlegt") + `<input id="gt-tok" type="password" placeholder="github_pat_…" autocomplete="off">
      <button class="primary" onclick="saveGuestTok()">Gast-Token speichern</button>`}
    </details>
    <details class="card ud">
      <summary>${si("qr")}<span class="un">Zugang für Dienstgruppe</span></summary>
      <div class="mut" style="margin:-6px 0 8px">Wer den Code scannt, bekommt den Token auf sein Gerät und meldet sich danach nur mit Name und PIN an. Zeige ihn nur Kollegen, die Zugang erhalten sollen.</div>
      <div id="team-box">${teamHtml()}</div>
    </details>
    <details class="card ud">
      <summary>${si("db")}<span class="un">Backup</span></summary>
      <div class="mut" style="margin:-6px 0 8px">${backupProblem() ? `<b class="neg">⚠ ${esc(backupProblem())}</b>` : bkState && bkState.lastOk ? `Letztes automatisches Backup: <b style="color:#fff">${dm(bkState.lastOk)}</b>${bkState.count ? ` · ${bkState.count} vorhanden` : ""} ✔` : "Noch keine Rückmeldung vom automatischen Backup."}<br>Läuft am Tag nach jedem Dienst ab 8:30 Uhr, je nach GitHub auch später.</div>
      <button class="primary" onclick="makeBackup()">Backup herunterladen</button>
      <button onclick="document.querySelector('#bk-file').click()">Backup einspielen …</button>
      <input type="file" id="bk-file" accept=".json,application/json" hidden onchange="pickBackup(this)">
      <div class="mut" style="margin-top:8px">Die Datei enthält Namen, Guthaben und Handynummern. Bitte nicht weitergeben.</div>
    </details>
    <details class="card ud">
      <summary>${si("reset")}<span class="un">Zurücksetzen</span></summary>
      <div class="mut" style="margin:-6px 0 8px">Löscht endgültig. Wähle, was zurückgesetzt werden soll.</div>
      <label class="chk"><input type="checkbox" id="rs-days" checked> Alle Buchungen &amp; Tagesabschlüsse</label>
      <label class="chk"><input type="checkbox" id="rs-inv" checked> Alle Rechnungen</label>
      <label class="chk"><input type="checkbox" id="rs-bal" checked> Alle Guthaben auf 0,00 €</label>
      <label class="chk"><input type="checkbox" id="rs-crd" checked> Aufladeverlauf &amp; Barkasse</label>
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
    let ok = false, off = null;
    try { ok = await restoreGuest(); } catch (e) { off = e; }
    busyN--; hideBusy();
    if (off) return renderOffline(off);
    if (ok) { guestMode = true; return render(); }
    if (guestMode) return render();
  }
  const t = storedToken();
  let n = "", p = "";
  try { n = localStorage.getItem("kasse_user") || ""; p = localStorage.getItem("kasse_pin") || ""; } catch (e) {}
  if (!t || !n || !p) return render();
  try {
    await establishSession(t, n, p);
  } catch (e) {
    session = null;
    if (e.net && e.status !== 401) return renderOffline(e);   // nur keine Verbindung: angemeldet bleiben
  }
  render();
}
function renderOffline(e) {
  document.querySelector("#app").innerHTML = `
    <div class="login">
      <img class="logo" src="wappen.png" alt="Feuerwache 10">
      <h1>Essensliste FRW 10/1</h1>
      <div class="card warnbox" style="margin-top:18px"><b>Gerade nicht erreichbar</b><div class="mut" style="margin-top:4px">${esc(e.message)}</div></div>
      <button class="primary" onclick="location.reload()">Erneut versuchen</button>
      <div class="ver">Version ${VERSION}</div>
    </div>`;
}

window.onload = boot;
