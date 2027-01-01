// sync.js - the ONLY file that knows about Firebase.
// To switch to another service later, only this file needs to change.
//
// STEP: paste your Firebase settings between the braces below, then commit.
// (These settings are not secret. Your data is protected by the Firestore rules.)
const FIREBASE_CONFIG = {
  apiKey: "AIzaSyAtjKsB_qWEwq5Vgu2rQCYG4beEJvvjIjY",
  authDomain: "food-logistics-86cd0.firebaseapp.com",
  projectId: "food-logistics-86cd0",
  storageBucket: "food-logistics-86cd0.firebasestorage.app",
  messagingSenderId: "964940342105",
  appId: "1:964940342105:web:a962d7661e8f993f312248"
};

const SDK = "https://www.gstatic.com/firebasejs/10.14.1/";
// "data" holds the spreadsheets (forms); each one syncs as its own document, like a list.
// "planner" holds plans: a schedule or a floor plan; their settings travel in "x"
const SECTIONS = { food: "lists", todo: "tlists", logistics: "llists", ideas: "ilists", data: "dlists", planner: "plists", budget: "blists", dog: "klists" };
// the names an empty starter list gets (Finnish now, English in older versions)
const DEFAULT_NAME = { food: ["Ostokset", "Groceries"], todo: ["Tehtävät", "To do"], logistics: ["Mukaan", "To take"], ideas: ["Ideat", "Ideas"], data: [], planner: [], budget: [], dog: [] };

const A = () => window.FLApp; // hooks provided by the app (index.html)
let fb = null, db = null, auth = null, uid = null, user = null;
let space = null, role = "owner", members = [], ownerEmail = ""; // whose lists we use, and who may share them
let meta = null, unsubs = [], timer = null, pushing = false, again = false;
// gen goes up every time the account or the lists in use change, so work started for the earlier ones stops
let gen = 0, listening = false, starting = false, fails = 0, shareOk = false, imgsPulled = false;
// a change made while signed out (it cannot reach the cloud yet)
let changedSignedOut = false, retryTimer = null;
// changes that exist only on this device so far
const unsent = () => !!timer || changedSignedOut || !!(meta && Object.values(meta.docs).some(m => m.dirty));
// is anything on this device not yet confirmed by the cloud? Worked out from what is actually unsent, not remembered.
function unsaved() {
  if (!uid) return changedSignedOut;
  return !!timer || pushing || waiting || !listening && changedSignedOut || !!(meta && Object.values(meta.docs).some(m => m.dirty));
}
let seen = {}, waiting = false; // which collections have arrived from the cloud since sync started
let status = { state: "off", msg: "", email: "", last: null };
const configured = () => !!(FIREBASE_CONFIG.apiKey && FIREBASE_CONFIG.projectId);

function setStatus(state, msg) {
  status = { ...status, state, msg: msg || "", email: user ? (user.email || "") : "" };
  if (state === "ok") status.last = Date.now();
  if (A() && A().onStatus) A().onStatus();
}

// a write the cloud never answers (the phone's connection stuck after sleep) used to leave "Tallennetaan…" on for good
function timed(pr, ms) { let t; return Promise.race([pr, new Promise((_, rej) => { t = setTimeout(() => { const e = new Error("Pilvi ei vastannut ajoissa. Yritetään uudelleen."); e.code = "timeout"; rej(e); }, ms || 20000); })]).finally(() => clearTimeout(t)); }
// is this only the connection? Then nothing is wrong with the data, and trying again later is enough
function isNet(e) { return /^timeout$|unavailable|deadline-exceeded|network-request-failed/.test((e && (e.code || "")) + "") || /client is offline|Failed to fetch|Failed to get document|dynamically imported module|Importing a module/i.test((e && e.message) || ""); }
function nice(e) {
  const c = (e && (e.code || "")) + "";
  if (c.indexOf("permission-denied") >= 0) return role === "member" ? "Sinulla ei ole enää pääsyä näihin jaettuihin listoihin. Käytä alla olevaa painiketta \"Lopeta jaettujen listojen käyttö\"." : "Ei käyttöoikeutta. Tarkista Firestoren säännöt.";
  if (c.indexOf("unauthorized-domain") >= 0) return "Tämä verkko-osoite ei ole Firebasen sallituissa verkkotunnuksissa.";
  if (isNet(e)) return "Ei yhteyttä pilveen. Muutokset ovat tallessa tällä laitteella ja lähtevät, kun yhteys palaa.";
  if (c.indexOf("resource-exhausted") >= 0) return "Pilven päiväkiintiö on täynnä. Yritetään myöhemmin uudelleen.";
  if (/longer than \d+ bytes|maximum (allowed )?size/i.test((e && e.message) || "")) return "Yksi lista tai kuva on liian suuri tallennettavaksi pilveen.";
  if (c.indexOf("popup-closed") >= 0 || c.indexOf("cancelled-popup") >= 0) return "Kirjautumisikkuna suljettiin.";
  if (c.indexOf("popup-blocked") >= 0) return "Selain esti kirjautumisikkunan.";
  if (c.indexOf("user-mismatch") >= 0) return "Valitse sama Google-tili, jolla olet kirjautunut sovellukseen.";
  return (e && e.message) ? e.message : "Tuntematon virhe";
}

