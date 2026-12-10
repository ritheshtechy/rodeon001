// Pure calculations for fuel, earnings and analytics (PRD modules 3, 6, 10).
export const SPEND_STATUSES = ['confirmed', 'proof', 'verified'];
export const tripEarnings = c => (+c.earnings || 0) + (+c.incentives || 0) + (+c.tips || 0);

// Actual mileage from consecutive full-tank refuels with odometer readings.
export function actualMileage(fuelRows) {
  const fills = fuelRows.filter(f => f.odometer > 0 && f.litres > 0 && SPEND_STATUSES.includes(f.status)).sort((a, b) => a.odometer - b.odometer);
  let lastFull = null, since = 0, dist = 0, lit = 0, samples = 0;
  for (const f of fills) {
    if (lastFull != null) since += f.litres;
    if (f.fullTank) {
      if (lastFull != null && since > 0 && f.odometer > lastFull) { dist += f.odometer - lastFull; lit += since; samples++; }
      lastFull = f.odometer; since = 0;
    }
  }
  return samples ? { kmpl: dist / lit, samples, km: dist, litres: lit } : null;
}

export function estimateJourneyFuel(j, v) {
  const mileage = +v?.mileage || 0, price = +v?.fuelPrice || 0;
  const litres = mileage ? (j.distanceKm || 0) / mileage : 0;
  return { litres, cost: litres * price };
}

const DAY = 86400000;
export function computeStats({ from, to, vehicleId, vehicles, journeys, fuel, expenses, commercial }) {
  const vmap = Object.fromEntries(vehicles.map(v => [v.id, v]));
  const inRange = ts => ts >= from && ts < to;
  const byV = r => !vehicleId || r.vehicleId === vehicleId;
  const J = journeys.filter(j => j.status === 'done' && byV(j) && inRange(j.startTs));
  const F = fuel.filter(f => byV(f) && inRange(f.ts));
  const Fs = F.filter(f => SPEND_STATUSES.includes(f.status));
  const E = expenses.filter(e => byV(e) && inRange(e.ts));
  const C = commercial.filter(c => byV(c) && inRange(c.ts));
  const linked = new Set(C.map(c => c.journeyId).filter(Boolean));

  const s = {
    journeys: J.length, km: 0, ms: 0, personalKm: 0, commercialKm: 0, otherKm: 0, commercialMs: 0,
    estLitres: 0, estFuelCost: 0, estCommercialFuel: 0,
    fuelLitres: 0, fuelSpend: 0, fuelCount: Fs.length, pendingPayments: F.filter(f => f.status === 'awaiting' || f.status === 'draft').length,
    otherSpend: 0, maintenanceSpend: 0, earnings: 0, commercialTrips: C.length, tips: 0, incentives: 0, deductions: 0,
  };
  for (const j of J) {
    s.km += j.distanceKm || 0; s.ms += j.durationMs || 0;
    const est = estimateJourneyFuel(j, vmap[j.vehicleId]);
    s.estLitres += est.litres; s.estFuelCost += est.cost;
    if (j.classification === 'commercial') { s.commercialKm += j.distanceKm || 0; s.commercialMs += j.durationMs || 0; s.estCommercialFuel += est.cost; }
    else if (j.classification === 'personal') s.personalKm += j.distanceKm || 0;
    else s.otherKm += j.distanceKm || 0;
  }
  // Commercial trips not linked to a recorded journey add their own distance/time (no double counting).
  for (const c of C) {
    s.earnings += tripEarnings(c); s.tips += +c.tips || 0; s.incentives += +c.incentives || 0; s.deductions += +c.deductions || 0;
    if (c.journeyId && journeys.some(j => j.id === c.journeyId)) continue;
    const d = +c.distanceKm || 0;
    s.commercialKm += d; s.km += d; s.commercialMs += (+c.durationMin || 0) * 60000; s.ms += (+c.durationMin || 0) * 60000;
    s.estCommercialFuel += estimateJourneyFuel({ distanceKm: d }, vmap[c.vehicleId]).cost;
  }
  s.linkedTrips = linked.size;
  const share = s.km ? s.commercialKm / s.km : 0;
  let commFuel = 0, commOther = 0;
  for (const f of Fs) {
    s.fuelLitres += +f.litres || 0; s.fuelSpend += +f.amount || 0;
    commFuel += f.allocation === 'commercial' ? +f.amount || 0 : f.allocation === 'shared' ? (+f.amount || 0) * share : 0;
  }
  for (const e of E) {
    s.otherSpend += +e.amount || 0;
    if (e.category !== 'Parking' && e.category !== 'Tolls') s.maintenanceSpend += +e.amount || 0;
    commOther += e.allocation === 'commercial' ? +e.amount || 0 : e.allocation === 'shared' ? (+e.amount || 0) * share : 0;
  }
  s.commercialShare = share;
  s.commercialFuelBasis = Fs.length ? 'actual' : 'estimated';
  s.commercialFuel = Fs.length ? commFuel : s.estCommercialFuel;
  s.commercialOther = commOther;
  s.netCommercial = s.earnings - s.commercialFuel - s.commercialOther;
  s.fuelCostPerKm = s.km && s.fuelSpend ? s.fuelSpend / s.km : null;
  s.estFuelCostPerKm = s.km ? s.estFuelCost / s.km : null;
  s.earningsPerKm = s.commercialKm ? s.earnings / s.commercialKm : null;
  s.earningsPerHour = s.commercialMs ? s.earnings / (s.commercialMs / 3600000) : null;
  s.avgSpeed = s.ms ? s.km / (s.ms / 3600000) : null;

  // Daily series for charts
  const days = [];
  for (let t = from; t < to && days.length < 62; t += DAY) {
    const d0 = new Date(t); d0.setHours(0, 0, 0, 0); const a = d0.getTime(), b = a + DAY;
    const ir = ts => ts >= a && ts < b;
    days.push({
      ts: a,
      km: J.filter(j => ir(j.startTs)).reduce((x, j) => x + (j.distanceKm || 0), 0) + C.filter(c => ir(c.ts) && !(c.journeyId && journeys.some(j => j.id === c.journeyId))).reduce((x, c) => x + (+c.distanceKm || 0), 0),
      spend: Fs.filter(f => ir(f.ts)).reduce((x, f) => x + (+f.amount || 0), 0) + E.filter(e => ir(e.ts)).reduce((x, e) => x + (+e.amount || 0), 0),
      earn: C.filter(c => ir(c.ts)).reduce((x, c) => x + tripEarnings(c), 0),
    });
  }
  s.days = days;
  return s;
}

