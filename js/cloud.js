// Cloud login + offline-first sync with Supabase.
// Local IndexedDB stays the source of truth for the UI. Writes are queued in the outbox and pushed when online;
// remote changes are pulled by server timestamp. Conflicts resolve by the newest client edit (updatedAt).
import { db, SYNCED, KV_SYNCED, onLocalChange } from './db.js';
import { loadScript } from './util.js';
import { SUPABASE_URL, SUPABASE_ANON_KEY, FILE_BUCKET } from './config.js';

let sb = null, user = null, timer = null, running = null;
const listeners = new Set();
export const cloud = { status: 'off', error: '', lastSync: 0, pending: 0, email: '' };
export const onCloud = fn => { listeners.add(fn); return () => listeners.delete(fn); };
const emit = () => listeners.forEach(fn => { try { fn(); } catch (e) { console.error(e); } });
const set = patch => { Object.assign(cloud, patch); emit(); };

export async function cloudConfig() {
  const c = await db.kv('cloudConfig', null);
  return { url: (c?.url || SUPABASE_URL || '').trim(), key: (c?.key || SUPABASE_ANON_KEY || '').trim() };
}
export const configured = async () => { const c = await cloudConfig(); return !!(c.url && c.key); };

export async function initCloud() {
  const { url, key } = await cloudConfig();
  if (!url || !key) { set({ status: 'off' }); return null; }
  try {
    await loadScript('vendor/supabase.js');
    sb = window.supabase.createClient(url, key, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, storageKey: 'rodeon-auth' } });
    const { data } = await sb.auth.getSession();
    user = data.session?.user || null;
    sb.auth.onAuthStateChange((evt, session) => {
      const was = user?.id; user = session?.user || null;
      set({ status: user ? 'idle' : 'signedout', email: user?.email || '' });
      if (evt === 'PASSWORD_RECOVERY') listeners.forEach(fn => fn('recovery'));
      if (user && user.id !== was) firstSync();
    });
    set({ status: user ? 'idle' : 'signedout', email: user?.email || '', lastSync: (await db.kv('lastSync', 0)) || 0 });
    if (user) schedule(500);
  } catch (e) { set({ status: 'error', error: e.message }); }
  return sb;
}

export const signedIn = () => !!user;
export async function signUp(email, password) { const { data, error } = await sb.auth.signUp({ email, password, options: { emailRedirectTo: location.origin + location.pathname } }); if (error) throw error; return data; }
export async function signIn(email, password) { const { error } = await sb.auth.signInWithPassword({ email, password }); if (error) throw error; }
export async function magicLink(email) { const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: location.origin + location.pathname } }); if (error) throw error; }
export async function resetPassword(email) { const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname }); if (error) throw error; }
export async function updatePassword(password) { const { error } = await sb.auth.updateUser({ password }); if (error) throw error; }
export async function signOut() { await sb?.auth.signOut(); user = null; await db.setKv('lastPull', null); await db.setKv('syncedUser', null); set({ status: 'signedout', email: '' }); }

async function firstSync() {
  // A new account on this device: upload what is already here, then download the rest.
  const prev = await db.kv('syncedUser', null);
  if (prev !== user.id) { await db.setKv('lastPull', null); await db.queueAll(); await db.setKv('syncedUser', user.id); }
  schedule(200);
}