// ---- what we remember about each document between visits ----
const newMeta = () => ({ docs: {}, imgs: {}, init: false, v: 2 });
const metaKey = () => "fl-sync-meta-v1-" + (space || uid);
function loadMeta() {
  try {
    const m = JSON.parse(localStorage.getItem(metaKey()));
    if (m && m.docs) {
      if (!m.v) {
        // older versions did not take the history of done tasks from the cloud: join what each device has, once
        const x = m.docs["misc/main"];
        if (x && x.json) try { const o = JSON.parse(x.json); o.tdone = []; x.json = JSON.stringify(o); } catch (e) {}
        m.v = 2;
      }
      return m;
    }
  } catch (e) {}
  return newMeta();
}
// What was sent is remembered only once the data itself is safely in this device's own storage. Otherwise an older copy
// here could look like a new change at the next start and replace the newer one in the cloud.
function saveMeta() {
  if (A().persist && !A().persist()) return;
  try { localStorage.setItem(metaKey(), JSON.stringify(meta, (k, v) => k === "dirty" || k === "sents" || k === "check" ? undefined : v)); } catch (e) {}
}
// which lists (whose) the data on this device belongs to; when it changes, the data is joined, never compared
const SPKEY = "fl-state-space-v1";
const stateSpace = v => { try { if (v) localStorage.setItem(SPKEY, v); return localStorage.getItem(SPKEY); } catch (e) { return null; } };

// ---- the data shape: one cloud document per list, plus one for the rest ----
// An empty starter list (l.st: the app made it because a section must have one) stays on this device until it is used.
// Otherwise every device would send its own, and there would be two of them.
function starter(l, sec) {
  if (!l.st) return false;
  if (!(l.items || []).length && DEFAULT_NAME[sec].indexOf(l.name) >= 0) return true;
  delete l.st; return false;
}
// The numbers are kept as they came from the cloud as long as the tabs stand in that order: numbering them again here
// would look like a move made on this device and be sent back, mixing up a move that is still arriving.
function number(arr) {
  arr.forEach((l, i) => { if (typeof l.o !== "number") l.o = i ? arr[i - 1].o + 1 : 0; });
  if (!arr.every((l, i) => !i || l.o >= arr[i - 1].o)) arr.forEach((l, i) => { l.o = i; });
}
function localDocs() {
  const st = A().state, docs = {};
  // o = the list's place in its row of tabs, so the order you choose reaches your other devices
  for (const sec in SECTIONS) {
    const arr = st[SECTIONS[sec]] || [];
    number(arr);
    arr.forEach(l => { if (starter(l, sec)) return; const d = { sec, name: l.name, items: l.items, o: l.o }; if (l.x) d.x = l.x; docs["lists/" + l.id] = d; });
  }
  docs["misc/main"] = { meals: st.meals, stock: st.stock, places: st.places, moves: st.moves, recipes: st.recipes || [], rsecs: st.rsecs || [], seeded: st.seeded || [], stockLinks: st.stockLinks || [], tquick: st.tquick || [], lquick: st.lquick || [], tqcats: st.tqcats || [], tdone: st.tdone || [] };
  return docs;
}

// When was something last changed by hand on this device? (index.html writes this on every save)
function lastEdit() { try { return +localStorage.getItem("fl-edited-v1") || 0; } catch (e) { return 0; } }
// The time a local change gets: the time of the last real edit, never "now" just because the app
// changed how it stores things. So a stale copy on this device can't outrank newer changes from other devices.
function stamp(m) { return Math.min(Date.now(), Math.max(lastEdit(), (m.u || 0) + 1)); }

// find what changed on this device since the last sync
function scan() {
  const L = localDocs();
  for (const id in L) {
    const json = JSON.stringify(L[id]);
    const m = meta.docs[id] || (meta.docs[id] = { json: null, u: 0, dirty: null, del: false });
    if (m.del || json !== m.json && !same(L[id], m.json ? JSON.parse(m.json) : null)) {
      if (!m.dirty || m.dirty.json !== json || m.dirty.del) m.dirty = { json, u: stamp(m), del: false };
    } else m.dirty = null;
  }
  for (const id in meta.docs) {
    if (id in L) continue;
    const m = meta.docs[id];
    if (m.del) { m.dirty = null; continue; }
    if (!m.dirty || !m.dirty.del) m.dirty = { json: null, u: stamp(m), del: true };
  }
}

const toDataUrl = b => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(b); });

// pictures this device has no copy of, or that the cloud won't take: the list itself is sent without waiting for them
const imgSkip = new Set();
const imgLeft = items => (items || []).flatMap(it => it.images || []).filter(id => !meta.imgs[id] && !imgSkip.has(id));
// a list's pictures: its rows', and the list's own (a dog's profile picture is in x.images)
const withX = l => (l.items || []).concat(l.x && Array.isArray(l.x.images) ? [l.x] : []);
async function pushImages(items) {
  let err = null; const to = space, mt = meta;
  for (const id of imgLeft(items)) {
    const b = await A().images.get(id).catch(() => null);
    if (!b) { imgSkip.add(id); continue; }
    try { await timed(fb.setDoc(fb.doc(db, "users", to, "images", id), { d: await toDataUrl(b) }), 60000); mt.imgs[id] = 1; }
    catch (e) { if (isNet(e) || e.code === "timeout") throw e; imgSkip.add(id); err = e; }
  }
  return err;
}

function pullImages(items) {
  const from = space;
  items.forEach(it => (it.images || []).forEach(async id => {
    try {
      if (await A().images.get(id)) return;
      const s = await fb.getDoc(fb.doc(db, "users", from, "images", id));
      if (s.exists()) {
        const b = await (await fetch(s.data().d)).blob();
        await A().images.put(id, b);
        meta.imgs[id] = 1;
      }
    } catch (e) {}
  }));
}

