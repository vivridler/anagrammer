// Puzzles are kept on the device in IndexedDB.
// Photos are kept as raw bytes in their own store, not as Blobs inside the puzzle: on iPhone, Blobs saved in
// IndexedDB can become unreadable soon after (the photo "disappears"), while bytes read back reliably. It also
// keeps the frequent puzzle saves small. A puzzle's photo fields hold { imageRef } in the puzzle store.
const DB_NAME = 'crossword-solver';
const STORE = 'puzzles';
const IMAGES = 'images';
const BLOB_FIELDS = ['image', 'clueImage'];
let dbPromise = null;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 2);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
        if (!db.objectStoreNames.contains(IMAGES)) db.createObjectStore(IMAGES);
      };
      req.onsuccess = () => {
        const db = req.result;
        // The iPhone can drop the connection while the app sits in the background; open a fresh one next time.
        db.onclose = () => { if (dbPromise === mine) dbPromise = null; };
        db.onversionchange = () => { db.close(); if (dbPromise === mine) dbPromise = null; };
        resolve(db);
      };
      req.onerror = () => { if (dbPromise === mine) dbPromise = null; reject(req.error); };
    });
    const mine = dbPromise;
  }
  return dbPromise;
}

// Runs fn(stores) in one transaction; resolves with whatever fn's returned function gives once it's complete.
function once(mode, fn) {
  return open().then(db => new Promise((resolve, reject) => {
    const t = db.transaction([STORE, IMAGES], mode);
    const result = fn({ puzzles: t.objectStore(STORE), images: t.objectStore(IMAGES) });
    t.oncomplete = () => resolve(typeof result === 'function' ? result() : result && result.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

// If a transaction fails (e.g. "Connection to Indexed Database server lost" on iPhone), reconnect and try again.
async function tx(mode, fn) {
  try { return await once(mode, fn); } catch (err) {
    console.warn('Storage error, reconnecting:', err);
    dbPromise = null;
    return once(mode, fn);
  }
}

// ---- photos ----

const imageKey = (id, field) => `${id}/${field}`;
const stored = new WeakMap();   // Blob -> key it's already saved under
const bytesOf = new WeakMap();  // Blob -> Promise<{ bytes, type }>

function readBytes(blob) {
  if (!bytesOf.has(blob)) bytesOf.set(blob, blob.arrayBuffer().then(bytes => ({ bytes, type: blob.type })));
  return bytesOf.get(blob);
}

// The record to store, and the photos that need writing with it. A photo that can't be read is left as it was.
async function prepare(p) {
  const rec = { ...p };
  const images = [];
  for (const k of BLOB_FIELDS) {
    const v = p[k];
    if (!(v instanceof Blob)) continue;
    const key = imageKey(p.id, k);
    if (stored.get(v) !== key) {
      try { images.push({ key, blob: v, data: await readBytes(v) }); } catch (err) { console.warn('Photo unreadable', err); continue; }
    }
    rec[k] = { imageRef: key };
  }
  return { rec, images };
}

function restoreImages(p, images) {
  if (!p) return p;
  for (const k of BLOB_FIELDS) {
    const v = p[k];
    if (!v || !v.imageRef) continue;
    const data = images.get(v.imageRef);
    if (!data) { p[k] = null; continue; }
    const blob = new Blob([data.bytes], { type: data.type || 'image/jpeg' });
    stored.set(blob, v.imageRef);
    bytesOf.set(blob, Promise.resolve(data));
    p[k] = blob;
  }
  return p;
}

function getWithImages(stores, req, refsOf) {
  const images = new Map();
  req.onsuccess = () => {
    for (const ref of refsOf(req.result)) {
      const r = stores.images.get(ref);
      r.onsuccess = () => { if (r.result) images.set(ref, r.result); };
    }
  };
  return images;
}
const refs = p => (p ? BLOB_FIELDS.map(k => p[k] && p[k].imageRef).filter(Boolean) : []);

// ---- puzzles ----

export const getPuzzle = id => tx('readonly', stores => {
  const req = stores.puzzles.get(id);
  const images = getWithImages(stores, req, refs);
  return () => restoreImages(req.result, images);
});

// withImages: also load the photos (for backups); otherwise photo fields are left as { imageRef }.
export const listPuzzles = async ({ withImages = false } = {}) => {
  const list = await tx('readonly', stores => {
    const req = stores.puzzles.getAll();
    const images = withImages ? getWithImages(stores, req, all => (all || []).flatMap(refs)) : null;
    return () => (req.result || []).map(p => (withImages ? restoreImages(p, images) : p));
  });
  return (list || []).sort((a, b) => b.updated - a.updated);
};

// Saves run one after another, each with a snapshot taken when it was asked for, so an older save can
// never land after a newer one.
let queue = Promise.resolve();
function put(p) {
  const snapshot = { ...p };
  const job = queue.then(async () => {
    const { rec, images } = await prepare(snapshot);
    await tx('readwrite', stores => {
      for (const im of images) stores.images.put(im.data, im.key);
      stores.puzzles.put(rec);
    });
    for (const im of images) stored.set(im.blob, im.key);
  });
  queue = job.catch(() => {});
  return job;
}

export const savePuzzle = p => { p.updated = Date.now(); return put(p); };
// Queued behind any save already under way, so that save can't land afterwards and bring the puzzle back.
export const deletePuzzle = id => {
  const job = queue.then(() => tx('readwrite', stores => {
    stores.puzzles.delete(id);
    for (const k of BLOB_FIELDS) stores.images.delete(imageKey(id, k));
  }));
  queue = job.catch(() => {});
  return job;
};
// Store a puzzle exactly as given (used when restoring a backup, keeps its 'updated' time).
export const putPuzzleRaw = p => put(p);
