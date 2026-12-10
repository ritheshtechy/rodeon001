// Journey START/STOP tracking with the browser Geolocation API.
// Every accepted GPS fix is written to IndexedDB immediately, so a reload or crash never loses the ride.
import { db, uid } from './db.js';
import { haversine } from './util.js';

const listeners = new Set();
let watchId = null, demoTimer = null, wakeLock = null;
const live = {}; // journeyId -> { last, km, lastAcc }
export const gpsState = { status: 'idle', accuracy: null, error: '', lastFix: 0 };

export const onTrack = fn => { listeners.add(fn); return () => listeners.delete(fn); };
const emit = () => listeners.forEach(fn => { try { fn(); } catch (e) { console.error(e); } });

async function settings() { return db.kv('settings', {}); }

export async function activeJourneys() { return (await db.all('journeys')).filter(j => j.status === 'active'); }

function getPosition(timeout = 8000) {
  return new Promise(resolve => {
    if (!('geolocation' in navigator)) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      p => resolve({ lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy, ts: p.timestamp }),
      err => { gpsState.error = err.message || 'Location unavailable'; resolve(null); },
      { enableHighAccuracy: true, timeout, maximumAge: 15000 });
  });
}

export async function startJourney(vehicleId) {
  const act = await activeJourneys();
  if (act.some(j => j.vehicleId === vehicleId)) throw new Error('This vehicle already has a ride in progress.');
  const st = await settings();
  const j = { id: uid('j_'), vehicleId, status: 'active', startTs: Date.now(), startLoc: null, distanceKm: 0, pointsCount: 0, classification: null, source: st.demoGps ? 'demo' : 'gps' };
  await db.save('journeys', j, false);
  live[j.id] = { last: null, km: 0 };
  ensureWatching();
  emit();
  const pos = st.demoGps ? demoStart() : await getPosition();
  if (pos) {
    const cur = await db.get('journeys', j.id);
    if (cur && cur.status === 'active') { cur.startLoc = pos; await db.put('journeys', cur); await accept(cur.id, pos, true); }
  }
  emit();
  return j;
}

export async function stopJourney(id) {
  const j = await db.get('journeys', id);
  if (!j || j.status !== 'active') return j;
  const st = await settings();
  const pos = st.demoGps ? demo.pos : await getPosition(5000);
  if (pos) await accept(id, pos);
  const fresh = await db.get('journeys', id);
  const pts = await db.pointsFor(id);
  const last = pts[pts.length - 1];
  fresh.status = 'done';
  fresh.endTs = Date.now();
  fresh.endLoc = pos || (last ? { lat: last.lat, lng: last.lng, acc: last.acc, ts: last.ts } : null);
  fresh.durationMs = fresh.endTs - fresh.startTs; // PRD: duration = STOP − START
  fresh.avgSpeed = fresh.durationMs ? fresh.distanceKm / (fresh.durationMs / 3600000) : 0;
  fresh.needsReview = true;
  await db.put('journeys', fresh);
  delete live[id];
  if (!(await activeJourneys()).length) stopWatching();
  emit();
  return fresh;
}

export async function discardJourney(id) {
  await db.delPoints(id); await db.del('journeys', id); delete live[id];
  if (!(await activeJourneys()).length) stopWatching();
  emit();
}