// ---- sending: each document is read, joined and written in one step (a transaction) ----
// If the cloud's copy is not the one this device last saw, another device has changed it: those changes are joined
// in here first, and only then is the result written. So a write can never wipe what another device added.
function landed(m, sent) {
  if (sent.u > m.u) { m.json = sent.json; m.u = sent.u; m.del = sent.del; }
  if (m.dirty && m.dirty.json === sent.json && m.dirty.del === sent.del) m.dirty = null;
}
// is this cloud copy one we already know: our own write, or the version we last agreed on?
function known(id, m, data) {
  const parts = id.split("/"), eq = json => !!json && sameDoc(JSON.parse(json), JSON.parse(remoteJson(parts, data)));
  const own = (m.sents || []).find(x => x.u === data.u && x.del === !!data.deleted && (x.del || eq(x.json)));
  if (own) { landed(m, own); return true; }
  if (data.deleted) { if (!m.del) return false; m.u = Math.max(m.u, data.u); return true; }
  return m.u === data.u && !m.del && eq(m.json);
}
async function send(id) {
  const g = gen, m = meta.docs[id], parts = id.split("/"), ref = fb.doc(db, "users", space, parts[0], parts[1]);
  let imgErr = null;
  for (let n = 0; n < 8; n++) {
    if (parts[0] === "lists" && m.dirty && !m.dirty.del) imgErr = await pushImages(withX(JSON.parse(m.dirty.json))) || imgErr;
    let r = null;
    await timed(fb.runTransaction(db, async tx => {
      r = {};
      const s = await tx.get(ref);
      if (g !== gen) return;
      const cur = s.exists() ? unnest(s.data()) : null;
      if (cur && !known(id, m, cur)) { r.cloud = cur; return; }
      scan();
      const d = m.dirty;
      if (!d || d.del && cur && cur.deleted) return;
      if (parts[0] === "lists" && !d.del && imgLeft(JSON.parse(d.json).items).length) { r.imgs = true; return; }
      const sent = { u: Math.max(Date.now(), ((cur && cur.u) || 0) + 1), json: d.json, del: d.del };
      m.sents = (m.sents || []).concat(sent).slice(-8);
      // u: the version, always growing. t: when the change was made. v: written by a version that knows every part of misc
      const extra = { deleted: d.del, u: sent.u, t: d.u, v: 2 };
      tx.set(ref, d.del ? extra : { ...nest(JSON.parse(d.json), false), ...extra });
      r.sent = sent;
    }));
    if (g !== gen) return;
    if (r.cloud) { take([[id, r.cloud]]); continue; }
    if (r.imgs) continue;
    if (r.sent) landed(m, r.sent);
    m.check = false;
    if (imgErr) throw imgErr;
    return;
  }
  throw new Error("Toinen laite muuttaa samaa listaa juuri nyt. Yritetään uudelleen.");
}

// Safety check before sending: changes that look like this device lost its data, not like something you did.
// Lists are deleted one at a time, so half of them (at least 3) going at once, or the meals, recipes, places, quick
// picks and done tasks all emptying at once, is not sent. The cloud's copy is fetched back to this device instead.
function suspicious() {
  const bad = [];
  const lists = Object.keys(meta.docs).filter(id => id.indexOf("lists/") === 0 && meta.docs[id].json && !meta.docs[id].del);
  const dels = lists.filter(id => meta.docs[id].dirty && meta.docs[id].dirty.del);
  if (dels.length >= 3 && dels.length >= lists.length * 0.5) bad.push(...dels);
  const mm = meta.docs["misc/main"];
  if (mm && mm.json && mm.dirty && !mm.dirty.del) {
    try {
      const n = o => ["meals", "recipes", "places", "tdone", "tquick", "stock"].reduce((a, f) => a + ((o && o[f]) || []).length, 0);
      if (n(JSON.parse(mm.json)) >= 5 && n(JSON.parse(mm.dirty.json)) === 0) bad.push("misc/main");
    } catch (e) {}
  }
  return bad;
}
async function refetch(ids) {
  let changed = false;
  for (const id of ids) {
    const m = meta.docs[id], parts = id.split("/");
    let snap;
    // if the cloud can't be reached now, nothing is sent: everything stays as it was and is tried again later
    try { snap = await timed(fb.getDocFromServer(fb.doc(db, "users", space, parts[0], parts[1])), 30000); }
    catch (e) { m.dirty = null; throw e; }
    m.dirty = null; m.sents = [];
    if (!snap.exists()) { m.json = null; m.del = true; continue; } // not in the cloud either: nothing to bring back
    m.json = null; m.u = 0; m.del = false;
    changed = applyRemote(id, unnest(snap.data())) || changed;
  }
  settle();
  if (changed) A().afterRemote();
  saveMeta();
  if (A().toast) A().toast("Pilvessä olevat tiedot palautettiin tälle laitteelle (" + ids.length + "), koska ne olivat kadonneet täältä yhtäkkiä.", 7000);
}

