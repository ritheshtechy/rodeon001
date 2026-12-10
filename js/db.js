// RodeOn local-first storage (IndexedDB). Every record lives on this device first.
const DB_NAME = 'rodeon';
const DB_VERSION = 2;
export const STORES = ['kv', 'vehicles', 'journeys', 'points', 'fuel', 'expenses', 'commercial', 'documents', 'files', 'reminderLog', 'outbox'];
// Stores mirrored to the cloud. Local-only: points (sent inside journeys), reminderLog, outbox and device kv keys.
export const SYNCED = ['vehicles', 'journeys', 'fuel', 'expenses', 'commercial', 'documents', 'files'];
export const KV_SYNCED = ['profile', 'settings'];
const tracked = (store, id) => (store === 'kv' ? KV_SYNCED.includes(id) : SYNCED.includes(store));
const changeFns = new Set();
export const onLocalChange = fn => { changeFns.add(fn); return () => changeFns.delete(fn); };
const changed = () => changeFns.forEach(fn => { try { fn(); } catch (e) { console.error(e); } });

let dbp;
function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const s of STORES) {
        if (db.objectStoreNames.contains(s)) continue;
        const os = db.createObjectStore(s, { keyPath: s === 'points' ? 'pid' : 'id', autoIncrement: s === 'points' });
        if (s === 'points') os.createIndex('journeyId', 'journeyId');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

function tx(store, mode, fn) {
  return open().then(db => new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const os = t.objectStore(store);
    let out;
    Promise.resolve(fn(os)).then(r => { out = r; });
    t.oncomplete = () => resolve(out && out.result !== undefined && out instanceof IDBRequest ? out.result : out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

const reqP = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

export const db = {
  async all(store) { const d = await open(); return reqP(d.transaction(store).objectStore(store).getAll()); },
  async get(store, id) { const d = await open(); return reqP(d.transaction(store).objectStore(store).get(id)); },
  // Every local write stamps updatedAt and queues the record for cloud sync; { remote: true } is used when applying pulled data.
  async put(store, rec, { remote = false } = {}) {
    if (!remote && store !== 'points' && store !== 'outbox') rec.updatedAt = Date.now();
    const track = !remote && tracked(store, rec.id);
    const names = track ? [store, 'outbox'] : [store];
    const d = await open();
    await new Promise((resolve, reject) => {
      const t = d.transaction(names, 'readwrite');
      t.objectStore(store).put(rec);
      if (track) t.objectStore('outbox').put({ id: `${store}|${rec.id}`, store, rid: rec.id, deleted: false, ts: Date.now() });
      t.oncomplete = resolve; t.onerror = () => reject(t.error);
    });
    if (track) changed();
    return rec;
  },
  async del(store, id, { remote = false } = {}) {
    const track = !remote && tracked(store, id);
    const d = await open();
    await new Promise((resolve, reject) => {
      const t = d.transaction(track ? [store, 'outbox'] : [store], 'readwrite');
      t.objectStore(store).delete(id);
      if (track) t.objectStore('outbox').put({ id: `${store}|${id}`, store, rid: id, deleted: true, ts: Date.now() });
      t.oncomplete = resolve; t.onerror = () => reject(t.error);
    });
    if (track) changed();
  },
  // Queue every synced record (first sign-in on a device that already has data).
  async queueAll() {
    for (const s of SYNCED) for (const r of await db.all(s)) await db.put('outbox', { id: `${s}|${r.id}`, store: s, rid: r.id, deleted: false, ts: Date.now() });
    for (const k of KV_SYNCED) if (await db.get('kv', k)) await db.put('outbox', { id: `kv|${k}`, store: 'kv', rid: k, deleted: false, ts: Date.now() });
    changed();
  },
  clear(store) { return tx(store, 'readwrite', os => { os.clear(); }); },
  async pointsFor(journeyId) {
    const d = await open();
    return reqP(d.transaction('points').objectStore('points').index('journeyId').getAll(journeyId));
  },
  async delPoints(journeyId) {
    const d = await open();
    return new Promise((resolve, reject) => {
      const t = d.transaction('points', 'readwrite');
      const idx = t.objectStore('points').index('journeyId');
      const c = idx.openKeyCursor(IDBKeyRange.only(journeyId));
      c.onsuccess = () => { const cur = c.result; if (cur) { t.objectStore('points').delete(cur.primaryKey); cur.continue(); } };
      t.oncomplete = resolve; t.onerror = () => reject(t.error);
    });
  },
  async kv(key, fallback) { const r = await db.get('kv', key); return r ? r.value : fallback; },
  setKv(key, value) { return db.put('kv', { id: key, value }); },
  // Save a record and keep a correction trail of changed fields (PRD: maintain correction records).
  async save(store, rec, track = true) {
    const prev = rec.id ? await db.get(store, rec.id) : null;
    if (prev && track) {
      const changes = [];
      for (const k of Object.keys(rec)) {
        if (['history', 'updatedAt'].includes(k)) continue;
        const a = JSON.stringify(prev[k] ?? null), b = JSON.stringify(rec[k] ?? null);
        if (a !== b && typeof rec[k] !== 'object') changes.push({ field: k, from: prev[k] ?? null, to: rec[k] ?? null });
      }
      if (changes.length) rec.history = [...(prev.history || []), { ts: Date.now(), changes }];
    }
    rec.createdAt = rec.createdAt || Date.now();
    return db.put(store, rec);
  },
};

export const uid = (p = '') => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
