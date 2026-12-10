import { db, uid, STORES } from './db.js';
import { esc, $, $$, num, optNum, money, km, litres, dur, clock, fmtDate, fmtTime, fmtDT, ymd, localDT, parseLocalDT, parseYMD, toCSV, download, fileToDataURL, dataURLToBlob, sha256, loadScript } from './util.js';
import { parseQR, parsePaymentText, parseDocumentText, upiLink } from './parse.js';
import { computeStats, periodRange, docStatus, actualMileage, estimateJourneyFuel, tripEarnings, SPEND_STATUSES } from './calc.js';
import { startJourney, stopJourney, discardJourney, ensureWatching, onTrack, gpsState, activeJourneys, restartTracking, wakeLockActive } from './tracker.js';
import { cloud, onCloud, initCloud, cloudConfig, signedIn, signIn, signUp, magicLink, resetPassword, updatePassword, signOut, syncNow, deleteCloudAccount } from './cloud.js';
import { field, area, select, check, seg, openSheet, closeSheet, closeAll, sheetOpen, confirmDlg, toast, icon } from './ui.js';

// ---------------------------------------------------------------- state
const S = { vehicles: [], journeys: [], fuel: [], expenses: [], commercial: [], documents: [], settings: {}, profile: null, vid: null, unlocked: false, period: 'week', pFrom: '', pTo: '', aVehicle: '', ledger: 'payments', ledgerFilter: 'all', tripsTab: 'journeys' };
const DEFAULT_SETTINGS = { reminderOffsets: [30, 7, 1, 0], notifications: false, rideNotification: true, maxAccuracy: 35, keepAwake: true, demoGps: false, paymentLocation: false };
const FUEL_TYPES = ['Petrol', 'Diesel', 'CNG', 'Electric', 'E20 Petrol', 'Other'];
const PAY_METHODS = ['UPI', 'Cash', 'Debit card', 'Credit card', 'Fuel card / wallet', 'Other'];
const CATEGORIES = ['Engine oil', 'Servicing', 'Repairs', 'Tyres', 'Insurance', 'PUC', 'Parking', 'Tolls', 'Accessories', 'Other'];
const PLATFORMS = ['Rapido', 'Uber Moto', 'Ola Bike', 'Swiggy', 'Zomato', 'Zepto', 'Blinkit', 'Porter', 'Other platform', 'Independent ride'];
const DOC_TYPES = [['DL', 'Driving Licence'], ['RC', 'Registration Certificate'], ['Insurance', 'Insurance'], ['PUC', 'Pollution Under Control'], ['Other', 'Other document']];
const STATUS = { draft: 'Draft', awaiting: 'Awaiting payment', confirmed: 'User confirmed', proof: 'Proof attached', verified: 'Verified (authorised source)', failed: 'Failed', cancelled: 'Cancelled' };
const ALLOC = [['shared', 'Shared (split by km)'], ['personal', 'Personal'], ['commercial', 'Commercial']];
const CLASSES = [['personal', 'Personal'], ['commercial', 'Commercial'], ['other', 'Other']];

const veh = id => S.vehicles.find(v => v.id === id);
const vName = id => { const v = veh(id); return v ? (v.nickname || `${v.make} ${v.model}`.trim() || v.regNo) : 'Unknown vehicle'; };
const curV = () => veh(S.vid) || S.vehicles[0];
const vOpts = () => S.vehicles.map(v => [v.id, `${vName(v.id)}${v.regNo ? ' · ' + v.regNo : ''}`]);
const pill = (txt, k = '') => `<span class="pill ${k}">${esc(txt)}</span>`;
const statusPill = s => pill(STATUS[s] || s, 'st-' + s);
const estTag = '<span class="tag est" title="Calculated from distance and configured mileage">Estimated</span>';
const actTag = '<span class="tag act" title="From recorded transactions">Actual</span>';

async function reload() {
  const [vehicles, journeys, fuel, expenses, commercial, documents] = await Promise.all(['vehicles', 'journeys', 'fuel', 'expenses', 'commercial', 'documents'].map(s => db.all(s)));
  Object.assign(S, { vehicles: vehicles.filter(v => !v.archived).sort((a, b) => a.createdAt - b.createdAt), allVehicles: vehicles, journeys: journeys.sort((a, b) => b.startTs - a.startTs), fuel: fuel.sort((a, b) => b.ts - a.ts), expenses: expenses.sort((a, b) => b.ts - a.ts), commercial: commercial.sort((a, b) => b.ts - a.ts), documents });
  S.settings = { ...DEFAULT_SETTINGS, ...(await db.kv('settings', {})) };
  S.profile = await db.kv('profile', null);
  S.vid = (await db.kv('currentVehicle', null)) || S.vehicles[0]?.id || null;
  if (S.vid && !veh(S.vid)) S.vid = S.vehicles[0]?.id || null;
}
const saveSettings = async patch => { S.settings = { ...S.settings, ...patch }; await db.setKv('settings', S.settings); };

// ---------------------------------------------------------------- routing / render
const VIEWS = { home: viewHome, trips: viewTrips, add: viewAdd, analytics: viewAnalytics, vehicle: viewVehicle, account: viewAccount };
const route = () => { const h = location.hash.slice(1); return VIEWS[h] ? h : 'home'; };
let tick = null;

async function render() {
  const main = $('#main');
  clearInterval(tick);
  if (S.settings.pinHash && !S.unlocked) { document.body.dataset.mode = 'locked'; main.innerHTML = viewLock(); return; }
  if (!S.profile || !S.vehicles.length) { document.body.dataset.mode = 'onboard'; main.innerHTML = viewOnboard(); return; }
  document.body.dataset.mode = 'app';
  const r = route();
  $$('.nav a').forEach(a => a.classList.toggle('on', a.getAttribute('href') === '#' + r));
  $('#vehSwitch').innerHTML = vOpts().map(([v, t]) => `<option value="${esc(v)}" ${v === S.vid ? 'selected' : ''}>${esc(t)}</option>`).join('');
  main.innerHTML = VIEWS[r]();
  main.dataset.view = r;
  if (r === 'analytics') drawCharts();
  if (S.journeys.some(j => j.status === 'active')) tick = setInterval(liveTick, 1000);
  liveTick();
}

function liveTick() {
  const now = Date.now();
  for (const el of $$('[data-elapsed]')) el.textContent = clock(now - +el.dataset.elapsed);
  for (const el of $$('[data-gps]')) el.innerHTML = gpsBadge();
}

function gpsBadge() {
  const s = gpsState.status;
  if (S.settings.demoGps) return `<span class="gps ok">Demo GPS</span>`;
  if (s === 'error') return `<span class="gps bad">${esc(gpsState.error)}</span>`;
  if (s === 'weak') return `<span class="gps warn">Weak GPS · ±${Math.round(gpsState.accuracy)} m (ignored)</span>`;
  if (s === 'good') return `<span class="gps ok">GPS ±${Math.round(gpsState.accuracy)} m</span>`;
  return `<span class="gps">Finding GPS…</span>`;
}

// ---------------------------------------------------------------- lock & onboarding
function viewLock() {
  return `<section class="lock"><div class="brand big">${logo()}<b>RodeOn</b></div><p>Enter your app PIN to open your records.</p>
  <form data-form="unlock" class="stack-sm"><input name="pin" type="password" inputmode="numeric" autocomplete="current-password" placeholder="PIN" aria-label="PIN" required><button class="btn primary">Unlock</button></form></section>`;
}

function viewOnboard() {
  const v = {};
  return `<section class="onboard">
   <div class="hero"><div class="brand big">${logo()}<b>RodeOn</b></div>
   <h1>Every ride, rupee and renewal in one ledger.</h1>
   ${cloud.status === 'signedout' || cloud.status === 'idle' ? `<p><button class="btn" data-act="cloudauth">${icon('user')} ${cloud.email ? 'Signed in as ' + esc(cloud.email) + ' · restoring…' : 'Sign in to restore your data'}</button></p>` : ''}
   <p class="lead">Track journeys with START/STOP, log fuel by scanning the pump's UPI QR, read payment screenshots, record platform earnings and keep your DL, RC, insurance and PUC on time. Everything is stored on this device and works offline.</p></div>
   <form data-form="onboard" class="card form">
     <h2>${S.profile ? 'Add your motorcycle' : 'Set up your profile and motorcycle'}</h2>
     ${S.profile ? '' : `<div class="grid2">${field('Your name', 'name', '', 'text', 'required autocomplete="name"')}${field('Mobile (optional)', 'phone', '', 'tel', 'autocomplete="tel"')}</div>`}
     ${vehicleFields(v)}
     <div class="row end"><button type="button" class="btn ghost" data-act="seed">Explore with sample data</button><button class="btn primary">Start using RodeOn</button></div>
   </form></section>`;
}

function vehicleFields(v) {
  return `<div class="grid2">
    ${field('Make', 'make', v.make, 'text', 'required placeholder="Honda"')}${field('Model', 'model', v.model, 'text', 'required placeholder="Shine 125"')}
    ${field('Registration number', 'regNo', v.regNo, 'text', 'placeholder="KA05MX4321" autocapitalize="characters"')}${field('Nickname (optional)', 'nickname', v.nickname)}
    ${select('Fuel type', 'fuelType', FUEL_TYPES, v.fuelType || 'Petrol')}${field('Tank capacity (L)', 'tankCapacity', v.tankCapacity ?? '', 'number', 'placeholder="10.5"')}
    ${field('Configured mileage (km/L)', 'mileage', v.mileage ?? '', 'number', 'required placeholder="55"')}${field('Fuel price (₹/L)', 'fuelPrice', v.fuelPrice ?? '', 'number', 'required placeholder="102.9"')}
    ${field('Current odometer (km)', 'odometer', v.odometer ?? '', 'number', 'placeholder="18450"')}</div>`;
}
const readVehicle = (fd, base = {}) => ({ ...base, make: fd.make.trim(), model: fd.model.trim(), regNo: fd.regNo.trim().toUpperCase().replace(/\s+/g, ''), nickname: fd.nickname.trim(), fuelType: fd.fuelType, tankCapacity: optNum(fd.tankCapacity), mileage: num(fd.mileage), fuelPrice: num(fd.fuelPrice), odometer: optNum(fd.odometer) });

const logo = () => `<svg class="logo" viewBox="0 0 40 40" aria-hidden="true"><circle cx="20" cy="20" r="18" fill="var(--accent)"/><path d="M11 25a9 9 0 1 1 18 0" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round"/><path d="M20 25l6-8" stroke="#fff" stroke-width="3.2" stroke-linecap="round"/><circle cx="20" cy="25" r="2.6" fill="#fff"/></svg>`;

// ---------------------------------------------------------------- HOME
function rideCard() {
  const v = curV();
  const act = S.journeys.find(j => j.status === 'active' && j.vehicleId === v.id);
  const others = S.journeys.filter(j => j.status === 'active' && j.vehicleId !== v.id);
  if (act) {
    const el = Date.now() - act.startTs;
    const spd = el > 60000 ? act.distanceKm / (el / 3600000) : 0;
    return `<section class="ride on" aria-live="polite">
      <div class="ride-top"><span class="ride-status"><i></i>Ride ON</span><span data-gps>${gpsBadge()}</span></div>
      <div class="dial">
        <svg viewBox="0 0 200 200" class="dial-svg" aria-hidden="true"><circle cx="100" cy="100" r="86" class="dial-track"/><circle cx="100" cy="100" r="86" class="dial-run"/></svg>
        <div class="dial-c"><div class="big-num" data-elapsed="${act.startTs}">${clock(el)}</div><div class="muted">elapsed</div></div>
      </div>
      <div class="ride-stats">
        <div><b>${km(act.distanceKm)}</b><span>distance</span></div>
        <div><b>${spd.toFixed(1)} km/h</b><span>average speed</span></div>
        <div><b>${fmtTime(act.startTs)}</b><span>started</span></div>
      </div>
      <p class="ride-meta">${icon('bike')} ${esc(vName(v.id))} · ${icon('pin')} ${act.startLoc ? `${act.startLoc.lat.toFixed(4)}, ${act.startLoc.lng.toFixed(4)}` : 'Start location not captured'}</p>
      <button class="ignition stop" data-act="stop" data-id="${act.id}"><span>STOP RIDE</span></button>
      <p class="hint">${S.settings.demoGps ? 'Demo GPS is simulating movement.' : 'Keep RodeOn open while riding. Browsers pause GPS when the screen is locked' + (wakeLockActive() ? ', so the screen is being kept awake.' : '.')}</p>
      ${others.length ? `<p class="hint">${others.map(o => `${esc(vName(o.vehicleId))} also has a ride in progress.`).join(' ')}</p>` : ''}
    </section>`;
  }
  return `<section class="ride">
    <div class="ride-top"><span class="ride-status off"><i></i>Ride OFF</span><span class="muted">${esc(vName(v.id))}</span></div>
    <button class="ignition" data-act="start"><span>START</span><small>tap to begin journey</small></button>
    <p class="hint">Starts GPS tracking for ${esc(vName(v.id))}. Install RodeOn and long-press its icon for a START/STOP shortcut.</p>
    ${others.length ? `<p class="hint">${others.map(o => `${esc(vName(o.vehicleId))} has a ride in progress.`).join(' ')}</p>` : ''}
  </section>`;
}

function viewHome() {
  const r = periodRange('today');
  const s = computeStats({ ...r, vehicleId: S.vid, ...S });
  const review = S.journeys.filter(j => j.status === 'done' && j.needsReview).slice(0, 3);
  const pending = S.fuel.filter(f => f.status === 'awaiting');
  const docs = S.documents.map(d => ({ d, st: docStatus(d) })).filter(x => x.st.days != null && x.st.days <= 30).sort((a, b) => a.st.days - b.st.days);
  const trans = [...S.fuel.map(f => ({ ...f, _k: 'fuel' })), ...S.expenses.map(e => ({ ...e, _k: 'exp' }))].filter(t => t.vehicleId === S.vid).sort((a, b) => b.ts - a.ts).slice(0, 5);
  const journeys = S.journeys.filter(j => j.status === 'done' && j.vehicleId === S.vid).slice(0, 5);
  return `
  <div class="home-grid">
    ${rideCard()}
    <section class="today">
      <h2>Today</h2>
      <div class="tiles">
        <div class="tile"><span>Distance</span><b>${km(s.km)}</b></div>
        <div class="tile"><span>Travel time</span><b>${dur(s.ms)}</b></div>
        <div class="tile"><span>Fuel spend ${actTag}</span><b>${money(s.fuelSpend)}</b><small>${money(s.estFuelCost)} estimated use</small></div>
        <div class="tile"><span>Earnings</span><b>${money(s.earnings)}</b></div>
        <div class="tile wide ${s.netCommercial < 0 ? 'neg' : ''}"><span>Net commercial income</span><b>${money(s.netCommercial)}</b><small>earnings − ${s.commercialFuelBasis} commercial fuel − commercial expenses</small></div>
      </div>
      ${pending.map(p => `<button class="banner warn" data-act="payfollow" data-id="${p.id}">${icon('alert')}<span>Did your ${money(p.amount, true)} payment to ${esc(p.station || 'the merchant')} go through? <u>Update status</u></span></button>`).join('')}
      ${review.map(j => `<button class="banner" data-act="journey" data-id="${j.id}">${icon('route')}<span>Classify your ${km(j.distanceKm)} ride from ${fmtTime(j.startTs)}: personal, commercial or other?</span></button>`).join('')}
      ${installBanner()}
    </section>
    <section class="card">
      <div class="card-h"><h2>Upcoming renewals</h2><a href="#vehicle">Wallet</a></div>
      ${docs.length ? docs.map(({ d, st }) => `<button class="li" data-act="doc" data-id="${d.id}"><span class="li-ic doc-${st.key}">${icon('doc')}</span><span class="li-t"><b>${esc(docLabel(d))}</b><small>${esc(d.expiryDate ? fmtDate(parseYMD(d.expiryDate)) : '')}</small></span>${pill(st.label, 'd-' + st.key)}</button>`).join('') : `<p class="empty">No documents expiring in the next 30 days.</p>`}
    </section>
    <section class="card">
      <div class="card-h"><h2>Recent journeys</h2><a href="#trips">All trips</a></div>
      ${journeys.length ? journeys.map(journeyRow).join('') : `<p class="empty">No journeys yet. Tap START when you set off.</p>`}
    </section>
    <section class="card">
      <div class="card-h"><h2>Recent transactions</h2><a href="#add">Ledger</a></div>
      ${trans.length ? trans.map(txRow).join('') : `<p class="empty">No fuel or expenses recorded yet.</p>`}
    </section>
  </div>`;
}