// send local changes to the cloud
async function push() {
  if (!uid) return;
  // Never send anything before the cloud's current data has arrived; otherwise an old copy here could replace newer data.
  if (!(listening && seen.lists && seen.misc)) { waiting = true; if (listening) { scan(); if (A().onStatus) A().onStatus(); } return; }
  if (pushing) { again = true; return; }
  pushing = true;
  const g = gen; let err = null;
  try {
    do {
      again = false; err = null;
      scan();
      const bad = suspicious();
      if (bad.length) { await refetch(bad); scan(); }
      const todo = Object.keys(meta.docs).filter(id => meta.docs[id].dirty || meta.docs[id].check);
      if (todo.some(id => meta.docs[id].dirty)) setStatus("syncing");
      // a few at a time; one that fails doesn't hold back the others
      const work = async () => { while (todo.length && g === gen && !(err && isNet(err))) { try { await send(todo.shift()); } catch (e) { err = err || e; } } };
      await Promise.all([work(), work(), work(), work()]);
      if (g === gen) saveMeta();
    } while (again && g === gen);
  } catch (e) { err = e; }
  pushing = false;
  if (g !== gen) { if (listening) push(); return; }
  if (!err) { fails = 0; setStatus("ok"); return; }
  setStatus("error", nice(err));
  // a failed save (often the phone dropping the network while the app goes to the background) is tried again
  retry();
}
function retry() { clearTimeout(retryTimer); retryTimer = setTimeout(kick, Math.min(60000, 5000 * Math.pow(1.6, fails++))); }
// get going again from wherever things stopped: loading the service, connecting, or sending
function kick(manual) {
  clearTimeout(retryTimer);
  if (!configured()) return;
  if (!fb) { boot(manual === true); return; }
  if (!uid || starting) return;
  if (!listening) { start(); return; }
  // still waiting for the first answer: reach for the network again now instead of at the next automatic try
  if (manual === true && !(seen.lists && seen.misc)) fb.disableNetwork(db).then(() => fb.enableNetwork(db)).catch(() => {});
  push();
}

// ---- merging: changes made on two devices are combined, not one copy replacing the other ----
// b = the version both devices last agreed on, l = this device, r = the cloud.
// Something added on either side is kept; something removed on one side and untouched on the other goes; when both
// changed the same thing, the parts of it are combined, and for the same part the newer side wins (prefer = this device).
// The cloud gives an object's fields back in its own order, so comparing never looks at the order.
function canon(v) {
  if (Array.isArray(v)) return "[" + v.map(x => canon(x === undefined ? null : x)).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}";
  return String(JSON.stringify(v));
}
const same = (a, b) => a === b || canon(a) === canon(b);
const sameDoc = (a, b) => same({ ...a, o: 0 }, { ...b, o: 0 }); // o is only the place in the row of tabs
const isObj = v => !!v && typeof v === "object" && !Array.isArray(v);
const keyed = (a, key) => Array.isArray(a) && a.every(x => key ? isObj(x) && x[key] !== undefined : typeof x === "string") && new Set(a.map(x => key ? x[key] : x)).size === a.length;
const texts = a => Array.isArray(a) && a.every(x => typeof x === "string");
function mergeVal(b, l, r, prefer, dropped) {
  if (same(l, r) || same(r, b)) return l;
  if (same(l, b)) return r;
  if (keyed(l, "id") && keyed(r, "id") && keyed(b || [], "id")) return mergeArr(b || [], l, r, "id", prefer, dropped);
  // a table row's cells: each cell on its own
  if (texts(b) && texts(l) && texts(r) && l.length === r.length && b.length === l.length) return l.map((x, i) => x === r[i] || r[i] === b[i] ? x : x === b[i] ? r[i] : prefer ? x : r[i]);
  if (isObj(l) && isObj(r)) {
    const bb = isObj(b) ? b : {}, o = {};
    new Set(Object.keys(l).concat(Object.keys(r))).forEach(k => {
      const v = k === "images" && keyed(l[k], null) && keyed(r[k], null) ? mergeArr(bb[k] || [], l[k], r[k], null, prefer) : mergeVal(bb[k], l[k], r[k], prefer);
      if (v !== undefined) o[k] = v;
    });
    return o;
  }
  return prefer ? l : r;
}
function mergeArr(b, l, r, key, prefer, dropped) {
  if (!key) { l = [...new Set(l)]; r = [...new Set(r)]; }
  else if (!keyed(b, key) || !keyed(l, key) || !keyed(r, key)) return same(l, b) ? r : same(r, b) ? l : prefer ? l : r;
  const K = x => key ? x[key] : x, map = a => new Map(a.map(x => [K(x), x])), bm = map(b), lm = map(l), rm = map(r);
  const out = new Map();
  new Set([...rm.keys(), ...lm.keys()]).forEach(k => {
    const bx = bm.get(k), lx = lm.get(k), rx = rm.get(k), one = lx === undefined ? rx : lx;
    if (lx !== undefined && rx !== undefined) out.set(k, mergeVal(bx, lx, rx, prefer));
    else if (bx === undefined || !same(bx, one)) out.set(k, one); // added on one side, or changed there while the other removed it
    else if (lx !== undefined && dropped) dropped.push(lx);
  });
  // the order: from the side that changed it (the cloud's when neither or both did), the other side's new things after the one they followed
  const order = a => a.map(K).filter(k => bm.has(k) && lm.has(k) && rm.has(k)).join("\n");
  const mine = order(l) !== order(b) && (prefer || order(r) === order(b)), P = mine ? l : r, Q = mine ? r : l;
  const ks = P.map(K).filter(k => out.has(k));
  Q.forEach((x, i) => {
    const k = K(x); if (!out.has(k) || ks.indexOf(k) >= 0) return;
    let at = 0;
    for (let j = i - 1; j >= 0; j--) { const p = ks.indexOf(K(Q[j])); if (p >= 0) { at = p + 1; break; } }
    ks.splice(at, 0, k);
  });
  return ks.map(k => out.get(k));
}
// Put v into t without replacing t's objects: the screen's rows and an open edit hold on to them, so what is
// written next must go to the same objects that are saved.
function into(t, v) {
  if (t === v || same(t, v)) return t;
  if (Array.isArray(t) && Array.isArray(v)) {
    const ids = keyed(t, "id") && keyed(v, "id"), old = ids ? new Map(t.map(x => [x.id, x])) : null;
    const next = v.map((x, i) => ids ? (old.has(x.id) ? into(old.get(x.id), x) : x) : i < t.length ? into(t[i], x) : x);
    t.length = 0; next.forEach(x => t.push(x));
    return t;
  }
  if (isObj(t) && isObj(v)) {
    Object.keys(t).forEach(k => { if (!(k in v)) delete t[k]; });
    Object.keys(v).forEach(k => { t[k] = into(t[k], v[k]); });
    return t;
  }
  return v;
}
const MISC_FIELDS = [["meals", "id"], ["stock", null], ["places", "id"], ["moves", "id"], ["recipes", "id"], ["rsecs", "id"], ["seeded", null], ["stockLinks", "name"], ["tquick", "id"], ["lquick", "id"], ["tqcats", "id"], ["tdone", "id"]];
function remoteJson(parts, data) {
  if (parts[0] === "lists") { const d = { sec: data.sec, name: data.name, items: data.items || [], o: data.o }; if (data.x) d.x = data.x; return JSON.stringify(d); }
  const o = {}; MISC_FIELDS.forEach(([f]) => { o[f] = data[f] || []; }); return JSON.stringify(o);
}
function sortTabs(arr) {
  const key = x => typeof x.o === "number" ? x.o : 1e6;
  const sorted = arr.slice().sort((a, b) => key(a) - key(b) || (a.id < b.id ? -1 : 1));
  arr.splice(0, arr.length, ...sorted);
}
// Firestore cannot store a list directly inside a list (a schedule's days are [[from, to], ...]).
// On the way up such an inner list is wrapped as {_a: [...]}, and unwrapped on the way down.
function nest(v, inList) {
  if (Array.isArray(v)) { const a = v.map(x => nest(x, true)); return inList ? { _a: a } : a; }
  if (v && typeof v === "object") { const o = {}; for (const k in v) o[k] = nest(v[k], false); return o; }
  return v;
}
function unnest(v) {
  if (Array.isArray(v)) return v.map(unnest);
  if (v && typeof v === "object") {
    const ks = Object.keys(v);
    if (ks.length === 1 && ks[0] === "_a" && Array.isArray(v._a)) return v._a.map(unnest);
    const o = {}; for (const k of ks) o[k] = unnest(v[k]); return o;
  }
  return v;
}

