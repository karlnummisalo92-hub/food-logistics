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
const SECTIONS = { food: "lists", logistics: "llists", ideas: "ilists", data: "dlists" };
const DEFAULT_NAME = { food: "Groceries", logistics: "To take", ideas: "Ideas", data: null };

const A = () => window.FLApp; // hooks provided by the app (index.html)
let fb = null, db = null, auth = null, uid = null, user = null;
let space = null, role = "owner", members = [], ownerEmail = ""; // whose lists we use, and who may share them
let meta = null, unsubs = [], timer = null, pushing = false, again = false;
let seen = {}, waiting = false; // which collections have arrived from the cloud since sync started
let status = { state: "off", msg: "", email: "", last: null };
const configured = () => !!(FIREBASE_CONFIG.apiKey && FIREBASE_CONFIG.projectId);

function setStatus(state, msg) {
  status = { ...status, state, msg: msg || "", email: user ? (user.email || "") : "" };
  if (state === "ok") status.last = Date.now();
  if (A() && A().onStatus) A().onStatus();
}

function nice(e) {
  const c = (e && (e.code || "")) + "";
  if (c.indexOf("permission-denied") >= 0) return role === "member" ? "You no longer have access to these shared lists. Use \"Stop using shared lists\" below." : "Permission denied. Check the Firestore rules.";
  if (c.indexOf("unauthorized-domain") >= 0) return "This web address is not in Firebase's authorized domains.";
  if (c.indexOf("popup-closed") >= 0 || c.indexOf("cancelled-popup") >= 0) return "The sign-in window was closed.";
  if (c.indexOf("popup-blocked") >= 0) return "The browser blocked the sign-in window.";
  return (e && e.message) ? e.message : "Unknown error";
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
  for (const sec in SECTIONS) st[SECTIONS[sec]].forEach((l, i) => { l.o = i; docs["lists/" + l.id] = { sec, name: l.name, items: l.items, o: i }; });
  docs["misc/main"] = { meals: st.meals, stock: st.stock, places: st.places, moves: st.moves, recipes: st.recipes || [], rsecs: st.rsecs || [], seeded: st.seeded || [], stockLinks: st.stockLinks || [] };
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
    await fb.setDoc(fb.doc(db, "users", space, "images", id), { d: await toDataUrl(b) });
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
      setStatus("syncing");
      for (const id of Object.keys(meta.docs)) {
        const m = meta.docs[id], d = m.dirty;
        if (!d) continue;
        const parts = id.split("/");
        const ref = fb.doc(db, "users", space, parts[0], parts[1]);
        let payload;
        if (d.del) payload = { deleted: true, u: d.u };
        else {
          const c = JSON.parse(d.json);
          if (parts[0] === "lists") await pushImages(c.items || []);
          payload = { ...c, deleted: false, u: d.u };
        }
        await fb.setDoc(ref, payload);
        if (m.dirty === d) { m.json = d.json; m.u = d.u; m.del = d.del; m.dirty = null; }
        saveMeta();
      }
    } while (again);
    setStatus("ok");
  } catch (e) { setStatus("error", nice(e)); }
  pushing = false;
}