let deferredInstall = null;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferredInstall = e; if (route() === 'home' && !sheetOpen()) render(); });
const installBanner = () => deferredInstall ? `<button class="banner accent" data-act="install">${icon('download')}<span>Install RodeOn for a home-screen icon with START/STOP and Scan QR shortcuts.</span></button>` : '';

const journeyRow = j => `<button class="li" data-act="journey" data-id="${j.id}">
  <span class="li-ic c-${j.classification || 'none'}">${icon('route')}</span>
  <span class="li-t"><b>${km(j.distanceKm)} · ${dur(j.durationMs)}</b><small>${fmtDate(j.startTs)}, ${fmtTime(j.startTs)}–${fmtTime(j.endTs)}${j.startLabel || j.endLabel ? ' · ' + esc([j.startLabel, j.endLabel].filter(Boolean).join(' → ')) : ''}</small></span>
  ${j.classification ? pill(CLASSES.find(c => c[0] === j.classification)[1], 'c-' + j.classification) : pill('Unclassified', 'warn')}</button>`;

const txRow = t => t._k === 'fuel'
  ? `<button class="li" data-act="fuelrec" data-id="${t.id}"><span class="li-ic fuel">${icon('fuel')}</span><span class="li-t"><b>${money(t.amount, true)} · ${esc(t.station || 'Fuel')}</b><small>${fmtDT(t.ts)}${t.litres ? ' · ' + litres(t.litres) : ''}</small></span>${statusPill(t.status)}</button>`
  : `<button class="li" data-act="exprec" data-id="${t.id}"><span class="li-ic exp">${icon('wrench')}</span><span class="li-t"><b>${money(t.amount, true)} · ${esc(t.category)}</b><small>${fmtDate(t.ts)}${t.notes ? ' · ' + esc(t.notes) : ''}</small></span>${pill(ALLOC.find(a => a[0] === t.allocation)?.[1].split(' ')[0] || '')}</button>`;

// ---------------------------------------------------------------- TRIPS
function viewTrips() {
  const tab = S.tripsTab;
  const head = `<div class="view-h"><h1>Trips</h1><div class="seg tabs">${[['journeys', 'Journeys'], ['commercial', 'Commercial earnings']].map(([k, t]) => `<button class="${tab === k ? 'on' : ''}" data-act="tripstab" data-k="${k}">${t}</button>`).join('')}</div></div>`;
  if (tab === 'commercial') {
    const list = S.commercial.filter(c => c.vehicleId === S.vid);
    return head + `<div class="row"><button class="btn primary" data-act="newcomm">${icon('plus')} Add commercial trip</button></div>
      <section class="card">${list.length ? list.map(commRow).join('') : '<p class="empty">No commercial trips yet. Add Rapido, Uber Moto or independent rides with their earnings.</p>'}</section>`;
  }
  const list = S.journeys.filter(j => j.vehicleId === S.vid && j.status === 'done');
  const groups = {};
  for (const j of list) (groups[ymd(j.startTs)] ||= []).push(j);
  return head + `<div class="row"><button class="btn" data-act="manualjourney">${icon('plus')} Add journey manually</button></div>
    ${Object.keys(groups).length ? Object.entries(groups).map(([d, js]) => `<section class="card"><div class="card-h"><h2>${fmtDate(parseYMD(d))}</h2><span class="muted">${km(js.reduce((a, j) => a + j.distanceKm, 0))} · ${dur(js.reduce((a, j) => a + (j.durationMs || 0), 0))}</span></div>${js.map(journeyRow).join('')}</section>`).join('') : '<section class="card"><p class="empty">No journeys recorded for this vehicle yet.</p></section>'}`;
}
const commRow = c => `<button class="li" data-act="comm" data-id="${c.id}"><span class="li-ic comm">${icon('coins')}</span><span class="li-t"><b>${money(tripEarnings(c), true)} · ${esc(c.platform)}</b><small>${fmtDT(c.ts)}${c.distanceKm ? ' · ' + km(+c.distanceKm) : ''}${c.tripId ? ' · #' + esc(c.tripId) : ''}</small></span>${c.journeyId ? pill('Linked ride', 'c-commercial') : ''}</button>`;

async function journeySheet(id) {
  const j = S.journeys.find(x => x.id === id) || await db.get('journeys', id);
  if (!j) return;
  const pts = await db.pointsFor(id);
  const v = veh(j.vehicleId) || {};
  const est = estimateJourneyFuel(j, v);
  const loc = l => l ? `<a href="https://www.openstreetmap.org/?mlat=${l.lat}&mlon=${l.lng}#map=16/${l.lat}/${l.lng}" target="_blank" rel="noopener">${l.lat.toFixed(5)}, ${l.lng.toFixed(5)}</a>` : 'Not captured';
  const linked = S.commercial.filter(c => c.journeyId === id);
  const el = openSheet(j.needsReview ? 'Journey summary' : 'Journey', `
    ${routeSvg(pts)}
    <div class="stat-grid">
      <div><span>Distance</span><b>${km(j.distanceKm)}</b></div><div><span>Duration</span><b>${dur(j.durationMs)}</b></div>
      <div><span>Average speed</span><b>${(j.avgSpeed || 0).toFixed(1)} km/h</b></div><div><span>Fuel used ${estTag}</span><b>${litres(est.litres)} · ${money(est.cost)}</b></div>
    </div>
    <dl class="kv">
      <dt>Vehicle</dt><dd>${esc(vName(j.vehicleId))}</dd>
      <dt>Start</dt><dd>${fmtDT(j.startTs)} · ${loc(j.startLoc)}</dd>
      <dt>End</dt><dd>${fmtDT(j.endTs)} · ${loc(j.endLoc)}</dd>
      <dt>GPS points</dt><dd>${pts.length}${j.gaps ? ` · ${j.gaps} signal gap${j.gaps > 1 ? 's' : ''} bridged in a straight line` : ''}${j.source === 'manual' ? ' · entered manually' : j.source === 'demo' ? ' · demo GPS' : ''}</dd>
      ${j.history?.length ? `<dt>Corrections</dt><dd>${j.history.map(h => `${fmtDT(h.ts)}: ${h.changes.map(c => esc(c.field)).join(', ')}`).join('<br>')}</dd>` : ''}
    </dl>
    <form data-form="journey" data-id="${j.id}" class="form">
      <span class="lbl">Classify this journey</span>${seg('classification', CLASSES, j.classification || '')}
      <div class="grid2">${field('Start place label', 'startLabel', j.startLabel, 'text', 'placeholder="Home"')}${field('End place label', 'endLabel', j.endLabel, 'text', 'placeholder="Office"')}</div>
      <details ${j.source === 'manual' ? 'open' : ''}><summary>Correct this journey</summary>
        <div class="grid2">${field('Distance (km)', 'distanceKm', (j.distanceKm || 0).toFixed(2), 'number')}${select('Vehicle', 'vehicleId', vOpts(), j.vehicleId)}
        ${field('Start', 'start', localDT(j.startTs), 'datetime-local')}${field('End', 'end', localDT(j.endTs), 'datetime-local')}</div></details>
      ${area('Notes', 'notes', j.notes)}
      <div class="row end"><button type="button" class="btn ghost danger-t" data-act="deljourney" data-id="${j.id}">${icon('trash')} Delete</button>
      ${linked.length ? '' : `<button type="button" class="btn" data-act="earnfor" data-id="${j.id}">${icon('coins')} Add earnings</button>`}
      <button class="btn primary">Save</button></div>
    </form>`);
  if (j.needsReview) { j.needsReview = false; await db.put('journeys', j); }
  return el;
}

function routeSvg(pts) {
  if (pts.length < 2) return `<div class="route empty-route">${icon('route')}<span>${pts.length ? 'Only one GPS fix recorded' : 'No GPS route recorded'}</span></div>`;
  const lat0 = pts[0].lat * Math.PI / 180;
  const xy = pts.map(p => [p.lng * Math.cos(lat0), -p.lat]);
  const xs = xy.map(p => p[0]), ys = xy.map(p => p[1]);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  const span = Math.max(maxX - minX, maxY - minY) || 1e-6, W = 320, H = 180, pad = 16;
  const sc = Math.min((W - 2 * pad) / (maxX - minX || span), (H - 2 * pad) / (maxY - minY || span));
  const ox = (W - (maxX - minX) * sc) / 2, oy = (H - (maxY - minY) * sc) / 2;
  const P = xy.map(([x, y]) => [ox + (x - minX) * sc, oy + (y - minY) * sc]);
  const d = P.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join('');
  const a = P[0], b = P[P.length - 1];
  return `<div class="route"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Route shape of this journey"><path d="${d}" class="r-casing"/><path d="${d}" class="r-line"/><circle cx="${a[0]}" cy="${a[1]}" r="6" class="r-start"/><circle cx="${b[0]}" cy="${b[1]}" r="6" class="r-end"/></svg><span class="route-l">Route · ${pts.length} points</span></div>`;
}

function manualJourneySheet() {
  const now = Date.now();
  openSheet('Add journey manually', `<form data-form="manualjourney" class="form">
    <div class="grid2">${select('Vehicle', 'vehicleId', vOpts(), S.vid)}${field('Distance (km)', 'distanceKm', '', 'number', 'required')}
    ${field('Start', 'start', localDT(now - 3600000), 'datetime-local', 'required')}${field('End', 'end', localDT(now), 'datetime-local', 'required')}
    ${field('Start place', 'startLabel')}${field('End place', 'endLabel')}</div>
    <span class="lbl">Classification</span>${seg('classification', CLASSES, 'personal')}
    ${area('Notes', 'notes')}<div class="row end"><button class="btn primary">Save journey</button></div></form>`);
}

// ---------------------------------------------------------------- ADD EXPENSE / LEDGER
function viewAdd() {
  const L = S.ledger, f = S.ledgerFilter;
  const pay = S.fuel.filter(x => x.vehicleId === S.vid && (f === 'all' || x.status === f));
  const exp = S.expenses.filter(x => x.vehicleId === S.vid);
  const mil = actualMileage(S.fuel.filter(x => x.vehicleId === S.vid));
  const v = curV();
  return `<div class="view-h"><h1>Add expense</h1></div>
  <div class="actions">
    <button class="act-tile hero-act" data-act="qr">${icon('qr')}<span><b>Scan fuel QR</b><small>Pump UPI code, with or without amount. Confirm, pay in your UPI app, keep the proof.</small></span></button>
    <button class="act-tile" data-act="newfuel">${icon('fuel')}<b>Fuel entry</b><small>Litres, price, odometer</small></button>
    <button class="act-tile" data-act="import">${icon('image')}<b>Payment screenshot</b><small>GPay, PhonePe, Paytm…</small></button>
    <button class="act-tile" data-act="newexp">${icon('wrench')}<b>Other expense</b><small>Service, oil, tyres, tolls</small></button>
    <button class="act-tile" data-act="newcomm">${icon('coins')}<b>Commercial trip</b><small>Platform earnings</small></button>
  </div>
  <section class="card mileage">
    <div><span>Configured mileage</span><b>${v.mileage || '—'} km/L</b></div>
    <div><span>Actual mileage ${actTag}</span><b>${mil ? mil.kmpl.toFixed(1) + ' km/L' : '—'}</b><small>${mil ? `${mil.samples} full-tank interval${mil.samples > 1 ? 's' : ''}, ${Math.round(mil.km)} km` : 'Log two full-tank fills with odometer readings'}</small></div>
    ${mil && v.mileage ? `<button class="btn ghost" data-act="usemileage" data-v="${mil.kmpl.toFixed(1)}">Use ${mil.kmpl.toFixed(1)} km/L for estimates</button>` : ''}
  </section>
  <div class="seg tabs">${[['payments', `Fuel & payments (${S.fuel.filter(x => x.vehicleId === S.vid).length})`], ['expenses', `Other expenses (${exp.length})`]].map(([k, t]) => `<button class="${L === k ? 'on' : ''}" data-act="ledger" data-k="${k}">${t}</button>`).join('')}</div>
  ${L === 'payments' ? `<div class="chips">${['all', ...Object.keys(STATUS)].map(k => `<button class="chip ${f === k ? 'on' : ''}" data-act="lfilter" data-k="${k}">${k === 'all' ? 'All' : STATUS[k].replace(' (authorised source)', '')}</button>`).join('')}</div>
    <section class="card">${pay.length ? pay.map(t => txRow({ ...t, _k: 'fuel' })).join('') : '<p class="empty">No fuel payments match.</p>'}</section>`
    : `<section class="card">${exp.length ? exp.map(t => txRow({ ...t, _k: 'exp' })).join('') : '<p class="empty">No other expenses yet.</p>'}</section>`}
  <p class="fine">A scanned QR or an opened UPI app does not prove a payment succeeded. Screenshots are your own evidence, not bank confirmation, so RodeOn never marks a payment as verified on its own.</p>`;
}

function fuelSheet(rec = {}, opts = {}) {
  const v = veh(rec.vehicleId) || curV();
  const r = { vehicleId: v.id, ts: Date.now(), pricePerL: v.fuelPrice, paymentMethod: 'UPI', status: 'confirmed', allocation: 'shared', fuelType: v.fuelType, fullTank: false, ...rec };
  openSheet(rec.id ? 'Edit fuel record' : 'Fuel entry', `<form data-form="fuel" data-id="${r.id || ''}" class="form">
    <div class="grid2">${select('Vehicle', 'vehicleId', vOpts(), r.vehicleId)}${field('Petrol station', 'station', r.station, 'text', 'placeholder="HP, Koramangala"')}
    ${field('Date and time', 'ts', localDT(r.ts), 'datetime-local', 'required')}${select('Fuel type', 'fuelType', FUEL_TYPES, r.fuelType)}
    ${field('Fuel quantity (L)', 'litres', r.litres ?? '', 'number', 'data-calc')}${field('Price per litre (₹)', 'pricePerL', r.pricePerL ?? '', 'number', 'data-calc')}
    ${field('Total amount (₹)', 'amount', r.amount ?? '', 'number', 'required data-calc')}${field('Odometer (km)', 'odometer', r.odometer ?? '', 'number', `placeholder="${v.odometer || ''}"`)}
    ${select('Payment method', 'paymentMethod', PAY_METHODS, r.paymentMethod)}${select('Payment status', 'status', Object.entries(STATUS).filter(([k]) => k !== 'verified'), r.status)}
    ${field('UTR / reference (optional)', 'utr', r.utr)}${select('Allocation', 'allocation', ALLOC, r.allocation)}</div>
    ${check('Filled to full tank (used to calculate actual mileage)', 'fullTank', r.fullTank)}
    <label class="f"><span>Receipt (optional)</span><input type="file" name="receipt" accept="image/*,application/pdf"></label>
    ${r.merchantUpi ? `<p class="muted">Merchant UPI: ${esc(r.merchantUpi)} · QR type ${esc(r.qrType)}</p>` : ''}
    ${area('Notes', 'notes', r.notes)}
    <div class="row end">${rec.id ? `<button type="button" class="btn ghost danger-t" data-act="delfuel" data-id="${rec.id}">${icon('trash')} Delete</button>` : ''}<button class="btn primary">Save fuel record</button></div>
  </form>`, { onMount: b => bindFuelCalc(b) });
  void opts;
}

