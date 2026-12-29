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
// a change made while signed out (it cannot reach the cloud yet)
let changedSignedOut = false, retryTimer = null;
// is anything on this device not yet confirmed by the cloud? Worked out from what is actually unsent, not remembered.
function unsaved() {
  if (!uid) return changedSignedOut;
  return !!timer || pushing || waiting || !!(meta && Object.values(meta.docs).some(m => m.dirty));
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
function nice(e) {
  const c = (e && (e.code || "")) + "";
  if (c.indexOf("permission-denied") >= 0) return role === "member" ? "Sinulla ei ole enää pääsyä näihin jaettuihin listoihin. Käytä alla olevaa painiketta \"Lopeta jaettujen listojen käyttö\"." : "Ei käyttöoikeutta. Tarkista Firestoren säännöt.";
  if (c.indexOf("unauthorized-domain") >= 0) return "Tämä verkko-osoite ei ole Firebasen sallituissa verkkotunnuksissa.";
  if (c.indexOf("popup-closed") >= 0 || c.indexOf("cancelled-popup") >= 0) return "Kirjautumisikkuna suljettiin.";
  if (c.indexOf("popup-blocked") >= 0) return "Selain esti kirjautumisikkunan.";
  if (c.indexOf("user-mismatch") >= 0) return "Valitse sama Google-tili, jolla olet kirjautunut sovellukseen.";
  if (c.indexOf("invalid-argument") >= 0 || /exceeds|too large|maximum/i.test((e && e.message) || "")) return (e.listName ? "Lista \"" + e.listName + "\" on" : "Yksi lista on") + " liian suuri pilveen tallennettavaksi. Jaa se pienempiin osiin. Muut listat tallentuvat.";
  return (e && e.message) ? e.message : "Tuntematon virhe";
}

// ---- what we remember about each document between visits ----
const metaKey = () => "fl-sync-meta-v1-" + (space || uid);
function loadMeta() {
  try { const m = JSON.parse(localStorage.getItem(metaKey())); if (m && m.docs) return m; } catch (e) {}
  return { docs: {}, imgs: {}, init: false };
}
function saveMeta() { try { localStorage.setItem(metaKey(), JSON.stringify(meta)); } catch (e) {} }

// ---- the data shape: one cloud document per list, plus one for the rest ----
function localDocs() {
  const st = A().state, docs = {};
  // o = the list's place in its row of tabs, so the order you choose reaches your other devices
  for (const sec in SECTIONS) (st[SECTIONS[sec]] || []).forEach((l, i) => { l.o = i; const d = { sec, name: l.name, items: l.items, o: i }; if (l.x) d.x = l.x; docs["lists/" + l.id] = d; });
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
    if (json !== m.json || m.del) {
      if (!m.dirty || m.dirty.json !== json || m.dirty.del) m.dirty = { json, u: stamp(m), del: false };
    } else m.dirty = null;
  }
  for (const id in meta.docs) {
    if (id in L) continue;
    const m = meta.docs[id];
    if (m.del && !m.dirty) continue;
    if (!m.dirty || !m.dirty.del) m.dirty = { json: null, u: stamp(m), del: true };
  }
}

const toDataUrl = b => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(b); });

async function pushImages(items) {
  for (const it of items) for (const id of (it.images || [])) {
    if (meta.imgs[id]) continue;
    const b = await A().images.get(id).catch(() => null);
    if (!b) continue;
    await timed(fb.setDoc(fb.doc(db, "users", space, "images", id), { d: await toDataUrl(b) }), 60000);
    meta.imgs[id] = 1;
  }
}

function pullImages(items) {
  items.forEach(it => (it.images || []).forEach(async id => {
    try {
      if (await A().images.get(id)) return;
      const s = await fb.getDoc(fb.doc(db, "users", space, "images", id));
      if (s.exists()) {
        const b = await (await fetch(s.data().d)).blob();
        await A().images.put(id, b);
        meta.imgs[id] = 1;
      }
    } catch (e) {}
  }));
}