// take a cloud document into this device if it is newer than what we have
function applyRemote(id, data) {
  const m = meta.docs[id] || (meta.docs[id] = { json: null, u: 0, dirty: null, del: false });
  const st = A().state, parts = id.split("/");
  if (!(data.u > (m.dirty ? m.dirty.u : m.u))) {
    // This device's list is newer, but still take in items the other device added that this one has never seen
    if (parts[0] !== "lists" || data.deleted || !m.dirty || !m.json) return false;
    let base;
    try { base = new Set(((JSON.parse(m.json) || {}).items || []).map(i => i.id)); } catch (e) { return false; }
    let l = null;
    for (const sec in SECTIONS) l = l || st[SECTIONS[sec]].find(x => x.id === parts[1]);
    if (!l) return false;
    const have = new Set(l.items.map(i => i.id));
    const theirs = (data.items || []).filter(i => !base.has(i.id) && !have.has(i.id));
    if (!theirs.length) return false;
    l.items.push(...theirs);
    pullImages(theirs);
    return true;
  }
  let merged = null; // set when items added here were kept: this device then still has changes to send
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
      const ids = new Set((data.items || []).map(i => i.id));
      // Items added on this device that the cloud has never seen are kept (and sent on next),
      // so two devices adding items to the same list don't wipe each other's.
      let base = null;
      try { base = new Set(((JSON.parse(m.json) || {}).items || []).map(i => i.id)); } catch (e) {}
      const added = l && base ? (l.items || []).filter(i => !ids.has(i.id) && !base.has(i.id)) : [];
      // keep a copy of anything else this download removes, so it can be put back from Settings
      if (l && A().keepRemoved) {
        const gone = (l.items || []).filter(i => !ids.has(i.id) && added.indexOf(i) < 0);
        if (gone.length) A().keepRemoved(data.sec, l, gone);
      }
      const nl = l || { id: lid };
      nl.name = data.name; nl.items = (data.items || []).slice();
      if (added.length) { nl.items.push(...added); merged = JSON.stringify({ items: data.items || [] }); }
      if (typeof data.o === "number") nl.o = data.o;
      if (!l) arr.push(nl);
      // put the tabs in the order saved in the cloud (lists without a place keep theirs, at the end)
      if (typeof data.o === "number") {
        const key = x => typeof x.o === "number" ? x.o : 1e6;
        const sorted = arr.slice().sort((a, b) => key(a) - key(b));
        arr.splice(0, arr.length, ...sorted);
      }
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
    m.del = false;
  }
  m.u = data.u; m.dirty = null;
  if (!data.deleted) m.json = merged || JSON.stringify(localDocs()[id]);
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
      st[SECTIONS[sec]] = st[SECTIONS[sec]].filter(l => !(l.items.length === 0 && l.name === DEFAULT_NAME[sec] && !cloud["lists/" + l.id]));
    }
    st.rsecs = st.rsecs || []; st.seeded = st.seeded || [];
    const mine = { meals: st.meals, stock: st.stock, places: st.places, moves: st.moves, recipes: st.recipes, rsecs: st.rsecs, seeded: st.seeded, stockLinks: st.stockLinks || [] };
    const pristine = !mine.meals.length && !mine.stock.length && !mine.moves.length && !mine.recipes.length &&
      mine.places.every(p => p.name === "Kaskimaa" && !p.items.length);
    for (const id in cloud) applyRemote(id, cloud[id]);
    if (!pristine && cloud["misc/main"]) {
      const addNew = (a, b) => b.forEach(x => { if (!a.some(y => y.id === x.id)) a.push(x); });
      addNew(st.meals, mine.meals); addNew(st.places, mine.places); addNew(st.moves, mine.moves); addNew(st.recipes, mine.recipes);
      st.rsecs = st.rsecs || []; addNew(st.rsecs, mine.rsecs);
      st.seeded = st.seeded || []; mine.seeded.forEach(k => { if (st.seeded.indexOf(k) < 0) st.seeded.push(k); });
      mine.stock.forEach(t => { if (st.stock.indexOf(t) < 0) st.stock.push(t); });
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
      if (seen.lists && seen.misc && (waiting || Object.values(meta.docs).some(m => m.dirty))) { waiting = false; push(); }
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
      if (u) { uid = u.uid; start(); }
      else { uid = null; space = null; unsubs.forEach(f => f()); unsubs = []; setStatus("signedout"); if (A().ready) A().ready(); }
    });
  } catch (e) { setStatus("error", "Could not load the sync service. " + nice(e)); }
}

window.FLSync = {
  configured,
  status: () => ({ ...status, role, members, ownerEmail, invites: invites.slice() }),
  signIn: async () => { if (!fb) return; try { await fb.signInWithPopup(auth, new fb.GoogleAuthProvider()); } catch (e) { setStatus("error", nice(e)); } },
  signOut: async () => { if (!fb) return; try { await fb.signOut(auth); } catch (e) {} },
  syncNow: () => push(),
  addMember: e => addMember(e).catch(x => setStatus("error", nice(x))),
  removeMember: e => removeMember(e).catch(x => setStatus("error", nice(x))),
  leaveShared: () => leaveShared(),
  joinShared: id => joinShared(id),
  notify: () => { if (!uid) return; clearTimeout(timer); timer = setTimeout(push, 1500); }
};
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden" && uid) push(); });
window.addEventListener("online", () => { if (uid) push(); });
boot();
