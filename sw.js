// RodeOn service worker: offline app shell, Android share target, ride notification actions, background reminders.
const VERSION = 'rodeon-v2';
const SHELL = ['./', 'index.html', 'styles.css', 'manifest.webmanifest', 'js/app.js', 'js/db.js', 'js/util.js', 'js/ui.js', 'js/parse.js', 'js/calc.js', 'js/tracker.js', 'js/cloud.js', 'js/config.js', 'vendor/jsQR.js', 'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/badge.png'];
const LAZY = /vendor\/|fonts\.(googleapis|gstatic)\.com/; // OCR engine, PDF library and fonts are cached on first use

self.addEventListener('install', e => { e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim())); });

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method === 'POST' && url.pathname.endsWith('/share-target')) { e.respondWith(receiveShare(e.request)); return; }
  if (e.request.method !== 'GET') return;
  const sameOrigin = url.origin === location.origin;
  if (!sameOrigin && !LAZY.test(url.href)) return;
  if (e.request.mode === 'navigate') {
    // Network first for the page so updates arrive, cached shell when offline.
    e.respondWith(fetch(e.request).then(r => { const c = r.clone(); caches.open(VERSION).then(x => x.put('index.html', c)); return r; }).catch(() => caches.match('index.html')));
    return;
  }
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then(hit => {
    const net = fetch(e.request).then(r => { if (r.ok || r.type === 'opaque') { const c = r.clone(); caches.open(VERSION).then(x => x.put(e.request, c)); } return r; });
    if (hit) { if (!LAZY.test(url.href)) net.catch(() => {}); return hit; }
    return net;
  }));
});

// ---- minimal IndexedDB access (same schema as js/db.js)
const STORES = ['kv', 'vehicles', 'journeys', 'points', 'fuel', 'expenses', 'commercial', 'documents', 'files', 'reminderLog', 'outbox'];
function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('rodeon', 2);
    r.onupgradeneeded = () => { const db = r.result; for (const s of STORES) if (!db.objectStoreNames.contains(s)) { const os = db.createObjectStore(s, { keyPath: s === 'points' ? 'pid' : 'id', autoIncrement: s === 'points' }); if (s === 'points') os.createIndex('journeyId', 'journeyId'); } };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
const p = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
async function put(store, rec) { const db = await idb(); return p(db.transaction(store, 'readwrite').objectStore(store).put(rec)); }
async function get(store, id) { const db = await idb(); return p(db.transaction(store).objectStore(store).get(id)); }
async function all(store) { const db = await idb(); return p(db.transaction(store).objectStore(store).getAll()); }

// ---- Web Share Target: screenshots shared from GPay / PhonePe / Paytm land here
async function receiveShare(request) {
  try {
    const form = await request.formData();
    const file = form.getAll('screenshot').find(f => f && f.size);
    if (file) {
      const id = 'f_share_' + Date.now();
      await put('files', { id, blob: file, name: file.name || 'shared-screenshot.png', type: file.type || 'image/png', size: file.size, kind: 'inbox', createdAt: Date.now() });
      await put('kv', { id: 'shareInbox', value: id });
    }
  } catch (err) { console.warn('share failed', err); }
  const clients = await self.clients.matchAll({ type: 'window' });
  if (clients.length) clients.forEach(c => c.postMessage({ type: 'shared' }));
  return Response.redirect('./?shared=1#add', 303);
}

// ---- notifications
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const stop = e.action === 'stop';
  e.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (clients.length) {
      const c = clients[0];
      await c.focus();
      if (stop) c.postMessage({ type: 'stop-ride' });
      return;
    }
    await self.clients.openWindow(stop ? './?action=stop' : (e.notification.data?.url || './'));
  })());
});

// ---- background document reminders (Periodic Background Sync, Chrome on Android for installed apps)
self.addEventListener('periodicsync', e => { if (e.tag === 'rodeon-reminders') e.waitUntil(reminders()); });
const LABEL = { DL: 'Driving Licence', RC: 'Registration Certificate', Insurance: 'Insurance', PUC: 'PUC certificate', Other: 'Document' };
async function reminders() {
  const st = (await get('kv', 'settings'))?.value || {};
  if (!st.notifications) return;
  const offs = (st.reminderOffsets || [30, 7, 1, 0]).slice().sort((a, b) => a - b);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  for (const d of await all('documents')) {
    if (!d.expiryDate) continue;
    const [y, m, dd] = d.expiryDate.split('-').map(Number);
    const days = Math.round((new Date(y, m - 1, dd) - today) / 86400000);
    const due = days < 0 ? 'expired' : offs.find(o => days <= o);
    if (due == null) continue;
    const key = `${d.id}|${d.expiryDate}|${due}`;
    if (await get('reminderLog', key)) continue;
    await put('reminderLog', { id: key, ts: Date.now() });
    const label = `${LABEL[d.type] || d.type}${d.title ? ' · ' + d.title : ''}`;
    const when = days < 0 ? `expired ${-days} days ago` : days === 0 ? 'expires today' : `expires in ${days} day${days > 1 ? 's' : ''}`;
    await self.registration.showNotification(`${label} ${when}`, { body: 'Renew it and upload the new copy in RodeOn.', tag: 'doc-' + d.id, icon: 'icons/icon-192.png', badge: 'icons/badge.png', data: { url: './#vehicle' } });
  }
}