function bindFuelCalc(b) {
  const L = $('[name=litres]', b), P = $('[name=pricePerL]', b), A = $('[name=amount]', b);
  if (!L || !P || !A) return;
  let lastEdited = [];
  const upd = e => {
    lastEdited = [e.target.name, ...lastEdited.filter(n => n !== e.target.name)].slice(0, 2);
    const l = num(L.value), p = num(P.value), a = num(A.value);
    const target = ['litres', 'pricePerL', 'amount'].find(n => !lastEdited.includes(n));
    if (target === 'amount' && l && p) A.value = (l * p).toFixed(2);
    if (target === 'litres' && a && p) L.value = (a / p).toFixed(2);
    if (target === 'pricePerL' && a && l) P.value = (a / l).toFixed(2);
  };
  [L, P, A].forEach(i => i.addEventListener('input', upd));
}

async function storeFile(file, kind) {
  if (!file || !file.size) return null;
  const id = uid('f_');
  await db.put('files', { id, blob: file, name: file.name || `${kind}.${(file.type.split('/')[1] || 'bin')}`, type: file.type, size: file.size, kind, createdAt: Date.now() });
  return id;
}

async function fuelDetailSheet(id) {
  const f = S.fuel.find(x => x.id === id); if (!f) return;
  const proofs = (await Promise.all((f.proofIds || []).map(p => db.get('files', p)))).filter(Boolean);
  const urls = proofs.map(p => ({ p, u: URL.createObjectURL(p.blob) }));
  const el = openSheet('Fuel payment', `
    <div class="amount-hero"><b>${money(f.amount, true)}</b>${statusPill(f.status)}</div>
    <dl class="kv">
      <dt>Merchant</dt><dd>${esc(f.station || '—')}</dd>${f.merchantUpi ? `<dt>UPI ID</dt><dd>${esc(f.merchantUpi)}</dd>` : ''}
      <dt>Date</dt><dd>${fmtDT(f.ts)}</dd><dt>Vehicle</dt><dd>${esc(vName(f.vehicleId))}</dd>
      ${f.qrType ? `<dt>QR type</dt><dd>${f.qrType === 'A' ? 'Type A · amount embedded in QR' : 'Type B · amount entered before scanning'}</dd>` : ''}
      <dt>Fuel</dt><dd>${f.litres ? litres(f.litres) : '—'}${f.pricePerL ? ` at ${money(f.pricePerL, true)}/L` : ''} · ${esc(f.fuelType || '')}${f.fullTank ? ' · full tank' : ''}</dd>
      ${f.odometer ? `<dt>Odometer</dt><dd>${f.odometer} km</dd>` : ''}
      <dt>Payment</dt><dd>${esc(f.paymentMethod || '—')}${f.utr ? ` · UTR ${esc(f.utr)}` : ''}${f.app ? ` · ${esc(f.app)}` : ''}</dd>
      <dt>Allocation</dt><dd>${esc(ALLOC.find(a => a[0] === f.allocation)?.[1] || '—')}</dd>
      ${f.loc ? `<dt>Location</dt><dd>${f.loc.lat.toFixed(5)}, ${f.loc.lng.toFixed(5)}</dd>` : ''}
      ${f.notes ? `<dt>Notes</dt><dd>${esc(f.notes)}</dd>` : ''}
      ${f.history?.length ? `<dt>History</dt><dd>${f.history.map(h => `${fmtDT(h.ts)}: ${h.changes.map(c => c.field === 'status' ? `status ${esc(STATUS[c.from] || c.from)} → ${esc(STATUS[c.to] || c.to)}` : esc(c.field)).join(', ')}`).join('<br>')}</dd>` : ''}
    </dl>
    ${urls.length ? `<div class="proofs">${urls.map(({ p, u }) => p.type.startsWith('image/') ? `<a href="${u}" target="_blank" rel="noopener"><img src="${u}" alt="Payment proof"></a>` : `<a class="btn" href="${u}" target="_blank" rel="noopener">${icon('doc')} ${esc(p.name)}</a>`).join('')}</div>` : ''}
    <form data-form="fuelstatus" data-id="${f.id}" class="form">
      <label class="f"><span>Payment status</span><select name="status">${Object.entries(STATUS).map(([k, t]) => `<option value="${k}" ${k === f.status ? 'selected' : ''} ${k === 'verified' ? 'disabled' : ''}>${t}${k === 'verified' ? ' (needs a bank or UPI integration)' : ''}</option>`).join('')}</select></label>
      ${field('UTR / reference', 'utr', f.utr)}
      <div class="row end wrap">
        <button type="button" class="btn ghost" data-act="editfuel" data-id="${f.id}">${icon('edit')} Edit</button>
        <button type="button" class="btn" data-act="import" data-attach="${f.id}">${icon('image')} Attach screenshot</button>
        <button class="btn primary">Update status</button></div>
    </form>`);
  el.addEventListener('sheetclose', () => urls.forEach(x => URL.revokeObjectURL(x.u)));
}

function expenseSheet(rec = {}) {
  const r = { vehicleId: S.vid, ts: Date.now(), allocation: 'shared', category: 'Servicing', ...rec };
  openSheet(rec.id ? 'Edit expense' : 'Other expense', `<form data-form="expense" data-id="${r.id || ''}" class="form">
    <div class="grid2">${select('Vehicle', 'vehicleId', vOpts(), r.vehicleId)}${select('Category', 'category', ['Fuel', ...CATEGORIES], r.category)}
    ${field('Amount (₹)', 'amount', r.amount ?? '', 'number', 'required')}${field('Date', 'ts', ymd(r.ts), 'date', 'required')}
    ${select('Personal / commercial allocation', 'allocation', ALLOC, r.allocation)}${field('UTR / reference (optional)', 'utr', r.utr)}</div>
    <label class="f"><span>Receipt (optional)</span><input type="file" name="receipt" accept="image/*,application/pdf"></label>
    ${area('Notes', 'notes', r.notes)}
    <p class="fine">Fuel purchases go in the fuel ledger so they are not counted twice. Choosing Fuel opens the fuel entry form.</p>
    <div class="row end">${rec.id ? `<button type="button" class="btn ghost danger-t" data-act="delexp" data-id="${rec.id}">${icon('trash')} Delete</button>` : ''}<button class="btn primary">Save expense</button></div></form>`,
  { onMount: b => $('[name=category]', b).addEventListener('change', e => { if (e.target.value === 'Fuel') { closeSheet(); fuelSheet({ vehicleId: $('[name=vehicleId]', b).value }); } }) });
}

// ---------------------------------------------------------------- QR SCANNER FLOW (Module 4)
const qr = {};
function qrStartSheet() {
  const v = curV();
  Object.keys(qr).forEach(k => delete qr[k]);
  openSheet('Scan fuel QR', `<form data-form="qrstart" class="form">
    <p class="muted">Enter the amount first if the pump's QR has no amount (Type B). Leave it empty for a QR that already carries the amount (Type A).</p>
    <div class="grid2">${field('Amount to pay (₹)', 'amount', '', 'number', 'placeholder="500"')}${select('Vehicle', 'vehicleId', vOpts(), v.id)}
    ${field('Fuel quantity (L, optional)', 'litres', '', 'number')}${field('Price per litre (₹)', 'pricePerL', v.fuelPrice ?? '', 'number')}</div>
    <div class="row end"><button class="btn primary">${icon('camera')} Open scanner</button></div></form>`);
}

let camStream = null, scanLoop = null;
function stopCamera() { cancelAnimationFrame(scanLoop); scanLoop = null; if (camStream) camStream.getTracks().forEach(t => t.stop()); camStream = null; }