// GPS accuracy filtering: drop poor fixes, jitter while stationary, and impossible jumps.
async function accept(journeyId, p, first = false) {
  const st = await settings();
  const maxAcc = +st.maxAccuracy || 35;
  gpsState.accuracy = p.acc; gpsState.lastFix = Date.now();
  if (!first && p.acc > maxAcc) { gpsState.status = 'weak'; emit(); return; }
  gpsState.status = 'good';
  const L = live[journeyId] ||= { last: null, km: 0 };
  const j = await db.get('journeys', journeyId);
  if (!j || j.status !== 'active') return;
  if (L.last) {
    const d = haversine(L.last, p);
    const dt = Math.max(1, (p.ts - L.last.ts) / 1000);
    const minMove = Math.max(6, ((p.acc || 0) + (L.last.acc || 0)) * 0.4);
    if (d < minMove) { emit(); return; }
    if (d / dt > 55) { emit(); return; } // > ~200 km/h: GPS glitch
    j.distanceKm = (j.distanceKm || 0) + d / 1000;
    if (dt > 120) j.gaps = (j.gaps || 0) + 1; // signal lost for a while; straight-line distance used
  }
  L.last = p;
  j.pointsCount = (j.pointsCount || 0) + 1;
  j.lastFixTs = p.ts;
  await db.put('points', { journeyId, ts: p.ts, lat: p.lat, lng: p.lng, acc: Math.round(p.acc || 0) });
  await db.put('journeys', j);
  emit();
}

async function onPos(p) {
  for (const j of await activeJourneys()) await accept(j.id, p);
}

export async function ensureWatching() {
  const act = await activeJourneys();
  if (!act.length) return;
  for (const j of act) {
    if (!live[j.id]) {
      const pts = await db.pointsFor(j.id);
      const last = pts[pts.length - 1];
      live[j.id] = { last: last ? { lat: last.lat, lng: last.lng, acc: last.acc, ts: last.ts } : null, km: j.distanceKm };
    }
  }
  const st = await settings();
  if (st.demoGps) { if (!demoTimer) runDemo(); }
  else if (watchId == null && 'geolocation' in navigator) {
    gpsState.status = 'searching';
    watchId = navigator.geolocation.watchPosition(
      pos => onPos({ lat: pos.coords.latitude, lng: pos.coords.longitude, acc: pos.coords.accuracy, ts: pos.timestamp }),
      err => { gpsState.status = 'error'; gpsState.error = err.code === 1 ? 'Location permission denied' : (err.message || 'Location unavailable'); emit(); },
      { enableHighAccuracy: true, maximumAge: 3000, timeout: 30000 });
  } else if (!('geolocation' in navigator)) { gpsState.status = 'error'; gpsState.error = 'This browser has no location support'; }
  if (st.keepAwake !== false) requestWakeLock();
  emit();
}

function stopWatching() {
  if (watchId != null) navigator.geolocation.clearWatch(watchId);
  watchId = null; clearInterval(demoTimer); demoTimer = null; gpsState.status = 'idle';
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
}

async function requestWakeLock() {
  try { if ('wakeLock' in navigator && !wakeLock && document.visibilityState === 'visible') { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } } catch { /* not allowed */ }
}
document.addEventListener('visibilitychange', async () => { if (document.visibilityState === 'visible' && (await activeJourneys()).length) { const st = await settings(); if (st.keepAwake !== false) requestWakeLock(); } });
export const wakeLockActive = () => !!wakeLock;

// Demo GPS: a simulated ride around Bengaluru, for trying the app on a desktop.
const demo = { pos: null, heading: 0 };
function demoStart() {
  demo.pos = demo.pos || { lat: 12.9352, lng: 77.6245, acc: 8, ts: Date.now() };
  return { ...demo.pos, ts: Date.now() };
}
function runDemo() {
  demoStart();
  demoTimer = setInterval(() => {
    demo.heading += (Math.random() - 0.5) * 0.6;
    const metres = 30 + Math.random() * 25; // ~40–60 km/h at a 3 s tick
    demo.pos = { lat: demo.pos.lat + (metres / 111320) * Math.cos(demo.heading), lng: demo.pos.lng + (metres / (111320 * Math.cos(demo.pos.lat * Math.PI / 180))) * Math.sin(demo.heading), acc: 6 + Math.random() * 8, ts: Date.now() };
    onPos(demo.pos);
  }, 3000);
}
export async function restartTracking() { stopWatching(); await ensureWatching(); }
