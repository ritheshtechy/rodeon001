import { esc, $ } from './util.js';

// ---------- form field helpers ----------
export const field = (label, name, value = '', type = 'text', extra = '') =>
  `<label class="f"><span>${label}</span><input name="${name}" id="f-${name}" type="${type}" value="${esc(value ?? '')}" ${type === 'number' ? 'inputmode="decimal" step="any"' : ''} ${extra}></label>`;
export const area = (label, name, value = '') => `<label class="f"><span>${label}</span><textarea name="${name}" id="f-${name}" rows="2">${esc(value ?? '')}</textarea></label>`;
export const select = (label, name, opts, value, extra = '') =>
  `<label class="f"><span>${label}</span><select name="${name}" id="f-${name}" ${extra}>${opts.map(o => { const [v, t] = Array.isArray(o) ? o : [o, o]; return `<option value="${esc(v)}" ${String(v) === String(value ?? '') ? 'selected' : ''}>${esc(t)}</option>`; }).join('')}</select></label>`;
export const check = (label, name, on) => `<label class="chk"><input type="checkbox" name="${name}" id="f-${name}" ${on ? 'checked' : ''}><span>${label}</span></label>`;
export const seg = (name, opts, value) => `<div class="seg" role="radiogroup">${opts.map(([v, t]) => `<label><input type="radio" name="${name}" value="${esc(v)}" ${v === value ? 'checked' : ''}><span>${esc(t)}</span></label>`).join('')}</div>`;

// ---------- sheet (modal) ----------
const stack = [];
export function openSheet(title, html, { onMount, wide } = {}) {
  const root = $('#sheets');
  const el = document.createElement('div');
  el.className = 'sheet-wrap';
  el.innerHTML = `<div class="sheet ${wide ? 'wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
    <header class="sheet-h"><h2>${esc(title)}</h2><button class="icon-btn" data-close aria-label="Close">${icon('x')}</button></header>
    <div class="sheet-b">${html}</div></div>`;
  root.appendChild(el);
  stack.push(el);
  document.body.classList.add('modal-open');
  el.addEventListener('click', e => { if (e.target === el || e.target.closest('[data-close]')) closeSheet(el); });
  requestAnimationFrame(() => el.classList.add('in'));
  onMount && onMount(el.querySelector('.sheet-b'), el);
  return el;
}
export function closeSheet(el) {
  el = el || stack[stack.length - 1];
  if (!el) return;
  const i = stack.indexOf(el); if (i >= 0) stack.splice(i, 1);
  el.dispatchEvent(new Event('sheetclose'));
  el.remove();
  if (!stack.length) document.body.classList.remove('modal-open');
}
export const closeAll = () => { while (stack.length) closeSheet(); };
export const sheetOpen = () => stack.length > 0;

export function confirmDlg(message, ok = 'Confirm', danger = false) {
  return new Promise(resolve => {
    let done = false;
    const el = openSheet('Please confirm', `<p class="lead">${esc(message)}</p><div class="row end"><button class="btn ghost" data-no>Go back</button><button class="btn ${danger ? 'danger' : 'primary'}" data-yes>${esc(ok)}</button></div>`);
    el.querySelector('[data-yes]').onclick = () => { done = true; closeSheet(el); resolve(true); };
    el.querySelector('[data-no]').onclick = () => closeSheet(el);
    el.addEventListener('sheetclose', () => { if (!done) resolve(false); });
  });
}

export function toast(msg, kind = '') {
  const t = document.createElement('div');
  t.className = `toast ${kind}`; t.textContent = msg; t.setAttribute('role', 'status');
  $('#toasts').appendChild(t);
  setTimeout(() => t.classList.add('out'), 3200);
  setTimeout(() => t.remove(), 3700);
}

// ---------- icons (inline SVG, stroke-based) ----------
const P = {
  home: '<path d="M3 11 12 4l9 7"/><path d="M5 10v10h14V10"/>',
  route: '<circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="6" r="2.5"/><path d="M8.5 18H15a3 3 0 0 0 0-6H9a3 3 0 0 1 0-6h6.5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  bike: '<circle cx="5.5" cy="16.5" r="3.5"/><circle cx="18.5" cy="16.5" r="3.5"/><path d="M5.5 16.5 9 9h5l4.5 7.5M12 9l2-4h3M9 9l3 7.5"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  qr: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM20 14v.01M14 20h.01M17 20h4v-3"/>',
  fuel: '<path d="M4 21V5a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v16M3 21h13M15 9h2a2 2 0 0 1 2 2v6a1.5 1.5 0 0 0 3 0V8l-3-3"/><path d="M7 7h5v4H7z"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-5-5L5 21"/>',
  wrench: '<path d="M14.7 6.3a4 4 0 0 0 5 5L22 14l-8 8-2.3-2.3a4 4 0 0 0-5-5L2 10l8-8z" transform="scale(.9) translate(1 1)"/>',
  coins: '<circle cx="9" cy="9" r="6"/><path d="M15.5 9.5A6 6 0 1 1 9.5 15.5"/><path d="M9 6v6M7 8h3.5"/>',
  doc: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M8 13h8M8 17h5"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  bell: '<path d="M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8"/><path d="M10 20a2 2 0 0 0 4 0"/>',
  pin: '<path d="M12 21s-7-6.2-7-12a7 7 0 0 1 14 0c0 5.8-7 12-7 12z"/><circle cx="12" cy="9" r="2.5"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  download: '<path d="M12 3v12m0 0-4-4m4 4 4-4M4 19h16"/>',
  camera: '<path d="M4 7h3l2-3h6l2 3h3v12H4z"/><circle cx="12" cy="13" r="3.5"/>',
  check: '<path d="m5 12 4 4 10-10"/>',
  alert: '<path d="M12 3 2 20h20z"/><path d="M12 10v4M12 17h.01"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  share: '<path d="M12 3v13M7 8l5-5 5 5M5 21h14"/>',
  cal: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
};
export const icon = (n, cls = '') => `<svg class="ic ${cls}" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${P[n] || ''}</svg>`;