function scannerSheet() {
  const el = openSheet('Point at the pump QR', `<div class="scanner"><video playsinline muted></video><div class="reticle"></div><p class="scan-msg">Starting camera…</p></div>
    <div class="row wrap"><label class="btn">${icon('image')} Scan from a photo<input type="file" accept="image/*" hidden data-qrfile></label><button class="btn ghost" data-act="qrpaste">Paste UPI link</button></div>`, {
    onMount: async b => {
      const video = $('video', b), msg = $('.scan-msg', b);
      $('[data-qrfile]', b).addEventListener('change', async e => { const f = e.target.files[0]; if (!f) return; msg.textContent = 'Reading photo…'; const t = await decodeImage(f); if (t) { stopCamera(); closeSheet(el); onQrText(t); } else msg.textContent = 'No QR code found in that photo. Try a sharper, closer photo.'; });
      try {
        camStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
        video.srcObject = camStream; await video.play();
        msg.textContent = 'Hold steady. The code is read automatically.';
        const detector = 'BarcodeDetector' in window ? new window.BarcodeDetector({ formats: ['qr_code'] }) : null;
        if (!detector) await loadScript('vendor/jsQR.js');
        const cv = document.createElement('canvas'), cx = cv.getContext('2d', { willReadFrequently: true });
        let busy = false;
        const loop = async () => {
          if (!camStream) return;
          if (!busy && video.readyState >= 2) {
            busy = true;
            try {
              let text = null;
              if (detector) { const r = await detector.detect(video); text = r[0]?.rawValue; }
              else { const w = 640, h = Math.round(640 * video.videoHeight / video.videoWidth) || 480; cv.width = w; cv.height = h; cx.drawImage(video, 0, 0, w, h); const r = window.jsQR(cx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' }); text = r?.data; }
              if (text) { navigator.vibrate?.(60); stopCamera(); closeSheet(el); onQrText(text); return; }
            } catch (e) { console.warn(e); }
            busy = false;
          }
          scanLoop = requestAnimationFrame(loop);
        };
        loop();
      } catch (e) {
        msg.textContent = 'Camera not available here. Scan from a photo of the QR instead.';
      }
    },
  });
  el.addEventListener('sheetclose', stopCamera);
}

async function decodeImage(file) {
  const img = await createImageBitmap(file);
  if ('BarcodeDetector' in window) { try { const r = await new window.BarcodeDetector({ formats: ['qr_code'] }).detect(img); if (r[0]) return r[0].rawValue; } catch { /* fall through */ } }
  await loadScript('vendor/jsQR.js');
  const sc = Math.min(1, 1200 / Math.max(img.width, img.height));
  const cv = document.createElement('canvas'); cv.width = Math.round(img.width * sc); cv.height = Math.round(img.height * sc);
  const cx = cv.getContext('2d'); cx.drawImage(img, 0, 0, cv.width, cv.height);
  const r = window.jsQR(cx.getImageData(0, 0, cv.width, cv.height).data, cv.width, cv.height);
  return r?.data || null;
}

function onQrText(text) {
  const p = parseQR(text);
  if (!p.ok) {
    openSheet('Not a UPI QR', `<p class="lead">${esc(p.error)}</p><p class="muted code">${esc(p.raw.slice(0, 160))}</p><div class="row end"><button class="btn primary" data-act="qrrescan">Scan again</button></div>`);
    return;
  }
  qr.parsed = p;
  if (p.amount && qr.amount && Math.abs(p.amount - qr.amount) > 0.009) {
    openSheet('Amounts do not match', `<p class="lead">The QR asks for <b>${money(p.amount, true)}</b>, but you entered <b>${money(qr.amount, true)}</b>. Which amount are you paying?</p>
      <div class="row end wrap"><button class="btn" data-act="qramount" data-v="${qr.amount}">Use my ${money(qr.amount, true)}</button><button class="btn primary" data-act="qramount" data-v="${p.amount}">Use QR ${money(p.amount, true)}</button></div>`);
    return;
  }
  qr.final = p.amount || qr.amount || null;
  qrConfirmSheet();
}

function qrConfirmSheet() {
  const p = qr.parsed;
  const typeLabel = p.qrType === 'A' ? 'Type A · amount embedded in the QR' : 'Type B · normal QR, amount entered by you';
  openSheet('Confirm transaction', `<form data-form="qrconfirm" class="form">
    <dl class="kv">
      <dt>Merchant</dt><dd><b>${esc(p.name || 'Name not in QR')}</b>${p.city ? ` · ${esc(p.city)}` : ''}</dd>
      <dt>UPI ID</dt><dd>${esc(p.upiId || 'Not available')}</dd>
      <dt>QR type</dt><dd>${typeLabel} · ${esc(p.format)}</dd>
      <dt>Vehicle</dt><dd>${esc(vName(qr.vehicleId))}</dd>
      ${qr.litres ? `<dt>Fuel</dt><dd>${litres(qr.litres)}${qr.pricePerL ? ` at ${money(qr.pricePerL, true)}/L` : ''}</dd>` : ''}
    </dl>
    <div class="grid2">${field('Payment amount (₹)', 'amount', qr.final ?? '', 'number', `required ${p.qrType === 'A' && qr.final === p.amount ? 'readonly' : ''}`)}${field('Station name', 'station', p.name)}</div>
    ${select('Allocation', 'allocation', ALLOC, 'shared')}
    <p class="fine">Opening your UPI app does not prove the payment succeeded. After paying, come back and attach the screenshot or confirm it.</p>
    <div class="row end wrap">
      <button type="submit" class="btn ghost" name="mode" value="draft">Save as draft</button>
      <button type="submit" class="btn" name="mode" value="paid">Already paid</button>
      ${p.upiId ? `<button type="submit" class="btn primary" name="mode" value="upi">Continue to UPI app</button>` : ''}
    </div></form>`);
}

async function quickLocation() {
  if (!S.settings.paymentLocation || !('geolocation' in navigator)) return null;
  return new Promise(r => navigator.geolocation.getCurrentPosition(p => r({ lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy }), () => r(null), { timeout: 4000, maximumAge: 60000 }));
}

function payFollowSheet(id) {
  const f = S.fuel.find(x => x.id === id); if (!f) return;
  openSheet('Did the payment go through?', `<p class="lead">${money(f.amount, true)} to ${esc(f.station || f.merchantUpi || 'merchant')} · ${fmtTime(f.ts)}</p>
    <p class="muted">RodeOn cannot see your bank. Tell us what happened, ideally with the payment screenshot.</p>
    <div class="stack-sm">
      <button class="btn primary" data-act="import" data-attach="${f.id}">${icon('image')} Yes, attach the payment screenshot</button>
      <button class="btn" data-act="setstatus" data-id="${f.id}" data-s="confirmed">${icon('check')} Yes, confirm without proof</button>
      <button class="btn ghost" data-act="setstatus" data-id="${f.id}" data-s="failed">It failed</button>
      <button class="btn ghost" data-act="setstatus" data-id="${f.id}" data-s="cancelled">I cancelled it</button>
    </div>`);
}

// ---------------------------------------------------------------- SCREENSHOT IMPORT + OCR (Module 5)
let tessWorker = null;
async function ocr(file, onProgress, psm = '11') {
  await loadScript('vendor/tesseract/tesseract.min.js');
  const base = new URL('vendor/tesseract/', location.href).href;
  if (!tessWorker) {
    tessWorker = await window.Tesseract.createWorker('eng', 1, {
      workerPath: base + 'worker.min.js', corePath: base, langPath: base, gzip: true,
      logger: m => onProgress && onProgress(m),
    });
  }
  await tessWorker.setParameters({ tessedit_pageseg_mode: psm }); // 11 = sparse text: finds big amounts and small labels alike
  const { data } = await tessWorker.recognize(file);
  return data.text || '';
}

async function importSheet({ attachTo = null, file = null } = {}) {
  const target = attachTo ? S.fuel.find(f => f.id === attachTo) : null;
  const el = openSheet(target ? 'Attach payment proof' : 'Import payment screenshot', `
    <div class="import">
      <label class="drop" ${file ? 'hidden' : ''}>${icon('image')}<b>Choose a payment screenshot</b><small>From GPay, PhonePe, Paytm, BHIM or any UPI app. On Android you can also share a screenshot straight to the installed RodeOn app.</small><input type="file" accept="image/*" hidden data-shot></label>
      <div class="shot" hidden><img alt="Payment screenshot"><div class="ocr-p"><div class="bar"><i></i></div><span>Preparing…</span></div></div>
      <form data-form="import" class="form" hidden></form>
    </div>`, { wide: true });
  const b = $('.sheet-b', el);
  const go = async f => {
    $('.drop', b).hidden = true; $('.shot', b).hidden = false;
    const url = URL.createObjectURL(f); $('.shot img', b).src = url;
    el.addEventListener('sheetclose', () => URL.revokeObjectURL(url));
    const bar = $('.bar i', b), lbl = $('.ocr-p span', b);
    let text = '', parsed = {};
    try {
      text = await ocr(f, m => { if (m.status) lbl.textContent = m.status === 'recognizing text' ? `Reading text… ${Math.round(m.progress * 100)}%` : m.status[0].toUpperCase() + m.status.slice(1) + '…'; bar.style.width = `${Math.round((m.progress || 0) * 100)}%`; });
      parsed = parsePaymentText(text);
      lbl.textContent = 'Text read. Check every field below before saving.';
      bar.style.width = '100%';
    } catch (e) { console.error(e); lbl.textContent = 'Could not read text automatically. Enter the details by hand.'; }
    importForm($('form', b), f, text, parsed, target);
  };
  $('[data-shot]', b).addEventListener('change', e => e.target.files[0] && go(e.target.files[0]));
  if (file) go(file);
}

function importForm(form, file, text, p, target) {
  form.hidden = false;
  form._file = file; form._text = text;
  const ts = p.date ? `${p.date}T${p.time || '12:00'}` : localDT();
  const choices = [['fuel', 'New fuel payment'], ...CATEGORIES.map(c => ['exp:' + c, `New expense · ${c}`])];
  const attachable = S.fuel.filter(f => !['failed', 'cancelled', 'verified'].includes(f.status)).slice(0, 20);
  form.innerHTML = `
    <div class="grid2">
      ${field('Amount (₹)', 'amount', target?.amount ?? p.amount ?? '', 'number', 'required')}${field('Merchant', 'merchant', p.merchant || target?.station || '')}
      ${field('Merchant UPI ID', 'upiId', p.upiId || target?.merchantUpi || '')}${field('Date and time', 'ts', ts, 'datetime-local')}
      ${field('UTR / reference number', 'utr', p.utr || '', 'text', 'autocomplete="off"')}${field('UPI app', 'app', p.app || '')}
      ${select('Status shown in screenshot', 'shownStatus', ['', 'Successful', 'Pending', 'Failed'], p.status || '')}${select('Vehicle', 'vehicleId', vOpts(), target?.vehicleId || S.vid)}
      ${select('Save as', 'saveAs', target ? [['attach:' + target.id, 'Proof for the selected payment'], ...choices] : [...choices, ...attachable.map(f => ['attach:' + f.id, `Proof for ${money(f.amount)} · ${f.station || 'fuel'} · ${fmtDate(f.ts)}`])], target ? 'attach:' + target.id : 'fuel')}
      ${field('Fuel quantity (L, optional)', 'litres', target?.litres ?? '', 'number')}
    </div>
    <div class="dup" hidden></div>
    <details><summary>Text read from the screenshot</summary><pre class="ocr-text">${esc(text || 'No text')}</pre></details>
    <p class="fine">Screenshot details are user-provided evidence, not bank confirmation. The original image is kept with the record.</p>
    <div class="row end"><button class="btn primary">Save with screenshot</button></div>`;
  const utr = $('[name=utr]', form), dup = $('.dup', form);
  const check = () => {
    const v = utr.value.trim();
    const hits = v.length >= 6 ? [...S.fuel.filter(f => f.utr === v && f.id !== target?.id).map(f => ({ ...f, _k: 'fuel' })), ...S.expenses.filter(e => e.utr === v).map(e => ({ ...e, _k: 'exp' }))] : [];
    dup.hidden = !hits.length;
    dup.innerHTML = hits.length ? `<p>${icon('alert')} <b>Possible duplicate.</b> This UTR is already saved on ${hits.length} record${hits.length > 1 ? 's' : ''}:</p>${hits.map(txRow).join('')}` : '';
  };
  utr.addEventListener('input', check); check();
}

// ---------------------------------------------------------------- COMMERCIAL (Module 6)
function commSheet(rec = {}) {
  const r = { vehicleId: S.vid, ts: Date.now(), platform: 'Rapido', ...rec };
  const js = S.journeys.filter(j => j.status === 'done' && (j.classification === 'commercial' || j.id === r.journeyId)).slice(0, 30);
  openSheet(rec.id ? 'Edit commercial trip' : 'Commercial trip', `<form data-form="comm" data-id="${r.id || ''}" class="form">
    <div class="grid2">${select('Platform', 'platform', PLATFORMS, r.platform)}${field('Trip ID', 'tripId', r.tripId)}
    ${select('Vehicle', 'vehicleId', vOpts(), r.vehicleId)}${field('Trip date and time', 'ts', localDT(r.ts), 'datetime-local', 'required')}
    ${field('Distance (km)', 'distanceKm', r.distanceKm ?? '', 'number')}${field('Duration (minutes)', 'durationMin', r.durationMin ?? '', 'number')}
    ${field('Customer payment (₹)', 'customerPayment', r.customerPayment ?? '', 'number', 'data-e')}${field('Platform deductions (₹)', 'deductions', r.deductions ?? '', 'number', 'data-e')}
    ${field('Driver earnings (₹)', 'earnings', r.earnings ?? '', 'number', 'required data-e placeholder="customer − deductions"')}${field('Incentives (₹)', 'incentives', r.incentives ?? '', 'number', 'data-e')}
    ${field('Tips (₹)', 'tips', r.tips ?? '', 'number', 'data-e')}
    ${select('Linked recorded ride', 'journeyId', [['', 'Not linked'], ...js.map(j => [j.id, `${fmtDate(j.startTs)} ${fmtTime(j.startTs)} · ${km(j.distanceKm)}`])], r.journeyId || '')}</div>
    <p class="fine">Linking a recorded ride uses its GPS distance and time, so the kilometres are not counted twice.</p>
    ${area('Notes', 'notes', r.notes)}
    <div class="total-line">Total earnings <b data-total>${money(tripEarnings(r), true)}</b></div>
    <div class="row end">${rec.id ? `<button type="button" class="btn ghost danger-t" data-act="delcomm" data-id="${rec.id}">${icon('trash')} Delete</button>` : ''}<button class="btn primary">Save trip</button></div></form>`, {
    onMount: b => {
      const g = n => $(`[name=${n}]`, b);
      let auto = !r.earnings;
      g('earnings').addEventListener('input', () => { auto = false; });
      const upd = () => {
        if (auto && g('customerPayment').value) g('earnings').value = Math.max(0, num(g('customerPayment').value) - num(g('deductions').value)).toFixed(2);
        $('[data-total]', b).textContent = money(num(g('earnings').value) + num(g('incentives').value) + num(g('tips').value), true);
      };
      $$('[data-e]', b).forEach(i => i.addEventListener('input', upd));
      g('journeyId').addEventListener('change', e => { const j = S.journeys.find(x => x.id === e.target.value); if (j) { g('distanceKm').value = j.distanceKm.toFixed(2); g('durationMin').value = Math.round(j.durationMs / 60000); } });
    },
  });
}

// ---------------------------------------------------------------- ANALYTICS (Module 10)
function analyticsData() {
  const r = periodRange(S.period, parseYMD(S.pFrom), parseYMD(S.pTo));
  return { r, s: computeStats({ ...r, vehicleId: S.aVehicle || null, ...S }) };
}

function viewAnalytics() {
  const { r, s } = analyticsData();
  const per = (v, f) => (v == null ? '—' : f(v));
  return `<div class="view-h"><h1>Analytics</h1><span class="muted">${esc(r.label)} · ${S.aVehicle ? esc(vName(S.aVehicle)) : 'All vehicles'}</span></div>
  <div class="filters">
    <div class="chips">${[['today', 'Today'], ['week', 'This week'], ['month', 'This month'], ['lastmonth', 'Last month'], ['custom', 'Custom']].map(([k, t]) => `<button class="chip ${S.period === k ? 'on' : ''}" data-act="period" data-k="${k}">${t}</button>`).join('')}</div>
    <div class="row wrap">${S.period === 'custom' ? `${field('From', 'pFrom', S.pFrom || ymd(), 'date', 'data-filter')}${field('To', 'pTo', S.pTo || ymd(), 'date', 'data-filter')}` : ''}
    ${select('Vehicle', 'aVehicle', [['', 'All vehicles'], ...vOpts()], S.aVehicle, 'data-filter')}</div>
  </div>
  <section class="kpis">
    <div class="kpi"><span>Distance</span><b>${km(s.km)}</b><small>${s.journeys} journeys · ${dur(s.ms)}</small></div>
    <div class="kpi"><span>Fuel spend ${actTag}</span><b>${money(s.fuelSpend)}</b><small>${litres(s.fuelLitres)} bought</small></div>
    <div class="kpi"><span>Commercial earnings</span><b>${money(s.earnings)}</b><small>${s.commercialTrips} trips</small></div>
    <div class="kpi ${s.netCommercial < 0 ? 'neg' : 'pos'}"><span>Net commercial income</span><b>${money(s.netCommercial)}</b><small>after ${s.commercialFuelBasis} fuel and expenses</small></div>
  </section>
  <section class="card chart-card"><div class="card-h"><h2>Kilometres per day</h2></div><div class="fig" id="chKm"></div></section>
  <section class="card chart-card"><div class="card-h"><h2>Spending and earnings per day</h2><span class="legend"><i class="sw spend"></i>Spend <i class="sw earn"></i>Earnings</span></div><div class="fig" id="chMoney"></div></section>
  <div class="two-col">
  <section class="card"><h2>Travel</h2><table class="nums"><tbody>
    <tr><td>Total distance</td><td>${km(s.km)}</td></tr><tr><td>Personal</td><td>${km(s.personalKm)}</td></tr><tr><td>Commercial</td><td>${km(s.commercialKm)}</td></tr><tr><td>Other / unclassified</td><td>${km(s.otherKm)}</td></tr>
    <tr><td>Total journeys</td><td>${s.journeys}</td></tr><tr><td>Travel hours</td><td>${(s.ms / 3600000).toFixed(1)} h</td></tr><tr><td>Average speed</td><td>${per(s.avgSpeed, v => v.toFixed(1) + ' km/h')}</td></tr></tbody></table>
    ${s.km ? `<div class="split"><i style="width:${(s.personalKm / s.km * 100).toFixed(1)}%" class="p"></i><i style="width:${(s.commercialKm / s.km * 100).toFixed(1)}%" class="c"></i><i style="width:${(s.otherKm / s.km * 100).toFixed(1)}%" class="o"></i></div><p class="fine">Personal · commercial · other share of kilometres</p>` : ''}</section>
  <section class="card"><h2>Fuel</h2><table class="nums"><tbody>
    <tr><td>Fuel bought ${actTag}</td><td>${litres(s.fuelLitres)}</td></tr><tr><td>Fuel spend ${actTag}</td><td>${money(s.fuelSpend, true)}</td></tr>
    <tr><td>Fuel consumed ${estTag}</td><td>${litres(s.estLitres)}</td></tr><tr><td>Fuel expense ${estTag}</td><td>${money(s.estFuelCost, true)}</td></tr>
    <tr><td>Fuel cost per km ${actTag}</td><td>${per(s.fuelCostPerKm, v => money(v, true))}</td></tr><tr><td>Fuel cost per km ${estTag}</td><td>${per(s.estFuelCostPerKm, v => money(v, true))}</td></tr>
    ${s.pendingPayments ? `<tr><td>Payments not yet confirmed</td><td>${s.pendingPayments}</td></tr>` : ''}</tbody></table>
    <p class="fine">Actual figures come from recorded purchases. Estimates are distance ÷ configured mileage × fuel price.</p></section>
  <section class="card"><h2>Expenses</h2><table class="nums"><tbody>
    <tr><td>Maintenance and other ${actTag}</td><td>${money(s.otherSpend, true)}</td></tr><tr><td>of which maintenance</td><td>${money(s.maintenanceSpend, true)}</td></tr>
    <tr><td>Total operating spend ${actTag}</td><td>${money(s.fuelSpend + s.otherSpend, true)}</td></tr>
    <tr><td>Operating cost per km</td><td>${s.km ? money((s.fuelSpend + s.otherSpend) / s.km, true) : '—'}</td></tr></tbody></table></section>
  <section class="card"><h2>Commercial</h2><table class="nums"><tbody>
    <tr><td>Earnings (incl. incentives and tips)</td><td>${money(s.earnings, true)}</td></tr><tr><td>Incentives · tips</td><td>${money(s.incentives)} · ${money(s.tips)}</td></tr><tr><td>Platform deductions</td><td>${money(s.deductions, true)}</td></tr>
    <tr><td>Commercial fuel ${s.commercialFuelBasis === 'actual' ? actTag : estTag}</td><td>−${money(s.commercialFuel, true)}</td></tr><tr><td>Commercial expenses</td><td>−${money(s.commercialOther, true)}</td></tr>
    <tr class="total"><td>Net commercial operating income</td><td>${money(s.netCommercial, true)}</td></tr>
    <tr><td>Earnings per km</td><td>${per(s.earningsPerKm, v => money(v, true))}</td></tr><tr><td>Earnings per hour</td><td>${per(s.earningsPerHour, v => money(v))}</td></tr></tbody></table>
    <p class="fine">Shared fuel and expenses are split by the commercial share of kilometres (${(s.commercialShare * 100).toFixed(0)}%), so nothing is counted twice.</p></section>
  </div>
  <section class="card export"><h2>Export</h2><p class="muted">Reports separate actual transactions from estimates.</p>
    <div class="row wrap"><button class="btn primary" data-act="pdf">${icon('download')} PDF report</button><button class="btn" data-act="csv" data-k="report">Summary CSV</button><button class="btn" data-act="csv" data-k="journeys">Journeys CSV</button><button class="btn" data-act="csv" data-k="fuel">Fuel & payments CSV</button><button class="btn" data-act="csv" data-k="expenses">Expenses CSV</button><button class="btn" data-act="csv" data-k="commercial">Commercial CSV</button></div></section>`;
}

let chartRO = null;
function drawCharts() {
  const { s } = analyticsData();
  const draw = () => {
    barChart($('#chKm'), s.days.map(d => ({ t: d.ts, a: d.km })), v => `${v.toFixed(v < 10 ? 1 : 0)}`, 'km');
    barChart($('#chMoney'), s.days.map(d => ({ t: d.ts, a: d.spend, b: d.earn })), v => money(v), '');
  };
  chartRO?.disconnect();
  chartRO = new ResizeObserver(draw);
  ['#chKm', '#chMoney'].forEach(id => $(id) && chartRO.observe($(id)));
}

function barChart(el, rows, fmt, unit) {
  if (!el) return;
  const W = el.clientWidth, H = el.clientHeight; if (!W) return;
  const pairs = rows.some(r => r.b != null);
  const max = Math.max(1, ...rows.map(r => Math.max(r.a || 0, r.b || 0)));
  const raw = max / 4, mag = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 2.5, 5, 10].find(m => m * mag >= raw) * mag;
  const ticks = Math.ceil(max / step), nice = step * ticks;
  const L = 46, R = 8, T = 12, B = 26, iw = W - L - R, ih = H - T - B;
  const n = rows.length, bw = iw / n, gap = Math.min(6, bw * 0.25);
  const y = v => T + ih - (v / nice) * ih;
  const small = W < 520;
  let g = '';
  for (let i = 0; i <= ticks; i++) { const v = step * i, yy = y(v); g += `<line x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}" class="grid"/><text x="${L - 6}" y="${yy + 4}" class="ax" text-anchor="end">${esc(fmt(v))}</text>`; }
  const every = Math.ceil(n / (small ? 6 : 12));
  rows.forEach((r, i) => {
    const x = L + i * bw + gap / 2, w = bw - gap;
    const tip = `${fmtDate(r.t)}: ${fmt(r.a)}${unit ? ' ' + unit : ''}${pairs ? ` spend, ${fmt(r.b)} earned` : ''}`;
    if (pairs) {
      const w2 = w / 2;
      g += `<rect x="${x}" y="${y(r.a)}" width="${Math.max(1, w2 - 1)}" height="${T + ih - y(r.a)}" class="b-spend" rx="2"><title>${esc(tip)}</title></rect>`;
      g += `<rect x="${x + w2}" y="${y(r.b)}" width="${Math.max(1, w2 - 1)}" height="${T + ih - y(r.b)}" class="b-earn" rx="2"><title>${esc(tip)}</title></rect>`;
    } else g += `<rect x="${x}" y="${y(r.a)}" width="${Math.max(1, w)}" height="${T + ih - y(r.a)}" class="b-km" rx="3"><title>${esc(tip)}</title></rect>`;
    if (i % every === 0) { const d = new Date(r.t); g += `<text x="${x + w / 2}" y="${H - 8}" class="ax" text-anchor="middle">${n <= 7 ? d.toLocaleDateString('en-IN', { weekday: 'short' }) : d.getDate()}</text>`; }
  });
  el.innerHTML = `<svg width="${W}" height="${H}" role="img" aria-label="Bar chart per day">${g}</svg>`;
}

// ---------------------------------------------------------------- EXPORT
const csvSets = {
  journeys: () => toCSV(S.journeys.filter(j => j.status === 'done'), [['Date', j => ymd(j.startTs)], ['Start time', j => fmtTime(j.startTs)], ['End time', j => fmtTime(j.endTs)], ['Vehicle', j => vName(j.vehicleId)], ['Distance km', j => (j.distanceKm || 0).toFixed(2)], ['Duration min', j => Math.round((j.durationMs || 0) / 60000)], ['Avg speed km/h', j => (j.avgSpeed || 0).toFixed(1)], ['Classification', 'classification'], ['Start place', 'startLabel'], ['End place', 'endLabel'], ['Start lat', j => j.startLoc?.lat], ['Start lng', j => j.startLoc?.lng], ['End lat', j => j.endLoc?.lat], ['End lng', j => j.endLoc?.lng], ['Est. fuel L (estimated)', j => estimateJourneyFuel(j, veh(j.vehicleId)).litres.toFixed(2)], ['Est. fuel cost INR (estimated)', j => estimateJourneyFuel(j, veh(j.vehicleId)).cost.toFixed(2)], ['Notes', 'notes']]),
  fuel: () => toCSV(S.fuel, [['Transaction ID', 'id'], ['Date', f => fmtDT(f.ts)], ['Vehicle', f => vName(f.vehicleId)], ['Merchant', 'station'], ['Merchant UPI', 'merchantUpi'], ['QR type', 'qrType'], ['Amount INR', 'amount'], ['Litres', 'litres'], ['Fuel type', 'fuelType'], ['Price per L', 'pricePerL'], ['Odometer', 'odometer'], ['Full tank', f => (f.fullTank ? 'yes' : '')], ['Payment method', 'paymentMethod'], ['Status', f => STATUS[f.status]], ['UTR', 'utr'], ['Allocation', 'allocation'], ['Proofs', f => (f.proofIds || []).length], ['Source', 'source'], ['Record type', () => 'Actual transaction']]),
  expenses: () => toCSV(S.expenses, [['Date', e => ymd(e.ts)], ['Vehicle', e => vName(e.vehicleId)], ['Category', 'category'], ['Amount INR', 'amount'], ['Allocation', 'allocation'], ['UTR', 'utr'], ['Notes', 'notes'], ['Record type', () => 'Actual transaction']]),
  commercial: () => toCSV(S.commercial, [['Date', c => fmtDT(c.ts)], ['Platform', 'platform'], ['Trip ID', 'tripId'], ['Vehicle', c => vName(c.vehicleId)], ['Distance km', 'distanceKm'], ['Duration min', 'durationMin'], ['Customer payment', 'customerPayment'], ['Driver earnings', 'earnings'], ['Deductions', 'deductions'], ['Incentives', 'incentives'], ['Tips', 'tips'], ['Total earnings', c => tripEarnings(c)], ['Linked journey', 'journeyId'], ['Notes', 'notes']]),
  report: () => { const { r, s } = analyticsData(); return toCSV(reportRows(s), [['Metric', 0], ['Value', 1], ['Basis', 2]]).replace(/^/, `RodeOn report,${r.label},${S.aVehicle ? vName(S.aVehicle) : 'All vehicles'}\n`); },
};
const r2 = v => (v == null ? '' : (Math.round(v * 100) / 100).toFixed(2));
const reportRows = s => [
  ['Total distance (km)', r2(s.km), 'Recorded'], ['Personal km', r2(s.personalKm), 'Recorded'], ['Commercial km', r2(s.commercialKm), 'Recorded'], ['Total journeys', s.journeys, 'Recorded'], ['Travel hours', r2(s.ms / 3600000), 'Recorded'],
  ['Fuel quantity bought (L)', r2(s.fuelLitres), 'Actual'], ['Fuel expenses (INR)', r2(s.fuelSpend), 'Actual'], ['Fuel consumed (L)', r2(s.estLitres), 'Estimated'], ['Fuel expense (INR)', r2(s.estFuelCost), 'Estimated'],
  ['Maintenance and other expenses (INR)', r2(s.otherSpend), 'Actual'], ['Commercial earnings (INR)', r2(s.earnings), 'Recorded'], ['Commercial fuel (INR)', r2(s.commercialFuel), s.commercialFuelBasis === 'actual' ? 'Actual (allocated)' : 'Estimated'], ['Commercial expenses (INR)', r2(s.commercialOther), 'Actual (allocated)'],
  ['Net commercial income (INR)', r2(s.netCommercial), 'Calculated'], ['Average fuel cost per km (INR)', r2(s.fuelCostPerKm), 'Actual'], ['Estimated fuel cost per km (INR)', r2(s.estFuelCostPerKm), 'Estimated'], ['Earnings per km (INR)', r2(s.earningsPerKm), 'Calculated'], ['Earnings per hour (INR)', r2(s.earningsPerHour), 'Calculated'],
];

async function exportPDF() {
  toast('Preparing PDF…');
  await loadScript('vendor/jspdf.umd.min.js'); await loadScript('vendor/jspdf.plugin.autotable.min.js');
  const { r, s } = analyticsData();
  const { jsPDF } = window.jspdf; const doc = new jsPDF({ unit: 'pt', format: 'a4' });
  const rs = v => 'Rs ' + (Math.round((v || 0) * 100) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  doc.setFillColor(20, 24, 28); doc.rect(0, 0, 595, 70, 'F');
  doc.setTextColor(255); doc.setFontSize(20); doc.text('RodeOn report', 40, 42);
  doc.setFontSize(10); doc.text(`${r.label}  |  ${S.aVehicle ? vName(S.aVehicle) : 'All vehicles'}  |  generated ${fmtDT(Date.now())}`, 40, 58);
  doc.setTextColor(20);
  const inR = t => t >= r.from && t < r.to, byV = x => !S.aVehicle || x.vehicleId === S.aVehicle;
  const head = { fillColor: [232, 93, 4] };
  doc.autoTable({ startY: 90, head: [['Metric', 'Value', 'Basis']], body: reportRows(s).map(([a, b, c]) => [a.replace('(INR)', ''), a.includes('INR') ? rs(+b) : b, c]), headStyles: head, styles: { fontSize: 9 } });
  const J = S.journeys.filter(j => j.status === 'done' && inR(j.startTs) && byV(j));
  if (J.length) doc.autoTable({ startY: doc.lastAutoTable.finalY + 20, head: [['Date', 'Time', 'Vehicle', 'km', 'Duration', 'Class', 'Est. fuel']], body: J.map(j => [fmtDate(j.startTs), `${fmtTime(j.startTs)}-${fmtTime(j.endTs)}`, vName(j.vehicleId), (j.distanceKm || 0).toFixed(1), dur(j.durationMs), j.classification || '-', rs(estimateJourneyFuel(j, veh(j.vehicleId)).cost)]), headStyles: head, styles: { fontSize: 8 } });
  const T = [...S.fuel.filter(f => inR(f.ts) && byV(f)).map(f => [fmtDate(f.ts), 'Fuel', f.station || '-', rs(f.amount), STATUS[f.status], f.utr || '']), ...S.expenses.filter(e => inR(e.ts) && byV(e)).map(e => [fmtDate(e.ts), e.category, e.notes || '-', rs(e.amount), 'Recorded', e.utr || ''])];
  if (T.length) doc.autoTable({ startY: doc.lastAutoTable.finalY + 20, head: [['Date', 'Type', 'Merchant / note', 'Amount', 'Status', 'UTR']], body: T, headStyles: head, styles: { fontSize: 8 } });
  const C = S.commercial.filter(c => inR(c.ts) && byV(c));
  if (C.length) doc.autoTable({ startY: doc.lastAutoTable.finalY + 20, head: [['Date', 'Platform', 'Trip ID', 'km', 'Earnings', 'Incentives', 'Tips']], body: C.map(c => [fmtDate(c.ts), c.platform, c.tripId || '', c.distanceKm || '', rs(c.earnings), rs(c.incentives), rs(c.tips)]), headStyles: head, styles: { fontSize: 8 } });
  doc.setFontSize(8); doc.setTextColor(110);
  doc.text('Actual = recorded transactions. Estimated = distance / configured mileage x fuel price. Payment statuses are user-reported unless verified by an authorised source.', 40, 820, { maxWidth: 515 });
  try { doc.save(`RodeOn-report-${ymd()}.pdf`); } catch { toast('Downloads are blocked in this preview.', 'bad'); }
}

// ---------------------------------------------------------------- VEHICLE + DOCUMENT WALLET (Modules 1, 7, 8)
const docLabel = d => `${DOC_TYPES.find(t => t[0] === d.type)?.[1] || d.type}${d.type === 'Other' && d.title ? ' · ' + d.title : ''}`;

function viewVehicle() {
  const v = curV();
  const docs = S.documents.filter(d => !d.vehicleId || d.vehicleId === v.id);
  const card = t => {
    const list = docs.filter(d => d.type === t[0]);
    if (!list.length && t[0] !== 'Other') return `<button class="doc-card missing" data-act="newdoc" data-k="${t[0]}"><span class="doc-t">${esc(t[1])}</span><span class="pill">Not added</span><span class="doc-add">${icon('plus')} Add</span></button>`;
    return list.map(d => { const st = docStatus(d); return `<button class="doc-card d-${st.key}" data-act="doc" data-id="${d.id}"><span class="doc-t">${esc(docLabel(d))}</span>${pill(st.label, 'd-' + st.key)}<span class="doc-n">${esc(d.number || 'No number')}</span><span class="doc-e">${d.expiryDate ? 'Expires ' + fmtDate(parseYMD(d.expiryDate)) : ''}</span></button>`; }).join('');
  };
  const mil = actualMileage(S.fuel.filter(x => x.vehicleId === v.id));
  return `<div class="view-h"><h1>My vehicle</h1><button class="btn" data-act="newvehicle">${icon('plus')} Add vehicle</button></div>
  <section class="vehicle-card">
    <div class="plate">${esc(v.regNo || 'NO PLATE')}</div>
    <div class="v-name"><h2>${esc(v.make)} ${esc(v.model)}</h2>${v.nickname ? `<span class="muted">${esc(v.nickname)}</span>` : ''}</div>
    <div class="v-specs">
      <div><span>Fuel</span><b>${esc(v.fuelType)}</b></div><div><span>Tank</span><b>${v.tankCapacity ? v.tankCapacity + ' L' : '—'}</b></div>
      <div><span>Mileage</span><b>${v.mileage} km/L</b>${mil ? `<small>actual ${mil.kmpl.toFixed(1)}</small>` : ''}</div><div><span>Fuel price</span><b>${money(v.fuelPrice, true)}/L</b></div>
      <div><span>Odometer</span><b>${v.odometer ? Math.round(v.odometer).toLocaleString('en-IN') + ' km' : '—'}</b></div><div><span>Range on full tank</span><b>${v.tankCapacity ? Math.round(v.tankCapacity * v.mileage) + ' km' : '—'}</b></div>
    </div>
    <div class="row wrap"><button class="btn" data-act="editvehicle" data-id="${v.id}">${icon('edit')} Edit vehicle</button>${S.vehicles.length > 1 ? `<button class="btn ghost danger-t" data-act="delvehicle" data-id="${v.id}">${icon('trash')} Remove</button>` : ''}</div>
  </section>
  <div class="view-h sub"><h2>Document wallet</h2><div class="row"><button class="btn ghost" data-act="ics">${icon('cal')} Add reminders to calendar</button><button class="btn primary" data-act="newdoc" data-k="Other">${icon('plus')} Add document</button></div></div>
  <div class="docs">${DOC_TYPES.map(card).join('')}</div>
  <p class="fine">Uploaded photos and PDFs are your own copies, stored privately on this device. They are not officially verified documents. Use DigiLocker or mParivahan to show verified documents to authorities.</p>
  ${S.vehicles.length > 1 ? `<section class="card"><h2>All vehicles</h2>${S.vehicles.map(x => `<button class="li" data-act="pickvehicle" data-id="${x.id}"><span class="li-ic">${icon('bike')}</span><span class="li-t"><b>${esc(vName(x.id))}</b><small>${esc(x.regNo || '')} · ${km(S.journeys.filter(j => j.vehicleId === x.id && j.status === 'done').reduce((a, j) => a + j.distanceKm, 0))} recorded</small></span>${x.id === S.vid ? pill('Selected', 'c-personal') : ''}</button>`).join('')}</section>` : ''}`;
}

function vehicleSheet(v = {}) {
  openSheet(v.id ? 'Edit vehicle' : 'Add vehicle', `<form data-form="vehicle" data-id="${v.id || ''}" class="form">${vehicleFields(v)}<div class="row end"><button class="btn primary">Save vehicle</button></div></form>`);
}

function docSheet(rec = {}) {
  const r = { type: 'DL', source: 'upload', keepHistory: true, vehicleId: rec.type === 'DL' ? '' : S.vid, ...rec };
  const el = openSheet(rec.id ? 'Update document' : 'Add document', `<form data-form="doc" data-id="${r.id || ''}" class="form">
    <div class="grid2">${select('Document type', 'type', DOC_TYPES, r.type)}${field('Title (for other documents)', 'title', r.title)}
    ${select('Vehicle', 'vehicleId', [['', 'Not vehicle-specific (e.g. DL)'], ...vOpts()], r.vehicleId || '')}${select('Source', 'source', [['upload', 'Photo or scan I uploaded'], ['digilocker', 'PDF I downloaded from DigiLocker'], ['mparivahan', 'Copy from mParivahan']], r.source)}</div>
    <label class="f"><span>${rec.id ? 'Replace file (PDF, JPG, PNG)' : 'File (PDF, JPG, PNG)'}</span><input type="file" name="file" accept="application/pdf,image/jpeg,image/png"></label>
    <div class="ocr-row" hidden><button type="button" class="btn" data-ocrdoc>${icon('image')} Read details from image</button><span class="muted" data-ocrmsg></span></div>
    <div class="grid2">${field('Document number', 'number', r.number)}${field('Holder name', 'holder', r.holder)}
    ${field('Vehicle registration', 'regNo', r.regNo)}${field('Issuing authority / insurer', 'authority', r.authority)}
    ${field('Issue date', 'issueDate', r.issueDate, 'date')}${field('Expiry date', 'expiryDate', r.expiryDate, 'date')}
    ${field('Insurance policy details', 'policy', r.policy)}</div>
    ${rec.id ? check('Keep the previous file and expiry in history when replacing', 'keepHistory', true) : ''}
    <p class="fine">Check every field read from the image before saving. A source of DigiLocker or mParivahan is your own note: RodeOn cannot verify documents itself.</p>
    <div class="row end"><button class="btn primary">Save document</button></div></form>`);
  const b = $('.sheet-b', el), fi = $('[name=file]', b), row = $('.ocr-row', b);
  fi.addEventListener('change', () => { row.hidden = !(fi.files[0] && fi.files[0].type.startsWith('image/')); if (fi.files[0]?.type === 'application/pdf') { row.hidden = false; $('[data-ocrdoc]', b).hidden = true; $('[data-ocrmsg]', b).textContent = 'PDFs are stored as they are. Enter the details by hand.'; } else $('[data-ocrdoc]', b).hidden = false; });
  $('[data-ocrdoc]', b).addEventListener('click', async () => {
    const msg = $('[data-ocrmsg]', b);
    try {
      const text = await ocr(fi.files[0], m => { msg.textContent = m.status === 'recognizing text' ? `Reading… ${Math.round(m.progress * 100)}%` : 'Loading OCR…'; }, '3');
      const p = parseDocumentText(text, $('[name=type]', b).value);
      let n = 0;
      for (const [k, v] of Object.entries(p)) { const inp = $(`[name=${k}]`, b); if (inp && v && !inp.value) { inp.value = v; inp.classList.add('filled'); n++; } }
      msg.textContent = n ? `Filled ${n} field${n > 1 ? 's' : ''}. Please check them.` : 'No details recognised. Enter them by hand.';
    } catch (e) { msg.textContent = 'OCR failed: ' + e.message; }
  });
}

async function docDetailSheet(id) {
  const d = S.documents.find(x => x.id === id); if (!d) return;
  const f = d.fileId ? await db.get('files', d.fileId) : null;
  const url = f ? URL.createObjectURL(f.blob) : null;
  const st = docStatus(d);
  const el = openSheet(docLabel(d), `
    <div class="amount-hero">${pill(st.label, 'd-' + st.key)}${pill(d.source === 'upload' ? 'User-uploaded copy' : `Self-declared ${d.source === 'digilocker' ? 'DigiLocker' : 'mParivahan'} copy · not verified`, 'warn')}</div>
    ${url ? (f.type.startsWith('image/') ? `<img class="doc-img" src="${url}" alt="${esc(docLabel(d))}">` : `<div class="route empty-route">${icon('doc')}<span>${esc(f.name)} · ${(f.size / 1024).toFixed(0)} KB</span></div>`) : '<p class="empty">No file attached.</p>'}
    <dl class="kv">
      <dt>Number</dt><dd>${esc(d.number || '—')}</dd><dt>Holder</dt><dd>${esc(d.holder || '—')}</dd>
      ${d.regNo ? `<dt>Registration</dt><dd>${esc(d.regNo)}</dd>` : ''}${d.authority ? `<dt>Authority</dt><dd>${esc(d.authority)}</dd>` : ''}
      <dt>Issued</dt><dd>${d.issueDate ? fmtDate(parseYMD(d.issueDate)) : '—'}</dd><dt>Expires</dt><dd>${d.expiryDate ? fmtDate(parseYMD(d.expiryDate)) : '—'}</dd>
      ${d.policy ? `<dt>Policy</dt><dd>${esc(d.policy)}</dd>` : ''}
      <dt>Reminders</dt><dd>${S.settings.reminderOffsets.slice().sort((a, b) => b - a).map(o => (o ? `${o} day${o > 1 ? 's' : ''} before` : 'on expiry day')).join(', ')}</dd>
      ${d.versions?.length ? `<dt>Previous versions</dt><dd>${d.versions.map((v, i) => `<button class="linkish" data-act="oldver" data-id="${d.id}" data-i="${i}">Expired ${v.expiryDate ? fmtDate(parseYMD(v.expiryDate)) : '—'} · replaced ${fmtDate(v.replacedAt)}</button>`).join('<br>')}</dd>` : ''}
    </dl>
    <div class="row wrap end">
      <button class="btn ghost danger-t" data-act="deldoc" data-id="${d.id}">${icon('trash')} Delete</button>
      ${url ? `<a class="btn" href="${url}" target="_blank" rel="noopener">View</a><a class="btn" href="${url}" download="${esc(f.name)}">${icon('download')} Download</a>` : ''}
      <button class="btn primary" data-act="editdoc" data-id="${d.id}">${icon('edit')} Update / renew</button>
    </div>`);
  el.addEventListener('sheetclose', () => url && URL.revokeObjectURL(url));
}

// Reminders: notify when the most urgent due reminder has not yet been shown (works while the app is open,
// and in the background through Periodic Background Sync where the browser supports it).
async function checkReminders() {
  if (!S.settings.notifications || !('Notification' in window) || Notification.permission !== 'granted') return;
  const offs = [...S.settings.reminderOffsets].sort((a, b) => a - b);
  for (const d of S.documents) {
    const st = docStatus(d); if (st.days == null) continue;
    const due = st.days < 0 ? 'expired' : offs.find(o => st.days <= o);
    if (due == null) continue;
    const key = `${d.id}|${d.expiryDate}|${due}`;
    if (await db.get('reminderLog', key)) continue;
    await db.put('reminderLog', { id: key, ts: Date.now() });
    notify(`${docLabel(d)}: ${st.label.toLowerCase()}`, { body: d.expiryDate ? `Expiry ${fmtDate(parseYMD(d.expiryDate))}. Renew it and upload the new copy in RodeOn.` : '', tag: 'doc-' + d.id, data: { url: './#vehicle' } });
  }
}

async function notify(title, opts = {}) {
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) return reg.showNotification(title, { icon: 'icons/icon-192.png', badge: 'icons/badge.png', ...opts });
    new Notification(title, opts);
  } catch (e) { console.warn('notify', e); }
}

