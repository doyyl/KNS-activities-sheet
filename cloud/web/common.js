// Helpers shared by the employee and supervisor pages.
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let CFG = null;
let AUTH_TOKEN = '';  // employee session, sent as X-Token
let ACT = {};
// Difference between server time and this device, so timers stay correct on phones with a wrong clock.
let serverSkew = 0;

function parseTs(ts) {
  return ts ? new Date(ts.replace(' ', 'T')) : null;
}
function serverNow() {
  return new Date(Date.now() + serverSkew);
}
function syncClock(now) {
  if (now) serverSkew = parseTs(now) - Date.now();
}
const hhmm = (ts) => (ts ? ts.slice(11, 16) : '—');
const fmtH = (h) => (Math.round((h || 0) * 100) / 100).toFixed(2);
function fmtDur(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}
const actName = (key) => (ACT[key] ? ACT[key].en : key);
// Packing downtime on an entry: stored as JSON text [{reason, minutes, note}].
const downtimeOf = (g) => { try { return g && g.downtime ? JSON.parse(g.downtime) : []; } catch (e) { return []; } };
const dtReason = (key) => (CFG.downtime_reasons || []).find((r) => r.key === key) || { key, en: key, th: '' };
const dtText = (d) => `${dtReason(d.reason).en} ${d.minutes} min${d.note ? ` (${d.note})` : ''}`;
const actLabel = (key) => (ACT[key] ? `${esc(ACT[key].en)} <small>${esc(ACT[key].th)}</small>` : esc(key));
const empName = (e) => e.name_en || e.name_th || '';

async function api(path, body, extraHeaders = {}) {
  const opts = { headers: { ...(AUTH_TOKEN ? { 'X-Token': AUTH_TOKEN } : {}), ...extraHeaders } };
  if (body !== undefined) {
    opts.method = 'POST';
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, opts);
  } catch (e) {
    throw new Error('Cannot reach server / เชื่อมต่อเซิร์ฟเวอร์ไม่ได้');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Error ${res.status}`);
    err.status = res.status;
    throw err;
  }
  syncClock(data.now);
  return data;
}

async function loadConfig() {
  CFG = await api('/api/config');
  ACT = Object.fromEntries(CFG.activities.map((a) => [a.key, a]));
  return CFG;
}

let toastTimer;
function toast(msg, isError) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (isError ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), isError ? 5000 : 2500);
}

// Shows a list of choices; resolves with the chosen value, or null if cancelled.
function choose(title, options) {
  return new Promise((resolve) => {
    const modal = $('#modal');
    $('#modal-title').innerHTML = title;
    const body = $('#modal-body');
    body.innerHTML = '';
    body.className = 'choices';
    for (const o of options) {
      const b = document.createElement('button');
      b.className = 'btn choice ' + (o.cls || '');
      b.innerHTML = o.html;
      b.onclick = () => { close(); resolve(o.value); };
      body.appendChild(b);
    }
    const close = () => modal.classList.add('hidden');
    $('#modal-cancel').onclick = () => { close(); resolve(null); };
    modal.classList.remove('hidden');
  });
}

function startClock() {
  const el = $('#clock');
  const tick = () => {
    const d = serverNow();
    el.textContent = d.toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short' }) +
      '  ' + d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  };
  tick();
  setInterval(tick, 10000);
}

// Totals of the work in a list of entries and days (one person or a group). 1 task = 8 hours, as in the TP file.
function workTotals(segs, shifts = []) {
  const t = { days: new Set(), hours: 0, normal: 0, ot: 0, ot15: 0, ot3: 0, wh: 0, packing: 0, support: 0, other: 0,
    in: 0, out: 0, trips: 0, pallets: 0, tons: 0, san: 0, abs: 0, packH: 0, acts: {} };
  for (const s of shifts) {
    t.days.add(s.work_date);
    t.normal += +s.normal_hrs || 0;
    t.ot15 += +s.ot15_hrs || 0;
    t.ot3 += +s.ot3_hrs || 0;
    t.ot = t.ot15 + t.ot3;
  }
  for (const g of segs) {
    const a = ACT[g.activity_key];
    if (!a || a.is_break) continue;
    const h = +g.hours || 0, trips = +g.trips || 0, tons = +g.tons || 0;
    t.hours += h;
    if (a.type in t) t[a.type] += h;
    t.trips += trips;
    if (a.flow) t[a.flow] += trips;
    if (a.qty && a.qty.en === 'Pallets') t.pallets += +g.qty || 0;
    if (a.tons) { t.tons += tons; t.packH += h; }
    if (g.product === 'SAN') t.san += tons;
    if (g.product === 'ABS') t.abs += tons;
    const r = t.acts[g.activity_key] || (t.acts[g.activity_key] = { hours: 0, trips: 0, tons: 0, qty: 0 });
    r.hours += h; r.trips += trips; r.tons += tons; r.qty += +g.qty || 0;
  }
  t.tpt = t.packH > 0 && t.tons > 0 ? t.tons / (t.packH / 8) : 0;
  return t;
}
