// Puzzles are kept on the device in IndexedDB (photos included).
const DB_NAME = 'crossword-solver';
const STORE = 'puzzles';
let dbPromise = null;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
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

function once(mode, fn) {
  return open().then(db => new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(req && req.result);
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

export const getPuzzle = id => tx('readonly', s => s.get(id));
export const listPuzzles = async () =>
  ((await tx('readonly', s => s.getAll())) || []).sort((a, b) => b.updated - a.updated);
export const savePuzzle = p => { p.updated = Date.now(); return tx('readwrite', s => s.put(p)); };
export const deletePuzzle = id => tx('readwrite', s => s.delete(id));
// Store a puzzle exactly as given (used when restoring a backup, keeps its 'updated' time).
export const putPuzzleRaw = p => tx('readwrite', s => s.put(p));