// take a cloud document into this device: joined with what has been changed here since the last common version.
// Returns whether this device's data changed. Several documents can arrive together; settle() finishes them.
function applyRemote(id, data) {
  const m = meta.docs[id] || (meta.docs[id] = { json: null, u: 0, dirty: null, del: false });
  const st = A().state, parts = id.split("/");
  if (known(id, m, data)) return false;
  let base = null;
  try { base = m.json ? JSON.parse(m.json) : null; } catch (e) {}
  const rem = JSON.parse(remoteJson(parts, data));
  // for something both sides changed: was the change here made later than the one in the cloud?
  const prefer = (m.dirty ? m.dirty.u : base ? 0 : lastEdit()) >= (data.t || data.u);
  const agreed = json => { m.u = data.u; m.json = json; m.del = !!data.deleted; };
  if (parts[0] === "lists") {
    const lid = parts[1], secs = Object.values(SECTIONS), key = secs.find(k => st[k].some(l => l.id === lid)), l = key && st[key].find(x => x.id === lid);
    if (data.deleted) {
      const touched = l && base && !sameDoc(base, { sec: base.sec, name: l.name, items: l.items, ...(l.x ? { x: l.x } : {}) });
      agreed(null);
      if (!l) { m.dirty = null; return false; }
      if (touched) return false; // changed here while it was deleted elsewhere: the list stays, and is sent again
      if ((l.items || []).length && A().keepRemoved) A().keepRemoved(sectionOf(key), l, l.items);
      st[key] = st[key].filter(x => x.id !== lid); m.dirty = null;
      return true;
    }
    const arr = st[SECTIONS[data.sec]];
    if (!arr) return false; // a section this version doesn't know
    if (!l) {
      if (m.dirty && m.dirty.del && prefer) { agreed(JSON.stringify(rem)); return false; } // deleted here, later than that change
      const nl = { id: lid, name: rem.name, items: rem.items }; if (rem.x) nl.x = rem.x; if (typeof rem.o === "number") nl.o = rem.o;
      arr.push(nl); agreed(JSON.stringify(rem)); unsorted.add(SECTIONS[data.sec]); pullImages(withX(nl)); return true;
    }
    const was = canon([l.name, l.items, l.x, l.o]), b = base || {}, dropped = [], moved = base && l.o !== b.o;
    const items = mergeVal(b.items || [], l.items || [], rem.items, prefer, dropped), x = mergeVal(b.x, l.x, rem.x, prefer);
    // keep a copy of rows this download removes, so they can be put back from Settings
    if (dropped.length && A().keepRemoved) A().keepRemoved(data.sec, l, dropped);
    l.name = mergeVal(b.name, l.name, rem.name, prefer);
    l.items = into(l.items || [], items);
    if (x) l.x = l.x ? into(l.x, x) : x; else delete l.x;
    if (!moved && typeof rem.o === "number" && l.o !== rem.o) { l.o = rem.o; unsorted.add(SECTIONS[data.sec]); }
    agreed(JSON.stringify(rem));
    pullImages(withX(l));
    return was !== canon([l.name, l.items, l.x, l.o]);
  }
  let changed = false;
  MISC_FIELDS.forEach(([f, key]) => {
    if (!Array.isArray(data[f])) return; // sent by an older version of the app that doesn't know this part
    // versions before v2 sent an empty or old history of done tasks: never remove anything because of them
    const b = base && !(f === "tdone" && !(data.v >= 2)) ? base[f] || [] : [];
    const v = mergeArr(b, st[f] || [], rem[f], key, prefer);
    if (!same(v, st[f] || [])) { st[f] = into(st[f] || [], v); changed = true; }
  });
  agreed(JSON.stringify(rem));
  return changed;
}
const sectionOf = key => Object.keys(SECTIONS).find(k => SECTIONS[k] === key);
// after a batch: put the tabs in the cloud's order
const unsorted = new Set();
function settle() {
  const st = A().state;
  unsorted.forEach(k => sortTabs(st[k])); unsorted.clear();
  // a real list has arrived: the empty starter is no longer needed
  for (const sec in SECTIONS) { const k = SECTIONS[sec], real = st[k].filter(l => !starter(l, sec)); if (real.length && real.length < st[k].length) st[k] = real; }
  scan();
}
// take cloud documents ([id, data]) in and show them
function take(docs) {
  scan(); // changes made here and not sent yet count as changes, with the time they were made
  let changed = false;
  docs.forEach(([id, data]) => { changed = applyRemote(id, data) || changed; });
  settle();
  if (changed) A().afterRemote();
  if (docs.length) saveMeta();
  return changed;
}