export function periodRange(kind, customFrom, customTo, now = Date.now()) {
  const d = new Date(now); d.setHours(0, 0, 0, 0);
  if (kind === 'today') return { from: d.getTime(), to: d.getTime() + DAY, label: 'Today' };
  if (kind === 'week') { const dow = (d.getDay() + 6) % 7; const a = new Date(d); a.setDate(d.getDate() - dow); const b = new Date(a); b.setDate(a.getDate() + 7); return { from: a.getTime(), to: b.getTime(), label: 'This week' }; }
  if (kind === 'month') { const a = new Date(d.getFullYear(), d.getMonth(), 1), b = new Date(d.getFullYear(), d.getMonth() + 1, 1); return { from: a.getTime(), to: b.getTime(), label: a.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' }) }; }
  if (kind === 'lastmonth') { const a = new Date(d.getFullYear(), d.getMonth() - 1, 1), b = new Date(d.getFullYear(), d.getMonth(), 1); return { from: a.getTime(), to: b.getTime(), label: a.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' }) }; }
  const a = customFrom || d.getTime(), b = (customTo || d.getTime()) + DAY;
  return { from: a, to: b, label: 'Custom range' };
}

// Document status from expiry date.
export function docStatus(doc, today = Date.now()) {
  if (!doc.expiryDate) return { key: 'noexpiry', label: 'No expiry set', days: null };
  const [y, m, dd] = doc.expiryDate.split('-').map(Number);
  const exp = new Date(y, m - 1, dd).getTime();
  const t = new Date(today); t.setHours(0, 0, 0, 0);
  const days = Math.round((exp - t.getTime()) / DAY);
  if (days < 0) return { key: 'expired', label: `Expired ${-days} day${days === -1 ? '' : 's'} ago`, days };
  if (days === 0) return { key: 'today', label: 'Expires today', days };
  if (days <= 30) return { key: 'soon', label: `Expires in ${days} day${days === 1 ? '' : 's'}`, days };
  return { key: 'valid', label: `Valid · ${days} days left`, days };
}
