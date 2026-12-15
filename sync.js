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
const SECTIONS = { food: "lists", logistics: "llists", ideas: "ilists" };
const DEFAULT_NAME = { food: "Groceries", logistics: "To take", ideas: "Ideas" };

const A = () => window.FLApp; // hooks provided by the app (index.html)
let fb = null, db = null, auth = null, uid = null, user = null;
let meta = null, unsubs = [], timer = null, pushing = false, again = false;
let status = { state: "off", msg: "", email: "", last: null };
const configured = () => !!(FIREBASE_CONFIG.apiKey && FIREBASE_CONFIG.projectId);

function setStatus(state, msg) {
  status = { ...status, state, msg: msg || "", email: user ? (user.email || "") : "" };
  if (state === "ok") status.last = Date.now();
  if (A() && A().onStatus) A().onStatus();
}

function nice(e) {
  const c = (e && (e.code || "")) + "";
  if (c.indexOf("permission-denied") >= 0) return "Permission denied. Check the Firestore rules.";
  if (c.indexOf("unauthorized-domain") >= 0) return "This web address is not in Firebase's authorized domains.";
  if (c.indexOf("popup-closed") >= 0 || c.indexOf("cancelled-popup") >= 0) return "The sign-in window was closed.";
  if (c.indexOf("popup-blocked") >= 0) return "The browser blocked the sign-in window.";
  return (e && e.message) ? e.message : "Unknown error";
}

// ---- what we remember about each document between visits ----
const metaKey = () => "fl-sync-meta-v1-" + uid;
function loadMeta() {
  try { const m = JSON.parse(localStorage.getItem(metaKey())); if (m && m.docs) return m; } catch (e) {}
  return { docs: {}, imgs: {}, init: false };
}
function saveMeta() { try { localStorage.setItem(metaKey(), JSON.stringify(meta)); } catch (e) {} }

// ---- the data shape: one cloud document per list, plus one for the rest ----
function localDocs() {
  const st = A().state, docs = {};
  for (const sec in SECTIONS) st[SECTIONS[sec]].forEach(l => { docs["lists/" + l.id] = { sec, name: l.name, items: l.items }; });
  docs["misc/main"] = { meals: st.meals, stock: st.stock, places: st.places, moves: st.moves, recipes: st.recipes || [] };
  return docs;
}

// find what changed on this device since the last sync
function scan() {
  const L = localDocs();
  for (const id in L) {
    const json = JSON.stringify(L[id]);
    const m = meta.docs[id] || (meta.docs[id] = { json: null, u: 0, dirty: null, del: false });
    if (json !== m.json || m.del) {
      if (!m.dirty || m.dirty.json !== json || m.dirty.del) m.dirty = { json, u: Date.now(), del: false };
    } else m.dirty = null;
  }
  for (const id in meta.docs) {
    if (id in L) continue;
    const m = meta.docs[id];
    if (m.del && !m.dirty) continue;
    if (!m.dirty || !m.dirty.del) m.dirty = { json: null, u: Date.now(), del: true };
  }
}

const toDataUrl = b => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(b); });

async function pushImages(items) {
  for (const it of items) for (const id of (it.images || [])) {
    if (meta.imgs[id]) continue;
    const b = await A().images.get(id).catch(() => null);
    if (!b) continue;
    await fb.setDoc(fb.doc(db, "users", uid, "images", id), { d: await toDataUrl(b) });
    meta.imgs[id] = 1;
  }
}