// Safety check before sending: changes that look like this device lost its data, not like something you did.
// Deleting lists happens one at a time, so half of them (at least 3) going at once, or the recipes, meals, places and
// done tasks all emptying at once, is not sent. Instead the cloud's copy is fetched back to this device.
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
    const m = meta.docs[id], prev = { json: m.json, u: m.u, del: m.del };
    let snap;
    // if the cloud can't be reached now, nothing is sent: everything stays as it was and is tried again later
    try { const parts = id.split("/"); snap = await timed(fb.getDoc(fb.doc(db, "users", space, parts[0], parts[1]))); }
    catch (e) { Object.assign(m, prev, { dirty: null }); saveMeta(); throw e; }
    m.dirty = null; m.json = null; m.u = 0; m.del = false;
    if (snap.exists()) changed = applyRemote(id, snap.data()) || changed;
    else m.del = true; // not in the cloud either: nothing to bring back
  }
  saveMeta();
  if (changed) A().afterRemote();
  if (A().toast) A().toast("Pilvessä olevat tiedot palautettiin tälle laitteelle (" + ids.length + "), koska ne olivat kadonneet täältä yhtäkkiä.", 7000);
}

// send local changes to the cloud
async function push() {
  if (!uid) return;
  // Never send anything before the cloud's current data has arrived; otherwise an old copy here could replace newer data.
  if (!(seen.lists && seen.misc)) { waiting = true; return; }
  if (pushing) { again = true; return; }
  pushing = true;
  try {
    do {
      again = false;
      scan();
      const bad = suspicious();
      if (bad.length) { await refetch(bad); scan(); }
      if (Object.values(meta.docs).some(m => m.dirty)) setStatus("syncing");
      // each document on its own: one that the cloud refuses (too big, say) doesn't hold back the others
      let firstErr = null;
      for (const id of Object.keys(meta.docs)) {
        const m = meta.docs[id], d = m.dirty;
        if (!d) continue;
        try {
          const parts = id.split("/");
          const ref = fb.doc(db, "users", space, parts[0], parts[1]);
          let payload;
          if (d.del) payload = { deleted: true, u: d.u };
          else {
            const c = JSON.parse(d.json);
            if (parts[0] === "lists") await pushImages(c.items || []);
            payload = { ...nest(c, false), deleted: false, u: d.u };
          }
          await timed(fb.setDoc(ref, payload));
          if (m.dirty === d) { m.json = d.json; m.u = d.u; m.del = d.del; m.dirty = null; }
          saveMeta();
        } catch (e) {
          if (!firstErr) { firstErr = e; try { const c = d.json && JSON.parse(d.json); if (c && c.name) firstErr.listName = c.name; } catch (x) {} }
          if (e && e.code === "timeout") throw e; // the connection is stuck: stop and try again soon
        }
      }
      if (firstErr) throw firstErr;
    } while (again);
    pushing = false;
    setStatus("ok");
  } catch (e) {
    pushing = false;
    setStatus("error", nice(e));
    // a failed save (often the phone dropping the network while the app goes to the background) is tried again
    clearTimeout(retryTimer); retryTimer = setTimeout(() => { if (uid) push(); }, e && e.code === "timeout" ? 5000 : 20000);
  }
}