async function readCloud(sp) {
  const cloud = [];
  for (const col of ["lists", "misc"]) {
    // straight from the server: without a connection this must fail, not look like an empty cloud
    const s = await timed(fb.getDocsFromServer(fb.collection(db, "users", sp, col)), 30000);
    s.forEach(d => cloud.push([col + "/" + d.id, unnest(d.data())]));
  }
  return cloud;
}
// first time on this device (or with these lists): join what is already in the cloud without wiping anything real
async function initialSync() {
  const g = gen, cloud = await readCloud(space);
  if (g !== gen) return;
  if (cloud.length) {
    const st = A().state, has = new Set(cloud.map(c => c[0]));
    for (const sec in SECTIONS) st[SECTIONS[sec]] = st[SECTIONS[sec]].filter(l => !(l.items.length === 0 && DEFAULT_NAME[sec].indexOf(l.name) >= 0 && !has.has("lists/" + l.id)));
    // the app's own starter (an empty "Kaskimaa" place) is not your data: never add it to the cloud's
    if (has.has("misc/main")) st.places = st.places.filter(x => !(x.name === "Kaskimaa" && !(x.items || []).length));
    // lists that only this device has go after the cloud's own
    for (const sec in SECTIONS) st[SECTIONS[sec]].forEach((l, i) => { if (!has.has("lists/" + l.id)) l.o = 1000 + i; });
    cloud.forEach(([id, data]) => applyRemote(id, data));
    settle();
  }
  A().afterRemote();
  meta.init = true; stateSpace(space); saveMeta();
}

function unlisten() { unsubs.forEach(f => f()); unsubs = []; listening = false; }
// live updates from other devices
function listen() {
  unlisten(); listening = true; imgsPulled = false;
  const g = gen;
  ["lists", "misc"].forEach(col => {
    unsubs.push(fb.onSnapshot(fb.collection(db, "users", space, col), { includeMetadataChanges: true }, snap => {
      if (g !== gen) return;
      const docs = [];
      snap.docChanges().forEach(c => {
        if (c.type === "removed" || c.doc.metadata.hasPendingWrites) return;
        const id = col + "/" + c.doc.id, data = unnest(c.doc.data()), m = meta.docs[id];
        // older than what we already have: a late message, or another device whose clock is behind. Ask the cloud which it is.
        if (m && data.u < m.u) { if (!known(id, m, data)) { m.check = true; waiting = waiting || !pushing; again = true; } return; }
        docs.push([id, data]);
      });
      if (docs.length) take(docs);
      // only the server's own answer counts as "the cloud's current data has arrived", not an empty memory without a connection
      if (snap.metadata.fromCache) { if (!(seen.lists && seen.misc)) setStatus("error", nice({ code: "unavailable" })); return; }
      seen[col] = true;
      if (!(seen.lists && seen.misc)) return;
      if (!imgsPulled) { imgsPulled = true; Object.values(SECTIONS).forEach(k => A().state[k].forEach(l => pullImages(withX(l)))); }
      scan();
      if (waiting || Object.values(meta.docs).some(m => m.dirty)) { waiting = false; push(); }
      else if (!pushing && status.state !== "ok") { fails = 0; setStatus("ok"); }
    }, e => { if (g !== gen) return; unlisten(); setStatus("error", nice(e)); retry(); }));
  });
}

const spaceKey = () => "fl-space-v1-" + uid;
const declinedKey = () => "fl-declined-v1-" + uid;
let invites = []; // people who have invited this account: [{ id, email }]

// Owners whose invitation was turned down on this device (asked once each, not again)
function getDeclined() {
  try { const d = JSON.parse(localStorage.getItem(declinedKey())); if (Array.isArray(d)) return d; } catch (e) {}
  return [];
}
function addDeclined(id) {
  const d = getDeclined();
  if (d.indexOf(id) < 0) { d.push(id); try { localStorage.setItem(declinedKey(), JSON.stringify(d)); } catch (e) {} }
}

// Who has invited our email address? (Invitations are stored in lowercase.)
async function findInvites() {
  invites = [];
  const email = (user.email || "").toLowerCase();
  if (!email) return;
  try {
    const snap = await fb.getDocs(fb.query(fb.collection(db, "users"), fb.where("members", "array-contains", email)));
    snap.forEach(d => { if (d.id !== uid) invites.push({ id: d.id, email: (d.data() || {}).ownerEmail || "" }); });
  } catch (e) { invites = []; }
}