export function schedule(ms = 4000) {
  if (!user) return;
  clearTimeout(timer);
  timer = setTimeout(() => syncNow().catch(() => {}), ms);
}
onLocalChange(() => schedule());
window.addEventListener('online', () => schedule(500));
setInterval(() => { if (document.visibilityState === 'visible') schedule(0); }, 120000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') schedule(1000); });

export function syncNow() {
  if (!sb || !user) return Promise.resolve(false);
  if (running) return running;
  const job = (async () => {
    await null; // make sure `running` is assigned before this job can finish
    try {
      if (!navigator.onLine) { set({ status: 'offline' }); setTimeout(() => schedule(0), 15000); return false; }
      set({ status: 'syncing', error: '' });
      await push();
      const changed = await pull();
      const now = Date.now(); await db.setKv('lastSync', now);
      set({ status: 'idle', lastSync: now, pending: (await db.all('outbox')).length });
      if (changed) listeners.forEach(fn => fn('pulled'));
      return changed;
    } catch (e) {
      console.warn('sync failed', e);
      set({ status: 'error', error: e.message || String(e), pending: (await db.all('outbox')).length });
      setTimeout(() => schedule(0), 30000); // retry; failed changes stay queued in the outbox
      return false;
    }
  })();
  running = job.finally(() => { running = null; });
  return running;
}

async function push() {
  const items = (await db.all('outbox')).sort((a, b) => a.ts - b.ts);
  set({ pending: items.length });
  const rows = [];
  for (const it of items) {
    const row = { user_id: user.id, store: it.store, id: it.rid, deleted: !!it.deleted, data: null, client_updated_at: it.ts };
    if (!it.deleted) {
      const rec = await db.get(it.store, it.rid);
      if (!rec) { row.deleted = true; }
      else if (it.store === 'kv') { row.data = rec.value; row.client_updated_at = rec.updatedAt || it.ts; }
      else if (it.store === 'files') {
        if (rec.blob) { const { error } = await sb.storage.from(FILE_BUCKET).upload(`${user.id}/${rec.id}`, rec.blob, { upsert: true, contentType: rec.type || 'application/octet-stream' }); if (error) throw error; }
        const { blob, ...meta } = rec; row.data = meta; row.client_updated_at = rec.updatedAt || it.ts;
      } else if (it.store === 'journeys') {
        const pts = rec.status === 'done' ? await db.pointsFor(rec.id) : [];
        row.data = { ...rec, route: pts.map(p => [+p.lat.toFixed(6), +p.lng.toFixed(6), p.ts, p.acc]) };
        row.client_updated_at = rec.updatedAt || it.ts;
      } else { row.data = rec; row.client_updated_at = rec.updatedAt || it.ts; }
    }
    if (row.deleted && it.store === 'files') await sb.storage.from(FILE_BUCKET).remove([`${user.id}/${it.rid}`]);
    rows.push({ row, it });
  }
  for (let i = 0; i < rows.length; i += 200) {
    const chunk = rows.slice(i, i + 200);
    const { error } = await sb.from('records').upsert(chunk.map(c => c.row), { onConflict: 'user_id,store,id' });
    if (error) throw error;
    // Remove from the outbox only if the record was not edited again while uploading.
    for (const { it } of chunk) { const cur = await db.get('outbox', it.id); if (cur && cur.ts === it.ts) await db.del('outbox', it.id); }
  }
}

async function pull() {
  const since = await db.kv('lastPull', null);
  let maxSeen = since, changed = false, from = 0;
  const outbox = new Set((await db.all('outbox')).map(o => o.id));
  for (;;) {
    let q = sb.from('records').select('store,id,data,deleted,client_updated_at,server_updated_at').order('server_updated_at', { ascending: true }).range(from, from + 499);
    if (since) q = q.gt('server_updated_at', new Date(new Date(since).getTime() - 5000).toISOString());
    const { data, error } = await q;
    if (error) throw error;
    for (const r of data) {
      if (!maxSeen || r.server_updated_at > maxSeen) maxSeen = r.server_updated_at;
      if (!(SYNCED.includes(r.store) || (r.store === 'kv' && KV_SYNCED.includes(r.id)))) continue;
      if (outbox.has(`${r.store}|${r.id}`)) continue; // local edit waiting to upload wins; it is newer
      const local = await db.get(r.store, r.id);
      const localTs = local?.updatedAt || 0;
      if (r.deleted) {
        if (local) { if (r.store === 'journeys') await db.delPoints(r.id); await db.del(r.store, r.id, { remote: true }); changed = true; }
        continue;
      }
      if (local && localTs >= r.client_updated_at) continue;
      if (r.store === 'kv') { await db.put('kv', { id: r.id, value: r.data, updatedAt: r.client_updated_at }, { remote: true }); changed = true; continue; }
      const rec = { ...r.data, updatedAt: r.client_updated_at };
      if (r.store === 'files') {
        const { data: blob, error: e2 } = await sb.storage.from(FILE_BUCKET).download(`${user.id}/${r.id}`);
        if (e2) { console.warn('file download failed', r.id, e2); continue; }
        rec.blob = blob;
      }
      if (r.store === 'journeys') {
        const route = rec.route || []; delete rec.route;
        if (route.length) { await db.delPoints(rec.id); for (const [lat, lng, ts, acc] of route) await db.put('points', { journeyId: rec.id, lat, lng, ts, acc }, { remote: true }); }
      }
      await db.put(r.store, rec, { remote: true });
      changed = true;
    }
    if (data.length < 500) break;
    from += 500;
  }
  if (maxSeen) await db.setKv('lastPull', maxSeen);
  return changed;
}

// PRD 7.3: account deletion. Removes cloud records, files and the login (via the delete_my_account SQL function).
export async function deleteCloudAccount() {
  if (!sb || !user) return;
  const { data: files } = await sb.storage.from(FILE_BUCKET).list(user.id, { limit: 1000 });
  if (files?.length) await sb.storage.from(FILE_BUCKET).remove(files.map(f => `${user.id}/${f.name}`));
  await sb.from('records').delete().eq('user_id', user.id);
  const { error } = await sb.rpc('delete_my_account');
  if (error) throw error;
  await signOut();
}