function pullImages(items) {
  items.forEach(it => (it.images || []).forEach(async id => {
    try {
      if (await A().images.get(id)) return;
      const s = await fb.getDoc(fb.doc(db, "users", uid, "images", id));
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
        const ref = fb.doc(db, "users", uid, parts[0], parts[1]);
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
  if (!(data.u > (m.dirty ? m.dirty.u : m.u))) return false;
  const st = A().state, parts = id.split("/");
  if (parts[0] === "lists") {
    const lid = parts[1];
    if (data.deleted) {
      for (const sec in SECTIONS) st[SECTIONS[sec]] = st[SECTIONS[sec]].filter(l => l.id !== lid);
      m.json = null; m.del = true;
    } else {
      const arr = st[SECTIONS[data.sec]];
      if (!arr) return false;
      const l = arr.find(x => x.id === lid);
      if (l) { l.name = data.name; l.items = data.items || []; }
      else arr.push({ id: lid, name: data.name, items: data.items || [] });
      m.del = false;
      pullImages(data.items || []);
    }
  } else {
    st.meals = data.meals || []; st.stock = data.stock || [];
    st.places = data.places || []; st.moves = data.moves || [];
    if (Array.isArray(data.recipes)) st.recipes = data.recipes;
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
    const s = await fb.getDocs(fb.collection(db, "users", uid, col));
    s.forEach(d => { cloud[col + "/" + d.id] = d.data(); });
  }
  if (Object.keys(cloud).length) {
    const st = A().state;
    st.recipes = st.recipes || [];
    for (const sec in SECTIONS) {
      st[SECTIONS[sec]] = st[SECTIONS[sec]].filter(l => !(l.items.length === 0 && l.name === DEFAULT_NAME[sec] && !cloud["lists/" + l.id]));
    }
    const mine = { meals: st.meals, stock: st.stock, places: st.places, moves: st.moves, recipes: st.recipes };
    const pristine = !mine.meals.length && !mine.stock.length && !mine.moves.length && !mine.recipes.length &&
      mine.places.every(p => p.name === "Kaskimaa" && !p.items.length);
    for (const id in cloud) applyRemote(id, cloud[id]);
    if (!pristine && cloud["misc/main"]) {
      const addNew = (a, b) => b.forEach(x => { if (!a.some(y => y.id === x.id)) a.push(x); });
      addNew(st.meals, mine.meals); addNew(st.places, mine.places); addNew(st.moves, mine.moves); addNew(st.recipes, mine.recipes);
      mine.stock.forEach(t => { if (st.stock.indexOf(t) < 0) st.stock.push(t); });
    }
  }
  meta.init = true; saveMeta();
}

// live updates from other devices
function listen() {
  unsubs.forEach(f => f()); unsubs = [];
  ["lists", "misc"].forEach(col => {
    unsubs.push(fb.onSnapshot(fb.collection(db, "users", uid, col), snap => {
      let changed = false;
      snap.docChanges().forEach(c => { if (c.type !== "removed") changed = applyRemote(col + "/" + c.doc.id, c.doc.data()) || changed; });
      if (changed) { saveMeta(); A().afterRemote(); setStatus("ok"); }
    }, e => setStatus("error", nice(e))));
  });
}

async function start() {
  try {
    setStatus("syncing");
    meta = loadMeta();
    if (!meta.init) { await initialSync(); A().afterRemote(); }
    listen();
    await push();
  } catch (e) { setStatus("error", nice(e)); }
}

async function boot() {
  if (!configured()) { setStatus("off"); return; }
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
      else { uid = null; unsubs.forEach(f => f()); unsubs = []; setStatus("signedout"); }
    });
  } catch (e) { setStatus("error", "Could not load the sync service. " + nice(e)); }
}

window.FLSync = {
  configured,
  status: () => status,
  signIn: async () => { if (!fb) return; try { await fb.signInWithPopup(auth, new fb.GoogleAuthProvider()); } catch (e) { setStatus("error", nice(e)); } },
  signOut: async () => { if (!fb) return; try { await fb.signOut(auth); } catch (e) {} },
  syncNow: () => push(),
  notify: () => { if (!uid) return; clearTimeout(timer); timer = setTimeout(push, 1500); }
};
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden" && uid) push(); });
window.addEventListener("online", () => { if (uid) push(); });
boot();