async function rideNotification() {
  const act = S.journeys.filter(j => j.status === 'active');
  const reg = await navigator.serviceWorker?.getRegistration().catch(() => null);
  if (!reg || !S.settings.rideNotification || Notification?.permission !== 'granted') return;
  if (!act.length) { (await reg.getNotifications({ tag: 'ride' })).forEach(n => n.close()); return; }
  const j = act[0];
  reg.showNotification('RodeOn · Ride ON', { tag: 'ride', body: `${vName(j.vehicleId)} · ${km(j.distanceKm)} · since ${fmtTime(j.startTs)}`, renotify: false, silent: true, requireInteraction: true, icon: 'icons/icon-192.png', badge: 'icons/badge.png', actions: [{ action: 'stop', title: 'Stop ride' }], data: { url: './#home', journeyId: j.id } });
}

function icsExport() {
  const docs = S.documents.filter(d => d.expiryDate);
  if (!docs.length) return toast('Add an expiry date to a document first.');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//RodeOn//Document reminders//EN', 'CALSCALE:GREGORIAN'];
  for (const d of docs) {
    const day = d.expiryDate.replace(/-/g, '');
    lines.push('BEGIN:VEVENT', `UID:${d.id}-${day}@rodeon`, `DTSTAMP:${stamp}`, `DTSTART:${day}T090000`, `DTEND:${day}T093000`, `SUMMARY:${docLabel(d).replace(/[,;]/g, ' ')} expires`, `DESCRIPTION:Renew and upload the new copy in RodeOn. Number ${String(d.number || '-').replace(/[,;]/g, ' ')}`);
    for (const o of S.settings.reminderOffsets) lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${docLabel(d)} ${o ? `expires in ${o} days` : 'expires today'}`, `TRIGGER:${o ? `-P${o}D` : 'PT0M'}`, 'END:VALARM');
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  download('RodeOn-document-reminders.ics', lines.join('\r\n'), 'text/calendar');
  toast('Calendar file ready. Open it to add the reminders.');
}

// ---------------------------------------------------------------- ACCOUNT / SETTINGS
function viewAccount() {
  const st = S.settings, p = S.profile || {};
  const perm = 'Notification' in window ? Notification.permission : 'unsupported';
  return `<div class="view-h"><h1>Profile and settings</h1></div>
  <div class="two-col">
  ${cloudCard()}
  <form class="card form" data-form="profile"><h2>Profile</h2>
    <div class="grid2">${field('Name', 'name', p.name, 'text', 'required')}${field('Mobile', 'phone', p.phone, 'tel')}</div>
    ${field('Email (optional)', 'email', p.email, 'email')}
    <p class="fine">Your profile lives on this device. There is no RodeOn server, so there is no password to lose; add an app PIN below to lock the app.</p>
    <div class="row end"><button class="btn primary">Save profile</button></div></form>
  <form class="card form" data-form="notif"><h2>Notifications</h2>
    <p class="muted">Permission: <b>${esc(perm)}</b>${perm !== 'granted' && perm !== 'unsupported' ? ' · <button type="button" class="linkish" data-act="askperm">Allow notifications</button>' : ''}</p>
    ${check('Document expiry reminders', 'notifications', st.notifications)}
    <div class="chips">${[30, 15, 7, 3, 1, 0].map(o => `<label class="chip"><input type="checkbox" name="off" value="${o}" ${st.reminderOffsets.includes(o) ? 'checked' : ''}><span>${o ? o + ' days before' : 'On expiry day'}</span></label>`).join('')}</div>
    ${check('Show an ongoing notification while a ride is tracked', 'rideNotification', st.rideNotification)}
    <p class="fine">Browsers show reminders when RodeOn is opened, and in the background only on browsers with periodic sync (Chrome on Android, installed app). For reminders that fire even if RodeOn never opens, use “Add reminders to calendar” in My vehicle.</p>
    <div class="row end"><button type="button" class="btn ghost" data-act="testnotif">Send test</button><button class="btn primary">Save</button></div></form>
  <form class="card form" data-form="gps"><h2>Journey tracking</h2>
    ${select('Ignore GPS fixes less accurate than', 'maxAccuracy', [[20, '20 m (strict)'], [35, '35 m (recommended)'], [50, '50 m'], [100, '100 m (lenient)']], st.maxAccuracy)}
    ${check('Keep the screen awake during rides', 'keepAwake', st.keepAwake)}
    ${check('Save GPS location with fuel payments', 'paymentLocation', st.paymentLocation)}
    ${check('Demo GPS: simulate a ride (for trying RodeOn on a computer)', 'demoGps', st.demoGps)}
    <div class="row end"><button class="btn primary">Save</button></div></form>
  <section class="card form"><h2>Security</h2>
    <p class="muted">${st.pinHash ? 'An app PIN is set.' : 'No app PIN set.'}</p>
    <form data-form="pin" class="row wrap"><input name="pin" type="password" inputmode="numeric" minlength="4" maxlength="8" placeholder="New 4–8 digit PIN" aria-label="New PIN" autocomplete="new-password"><button class="btn">${st.pinHash ? 'Change PIN' : 'Set PIN'}</button>${st.pinHash ? '<button type="button" class="btn ghost" data-act="rmpin">Remove PIN</button>' : ''}</form>
    <p class="fine">Documents and screenshots are stored in this browser's private storage and never get a public URL. Anyone with access to this unlocked device and browser profile could read them.</p></section>
  <section class="card form"><h2>Your data</h2>
    <p class="muted">${S.journeys.length} journeys · ${S.fuel.length} fuel records · ${S.expenses.length} expenses · ${S.commercial.length} commercial trips · ${S.documents.length} documents. ${signedIn() ? `Kept on this device and synced to your cloud account (${esc(cloud.email)}).` : 'Stored on this device only; nothing is uploaded.'}</p>
    <div class="row wrap"><button class="btn" data-act="backup">${icon('download')} Export full backup</button><label class="btn">${icon('share')} Restore backup<input type="file" accept="application/json" hidden data-restore></label><button class="btn ghost" data-act="persist">Protect storage from clean-up</button></div>
    <div class="row wrap"><button class="btn ghost danger-t" data-act="wipe">${icon('trash')} Delete all data and profile</button></div></section>
  </div>`;
}

function cloudCard() {
  const st = cloud.status;
  const label = { off: 'Not set up', signedout: 'Signed out', idle: 'Up to date', syncing: 'Syncing…', offline: 'Offline · will sync when back online', error: 'Sync problem' }[st] || st;
  if (st === 'off') return `<section class="card form"><h2>Cloud login and sync</h2>
    <p class="muted">Not set up. RodeOn works fully offline; add your Supabase project to sign in and sync across devices.</p>
    <div class="row end"><button class="btn primary" data-act="cloudcfg">Set up Supabase</button></div></section>`;
  return `<section class="card form"><h2>Cloud login and sync</h2>
    <p><span class="pill ${st === 'error' ? 'st-failed' : st === 'idle' ? 'st-confirmed' : 'warn'}">${esc(label)}</span>${cloud.email ? ` <span class="muted">${esc(cloud.email)}</span>` : ''}</p>
    ${st === 'error' ? `<p class="fine danger-t">${esc(cloud.error)}</p>` : ''}
    ${signedIn() ? `<p class="muted">Last synced ${cloud.lastSync ? fmtDT(cloud.lastSync) : 'never'}${cloud.pending ? ` · ${cloud.pending} change${cloud.pending > 1 ? 's' : ''} waiting` : ''}. Records, routes and files sync automatically; documents go to a private bucket.</p>
      <div class="row wrap"><button class="btn primary" data-act="cloudsync">Sync now</button><button class="btn" data-act="cloudout">Sign out</button><button class="btn ghost danger-t" data-act="clouddelete">Delete cloud account</button></div>`
    : `<div class="row wrap"><button class="btn primary" data-act="cloudauth">Sign in or create account</button></div>`}
    <div class="row end"><button class="btn ghost" data-act="cloudcfg">Supabase settings</button></div></section>`;
}

function authSheet() {
  openSheet('Sign in to RodeOn', `<form data-form="auth" class="form">
    ${field('Email', 'email', '', 'email', 'required autocomplete="email"')}
    ${field('Password (min 8 characters)', 'password', '', 'password', 'autocomplete="current-password" minlength="8"')}
    <p class="fine">Signing in syncs this device with your account. Anything already on this device is uploaded, so nothing is lost.</p>
    <div class="row end wrap"><button class="btn ghost" name="mode" value="reset">Forgot password</button><button class="btn" name="mode" value="magic">Email me a sign-in link</button><button class="btn" name="mode" value="signup">Create account</button><button class="btn primary" name="mode" value="signin">Sign in</button></div></form>`);
}

async function cloudCfgSheet() {
  const c = await cloudConfig();
  openSheet('Supabase settings', `<form data-form="cloudcfg" class="form">
    <p class="muted">From your Supabase project: Project Settings → API. Run <b>supabase/schema.sql</b> in the SQL editor first.</p>
    ${field('Project URL', 'url', c.url, 'url', 'placeholder="https://xyzcompany.supabase.co" required')}
    ${field('Anon public key', 'key', c.key, 'text', 'required autocomplete="off"')}
    <p class="fine">Use the anon key only. Never put the service_role key in the app.</p>
    <div class="row end"><button class="btn primary">Save and connect</button></div></form>`);
}

async function backup() {
  toast('Building backup…');
  const out = { app: 'RodeOn', version: 1, exportedAt: new Date().toISOString(), stores: {} };
  for (const s of STORES) {
    const rows = await db.all(s);
    out.stores[s] = s === 'files' ? await Promise.all(rows.map(async f => ({ ...f, blob: await fileToDataURL(f.blob) }))) : rows;
  }
  download(`RodeOn-backup-${ymd()}.json`, JSON.stringify(out), 'application/json');
}
async function restore(file) {
  const data = JSON.parse(await file.text());
  if (data.app !== 'RodeOn') throw new Error('This is not a RodeOn backup file.');
  if (!(await confirmDlg('Restoring replaces everything currently stored in RodeOn on this device.', 'Replace with backup', true))) return;
  for (const s of STORES) {
    await db.clear(s);
    for (const r of data.stores[s] || []) { if (s === 'files') r.blob = await dataURLToBlob(r.blob); await db.put(s, r); }
  }
  await reload(); render(); toast('Backup restored.', 'good');
}

// ---------------------------------------------------------------- SAMPLE DATA
async function seed() {
  const vid = uid('v_'), now = Date.now(), DAY = 86400000;
  await db.setKv('profile', { name: 'Ravi', phone: '' });
  await db.put('vehicles', { id: vid, make: 'Honda', model: 'Shine 125', regNo: 'KA05MX4321', nickname: 'Shine', fuelType: 'Petrol', tankCapacity: 10.5, mileage: 55, fuelPrice: 102.9, odometer: 18640, createdAt: now - 40 * DAY });
  await db.setKv('currentVehicle', vid);
  let odo = 18210, lastFillOdo = 18210;
  const rnd = (a, b) => a + Math.random() * (b - a);
  for (let d = 13; d >= 0; d--) {
    const day = new Date(now - d * DAY); day.setHours(8, 30, 0, 0);
    const n = d === 0 ? 1 : Math.round(rnd(2, 4));
    for (let k = 0; k < n; k++) {
      const start = day.getTime() + k * rnd(2, 3.2) * 3600000 + rnd(0, 20) * 60000;
      if (start > now - 30 * 60000) continue;
      const dist = rnd(4, 18), ms = (dist / rnd(22, 34)) * 3600000;
      const cls = k === 0 ? 'personal' : Math.random() < 0.7 ? 'commercial' : 'other';
      const id = uid('j_');
      let lat = 12.93 + rnd(-0.02, 0.02), lng = 77.62 + rnd(-0.02, 0.02), h = rnd(0, 6);
      const steps = 24; const step = dist * 1000 / steps;
      const startLoc = { lat, lng, acc: 8, ts: start };
      for (let i = 0; i <= steps; i++) { await db.put('points', { journeyId: id, ts: start + (ms * i) / steps, lat, lng, acc: 8 }); h += rnd(-0.5, 0.5); lat += (step / 111320) * Math.cos(h); lng += (step / 109000) * Math.sin(h); }
      await db.put('journeys', { id, vehicleId: vid, status: 'done', startTs: start, endTs: start + ms, durationMs: ms, distanceKm: dist, avgSpeed: dist / (ms / 3600000), classification: cls, startLoc, endLoc: { lat, lng, acc: 8 }, startLabel: k === 0 ? 'Home' : '', endLabel: k === 0 ? 'Office' : '', pointsCount: steps + 1, source: 'demo', createdAt: start });
      odo += dist;
      if (cls === 'commercial') await db.put('commercial', { id: uid('c_'), vehicleId: vid, platform: Math.random() < 0.65 ? 'Rapido' : 'Uber Moto', tripId: 'RD' + Math.floor(rnd(1e7, 9e7)), ts: start, distanceKm: +dist.toFixed(2), durationMin: Math.round(ms / 60000), customerPayment: Math.round(dist * 12 + 25), deductions: Math.round(dist * 1.6), earnings: Math.round(dist * 10.4 + 25), incentives: Math.random() < 0.2 ? 30 : 0, tips: Math.random() < 0.25 ? 20 : 0, journeyId: id, createdAt: start });
    }
    if (d % 4 === 1 || d === 13) {
      const lit = d === 13 ? 4 : (odo - lastFillOdo) / rnd(47, 53), ts = day.getTime() + 7.5 * 3600000; lastFillOdo = odo;
      await db.put('fuel', { id: uid('fu_'), vehicleId: vid, ts, station: ['HP Koramangala', 'Indian Oil HSR', 'Shell Sarjapur Rd'][d % 3], merchantUpi: 'hpcl.blr123@okaxis', qrType: 'B', litres: +lit.toFixed(2), pricePerL: 102.9, amount: Math.round(lit * 102.9), odometer: Math.round(odo), fullTank: true, fuelType: 'Petrol', paymentMethod: 'UPI', status: d % 8 === 1 ? 'proof' : 'confirmed', utr: String(Math.floor(rnd(3e11, 9e11))), allocation: 'shared', source: 'qr', createdAt: ts });
    }
  }
  await db.put('fuel', { id: uid('fu_'), vehicleId: vid, ts: now - 2 * 3600000, station: 'HP Koramangala', merchantUpi: 'hpcl.blr123@okaxis', qrType: 'B', amount: 300, fuelType: 'Petrol', paymentMethod: 'UPI', status: 'awaiting', allocation: 'shared', source: 'qr', createdAt: now });
  const ex = [['Servicing', 1450, 9, 'shared', 'General service + oil'], ['Parking', 30, 3, 'commercial', 'Mall parking'], ['Tolls', 45, 5, 'commercial', 'Electronic City flyover'], ['Accessories', 799, 11, 'personal', 'Phone mount']];
  for (const [category, amount, ago, allocation, notes] of ex) await db.put('expenses', { id: uid('e_'), vehicleId: vid, category, amount, ts: now - ago * DAY, allocation, notes, createdAt: now });
  const ds = (days) => ymd(now + days * DAY);
  const docs = [['DL', 'KA0320190012345', ds(-2600), ds(4700), 'RTO Koramangala', ''], ['RC', 'KA05MX4321', ds(-900), ds(4500), 'RTO Bengaluru South', ''], ['Insurance', '3412/31/27/0001234', ds(-340), ds(25), 'National Insurance Company', 'Comprehensive, IDV Rs 52,000'], ['PUC', 'KA0510023456', ds(-176), ds(6), 'Authorised PUC centre', '']];
  for (const [type, number, issueDate, expiryDate, authority, policy] of docs) await db.put('documents', { id: uid('d_'), type, vehicleId: type === 'DL' ? '' : vid, number, holder: 'Ravi Kumar', regNo: type === 'DL' ? '' : 'KA05MX4321', issueDate, expiryDate, authority, policy, source: 'upload', createdAt: now });
  await reload(); location.hash = '#home'; render();
  toast('Sample data loaded. Delete it any time from Profile and settings.');
}

// ---------------------------------------------------------------- ACTIONS
const A = {
  async start() {
    try { await startJourney(S.vid); await reload(); render(); rideNotification(); toast('Ride started. Drive safe.', 'good'); askNotifOnce(); }
    catch (e) { toast(e.message, 'bad'); }
  },
  async stop(el) {
    const j = S.journeys.find(x => x.id === el.dataset.id);
    if (!(await confirmDlg(`Stop this ride? ${km(j?.distanceKm)} recorded so far.`, 'Stop ride'))) return;
    await doStop(el.dataset.id);
  },
  journey: el => journeySheet(el.dataset.id),
  async deljourney(el) { if (await confirmDlg('Delete this journey and its GPS route? This cannot be undone.', 'Delete journey', true)) { await discardJourney(el.dataset.id); closeAll(); await reload(); render(); toast('Journey deleted.'); } },
  earnfor(el) { const j = S.journeys.find(x => x.id === el.dataset.id); closeAll(); commSheet({ vehicleId: j.vehicleId, ts: j.startTs, journeyId: j.id, distanceKm: +j.distanceKm.toFixed(2), durationMin: Math.round(j.durationMs / 60000) }); },
  manualjourney: () => manualJourneySheet(),
  tripstab(el) { S.tripsTab = el.dataset.k; render(); },
  newcomm: () => commSheet(),
  comm: el => commSheet(S.commercial.find(c => c.id === el.dataset.id)),
  async delcomm(el) { if (await confirmDlg('Delete this commercial trip?', 'Delete', true)) { await db.del('commercial', el.dataset.id); closeAll(); await reload(); render(); } },
  qr: () => qrStartSheet(),
  qrrescan() { closeAll(); scannerSheet(); },
  async qrpaste() {
    let t = '';
    try { t = await navigator.clipboard.readText(); } catch { /* blocked */ }
    openSheet('Paste UPI link', `<form data-form="qrpaste" class="form">${field('UPI link', 'text', t.startsWith('upi:') ? t : '', 'text', 'placeholder="upi://pay?pa=…" required')}<div class="row end"><button class="btn primary">Use this</button></div></form>`);
  },
  qramount(el) { qr.final = +el.dataset.v; closeSheet(); qrConfirmSheet(); },
  payfollow: el => payFollowSheet(el.dataset.id),
  async setstatus(el) { const f = await db.get('fuel', el.dataset.id); f.status = el.dataset.s; await db.save('fuel', f); await db.setKv('pendingPayment', null); closeAll(); await reload(); render(); toast(`Marked as ${STATUS[f.status].toLowerCase()}.`); },
  newfuel: () => fuelSheet(),
  fuelrec: el => fuelDetailSheet(el.dataset.id),
  editfuel(el) { closeAll(); fuelSheet(S.fuel.find(f => f.id === el.dataset.id)); },
  async delfuel(el) { if (await confirmDlg('Delete this fuel record and its attached proof?', 'Delete', true)) { const f = await db.get('fuel', el.dataset.id); for (const p of f.proofIds || []) await db.del('files', p); await db.del('fuel', f.id); closeAll(); await reload(); render(); } },
  import(el) { const attach = el?.dataset?.attach || null; closeAll(); importSheet({ attachTo: attach }); },
  newexp: () => expenseSheet(),
  exprec: el => expenseSheet(S.expenses.find(e => e.id === el.dataset.id)),
  async delexp(el) { if (await confirmDlg('Delete this expense?', 'Delete', true)) { const e = await db.get('expenses', el.dataset.id); if (e.receiptId) await db.del('files', e.receiptId); await db.del('expenses', e.id); closeAll(); await reload(); render(); } },
  ledger(el) { S.ledger = el.dataset.k; render(); },
  lfilter(el) { S.ledgerFilter = el.dataset.k; render(); },
  async usemileage(el) { const v = curV(); v.mileage = +el.dataset.v; await db.save('vehicles', v); await reload(); render(); toast('Estimates now use your actual mileage.'); },
  period(el) { S.period = el.dataset.k; render(); },
  pdf: () => exportPDF(),
  csv(el) { const k = el.dataset.k; download(`RodeOn-${k}-${ymd()}.csv`, csvSets[k](), 'text/csv'); },
  newvehicle: () => vehicleSheet(),
  editvehicle: el => vehicleSheet(veh(el.dataset.id)),
  async delvehicle(el) {
    const v = veh(el.dataset.id);
    if (S.journeys.some(j => j.status === 'active' && j.vehicleId === v.id)) return toast('Stop the active ride on this vehicle first.', 'bad');
    if (await confirmDlg(`Remove ${vName(v.id)}? Its history stays in reports and backups.`, 'Remove vehicle', true)) { v.archived = true; await db.save('vehicles', v); await reload(); S.vid = S.vehicles[0].id; await db.setKv('currentVehicle', S.vid); render(); }
  },
  async pickvehicle(el) { S.vid = el.dataset.id; await db.setKv('currentVehicle', S.vid); render(); },
  newdoc: el => docSheet({ type: el.dataset.k === 'Other' ? 'Insurance' : el.dataset.k, vehicleId: el.dataset.k === 'DL' ? '' : S.vid }),
  doc: el => docDetailSheet(el.dataset.id),
  editdoc(el) { closeAll(); docSheet(S.documents.find(d => d.id === el.dataset.id)); },
  async deldoc(el) { if (await confirmDlg('Delete this document and its file from this device?', 'Delete document', true)) { const d = await db.get('documents', el.dataset.id); for (const fid of [d.fileId, ...(d.versions || []).map(v => v.fileId)]) if (fid) await db.del('files', fid); await db.del('documents', d.id); closeAll(); await reload(); render(); } },
  async oldver(el) { const d = S.documents.find(x => x.id === el.dataset.id); const v = d.versions[+el.dataset.i]; const f = v.fileId && await db.get('files', v.fileId); if (!f) return toast('No file was kept for that version.'); window.open(URL.createObjectURL(f.blob), '_blank'); },
  ics: () => icsExport(),
  async askperm() { if (!('Notification' in window)) return; const p = await Notification.requestPermission(); if (p === 'granted') { await saveSettings({ notifications: true }); registerSync(); } render(); },
  testnotif: () => { if (Notification?.permission !== 'granted') return toast('Allow notifications first.', 'bad'); notify('RodeOn test', { body: 'Notifications are working.', tag: 'test' }); },
  async rmpin() { await saveSettings({ pinHash: null }); render(); toast('PIN removed.'); },
  backup: () => backup(),
  async persist() { const ok = await navigator.storage?.persist?.(); toast(ok ? 'Storage protected from automatic clean-up.' : 'The browser did not grant persistent storage. Installing RodeOn usually helps.'); },
  async wipe() {
    if (!(await confirmDlg('Delete every journey, payment, document and your profile from this device? Export a backup first if you might need it.', 'Delete everything', true))) return;
    for (const s of STORES) await db.clear(s);
    S.unlocked = false; await reload(); location.hash = ''; render(); toast('All RodeOn data deleted from this device.');
  },
  seed: () => seed(),
  cloudauth: () => authSheet(),
  cloudcfg: () => cloudCfgSheet(),
  async cloudsync() { await syncNow(); render(); toast(cloud.status === 'error' ? 'Sync failed: ' + cloud.error : 'Synced.', cloud.status === 'error' ? 'bad' : 'good'); },
  async cloudout() {
    if (!(await confirmDlg('Sign out of cloud sync? Your records stay on this device.', 'Sign out'))) return;
    await signOut(); render(); toast('Signed out.');
  },
  async clouddelete() {
    if (!(await confirmDlg('Permanently delete your cloud account, synced records and uploaded files? Data on this device stays until you delete it below.', 'Delete cloud account', true))) return;
    await deleteCloudAccount(); render(); toast('Cloud account deleted.');
  },
  async install() { if (!deferredInstall) return; deferredInstall.prompt(); await deferredInstall.userChoice; deferredInstall = null; render(); },
};

async function doStop(id) {
  const j = await stopJourney(id);
  await reload(); render(); rideNotification();
  toast('Ride saved.', 'good');
  journeySheet(j.id);
}

let askedNotif = false;
function askNotifOnce() {
  if (askedNotif || !('Notification' in window) || Notification.permission !== 'default') return;
  askedNotif = true;
  Notification.requestPermission().then(p => { if (p === 'granted') { saveSettings({ notifications: true }); rideNotification(); } });
}

// ---------------------------------------------------------------- FORMS
const FORMS = {
  async unlock(fd) { if ((await sha256('rodeon:' + fd.pin)) === S.settings.pinHash) { S.unlocked = true; render(); } else toast('Wrong PIN.', 'bad'); },
  async onboard(fd) {
    if (!S.profile) await db.setKv('profile', { name: fd.name.trim(), phone: fd.phone.trim() });
    const v = readVehicle(fd, { id: uid('v_') });
    await db.save('vehicles', v); await db.setKv('currentVehicle', v.id);
    await reload(); location.hash = '#home'; render(); toast(`Welcome to RodeOn, ${S.profile.name}.`, 'good');
  },
  async vehicle(fd, form) {
    const base = form.dataset.id ? veh(form.dataset.id) : { id: uid('v_') };
    const v = readVehicle(fd, base); await db.save('vehicles', v);
    if (!form.dataset.id) { S.vid = v.id; await db.setKv('currentVehicle', v.id); }
    closeAll(); await reload(); render(); toast('Vehicle saved.', 'good');
  },
  async journey(fd, form) {
    const j = await db.get('journeys', form.dataset.id);
    Object.assign(j, { classification: fd.classification || null, startLabel: fd.startLabel.trim(), endLabel: fd.endLabel.trim(), notes: fd.notes.trim() });
    const s = parseLocalDT(fd.start), e = parseLocalDT(fd.end);
    if (s && e && e > s) { j.startTs = s; j.endTs = e; j.durationMs = e - s; }
    j.distanceKm = Math.max(0, num(fd.distanceKm)); j.vehicleId = fd.vehicleId;
    j.avgSpeed = j.durationMs ? j.distanceKm / (j.durationMs / 3600000) : 0;
    await db.save('journeys', j); closeAll(); await reload(); render();
    toast('Journey saved.', 'good');
    if (j.classification === 'commercial' && !S.commercial.some(c => c.journeyId === j.id)) toast('Tip: add the earnings for this ride from Trips → Commercial.');
  },
  async manualjourney(fd) {
    const s = parseLocalDT(fd.start), e = parseLocalDT(fd.end);
    if (!(e > s)) return toast('End time must be after the start time.', 'bad');
    const d = num(fd.distanceKm);
    await db.save('journeys', { id: uid('j_'), vehicleId: fd.vehicleId, status: 'done', source: 'manual', startTs: s, endTs: e, durationMs: e - s, distanceKm: d, avgSpeed: d / ((e - s) / 3600000), classification: fd.classification || null, startLabel: fd.startLabel, endLabel: fd.endLabel, notes: fd.notes, startLoc: null, endLoc: null });
    closeAll(); await reload(); render(); toast('Journey added.', 'good');
  },
  async fuel(fd, form) {
    const prev = form.dataset.id ? await db.get('fuel', form.dataset.id) : null;
    const rec = { ...(prev || { id: uid('fu_'), source: 'manual', proofIds: [] }), vehicleId: fd.vehicleId, station: fd.station.trim(), ts: parseLocalDT(fd.ts) || Date.now(), fuelType: fd.fuelType, litres: optNum(fd.litres), pricePerL: optNum(fd.pricePerL), amount: num(fd.amount), odometer: optNum(fd.odometer), paymentMethod: fd.paymentMethod, status: fd.status, utr: fd.utr.trim(), allocation: fd.allocation, fullTank: !!fd.fullTank, notes: fd.notes.trim() };
    const file = form.querySelector('[name=receipt]').files[0];
    if (file) { rec.proofIds = [...(rec.proofIds || []), await storeFile(file, 'receipt')]; if (rec.status === 'confirmed' || rec.status === 'awaiting') rec.status = 'proof'; }
    if (rec.utr && S.fuel.some(f => f.utr === rec.utr && f.id !== rec.id) && !(await confirmDlg(`Another payment already has UTR ${rec.utr}. Save anyway?`, 'Save anyway'))) return;
    await db.save('fuel', rec);
    const v = veh(rec.vehicleId); if (v && rec.odometer && rec.odometer > (v.odometer || 0)) { v.odometer = rec.odometer; await db.save('vehicles', v, false); }
    closeAll(); await reload(); render(); toast('Fuel record saved.', 'good');
  },
  async fuelstatus(fd, form) { const f = await db.get('fuel', form.dataset.id); f.status = fd.status; f.utr = fd.utr.trim(); await db.save('fuel', f); closeAll(); await reload(); render(); toast('Payment updated.'); },
  async expense(fd, form) {
    const prev = form.dataset.id ? await db.get('expenses', form.dataset.id) : null;
    const rec = { ...(prev || { id: uid('e_') }), vehicleId: fd.vehicleId, category: fd.category, amount: num(fd.amount), ts: parseYMD(fd.ts) + 12 * 3600000, allocation: fd.allocation, notes: fd.notes.trim(), utr: fd.utr.trim() };
    const file = form.querySelector('[name=receipt]').files[0];
    if (file) rec.receiptId = await storeFile(file, 'receipt');
    await db.save('expenses', rec); closeAll(); await reload(); render(); toast('Expense saved.', 'good');
  },
  async comm(fd, form) {
    const prev = form.dataset.id ? await db.get('commercial', form.dataset.id) : null;
    const rec = { ...(prev || { id: uid('c_') }), platform: fd.platform, tripId: fd.tripId.trim(), vehicleId: fd.vehicleId, ts: parseLocalDT(fd.ts) || Date.now(), distanceKm: optNum(fd.distanceKm), durationMin: optNum(fd.durationMin), customerPayment: optNum(fd.customerPayment), deductions: optNum(fd.deductions), earnings: num(fd.earnings), incentives: optNum(fd.incentives), tips: optNum(fd.tips), journeyId: fd.journeyId || null, notes: fd.notes.trim() };
    if (rec.journeyId) { const j = await db.get('journeys', rec.journeyId); if (j && j.classification !== 'commercial') { j.classification = 'commercial'; await db.save('journeys', j); } }
    await db.save('commercial', rec); closeAll(); S.tripsTab = 'commercial'; await reload(); render(); toast('Commercial trip saved.', 'good');
  },
  qrstart(fd) {
    Object.assign(qr, { amount: optNum(fd.amount), vehicleId: fd.vehicleId, litres: optNum(fd.litres), pricePerL: optNum(fd.pricePerL) });
    closeAll(); scannerSheet();
  },
  qrpaste(fd) { closeAll(); onQrText(fd.text.trim()); },
  async qrconfirm(fd, form, submitter) {
    const mode = submitter?.value || 'draft';
    const p = qr.parsed, amount = num(fd.amount);
    if (!amount) return toast('Enter the payment amount.', 'bad');
    const v = veh(qr.vehicleId);
    const rec = { id: uid('fu_'), vehicleId: qr.vehicleId, ts: Date.now(), station: fd.station.trim() || p.name, merchantUpi: p.upiId, qrType: p.qrType, qrFormat: p.format, amount, litres: qr.litres || (qr.pricePerL ? +(amount / qr.pricePerL).toFixed(2) : null), pricePerL: qr.pricePerL, fuelType: v?.fuelType, paymentMethod: 'UPI', status: mode === 'upi' ? 'awaiting' : mode === 'paid' ? 'confirmed' : 'draft', allocation: fd.allocation, source: 'qr', proofIds: [] };
    await db.save('fuel', rec, false);
    quickLocation().then(async loc => { if (loc) { const r = await db.get('fuel', rec.id); r.loc = loc; await db.put('fuel', r); } });
    closeAll(); await reload(); render();
    if (mode === 'upi') {
      await db.setKv('pendingPayment', rec.id);
      const a = Object.assign(document.createElement('a'), { href: upiLink({ upiId: p.upiId, name: rec.station, amount, note: 'Fuel ' + (v?.regNo || '') }) });
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => { if (document.visibilityState === 'visible') toast('If no UPI app opened, pay by scanning the pump QR in your UPI app, then update this payment.'); }, 2500);
    } else toast(mode === 'paid' ? 'Payment recorded as user confirmed.' : 'Saved as draft.', 'good');
  },
  async import(fd, form) {
    const file = form._file, saveAs = fd.saveAs;
    const fileId = await storeFile(file, 'payment-proof');
    const ts = parseLocalDT(fd.ts) || Date.now();
    const status = fd.shownStatus === 'Failed' ? 'failed' : 'proof';
    const evidence = { utr: fd.utr.trim(), app: fd.app.trim(), shownStatus: fd.shownStatus, ocrText: (form._text || '').slice(0, 4000) };
    if (saveAs.startsWith('attach:')) {
      const f = await db.get('fuel', saveAs.slice(7));
      f.proofIds = [...(f.proofIds || []), fileId];
      Object.assign(f, { utr: evidence.utr || f.utr, app: evidence.app || f.app, shownStatus: evidence.shownStatus, ocrText: evidence.ocrText, status: f.status === 'verified' ? f.status : status, amount: num(fd.amount) || f.amount, merchantUpi: fd.upiId.trim() || f.merchantUpi });
      await db.save('fuel', f);
    } else if (saveAs === 'fuel') {
      const v = veh(fd.vehicleId);
      await db.save('fuel', { id: uid('fu_'), vehicleId: fd.vehicleId, ts, station: fd.merchant.trim(), merchantUpi: fd.upiId.trim(), amount: num(fd.amount), litres: optNum(fd.litres) || (v?.fuelPrice ? +(num(fd.amount) / v.fuelPrice).toFixed(2) : null), pricePerL: v?.fuelPrice, fuelType: v?.fuelType, paymentMethod: 'UPI', status, allocation: 'shared', source: 'screenshot', proofIds: [fileId], ...evidence });
    } else {
      await db.save('expenses', { id: uid('e_'), vehicleId: fd.vehicleId, category: saveAs.slice(4), amount: num(fd.amount), ts, allocation: 'shared', notes: fd.merchant.trim(), receiptId: fileId, ...evidence });
    }
    await db.setKv('pendingPayment', null);
    closeAll(); await reload(); render(); toast('Saved with the original screenshot attached.', 'good');
  },
  async doc(fd, form) {
    const prev = form.dataset.id ? await db.get('documents', form.dataset.id) : null;
    const file = form.querySelector('[name=file]').files[0];
    const rec = { ...(prev || { id: uid('d_'), versions: [] }), type: fd.type, title: fd.title.trim(), vehicleId: fd.vehicleId, source: fd.source, number: fd.number.trim(), holder: fd.holder.trim(), regNo: fd.regNo.trim().toUpperCase(), authority: fd.authority.trim(), issueDate: fd.issueDate, expiryDate: fd.expiryDate, policy: fd.policy.trim() };
    if (file) {
      if (!/^(application\/pdf|image\/(jpeg|png))$/.test(file.type)) return toast('Use a PDF, JPG or PNG file.', 'bad');
      const newId = await storeFile(file, 'document');
      if (prev?.fileId) {
        if (fd.keepHistory) rec.versions = [...(prev.versions || []), { fileId: prev.fileId, expiryDate: prev.expiryDate, number: prev.number, replacedAt: Date.now() }];
        else await db.del('files', prev.fileId);
      }
      rec.fileId = newId;
    } else if (prev && fd.keepHistory && prev.expiryDate && prev.expiryDate !== rec.expiryDate) {
      rec.versions = [...(prev.versions || []), { fileId: null, expiryDate: prev.expiryDate, number: prev.number, replacedAt: Date.now() }];
    }
    await db.save('documents', rec); closeAll(); await reload(); render(); toast('Document saved.', 'good');
    checkReminders();
  },
  async auth(fd, form, btn) {
    const mode = btn?.value || 'signin', email = fd.email.trim();
    if (mode === 'reset') { await resetPassword(email); return toast('Password reset email sent.'); }
    if (mode === 'magic') { await magicLink(email); closeAll(); return toast('Check your email for the sign-in link.', 'good'); }
    if (!fd.password || fd.password.length < 8) return toast('Enter a password of at least 8 characters.', 'bad');
    if (mode === 'signup') { const r = await signUp(email, fd.password); closeAll(); return toast(r.session ? 'Account created. Syncing…' : 'Account created. Confirm the email we sent, then sign in.', 'good'); }
    await signIn(email, fd.password); closeAll(); toast('Signed in. Syncing your records…', 'good');
  },
  async newpass(fd) { await updatePassword(fd.password); closeAll(); toast('Password updated.', 'good'); },
  async cloudcfg(fd) {
    if (!/^https:\/\/.+/.test(fd.url.trim())) return toast('The project URL should start with https://', 'bad');
    await db.setKv('cloudConfig', { url: fd.url.trim().replace(/\/$/, ''), key: fd.key.trim() });
    closeAll(); await initCloud(); render(); toast('Supabase connected. Now sign in.', 'good');
  },
  async profile(fd) { await db.setKv('profile', { ...S.profile, name: fd.name.trim(), phone: fd.phone.trim(), email: fd.email.trim() }); await reload(); render(); toast('Profile saved.', 'good'); },
  async notif(fd, form) {
    const offs = $$('[name=off]:checked', form).map(i => +i.value);
    await saveSettings({ notifications: !!fd.notifications, rideNotification: !!fd.rideNotification, reminderOffsets: offs.length ? offs : [0] });
    if (fd.notifications && 'Notification' in window && Notification.permission === 'default') await Notification.requestPermission();
    registerSync(); render(); toast('Notification settings saved.'); checkReminders();
  },
  async gps(fd) { await saveSettings({ maxAccuracy: +fd.maxAccuracy, keepAwake: !!fd.keepAwake, paymentLocation: !!fd.paymentLocation, demoGps: !!fd.demoGps }); await restartTracking(); render(); toast('Tracking settings saved.'); },
  async pin(fd) { if (!/^\d{4,8}$/.test(fd.pin)) return toast('Use 4 to 8 digits.', 'bad'); await saveSettings({ pinHash: await sha256('rodeon:' + fd.pin) }); S.unlocked = true; render(); toast('PIN set. You will need it each time RodeOn opens.', 'good'); },
};

// ---------------------------------------------------------------- wiring
document.addEventListener('click', e => {
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled) return;
  const fn = A[el.dataset.act];
  if (fn) { e.preventDefault(); Promise.resolve(fn(el)).catch(err => { console.error(err); toast(err.message || 'Something went wrong', 'bad'); }); }
});
document.addEventListener('submit', e => {
  const form = e.target.closest('form[data-form]');
  if (!form) return;
  e.preventDefault();
  const fd = {};
  for (const [k, v] of new FormData(form)) if (!(v instanceof File)) fd[k] = typeof v === 'string' ? v : v;
  for (const c of form.querySelectorAll('input[type=checkbox][name]')) if (c.name !== 'off') fd[c.name] = c.checked;
  const btn = e.submitter;
  const fn = FORMS[form.dataset.form];
  if (!fn) return;
  if (btn) btn.disabled = true;
  Promise.resolve(fn(fd, form, btn)).catch(err => { console.error(err); toast(err.message || 'Could not save', 'bad'); }).finally(() => { if (btn) btn.disabled = false; });
});
document.addEventListener('change', async e => {
  if (e.target.id === 'vehSwitch') { S.vid = e.target.value; await db.setKv('currentVehicle', S.vid); render(); }
  if (e.target.matches('[data-filter]')) { S[e.target.name] = e.target.value; render(); }
  if (e.target.matches('[data-restore]') && e.target.files[0]) restore(e.target.files[0]).catch(err => toast(err.message, 'bad'));
});
window.addEventListener('hashchange', () => { closeAll(); render(); window.scrollTo(0, 0); });

let trackRefresh = 0;
onTrack(async () => {
  if (Date.now() - trackRefresh < 1500) return;
  trackRefresh = Date.now();
  await reload();
  if (route() === 'home' && !sheetOpen() && document.body.dataset.mode === 'app' && !document.activeElement?.matches('input,select,textarea')) render();
  rideNotification();
});

document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible') return;
  const pid = await db.kv('pendingPayment', null);
  if (pid) { await reload(); const f = S.fuel.find(x => x.id === pid); if (f && f.status === 'awaiting' && !sheetOpen()) payFollowSheet(pid); }
  checkReminders();
});

onCloud(async evt => {
  if (evt === 'recovery') { openSheet('Choose a new password', `<form data-form="newpass" class="form">${field('New password', 'password', '', 'password', 'required minlength="8" autocomplete="new-password"')}<div class="row end"><button class="btn primary">Save password</button></div></form>`); return; }
  const dot = $('#syncDot'); if (dot) { dot.dataset.s = cloud.status; dot.title = `Cloud: ${cloud.status}`; }
  if (evt === 'pulled') { await reload(); if (!sheetOpen() && !document.activeElement?.matches('input,select,textarea')) render(); return; }
  if (route() === 'account' && !sheetOpen() && document.body.dataset.mode === 'app' && cloud.status !== 'syncing' && !document.activeElement?.matches('input,select,textarea')) render();
  if (document.body.dataset.mode === 'onboard' && !sheetOpen()) render();
});

async function registerSync() {
  try {
    const reg = await navigator.serviceWorker?.ready;
    if (reg && 'periodicSync' in reg) {
      const st = await navigator.permissions.query({ name: 'periodic-background-sync' });
      if (st.state === 'granted') await reg.periodicSync.register('rodeon-reminders', { minInterval: 12 * 3600 * 1000 });
    }
  } catch { /* unsupported */ }
}

navigator.serviceWorker?.addEventListener('message', async e => {
  if (e.data?.type === 'stop-ride') { const act = await activeJourneys(); for (const j of act) await doStop(j.id); }
  if (e.data?.type === 'shared') { await openShared(); }
});

async function openShared() {
  const inbox = await db.kv('shareInbox', null);
  if (!inbox) return;
  await db.setKv('shareInbox', null);
  const f = await db.get('files', inbox);
  if (f) { await db.del('files', inbox); importSheet({ file: new File([f.blob], f.name, { type: f.type }) }); }
}

async function handleLaunchAction() {
  const params = new URLSearchParams(location.search);
  const act = params.get('action');
  if (params.has('action') || params.has('shared')) history.replaceState(null, '', location.pathname + location.hash);
  if (document.body.dataset.mode !== 'app') return;
  if (act === 'toggle') {
    const cur = S.journeys.find(j => j.status === 'active' && j.vehicleId === S.vid);
    if (cur) await doStop(cur.id); else await A.start();
  } else if (act === 'stop') {
    for (const j of S.journeys.filter(x => x.status === 'active')) await doStop(j.id);
  } else if (act === 'scan') { location.hash = '#add'; qrStartSheet(); }
  else if (act === 'import') { location.hash = '#add'; importSheet(); }
  if (params.has('shared')) await openShared();
}

async function boot() {
  try {
    await reload();
  } catch (e) {
    $('#main').innerHTML = `<section class="card"><h2>Storage unavailable</h2><p>RodeOn needs browser storage (IndexedDB) to keep your records. Private browsing or strict settings can block it.</p><p class="muted">${esc(e.message)}</p></section>`;
    return;
  }
  render();
  initCloud().then(() => render());
  if ((await activeJourneys()).length) { await ensureWatching(); toast('Recovered your ride in progress. Tracking resumed.'); }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').then(() => registerSync()).catch(() => {});
  await handleLaunchAction();
  checkReminders();
  setInterval(checkReminders, 3600000);
  rideNotification();
}
boot();