// Whose lists do we use: our own, or those of someone who invited our email address?
async function chooseSpace() {
  let saved = null;
  try { saved = localStorage.getItem(spaceKey()); } catch (e) {}
  if (saved && saved !== "own") { space = saved; findInvites(); return; }
  space = uid;
  // someone already using their own lists here doesn't wait for the answer: the question comes when it arrives
  if (loadMeta().init) { const g = gen; findInvites().then(() => { if (g === gen) return askInvite(); }).then(id => { if (id && g === gen) return joinShared(id); }).catch(() => {}); return; }
  await findInvites();
  const id = await askInvite();
  if (id) { try { localStorage.setItem(spaceKey(), id); } catch (e) {} space = id; }
}
// Ask about each new invitation once. A "no" is remembered for that person only,
// and they can still be joined later from the Sharing section.
async function askInvite() {
  const declined = getDeclined(), owner = invites.find(o => declined.indexOf(o.id) < 0);
  if (!owner) return null;
  if (await A().confirmP("Liitytäänkö henkilön " + (owner.email || "toinen henkilö") + " jaettuihin listoihin? Tällä laitteella jo olevat listat lisätään jaettuihin listoihin.")) return owner.id;
  addDeclined(owner.id);
  try { localStorage.setItem(spaceKey(), "own"); } catch (e) {}
  return null;
}

// Who is allowed in (the owner keeps this list of Google email addresses)
async function loadShare() {
  const g = gen;
  const s = await timed(fb.getDocFromServer(fb.doc(db, "users", space)));
  if (g !== gen) return;
  const d = s.exists() ? s.data() : {};
  members = d.members || [];
  ownerEmail = d.ownerEmail || (role === "owner" ? (user.email || "") : "");
  if (role === "owner" && !s.exists()) {
    await timed(fb.setDoc(fb.doc(db, "users", uid), { ownerEmail: user.email || "", members: [] }, { merge: true }));
  }
  shareOk = true;
  if (A() && A().onStatus) A().onStatus();
}
async function saveMembers(list) {
  await timed(fb.setDoc(fb.doc(db, "users", uid), { ownerEmail: user.email || "", members: list }, { merge: true }));
  members = list;
  if (A() && A().onStatus) A().onStatus();
}
async function addMember(email) {
  email = (email || "").trim().toLowerCase();
  if (role !== "owner" || !/^\S+@\S+\.\S+$/.test(email) || email === (user.email || "").toLowerCase()) return false;
  if (!shareOk) await loadShare(); // never write the list of people before knowing who is already on it
  if (members.indexOf(email) < 0) await saveMembers(members.concat(email));
  return true;
}
async function removeMember(email) {
  if (role !== "owner") return;
  if (!shareOk) await loadShare();
  await saveMembers(members.filter(m => m !== email));
}
async function finishPush() { if (!listening) return; await push(); for (let i = 0; i < 50 && pushing; i++) await new Promise(r => setTimeout(r, 200)); }
// Back to our own lists: this device's copy of the shared ones goes (they stay with their owner), and our own come from the cloud.
async function leaveShared() {
  if (!space || space === uid) return;
  await finishPush(); // the last changes still belong to the shared lists
  let cloud;
  try { cloud = await readCloud(uid); }
  catch (e) { setStatus("error", "Omia listoja ei saatu pilvestä, joten jaetut jäivät käyttöön. " + nice(e)); return; }
  addDeclined(space);
  gen++; unlisten();
  try { localStorage.setItem(spaceKey(), "own"); } catch (e) {}
  const st = A().state;
  Object.values(SECTIONS).forEach(k => { st[k] = []; });
  MISC_FIELDS.forEach(([f]) => { st[f] = []; });
  space = uid; meta = newMeta(); seen = {}; waiting = false;
  cloud.forEach(([id, data]) => applyRemote(id, data));
  settle();
  A().afterRemote();
  meta.init = true; stateSpace(uid); saveMeta();
  await start();
}
async function joinShared(ownerId) {
  if (!uid || !invites.some(o => o.id === ownerId)) return;
  await finishPush(); // our own lists' last changes go to our own cloud first
  try { localStorage.setItem(spaceKey(), ownerId); } catch (e) {}
  unlisten();
  await start();
}

async function start() {
  const g = ++gen;
  starting = true; unlisten(); clearTimeout(retryTimer);
  try {
    setStatus("syncing");
    // the app may be putting back a backup at start (its stored data could not be read): sync waits for that
    if (A().loaded) { try { await A().loaded; } catch (e) {} }
    if (g !== gen) return;
    await chooseSpace();
    if (g !== gen) return;
    role = space === uid ? "owner" : "member"; shareOk = false; members = []; ownerEmail = role === "owner" ? (user.email || "") : "";
    meta = loadMeta(); seen = {}; waiting = false;
    // the data here was last used with someone else's lists (or another account): join it, never compare it with old notes
    const was = stateSpace();
    if (was && was !== space) { try { localStorage.removeItem(metaKey()); } catch (e) {} meta = newMeta(); }
    if (!meta.init) { await initialSync(); if (g !== gen) return; }
    stateSpace(space);
    scan();
    listen();
    const share = n => loadShare().catch(() => { if (g === gen && n < 20) setTimeout(() => { if (g === gen) share(n + 1); }, 15000); });
    share(0);
    changedSignedOut = false;
    push();
  } catch (e) { if (g === gen) { setStatus("error", nice(e)); retry(); } }
  finally { if (g === gen) starting = false; }
}