// ---- merging: changes made on two devices are combined, not one copy replacing the other ----
// b = the version both devices last agreed on, l = this device, r = the cloud.
// Something added on either side is kept; something removed on one side and untouched on the other goes;
// when both changed the same thing, the newer side wins (preferLocal says which one that is).
function merge3(b, l, r, key, preferLocal, dropped) {
  const K = x => key ? x[key] : x, S = x => JSON.stringify(x);
  const bm = new Map(b.map(x => [K(x), x])), lm = new Map(l.map(x => [K(x), x])), rm = new Map(r.map(x => [K(x), x]));
  const out = [];
  r.forEach(x => {
    const k = K(x), lx = lm.get(k), bx = bm.get(k);
    if (lx === undefined) { if (bx !== undefined && S(bx) === S(x)) return; out.push(x); return; } // removed here
    const lc = bx === undefined || S(lx) !== S(bx), rc = bx === undefined || S(x) !== S(bx);
    out.push(lc && (!rc || preferLocal) ? lx : x);
  });
  l.forEach((x, i) => {
    const k = K(x);
    if (rm.has(k)) return;
    if (bm.has(k)) { if (dropped) dropped.push(x); return; } // removed on the other device
    let at = 0; // added here: put it after the item it followed on this device
    for (let j = i - 1; j >= 0; j--) { const p = out.findIndex(o => K(o) === K(l[j])); if (p >= 0) { at = p + 1; break; } }
    out.splice(at, 0, x);
  });
  return out;
}
const MISC_FIELDS = [["meals", "id"], ["stock", null], ["places", "id"], ["moves", "id"], ["recipes", "id"], ["rsecs", "id"], ["seeded", null], ["stockLinks", "name"], ["tquick", "id"], ["lquick", "id"], ["tqcats", "id"], ["tdone", "id"]];
function remoteJson(parts, data) {
  if (parts[0] === "lists") { const d = { sec: data.sec, name: data.name, items: data.items || [], o: data.o }; if (data.x) d.x = data.x; return JSON.stringify(d); }
  const o = {}; MISC_FIELDS.forEach(([f]) => { o[f] = data[f] || []; }); return JSON.stringify(o);
}
function sortTabs(arr) {
  const key = x => typeof x.o === "number" ? x.o : 1e6;
  const sorted = arr.slice().sort((a, b) => key(a) - key(b));
  arr.splice(0, arr.length, ...sorted);
}
// combine a cloud document with this device's unsent changes; returns whether this device's data changed
function mergeDoc(parts, data, base, preferLocal) {
  const st = A().state, S = x => JSON.stringify(x);
  if (parts[0] === "lists") {
    let l = null;
    for (const sec in SECTIONS) l = l || st[SECTIONS[sec]].find(x => x.id === parts[1]);
    if (!l) return false;
    const dropped = [];
    const items = merge3(base.items || [], l.items || [], data.items || [], "id", preferLocal, dropped);
    const lc = l.name !== base.name, rc = data.name !== base.name;
    const name = lc && (!rc || preferLocal) ? l.name : data.name;
    const changed = S(items) !== S(l.items) || name !== l.name;
    if (dropped.length && A().keepRemoved) A().keepRemoved(data.sec, l, dropped);
    l.items = items; l.name = name;
    const xl = S(l.x || null), xb = S(base.x || null), xr = S(data.x || null);
    if (xr !== xl && (xl === xb || !preferLocal)) { if (data.x) l.x = data.x; else delete l.x; }
    if (!preferLocal && typeof data.o === "number" && l.o !== data.o) { l.o = data.o; const arr = st[SECTIONS[data.sec]]; if (arr) sortTabs(arr); }
    pullImages(items);
    return changed;
  }
  let changed = false;
  MISC_FIELDS.forEach(([f, key]) => {
    if (!Array.isArray(data[f])) return; // sent by an older version of the app that doesn't know this part
    const v = merge3(base[f] || [], st[f] || [], data[f], key, preferLocal);
    if (S(v) !== S(st[f] || [])) { st[f] = v; changed = true; }
  });
  return changed;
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

// take a cloud document into this device: merged with this device's unsent changes when there are any
function applyRemote(id, data) {
  data = unnest(data);
  const m = meta.docs[id] || (meta.docs[id] = { json: null, u: 0, dirty: null, del: false });
  const st = A().state, parts = id.split("/");
  const remoteNewer = data.u > (m.dirty ? m.dirty.u : m.u);
  let base = null;
  try { base = m.json ? JSON.parse(m.json) : null; } catch (e) {}
  const mergeable = !data.deleted && m.dirty && !m.dirty.del && base;
  if (!remoteNewer) return mergeable ? mergeDoc(parts, data, base, true) : false;
  if (mergeable) {
    mergeDoc(parts, data, base, false);
    m.u = data.u; m.dirty = null; m.del = false;
    m.json = remoteJson(parts, data); // this device's merged copy differs from it, so it is sent on next
    return true;
  }
  if (parts[0] === "lists") {
    const lid = parts[1];
    if (data.deleted) {
      for (const sec in SECTIONS) {
        const old = st[SECTIONS[sec]].find(l => l.id === lid);
        if (old && (old.items || []).length && A().keepRemoved) A().keepRemoved(sec, old, old.items);
      }
      for (const sec in SECTIONS) st[SECTIONS[sec]] = st[SECTIONS[sec]].filter(l => l.id !== lid);
      m.json = null; m.del = true;
    } else {
      const arr = st[SECTIONS[data.sec]];
      if (!arr) return false;
      const l = arr.find(x => x.id === lid);
      // keep a copy of items this download removes, so they can be put back from Settings
      if (l && A().keepRemoved) {
        const ids = new Set((data.items || []).map(i => i.id));
        const gone = (l.items || []).filter(i => !ids.has(i.id));
        if (gone.length) A().keepRemoved(data.sec, l, gone);
      }
      const nl = l || { id: lid };
      nl.name = data.name; nl.items = (data.items || []).slice();
      if (data.x) nl.x = data.x; else delete nl.x;
      if (typeof data.o === "number") nl.o = data.o;
      if (!l) arr.push(nl);
      if (typeof data.o === "number") sortTabs(arr);
      m.del = false;
      pullImages(data.items || []);
    }
  } else {
    st.meals = data.meals || []; st.stock = data.stock || [];
    st.places = data.places || []; st.moves = data.moves || [];
    if (Array.isArray(data.recipes)) st.recipes = data.recipes;
    if (Array.isArray(data.rsecs)) st.rsecs = data.rsecs;
    if (Array.isArray(data.seeded)) st.seeded = data.seeded;
    if (Array.isArray(data.stockLinks)) st.stockLinks = data.stockLinks;
    if (Array.isArray(data.tquick)) st.tquick = data.tquick;
    if (Array.isArray(data.lquick)) st.lquick = data.lquick;
    if (Array.isArray(data.tqcats)) st.tqcats = data.tqcats;
    if (Array.isArray(data.tdone)) st.tdone = data.tdone;
    m.del = false;
  }
  m.u = data.u; m.dirty = null;
  if (!data.deleted) m.json = JSON.stringify(localDocs()[id]);
  return true;
}

// first time on this device: join what is already in the cloud without wiping anything real
async function initialSync() {
  const cloud = {};
  for (const col of ["lists", "misc"]) {
    const s = await fb.getDocs(fb.collection(db, "users", space, col));
    s.forEach(d => { cloud[col + "/" + d.id] = d.data(); });
  }
  if (Object.keys(cloud).length) {
    const st = A().state;
    st.recipes = st.recipes || [];
    for (const sec in SECTIONS) {
      st[SECTIONS[sec]] = st[SECTIONS[sec]].filter(l => !(l.items.length === 0 && DEFAULT_NAME[sec].indexOf(l.name) >= 0 && !cloud["lists/" + l.id]));
    }
    st.rsecs = st.rsecs || []; st.seeded = st.seeded || [];
    // the app's own starter (an empty "Kaskimaa" place) is not your data: never add it to the cloud's
    const starter = x => x.name === "Kaskimaa" && !(x.items || []).length;
    const mine = { meals: st.meals, stock: st.stock, places: st.places.filter(p => !starter(p)), moves: st.moves, recipes: st.recipes, rsecs: st.rsecs, seeded: st.seeded, stockLinks: st.stockLinks || [], tquick: st.tquick || [], lquick: st.lquick || [], tqcats: st.tqcats || [], tdone: st.tdone || [] };
    const pristine = !mine.meals.length && !mine.stock.length && !mine.moves.length && !mine.recipes.length && !mine.stockLinks.length &&
      !mine.places.length && !mine.rsecs.length;
    for (const id in cloud) applyRemote(id, cloud[id]);
    if (!pristine && cloud["misc/main"]) {
      const addNew = (a, b) => b.forEach(x => { if (!a.some(y => y.id === x.id)) a.push(x); });
      addNew(st.meals, mine.meals); addNew(st.places, mine.places); addNew(st.moves, mine.moves); addNew(st.recipes, mine.recipes);
      st.rsecs = st.rsecs || []; addNew(st.rsecs, mine.rsecs);
      st.seeded = st.seeded || []; mine.seeded.forEach(k => { if (st.seeded.indexOf(k) < 0) st.seeded.push(k); });
      mine.stock.forEach(t => { if (st.stock.indexOf(t) < 0) st.stock.push(t); });
      st.tquick = st.tquick || []; addNew(st.tquick, mine.tquick);
      st.lquick = st.lquick || []; addNew(st.lquick, mine.lquick);
      st.tqcats = st.tqcats || []; addNew(st.tqcats, mine.tqcats);
      st.stockLinks = st.stockLinks || []; mine.stockLinks.forEach(l => { if (!st.stockLinks.some(x => x.name === l.name)) st.stockLinks.push(l); });
    }
  }
  meta.init = true; saveMeta();
}

// live updates from other devices
function listen() {
  unsubs.forEach(f => f()); unsubs = [];
  ["lists", "misc"].forEach(col => {
    unsubs.push(fb.onSnapshot(fb.collection(db, "users", space, col), snap => {
      // changes made on this device that are not sent yet count as changes, with the time they were made,
      // so a download can only replace them with something newer
      scan();
      let changed = false;
      snap.docChanges().forEach(c => { if (c.type !== "removed") changed = applyRemote(col + "/" + c.doc.id, c.doc.data()) || changed; });
      if (changed) { saveMeta(); A().afterRemote(); setStatus("ok"); }
      // the cloud's current data has arrived: now the app may add its own things without overwriting newer changes
      if (col === "misc" && A().ready) A().ready();
      seen[col] = true;
      if (seen.lists && seen.misc) { scan(); if (waiting || Object.values(meta.docs).some(m => m.dirty)) { waiting = false; push(); } }
    }, e => setStatus("error", nice(e))));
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
  await findInvites();
  if (saved && saved !== "own") { space = saved; return; }
  space = uid;
  // Ask about each new invitation once. A "no" is remembered for that person only,
  // and they can still be joined later from the Sharing section.
  const declined = getDeclined();
  const owner = invites.find(o => declined.indexOf(o.id) < 0);
  if (!owner) return;
  const yes = await A().confirmP("Join the shared lists of " + (owner.email || "another person") + "? Lists already on this device will be added to the shared lists.");
  if (yes) {
    try { localStorage.setItem(spaceKey(), owner.id); } catch (e) {}
    space = owner.id;
  } else {
    addDeclined(owner.id);
    try { localStorage.setItem(spaceKey(), "own"); } catch (e) {}
  }
}

// Who is allowed in (the owner keeps this list of Google email addresses)
async function loadShare() {
  role = space === uid ? "owner" : "member";
  const s = await fb.getDoc(fb.doc(db, "users", space));
  const d = s.exists() ? s.data() : {};
  members = d.members || [];
  ownerEmail = d.ownerEmail || (role === "owner" ? (user.email || "") : "");
  if (role === "owner" && !s.exists()) {
    await fb.setDoc(fb.doc(db, "users", uid), { ownerEmail: user.email || "", members: [] }, { merge: true });
  }
}
async function saveMembers(list) {
  members = list;
  await fb.setDoc(fb.doc(db, "users", uid), { ownerEmail: user.email || "", members }, { merge: true });
  if (A() && A().onStatus) A().onStatus();
}
async function addMember(email) {
  email = (email || "").trim().toLowerCase();
  if (role !== "owner" || !/^\S+@\S+\.\S+$/.test(email) || email === (user.email || "").toLowerCase()) return false;
  if (members.indexOf(email) < 0) await saveMembers(members.concat(email));
  return true;
}
async function removeMember(email) {
  if (role !== "owner") return;
  await saveMembers(members.filter(m => m !== email));
}
async function leaveShared() {
  if (space && space !== uid) addDeclined(space);
  try { localStorage.setItem(spaceKey(), "own"); } catch (e) {}
  unsubs.forEach(f => f()); unsubs = [];
  await start();
}
async function joinShared(ownerId) {
  if (!uid || !invites.some(o => o.id === ownerId)) return;
  try { localStorage.setItem(spaceKey(), ownerId); } catch (e) {}
  unsubs.forEach(f => f()); unsubs = [];
  await start();
}

async function start() {
  try {
    setStatus("syncing");
    if (A().loaded) await A().loaded;
    await chooseSpace();
    meta = loadMeta(); seen = {}; waiting = false;
    await loadShare();
    if (!meta.init) { await initialSync(); A().afterRemote(); }
    listen();
    await push();
  } catch (e) { setStatus("error", nice(e)); }
}

async function boot() {
  if (!configured()) { setStatus("off"); if (A().ready) A().ready(); return; }
  try {
    const [a, au, f] = await Promise.all([
      import(SDK + "firebase-app.js"), import(SDK + "firebase-auth.js"), import(SDK + "firebase-firestore.js")
    ]);
    fb = { ...a, ...au, ...f };
    const app = fb.initializeApp(FIREBASE_CONFIG);
    auth = fb.getAuth(app);
    db = fb.getFirestore(app);
    fb.onAuthStateChanged(auth, u => {
      user = u;
      if (u) { uid = u.uid; changedSignedOut = false; start(); }
      else { uid = null; space = null; unsubs.forEach(f => f()); unsubs = []; setStatus("signedout"); if (A().ready) A().ready(); }
    });
  } catch (e) { setStatus("error", "Synkronointipalvelua ei voitu ladata. " + nice(e)); }
}

// ---- Google Calendar: a short-lived permission (about an hour) to write events, asked for only when you sync a schedule
const GCAL_SCOPE = "https://www.googleapis.com/auth/calendar.events", GKEY = "fl-gcal-tok-v1";
let gtok = null;
try { const g = JSON.parse(localStorage.getItem(GKEY)); if (g && g.exp > Date.now()) gtok = g; } catch (e) {}
const calendarReady = () => !!(gtok && gtok.exp > Date.now() + 60000);
async function calendarAuth() {
  if (!fb) throw new Error("Kirjautumispalvelua ei voitu ladata.");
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
  status: () => ({ ...status, pending: unsaved(), role, members, ownerEmail, invites: invites.slice() }),
  signIn: async () => { if (!fb) return; try { await fb.signInWithPopup(auth, new fb.GoogleAuthProvider()); } catch (e) { setStatus("error", nice(e)); } },
  signOut: async () => { if (!fb) return; try { await fb.signOut(auth); } catch (e) {} },
  syncNow: () => push(),
  addMember: e => addMember(e).catch(x => setStatus("error", nice(x))),
  removeMember: e => removeMember(e).catch(x => setStatus("error", nice(x))),
  leaveShared: () => leaveShared(),
  joinShared: id => joinShared(id),
  notify: () => { if (!uid) { changedSignedOut = true; if (A() && A().onStatus) A().onStatus(); return; } clearTimeout(timer); timer = setTimeout(() => { timer = null; push(); }, 1500); if (A() && A().onStatus) A().onStatus(); }
};
// going to the background: send now. Coming back: send anything left over, which also clears an old failure once all is saved.
document.addEventListener("visibilitychange", () => { if (uid) push(); });
window.addEventListener("online", () => { if (uid) push(); });
boot();