let booting = false;
async function boot(manual) {
  if (!configured()) { setStatus("off"); if (A().ready) A().ready(); return; }
  if (booting) return;
  booting = true;
  try {
    const [a, au, f] = await Promise.all([
      import(SDK + "firebase-app.js"), import(SDK + "firebase-auth.js"), import(SDK + "firebase-firestore.js")
    ]);
    const all = { ...a, ...au, ...f };
    const app = all.initializeApp(FIREBASE_CONFIG);
    auth = all.getAuth(app);
    db = all.getFirestore(app);
    fb = all; fails = 0;
    fb.onAuthStateChanged(auth, u => {
      user = u;
      if (u) { uid = u.uid; start(); }
      else { uid = null; space = null; gen++; starting = false; unlisten(); clearTimeout(retryTimer); setStatus("signedout"); if (A().ready) A().ready(); }
    });
  } catch (e) {
    setStatus("error", "Synkronointipalvelua ei voitu ladata. " + nice(e));
    // some browsers remember a failed load until the page is opened again; everything is stored on the device, so that is safe
    if (manual && navigator.onLine !== false) { if (A().persist) A().persist(); changedSignedOut = false; location.reload(); return; }
    retry();
  }
  booting = false;
}

// ---- Google Calendar: a short-lived permission (about an hour) to write events, asked for only when you sync a schedule
// ---- in the Android app (APK) Google's sign-in page can't open inside the app: Android's own account picker gives a
// Google ID token (FLAuth, android-app/) and Firebase signs in with it. WEB_CLIENT_ID is the Firebase project's
// "Web client ID" (Authentication > Sign-in method > Google > Web SDK configuration); it is public, like the config above.
const WEB_CLIENT_ID = "964940342105-t3dk1tqimgclqk45kpgcdmg8prac6ik3.apps.googleusercontent.com";
const NATIVE = () => { const C = window.Capacitor; return C && C.isNativePlatform && C.isNativePlatform() && C.Plugins && C.Plugins.FLAuth; };
async function signInNative() {
  if (!WEB_CLIENT_ID) throw new Error("Kirjautuminen Android-sovelluksessa ei ole vielä käytössä (Web client ID puuttuu).");
  let r;
  try { r = await NATIVE().signIn({ clientId: WEB_CLIENT_ID }); }
  catch (e) { if (/Cancel/i.test(e && (e.code || e.message) || "")) return; throw new Error("Google-kirjautuminen ei onnistunut: " + ((e && e.message) || e)); }
  await fb.signInWithCredential(auth, fb.GoogleAuthProvider.credential(r.idToken));
}

const GCAL_SCOPE = "https://www.googleapis.com/auth/calendar.events", GKEY = "fl-gcal-tok-v1";
let gtok = null;
try { const g = JSON.parse(localStorage.getItem(GKEY)); if (g && g.exp > Date.now()) gtok = g; } catch (e) {}
const calendarReady = () => !!(gtok && gtok.exp > Date.now() + 60000);
async function calendarAuth() {
  if (!fb) throw new Error("Kirjautumispalvelua ei voitu ladata.");
  if (NATIVE()) throw new Error("Google-kalenterin synkronointi toimii selaimessa avatussa sovelluksessa, ei Android-sovelluksessa.");
  const p = new fb.GoogleAuthProvider(); p.addScope(GCAL_SCOPE);
  if (user && user.email) p.setCustomParameters({ login_hint: user.email });
  let r;
  try { r = user ? await fb.reauthenticateWithPopup(user, p) : await fb.signInWithPopup(auth, p); }
  catch (e) { throw new Error(nice(e)); }
  const c = fb.GoogleAuthProvider.credentialFromResult(r);
  if (!c || !c.accessToken) throw new Error("Google ei antanut kalenterin käyttöoikeutta.");
  gtok = { t: c.accessToken, exp: Date.now() + 55 * 60000 };
  try { localStorage.setItem(GKEY, JSON.stringify(gtok)); } catch (e) {}
  return gtok.t;
}

window.FLSync = {
  calendarReady,
  calendarAuth,
  calendarToken: () => calendarReady() ? gtok.t : null,
  calendarForget: () => { gtok = null; try { localStorage.removeItem(GKEY); } catch (e) {} },
  configured,
  // fetching: signed in, but the cloud's current data hasn't arrived yet (at start, or after the connection came back)
  status: () => ({ ...status, pending: unsaved(), unsent: unsent(), fetching: !!uid && !(seen.lists && seen.misc), role, members, ownerEmail, invites: invites.slice() }),
  signIn: async () => { if (!fb) return; try { if (NATIVE()) await signInNative(); else await fb.signInWithPopup(auth, new fb.GoogleAuthProvider()); } catch (e) { setStatus("error", nice(e)); } },
  signOut: async () => { if (!fb) return; try { await fb.signOut(auth); if (NATIVE()) NATIVE().signOut().catch(() => {}); } catch (e) {} },
  syncNow: () => kick(true),
  addMember: e => addMember(e).catch(x => setStatus("error", nice(x))),
  removeMember: e => removeMember(e).catch(x => setStatus("error", nice(x))),
  leaveShared: () => leaveShared(),
  joinShared: id => joinShared(id),
  notify: () => { if (!uid || !listening) { changedSignedOut = true; if (A() && A().onStatus) A().onStatus(); return; } clearTimeout(timer); timer = setTimeout(() => { timer = null; push(); }, 1500); if (A() && A().onStatus) A().onStatus(); }
};
// going to the background: send now. Coming back: send anything left over, which also clears an old failure once all is saved.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") { if (A().flush) A().flush(); if (uid && listening) { clearTimeout(timer); timer = null; push(); } }
  else kick();
});
window.addEventListener("online", () => { fails = 0; kick(); });
boot();
