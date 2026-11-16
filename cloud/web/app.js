// Employee screen: sign in, then record the day's work step by step (no clock in / clock out).
const STORE_KEY = 'mdc10.code';
const SHIFT_KEY = 'mdc10.shift';
const TOKEN_KEY = 'mdc10.token';
let lastPin = '';   // PIN typed at sign-in, used as the current PIN when a new one is forced
let me = null;      // response of /api/me
let day = null;     // selected work date, YYYY-MM-DD

function storedCode() {
  try { return localStorage.getItem(STORE_KEY) || ''; } catch (e) { return ''; }
}
function storeCode(code) {
  try { code ? localStorage.setItem(STORE_KEY, code) : localStorage.removeItem(STORE_KEY); } catch (e) { /* private mode */ }
}
function storeToken(t) {
  AUTH_TOKEN = t || '';
  try { t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY); } catch (e) { /* private mode */ }
}
function storedShift() {
  try { return localStorage.getItem(SHIFT_KEY) || ''; } catch (e) { return ''; }
}
function storeShift(s) {
  try { localStorage.setItem(SHIFT_KEY, s); } catch (e) { /* private mode */ }
}

function show(view) {
  for (const v of ['login', 'pin', 'work']) $('#view-' + v).classList.toggle('hidden', v !== view);
}

const pad = (n) => String(n).padStart(2, '0');
const dateStr = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

async function refresh() {
  if (!AUTH_TOKEN) return showLogin();
  try {
    me = await api(`/api/me?date=${day}`);
  } catch (e) {
    if (e.status === 401 || e.status === 404 || e.status === 403) { storeToken(''); toast(e.message, true); return showLogin(); }
    toast(e.message, true);
    return;
  }
  const e = me.employee;
  $$('.p-name').forEach((el) => (el.textContent = `${e.code}  ${empName(e)}`));
  $$('.p-meta').forEach((el) => (el.textContent = [e.name_en && e.name_th, e.department].filter(Boolean).join(' · ')));
  renderWork();
  show('work');
}

// ---------------------------------------------------------------- sign in

async function initLogin() {
  try {
    const emps = await api('/api/employees');
    $('#emp-list').innerHTML = emps.map((e) =>
      `<option value="${esc(e.code)}">${esc(empName(e))} (${esc(e.department)})</option>`).join('');
    const byCode = Object.fromEntries(emps.map((e) => [e.code, e]));
    $('#code').addEventListener('input', () => {
      const e = byCode[$('#code').value.trim().toUpperCase()];
      $('#who').innerHTML = e ? `✔ ${esc(empName(e))} <small>${esc(e.name_en ? e.name_th : '')} · ${esc(e.department)}</small>` : '';
    });
  } catch (e) { toast(e.message, true); }
  const go = async () => {
    const code = $('#code').value.trim().toUpperCase();
    const pin = $('#pin').value.trim();
    if (!code) return toast('Enter your code / กรอกรหัสพนักงาน', true);
    if (!pin) return toast('Enter your PIN / กรอก PIN', true);
    try {
      const r = await api('/api/login', { code, pin });
      storeCode(code);
      storeToken(r.token);
      lastPin = pin;
      $('#pin').value = '';
      await afterSignIn();
    } catch (e) { toast(e.message, true); }
  };
  $('#btn-login').onclick = go;
  $('#code').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') $('#pin').focus(); });
  $('#pin').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') go(); });
}

function showLogin() {
  $('#code').value = storedCode();
  $('#code').dispatchEvent(new Event('input'));
  show('login');
}

// Everyone starts on the default PIN, so a new PIN is required before the first use.
async function afterSignIn() {
  let s;
  try { s = await api('/api/session'); } catch (e) { storeToken(''); toast(e.message, true); return showLogin(); }
  if (s.must_change_pin) return openPinForm(true);
  await refresh();
}

function openPinForm(forced) {
  $$('#view-pin input').forEach((i) => (i.value = ''));
  $('#pin-old-wrap').classList.toggle('hidden', forced && !!lastPin);
  $('#btn-pin-cancel').classList.toggle('hidden', forced);
  $('#pin-why').innerHTML = forced
    ? 'First sign-in: please set your own 4-6 digit PIN. เข้าครั้งแรก กรุณาตั้ง PIN ตัวเลข 4-6 หลักของตัวเอง'
    : 'Choose a 4-6 digit PIN only you know. ตั้ง PIN ตัวเลข 4-6 หลักที่รู้คนเดียว';
  show('pin');
}

async function savePin() {
  const oldPin = $('#pin-old-wrap').classList.contains('hidden') ? lastPin : $('#pin-old').value.trim();
  const newPin = $('#pin-new').value.trim();
  if (newPin !== $('#pin-new2').value.trim()) return toast('New PINs do not match / PIN ใหม่ไม่ตรงกัน', true);
  try {
    await api('/api/pin', { old_pin: oldPin, new_pin: newPin });
    lastPin = '';
    toast('PIN saved / บันทึก PIN แล้ว');
    await refresh();
  } catch (e) {
    if (e.status === 401) { storeToken(''); return showLogin(); }
    toast(e.message, true);
  }
}

async function logout() {
  try { await api('/api/logout', {}); } catch (e) { /* signed out locally anyway */ }
  storeToken('');
  me = null;
  lastPin = '';
  resetWizard();
  showLogin();
}

// ---------------------------------------------------------------- day header

function fillDays() {
  const today = serverNow();
  const opts = [];
  for (let i = 0; i <= 7; i++) {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
    const name = i === 0 ? 'วันนี้' : i === 1 ? 'เมื่อวาน' : '';
    const label = d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });
    opts.push(`<option value="${dateStr(d)}">${label}${name ? ' · ' + name : ''}</option>`);
  }
  $('#day').innerHTML = opts.join('');
  day = dateStr(today);
  $('#day').value = day;
  $('#shift').innerHTML = CFG.shifts.map((s) => `<option value="${esc(s.code)}">${esc(s.label)}</option>`).join('');
}

function currentShift() {
  return $('#shift').value;
}

async function changeShift() {
  storeShift(currentShift());
  if (wiz.step === 'time') renderWizard();  // shift times and OT marks follow the shift
  if (!me.shift) return;
  try {
    me = await api('/api/day/shift', { date: day, shift_name: currentShift() });
    renderWork();
    toast('Shift changed / เปลี่ยนกะแล้ว');
  } catch (e) { toast(e.message, true); }
}

// ---------------------------------------------------------------- step-by-step entry
// 1 type of work → 2 activity → 3 customer / site / product / E-order (only if needed) → 4 time & amounts

const wiz = {};
const typeOf = (key) => CFG.work_types.find((t) => t.key === key);
const needsDetail = (a) => !!(a.needs_customer || a.needs_site || a.eorder || a.products);
const segs = () => (me.shift ? me.shift.segments : []);
// An end on the next day at 00:00 is shown as 24:00.
const endLabel = (ts) => (ts && ts.slice(0, 10) > day ? '24:00' : hhmm(ts));

function segTags(s) {
  const tags = [];
  if (s.customer) tags.push(`<span class="tag cust">${esc(s.customer)}</span>`);
  if (s.support_site) tags.push(`<span class="tag">${esc(s.support_site)}</span>`);
  if (s.product) tags.push(`<span class="tag prod">${esc(s.product)}</span>`);
  if (s.role === 'fl') tags.push('<span class="tag">🚜 FL driver ขับ FL</span>');
  if (s.batch) tags.push(`<span class="tag">📦 ${esc(s.batch)}</span>`);
  if (jobText(s)) tags.push(`<span class="tag">${esc(jobText(s))}</span>`);
  if (s.tons !== null && s.tons !== undefined) tags.push(`<span class="tag">${fmtN(s.tons * 1000)} kg</span>`);
  if (s.trips !== null && s.trips !== undefined) tags.push(`<span class="tag">${esc(s.trips)} เที่ยว</span>`);
  if (s.qty !== null && s.qty !== undefined) {
    const unit = ACT[s.activity_key] && ACT[s.activity_key].qty ? ACT[s.activity_key].qty.en : 'Qty';
    tags.push(`<span class="tag">${esc(unit)} ${esc(s.qty)}</span>`);
  }
  for (const d of downtimeOf(s)) tags.push(`<span class="tag warn">⏸ ${esc(dtText(d))}</span>`);
  if (s.eorder === 1) tags.push('<span class="tag ok">ใช้ E-order</span>');
  if (s.eorder === 0) tags.push('<span class="tag warn">ไม่ใช้ E-order</span>');
  return tags.join(' ');
}

function resetWizard() {
  Object.assign(wiz, { step: 'type', type: null, key: null, customer: null, site: null, product: null, eorder: null,
    role: null, line: null, batch: null, start: null, end: null, trips: '', tons: '', qty: '', note: '', downtime: [],
    job_type: null, job_no: '', pack_type: null });
}

// ---------------------------------------------------------------- packing plan (van boxes from the Vanbox planning file)
// wiz.batch: null = not chosen yet, '' = not in the plan, otherwise the van box batch.

let plan = { day: null, rows: [] };
async function loadPlan(force) {
  if (!force && plan.day === day) return plan.rows;
  try { plan = { day, rows: (await api(`/api/plan?date=${day}`)).plan }; } catch (e) { plan = { day, rows: [] }; }
  return plan.rows;
}
const planRow = (batch) => plan.rows.find((r) => r.batch === batch);
const tons = (kg) => (+kg || 0) / 1000;
const MIN_KG = 100;  // packing weight is typed in kg; anything smaller was typed in tons
const shortName = (d) => String(d || '').replace(/®/g, '').replace(/\s*VAN BOX\s*/i, ' ').replace(/\s+/g, ' ').trim();

// Van boxes in the order they arrive: ETA, then trip number.
const bySequence = (x, y) => (x.eta || '').localeCompare(y.eta || '') || (x.trip_no || 0) - (y.trip_no || 0) || x.batch.localeCompare(y.batch);
const planLines = (product) => [...new Set(plan.rows.filter((r) => r.product === product).map((r) => r.line))].sort();

function planButtons() {
  const rows = plan.rows.filter((r) => r.product === wiz.product && r.line === wiz.line).sort(bySequence);
  const btn = (r, i) => {
    const left = Math.max(tons(r.weight_kg) - r.packed_t, 0);
    const date = (r.plan_date !== day ? `<span class="tag warn">${esc(r.plan_date.slice(8))}/${esc(r.plan_date.slice(5, 7))}</span> ` : '') +
      (r.released ? '<span class="tag">★ Sup</span> ' : '');
    return `<button type="button" class="plan-btn ${wiz.batch === r.batch ? 'on' : ''} ${left <= 0 ? 'done' : ''}" data-batch="${esc(r.batch)}">
      <span class="plan-top"><span class="plan-seq">${i + 1}</span> ${date}<b>${esc(r.eta ? r.eta.slice(11, 16) : '')}</b>
        <small>trip ${esc(r.trip_no ?? '–')}</small></span>
      <span class="plan-name">${esc(shortName(r.description))}</span>
      <span class="plan-meta">${esc(r.batch)}${r.vanbox ? ' · ' + esc(r.vanbox) : ''}</span>
      <span class="plan-t"><b>${fmtN(tons(r.weight_kg))} t</b>${r.packed_t ? ` <small>packed ${fmtN(r.packed_t)} t</small>` : ''}</span></button>`;
  };
  return `<label>Van box <small>เลือกตู้ (เรียงตามลำดับเข้า)</small></label>
    <div class="plan-list">${rows.map(btn).join('')}
      <button type="button" class="plan-btn none ${wiz.batch === '' ? 'on' : ''}" data-batch="">
        <span class="plan-name">Not in plan <small>ไม่อยู่ในแผน / อื่นๆ</small></span></button></div>`;
}
const fmtN = (v) => (Math.round(v * 100) / 100).toLocaleString('en-US');

function go(step) {
  wiz.step = step;
  renderWizard();
  $('#wizard').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function back() {
  const a = ACT[wiz.key];
  if (wiz.step === 'time') return go(a && needsDetail(a) ? 'detail' : wiz.type === 'support' ? 'type' : 'activity');
  if (wiz.step === 'detail') return go(wiz.type === 'support' ? 'type' : 'activity');
  go('type');
}

function detailComplete(a) {
  // With a plan for the chosen product, a van box (or "Not in plan") must be picked.
  if (a.products && !wiz.role) return false;  // packer or FL driver
  if (a.products && wiz.role === 'pack' && plan.day === day && wiz.product && planLines(wiz.product).length && wiz.batch === null) return false;
  return (a.needs_customer !== true || wiz.customer) && (!a.needs_site || wiz.site) &&
    (!a.products || wiz.product) && (!a.eorder || wiz.eorder !== null);
}

function renderWizard() {
  if (me.shift && me.shift.status === 'approved') {
    $('#wz-steps').innerHTML = '';
    $('#wz-back').classList.add('hidden');
    $('#wz-picked').innerHTML = '';
    $('#wz-title').innerHTML = 'This day is approved <small>วันนี้หัวหน้างานอนุมัติแล้ว</small>';
    $('#wz-body').innerHTML = '<p class="muted">To change it, ask your supervisor. หากต้องการแก้ไข กรุณาแจ้งหัวหน้างาน</p>';
    return;
  }
  const a = ACT[wiz.key];
  const steps = ['type', 'activity', 'detail', 'time'].filter((st) =>
    !(st === 'detail' && a && !needsDetail(a)) && !(st === 'activity' && wiz.type === 'support'));
  const detailName = a && a.needs_site ? 'Site ไซด์' : a && a.products && !a.needs_customer ? 'Product สินค้า' : 'Details รายละเอียด';
  const names = { type: 'Type ประเภท', activity: 'Activity กิจกรรม', detail: detailName, time: 'Time เวลา' };
  const cur = steps.indexOf(wiz.step);
  $('#wz-steps').innerHTML = steps.map((st, i) => `<span class="${i < cur ? 'done' : i === cur ? 'on' : ''}">${i + 1}. ${names[st]}</span>`).join('');
  $('#wz-back').classList.toggle('hidden', wiz.step === 'type');

  const picked = [];
  if (wiz.type) picked.push(`${typeOf(wiz.type).icon} ${esc(typeOf(wiz.type).en)}`);
  if (a && wiz.type !== 'support') picked.push(`<b>${esc(a.en)}</b>`);
  if (wiz.product) picked.push(`<span class="tag prod">${esc(wiz.product)}</span>`);
  if (wiz.role) picked.push(wiz.role === 'fl' ? '<span class="tag">🚜 FL</span>' : '<span class="tag">Packer</span>');
  if (wiz.line) picked.push(`<span class="tag">${esc(wiz.line)}</span>`);
  if (wiz.batch) picked.push(`<span class="tag">📦 ${esc(wiz.batch)}</span>`);
  if (wiz.customer) picked.push(`<span class="tag cust">${esc(wiz.customer)}</span>`);
  if (wiz.site) picked.push(`<span class="tag">${esc(wiz.site)}</span>`);
  if (wiz.eorder !== null) picked.push(wiz.eorder ? '<span class="tag ok">ใช้ E-order</span>' : '<span class="tag warn">ไม่ใช้ E-order</span>');
  $('#wz-picked').innerHTML = wiz.step === 'type' ? '' : picked.join(' › ');

  const body = $('#wz-body');
  if (wiz.step === 'type') {
    $('#wz-title').innerHTML = 'What work did you do? <small>ทำงานอะไร</small>';
    body.innerHTML = `<div class="types">${CFG.work_types.map((t) => `
      <button type="button" class="type-btn ${t.small ? 'small' : ''}" data-type="${esc(t.key)}">
        <span class="type-icon">${t.icon}</span><span><b>${esc(t.en)}</b><small>${esc(t.th)}</small></span></button>`).join('')}</div>`;
    $$('.type-btn', body).forEach((b) => (b.onclick = () => {
      resetWizard();
      wiz.type = b.dataset.type;
      const list = CFG.activities.filter((x) => x.type === wiz.type);
      if (list.length === 1) { wiz.key = list[0].key; go(needsDetail(list[0]) ? 'detail' : 'time'); } else go('activity');
    }));
  } else if (wiz.step === 'activity') {
    $('#wz-title').innerHTML = 'Choose activity <small>เลือกกิจกรรม</small>';
    const list = CFG.activities.filter((x) => x.type === wiz.type);
    const byAct = me.shift ? me.shift.by_activity : {};
    const button = (x) => `<button type="button" class="act ${x.is_break ? 'brk' : ''}" data-key="${esc(x.key)}">
      <span class="act-en">${esc(x.en)}</span><span class="act-th">${esc(x.th)}</span>
      <span class="act-h">${byAct[x.key] ? fmtH(byAct[x.key]) + ' h' : ''}</span></button>`;
    const grouped = (items) => {
      const groups = [];
      for (const x of items) {
        let g = groups.find((y) => y.name === x.group);
        if (!g) groups.push((g = { name: x.group, items: [] }));
        g.items.push(x);
      }
      return groups.map((g) => `<div class="act-group">${esc(g.name || '')}</div><div class="acts-grid">${g.items.map(button).join('')}</div>`).join('');
    };
    const main = list.filter((x) => !x.more), more = list.filter((x) => x.more);
    body.innerHTML = grouped(main) + (more.length ? `<details id="more-acts">
      <summary class="btn small">More activities <small>กิจกรรมอื่นๆ (${more.length})</small></summary>${grouped(more)}</details>` : '');
    $$('.act', body).forEach((b) => (b.onclick = () => {
      wiz.key = b.dataset.key;
      Object.assign(wiz, { customer: null, site: null, product: null, eorder: null, line: null, batch: null });
      go(needsDetail(ACT[wiz.key]) ? 'detail' : 'time');
    }));
  } else if (wiz.step === 'detail') {
    const pills = (label, values, field, cur) => `<label>${label}</label><div class="pills big">${values.map(([v, text]) =>
      `<button type="button" class="pill ${cur !== null && String(v) === String(cur) ? 'on' : ''}" data-f="${field}" data-v="${esc(v)}">${esc(text)}</button>`).join('')}</div>`;
    let html = '';
    // Packing: 1 SAN or ABS → 2 packer or FL driver → (packer) 3 pack line → 4 van box from the day's plan, in arrival sequence.
    if (a.products && plan.day !== day) { loadPlan().then(renderWizard); body.innerHTML = '<p class="muted">Loading plan… กำลังโหลดแผน</p>'; return; }
    const usePlan = !!(a.products && plan.rows.length);
    const packer = !a.products || wiz.role === 'pack';
    const lines = usePlan && wiz.product && packer ? planLines(wiz.product) : [];
    if (lines.length === 1 && !wiz.line) wiz.line = lines[0];
    if (a.products && !plan.rows.length) html += '<p class="muted">No van boxes waiting to be packed. ไม่มีตู้ที่รอแพ็ค</p>';
    if (a.products) html += pills('Pack SAN or ABS <small>แพ็ค SAN หรือ ABS</small>', a.products.map((p) => [p, p]), 'product', wiz.product);
    if (a.products && wiz.product) html += pills('Your job <small>หน้าที่</small>',
      [['pack', '📦 Packer คนแพ็ค'], ['fl', '🚜 FL driver ขับ FL']], 'role', wiz.role);
    if (lines.length) {
      const count = (l) => plan.rows.filter((r) => r.product === wiz.product && r.line === l).length;
      html += pills('Pack line <small>แพ็คไลน์ไหน</small>', lines.map((l) => [l, `${l} · ${count(l)} VB`]), 'line', wiz.line);
      if (lines.includes(wiz.line)) html += planButtons();
    }
    const fromPlan = lines.length > 0 && wiz.batch !== '';  // customer is asked only for packing outside the plan
    if (a.needs_customer && packer && (!a.products || wiz.role) && (!usePlan || (wiz.product && !fromPlan))) html += pills(`Customer <small>ลูกค้า${a.needs_customer === 'optional' ? ' (ไม่บังคับ)' : ''}</small>`,
      CFG.customers.map((c) => [c, c]), 'customer', wiz.customer);
    if (a.needs_site) html += pills('Site <small>ไซด์ที่ไปช่วย</small>', CFG.support_sites.map((c) => [c, c]), 'site', wiz.site);
    if (a.eorder) html += pills('E-order', [[1, 'ใช้ E-order'], [0, 'ไม่ใช้ E-order']], 'eorder', wiz.eorder);
    // With a single choice to make, tapping it moves on; with several, a Next button does.
    const manual = a.products && wiz.role !== 'pack' ? false : usePlan ? !!wiz.product && (!lines.length || wiz.batch === '') : a.needs_customer === 'optional' ||
      [a.products, a.needs_customer, a.needs_site, a.eorder].filter(Boolean).length > 1;
    if (manual) html += '<button id="wz-next" class="btn primary big">Next <small>ถัดไป</small></button>';
    $('#wz-title').innerHTML = a.needs_site ? 'Which site? <small>ไปช่วยไซด์ไหน</small>'
      : usePlan ? 'What did you pack? <small>แพ็คอะไร</small>'
      : a.products && !a.needs_customer ? 'Which product? <small>สินค้าอะไร</small>' : 'Details <small>รายละเอียด</small>';
    body.innerHTML = html;
    $$('.plan-btn', body).forEach((b) => (b.onclick = () => {
      wiz.batch = b.dataset.batch;
      const r = planRow(wiz.batch);
      if (r) {
        wiz.product = a.products.includes(r.product) ? r.product : wiz.product;
        if (a.needs_customer && CFG.customers.includes('STYRENIX')) wiz.customer = 'STYRENIX';
        if (detailComplete(a)) return go('time');
      } else {
        wiz.customer = null;
      }
      renderWizard();
    }));
    $$('.pill[data-f]', body).forEach((b) => (b.onclick = () => {
      wiz[b.dataset.f] = b.dataset.f === 'eorder' ? +b.dataset.v : b.dataset.v;
      if (b.dataset.f === 'product') Object.assign(wiz, { role: null, line: null, batch: null, customer: null });
      if (b.dataset.f === 'line') Object.assign(wiz, { batch: null, customer: null });
      if (b.dataset.f === 'role') {
        Object.assign(wiz, { line: null, batch: null, customer: null });
        if (wiz.role === 'fl') {  // the FL driver only records the time
          if (a.needs_customer && CFG.customers.includes('STYRENIX')) wiz.customer = 'STYRENIX';
          return go('time');
        }
      }
      if (!manual && detailComplete(a)) go('time'); else renderWizard();
    }));
    if ($('#wz-next')) $('#wz-next').onclick = () => (detailComplete(a) ? go('time') : toast('Please choose all items / กรุณาเลือกให้ครบ', true));
  } else {
    renderTime(a);
  }
}

// Times are hours of the day as numbers (18.5 = 18:30), from 00:00 up to midnight (24).
const hm = (h) => `${pad(Math.floor(h))}:${pad(Math.round((h % 1) * 60))}`;
const toHours = (t) => { const [a, b] = t.split(':').map(Number); return a + b / 60; };

// The chosen shift as [start, end] hours of the day (end > 24 when it ends after midnight); null for flexible / OFF.
function shiftSpan() {
  const s = CFG.shifts.find((x) => x.code === currentShift());
  if (!s || !s.start) return null;
  const start = toHours(s.start), end = toHours(s.end);
  return [start, end <= start ? end + 24 : end];
}

// Hours between a and b after the shift ends: these count as OT (time before the shift starts does not).
function otHours(a, b, sh) {
  return sh ? Math.max(0, b - Math.max(a, sh[1])) : 0;
}

// Start / end pickers: hour and minute (10-minute steps) side by side; hours after the shift end say OT.
const snap = (h) => Math.round(h * 60) / 60;
function timeSelects(id, value, sh, isEnd) {
  const H = Math.floor(value + 1e-9), M = Math.round((value - H) * 60);
  const hours = [...Array(isEnd ? 25 : 24).keys()];
  const mins = [...new Set([0, 10, 20, 30, 40, 50, M])].sort((x, y) => x - y);
  return `<div class="hm"><select id="${id}-h">${hours.map((h) =>
    `<option value="${h}" ${h === H ? 'selected' : ''}>${pad(h)}${sh && otHours(h, h + 0.01, sh) > 0 ? ' · OT' : ''}</option>`).join('')}</select>
    <b>:</b><select id="${id}-m" ${H === 24 ? 'disabled' : ''}>${mins.map((m) =>
    `<option value="${m}" ${m === M ? 'selected' : ''}>${pad(m)}</option>`).join('')}</select></div>`;
}
const readTime = (id) => snap(Math.min(+$(`#${id}-h`).value + +$(`#${id}-m`).value / 60, 24));

function defaultStart() {
  const ends = segs().map((s) => s.end_ts).filter(Boolean).sort();
  const sh = shiftSpan();
  if (!ends.length) return sh ? snap(sh[0]) : 8;
  const last = ends[ends.length - 1];
  return last.slice(0, 10) > day ? 23.5 : Math.min(snap(toHours(last.slice(11, 16))), 23.5);
}

function renderTime(a) {
  const fl = !!a.products && wiz.role === 'fl';
  const sh = shiftSpan();
  if (wiz.start === null) wiz.start = defaultStart();
  if (wiz.end === null || wiz.end <= wiz.start) {
    wiz.end = snap(Math.min(wiz.start + 1, 24));
    if (sh && sh[1] > wiz.start && sh[1] < wiz.end) wiz.end = snap(sh[1]);  // stop at the shift end, e.g. 18:30
  }
  const taken = segs().map((s) => `${hhmm(s.start_ts)}–${endLabel(s.end_ts)}`);
  const hours = Math.round((wiz.end - wiz.start) * 100) / 100;
  const ot = Math.round(otHours(wiz.start, wiz.end, sh) * 100) / 100;
  const s = CFG.shifts.find((x) => x.code === currentShift());
  const shiftNote = sh ? `Shift ${esc(s.code)} ${hm(sh[0])}–${hm(sh[1] % 24)} · time after the shift end is OT <small>หลังเลิกกะคิดเป็น OT</small>`
    : s && s.type === 'off' ? 'Day off: all hours are OT <small>วันหยุด: ทุกชั่วโมงเป็น OT</small>' : '';
  $('#wz-title').innerHTML = fl ? 'Start & end time <small>เวลาเริ่ม-จบงาน</small>' : 'Time & amount <small>เวลาและจำนวน</small>';
  $('#wz-body').innerHTML = `
    <div class="time-pick">
      <div><label for="wz-start">Start <small>เริ่ม</small></label>${timeSelects('wz-start', wiz.start, sh, false)}</div>
      <div><label for="wz-end">End <small>ถึง</small></label>${timeSelects('wz-end', wiz.end, sh, true)}</div>
      <div class="f-dur"><small>Hours ชม.</small><b>${hours}</b></div>
    </div>
    ${shiftNote ? `<div class="muted taken">${shiftNote}</div>` : ''}
    ${ot > 0 ? `<div class="plan-hint ot-hint">⏱ ${ot} h of this is OT <small>ในช่วงนี้มี ${ot} ชม. เป็น OT</small></div>` : ''}
    ${taken.length ? `<div class="muted taken">Already recorded บันทึกแล้ว: ${taken.join(', ')}</div>` : ''}
    ${fl ? '' : `${wiz.batch && planRow(wiz.batch) ? `<div class="plan-hint">📦 Van box ${esc(wiz.batch)}: plan <b>${fmtN(tons(planRow(wiz.batch).weight_kg))} t</b>,
      packed so far <b>${fmtN(planRow(wiz.batch).packed_t)} t</b> <small>แผน / แพ็คไปแล้ว</small></div>` : ''}
    ${a.eorder ? jobHtml() : ''}
    <div class="amounts">
      ${a.tons ? `<div><label for="wz-tons">Weight (kg) <small>น้ำหนัก (กก.)${a.tons === 'required' ? ' *' : ''}</small></label>
        <input id="wz-tons" type="number" inputmode="decimal" step="any" min="0" placeholder="28875" class="${a.tons === 'required' ? 'required' : ''}" value="${esc(wiz.tons)}"></div>` : ''}
      ${a.qty ? `<div><label for="wz-qty">${esc(a.qty.en)} <small>${esc(a.qty.th)}${a.qty.required ? ' *' : ''}</small></label>
        <input id="wz-qty" type="number" inputmode="numeric" step="${a.qty.integer ? 1 : 'any'}" min="0" class="${a.qty.required ? 'required' : ''}" value="${esc(wiz.qty)}"></div>` : ''}
      ${a.trips ? `<div><label for="wz-trips">Trips <small>จำนวนเที่ยว</small></label>
        <input id="wz-trips" type="number" inputmode="numeric" step="1" min="0" value="${esc(wiz.trips)}"></div>` : ''}
    </div>
    ${a.products ? downtimeHtml() : ''}
    ${a.tasks ? `<label>Tasks <small>งานที่ทำ (แตะเพื่อเลือก)</small></label><div class="pills">${a.tasks.map((t) =>
      `<button type="button" class="pill ${wiz.note.split(',').map((x) => x.trim()).includes(t) ? 'on' : ''}" data-task="${esc(t)}">${esc(t)}</button>`).join('')}</div>` : ''}
    <label for="wz-note">Remark / problem <small>หมายเหตุ / ปัญหาที่พบ (ไม่บังคับ)</small></label>
    <input id="wz-note" placeholder="Transport no., problem… / เลขรถ, ปัญหาที่เจอ" value="${esc(wiz.note)}">`}
    <button id="wz-save" class="btn go big">✔ Save ${hours} hour${hours === 1 ? '' : 's'} <small>บันทึก ${hours} ชั่วโมง</small></button>`;
  const remember = () => {
    for (const f of ['tons', 'qty', 'trips', 'note', 'job_no']) if ($('#wz-' + f)) wiz[f] = $('#wz-' + f).value;
    wiz.downtime = $$('.dt-row').map((r) => ({ reason: $('.dt-reason', r).value, minutes: $('.dt-min', r).value, note: $('.dt-note', r).value }));
  };
  if ($('#dt-add')) $('#dt-add').onclick = () => { remember(); wiz.downtime.push({ reason: '', minutes: '', note: '' }); renderTime(a); };
  $$('.dt-del').forEach((b) => (b.onclick = () => { remember(); wiz.downtime.splice(+b.closest('.dt-row').dataset.i, 1); renderTime(a); }));
  $$('.dt-reason').forEach((s) => (s.onchange = () => { remember(); renderTime(a); }));
  $$('#wz-start-h, #wz-start-m').forEach((el) => (el.onchange = () => { remember(); wiz.start = Math.min(readTime('wz-start'), 23.5); renderTime(a); }));
  $$('#wz-end-h, #wz-end-m').forEach((el) => (el.onchange = () => {
    remember();
    if (readTime('wz-end') <= wiz.start) toast('End must be after start / เวลาจบต้องหลังเวลาเริ่ม', true);
    else wiz.end = readTime('wz-end');
    renderTime(a);
  }));
  $$('#wz-body [data-job]').forEach((b) => (b.onclick = () => {
    remember();
    wiz[b.dataset.job] = wiz[b.dataset.job] === b.dataset.v ? null : b.dataset.v;
    renderTime(a);
  }));
  $$('#wz-body [data-task]').forEach((b) => (b.onclick = () => {
    remember();
    const list = wiz.note.split(',').map((x) => x.trim()).filter(Boolean);
    wiz.note = (list.includes(b.dataset.task) ? list.filter((x) => x !== b.dataset.task) : [...list, b.dataset.task]).join(', ');
    renderTime(a);
  }));
  $('#wz-save').onclick = () => { remember(); saveEntry(a); };
}

// Loading / unloading / preparation: which job (Export 3, Domestic 9+10) and how it is packed. All optional.
function jobHtml() {
  const pills = (field, list, text) => list.map((x) =>
    `<button type="button" class="pill ${wiz[field] === x.key ? 'on' : ''}" data-job="${field}" data-v="${esc(x.key)}">${text(x)}</button>`).join('');
  return `<label>Job <small>งาน (ไม่บังคับ)</small></label>
    <div class="job-row"><div class="pills">${pills('job_type', CFG.job_types, (x) => `${esc(x.en)} <small>${esc(x.th)}</small>`)}</div>
      <input id="wz-job_no" inputmode="text" placeholder="No. เลขงาน เช่น 3 หรือ 9+10" value="${esc(wiz.job_no)}"></div>
    <div class="pills">${pills('pack_type', CFG.pack_types, (x) => esc(x.en))}</div>`;
}
const jobText = (g) => {
  const t = CFG.job_types.find((x) => x.key === g.job_type), p = CFG.pack_types.find((x) => x.key === g.pack_type);
  return [t || g.job_no ? `${t ? t.short + '.' : '#'}${g.job_no || ''}` : '', p ? p.en : ''].filter(Boolean).join(' ');
};

// Packing stops during this entry: cause + minutes each; "Other" needs a written reason.
function downtimeHtml() {
  const opts = (cur) => `<option value="">— Cause สาเหตุ —</option>` + CFG.downtime_reasons.map((r) =>
    `<option value="${esc(r.key)}" ${r.key === cur ? 'selected' : ''}>${esc(r.en)} · ${esc(r.th)}</option>`).join('');
  const rows = wiz.downtime.map((d, i) => {
    const must = dtReason(d.reason).needs_note;
    return `<div class="dt-row" data-i="${i}">
      <select class="dt-reason">${opts(d.reason)}</select>
      <button type="button" class="dt-del" aria-label="Remove">✕</button>
      <input class="dt-min" type="number" inputmode="numeric" min="1" step="1" placeholder="min นาที" value="${esc(d.minutes)}">
      <input class="dt-note ${must ? 'required' : ''}" placeholder="${must ? 'Reason * เหตุผล' : 'Detail รายละเอียด'}" value="${esc(d.note)}">
    </div>`;
  }).join('');
  const total = wiz.downtime.reduce((t, d) => t + (+d.minutes || 0), 0);
  return `<div class="downtime"><label>Downtime <small>เครื่องหยุด / ต้องรอ (ถ้ามี) ${total ? `· รวม ${total} นาที` : ''}</small></label>
    ${rows}<button type="button" id="dt-add" class="btn small">+ Add downtime <small>เพิ่ม downtime</small></button></div>`;
}

function tsAt(hour) {
  const [y, m, d] = day.split('-').map(Number);
  const t = new Date(y, m - 1, d, 0, Math.round(hour * 60));
  return `${dateStr(t)} ${pad(t.getHours())}:${pad(t.getMinutes())}`;
}

async function saveEntry(a) {
  const fl = !!a.products && wiz.role === 'fl';
  if (fl) Object.assign(wiz, { tons: '', qty: '', trips: '', note: '', downtime: [], batch: '' });
  else if (a.tons === 'required' && !(+wiz.tons > 0)) return toast('Enter the weight in kg / กรอกน้ำหนักเป็นกิโลกรัม', true);
  if (!fl && a.tons && wiz.tons !== '' && +wiz.tons < MIN_KG) return toast('Weight is in kg, e.g. 28875 / กรอกน้ำหนักเป็นกิโลกรัม เช่น 28875', true);
  const box = !fl && wiz.batch ? planRow(wiz.batch) : null;  // the form takes kg; the server keeps tons
  if (box && box.weight_kg && +wiz.tons > 0) {
    const total = box.packed_t * 1000 + +wiz.tons;
    if ((total > box.weight_kg * 1.2 || total < box.weight_kg * 0.5) &&
      !confirm(`Van box plan ${fmtN(box.weight_kg)} kg, packed with this entry ${fmtN(total)} kg.\nแผนตู้ ${fmtN(box.weight_kg)} กก. รวมรายการนี้แพ็คได้ ${fmtN(total)} กก.\n\nSave anyway? บันทึกต่อไหม`)) return;
  }
  if (!fl && a.qty && a.qty.required && !(+wiz.qty > 0)) return toast(`Enter ${a.qty.en} / กรอก${a.qty.th}`, true);
  const hours = Math.round((wiz.end - wiz.start) * 100) / 100;
  for (const d of wiz.downtime) {
    if (!d.reason) return toast('Choose the downtime cause / เลือกสาเหตุ downtime', true);
    if (!(+d.minutes > 0) || +d.minutes !== Math.trunc(+d.minutes)) return toast('Enter downtime minutes / กรอกจำนวนนาที downtime', true);
    if (dtReason(d.reason).needs_note && !d.note.trim()) return toast('Write the downtime reason / เขียนเหตุผลของ downtime', true);
  }
  if (wiz.downtime.reduce((t, d) => t + +d.minutes, 0) > hours * 60) return toast(`Downtime is more than ${hours} h / downtime เกินเวลาที่ทำ`, true);
  try {
    me = await api('/api/entry', {
      date: day, shift_name: currentShift(), activity_key: wiz.key,
      customer: wiz.customer, support_site: wiz.site, product: wiz.product, eorder: wiz.eorder, batch: wiz.batch || '',
      ranges: [[tsAt(wiz.start), tsAt(wiz.end)]], tons: wiz.tons === '' ? '' : +wiz.tons / 1000, qty: wiz.qty, trips: wiz.trips, note: wiz.note,
      downtime: a.products ? wiz.downtime : [], role: a.products ? wiz.role : null,
      job_type: wiz.job_type, job_no: wiz.job_no, pack_type: wiz.pack_type,
    });
    storeShift(currentShift());
    if (wiz.batch) loadPlan(true);  // packed tons changed
    toast(`Saved / บันทึกแล้ว ${hours} h`);
    resetWizard();
    renderWork();
  } catch (e) { toast(e.message, true); }
}

// ---------------------------------------------------------------- day view

function renderWork() {
  const sh = me.shift;
  $('#shift').value = (sh && sh.shift_name) || storedShift() || me.last_shift_name || 'D12';
  const list = segs();
  $('#w-rec').textContent = fmtH(list.reduce((t, s) => t + s.hours, 0));
  $('#w-span').textContent = sh ? `${hhmm(sh.clock_in)}–${endLabel(sh.clock_out)}` : '—';
  $('#w-normal').textContent = sh ? fmtH(sh.normal_hrs) : '—';
  $('#w-ot15').textContent = sh ? fmtH(sh.ot15_hrs) : '—';
  $('#w-ot3').textContent = sh ? fmtH(sh.ot3_hrs) : '—';
  $('#w-approved').classList.toggle('hidden', !(sh && sh.status === 'approved'));
  $('#shift').disabled = !!(sh && sh.status === 'approved');

  $('#timeline').innerHTML = list.length ? list.map((s) => `
    <div class="seg clickable" data-id="${s.id}">
      <div class="seg-time">${hhmm(s.start_ts)}–${endLabel(s.end_ts)}</div>
      <div class="seg-main">${actLabel(s.activity_key)} ${segTags(s)}${s.note ? `<div class="muted">${esc(s.note)}</div>` : ''}</div>
      <div class="seg-h">${fmtH(s.hours)} h</div>
    </div>`).join('') : '<div class="muted">No work recorded for this day. ยังไม่มีงานที่บันทึก</div>';
  $$('#timeline .seg').forEach((el) => (el.onclick = () => deleteEntry(list.find((s) => s.id === +el.dataset.id))));
  renderWizard();
  renderSummary();
}

// ---------------------------------------------------------------- my summary (day / month)

let sumView = 'day';
const n2 = (v, d = 2) => (+v || 0).toLocaleString('en-US', { maximumFractionDigits: d });
const monthLabel = (m) => new Date(m + '-15T12:00').toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });

function fillMonths() {
  const t = serverNow();
  $('#my-month').innerHTML = [0, 1, 2].map((k) => {
    const d = new Date(t.getFullYear(), t.getMonth() - k, 15);
    const m = `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
    return `<option value="${m}">${monthLabel(m)}</option>`;
  }).join('');
}

function sumStats(t, withDays) {
  const tile = (label, v) => `<div><span>${label}</span><b>${v}</b></div>`;
  return `<div class="stats">${[
    withDays ? tile('Days <small>วันทำงาน</small>', t.days.size) : '',
    tile('Hours <small>ชั่วโมงงาน</small>', fmtH(t.hours)),
    tile('Normal <small>ปกติ</small>', fmtH(t.normal)),
    tile('OT 1.5', fmtH(t.ot15)),
    tile('OT 3', fmtH(t.ot3)),
    tile('Trips <small>เที่ยว</small>', n2(t.trips, 0)),
    t.tons ? tile(`Tons <small>ตัน${t.san && t.abs ? '' : t.san ? ' SAN' : t.abs ? ' ABS' : ''}</small>`, n2(t.tons)) : '',
    t.tpt ? tile('Ton / task <small>ตันต่อ task</small>', n2(t.tpt)) : '',
    t.pallets ? tile('Pallets <small>ขึ้น Rack</small>', n2(t.pallets, 0)) : '',
  ].join('')}</div>${t.san && t.abs ? `<div class="muted taken">SAN ${n2(t.san)} t · ABS ${n2(t.abs)} t</div>` : ''}`;
}

function sumActs(t) {
  const rows = CFG.activities.filter((a) => t.acts[a.key]).map((a) => {
    const r = t.acts[a.key];
    const bits = [r.trips ? `${n2(r.trips, 0)} trips` : '', r.tons ? `${n2(r.tons)} t` : '',
      r.qty && a.qty ? `${n2(r.qty)} ${esc(a.qty.en.toLowerCase())}` : ''].filter(Boolean).join(' · ');
    return `<div class="sum-row"><div>${actLabel(a.key)}${bits ? `<div class="muted">${bits}</div>` : ''}</div><b>${fmtH(r.hours)} h</b></div>`;
  }).join('');
  return rows ? `<h3>By activity <small>ตามกิจกรรม</small></h3>${rows}` : '';
}

async function renderSummary() {
  $$('#my-sum [data-view]').forEach((b) => b.classList.toggle('on', b.dataset.view === sumView));
  $('#my-month').classList.toggle('hidden', sumView !== 'month');
  const body = $('#my-body');
  if (sumView === 'day') {
    const t = workTotals(segs(), me.shift ? [me.shift] : []);
    body.innerHTML = segs().length ? sumStats(t, false) + sumActs(t)
      : '<div class="muted" style="margin-top:10px">No work recorded for this day. ยังไม่มีงานที่บันทึก</div>';
    return;
  }
  let d;
  try {
    d = await api(`/api/me/summary?month=${$('#my-month').value}`);
  } catch (e) { body.innerHTML = `<div class="muted">${esc(e.message)}</div>`; return; }
  if (sumView !== 'month') return;
  const t = workTotals(d.segments, d.shifts);
  const days = d.shifts.slice().reverse().map((s) => {
    const dt = workTotals(d.segments.filter((g) => g.work_date === s.work_date), [s]);
    const bits = [dt.trips ? `${n2(dt.trips, 0)} trips` : '', dt.tons ? `${n2(dt.tons)} t` : '',
      dt.pallets ? `${n2(dt.pallets, 0)} pallets` : '', dt.ot15 ? `OT1.5 ${fmtH(dt.ot15)}` : '', dt.ot3 ? `OT3 ${fmtH(dt.ot3)}` : ''].filter(Boolean).join(' · ');
    const label = new Date(s.work_date + 'T12:00').toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short' });
    return `<div class="sum-row"><div><b>${label}</b> <small>${esc(s.shift_name)} ${hhmm(s.clock_in)}–${hhmm(s.clock_out)}</small>
      ${bits ? `<div class="muted">${bits}</div>` : ''}</div><b>${fmtH(dt.hours)} h</b></div>`;
  }).join('');
  body.innerHTML = d.shifts.length ? sumStats(t, true) + sumActs(t) + `<h3>By day <small>รายวัน</small></h3>${days}`
    : '<div class="muted" style="margin-top:10px">No work recorded this month. ยังไม่มีงานในเดือนนี้</div>';
}

async function deleteEntry(seg) {
  if (me.shift && me.shift.status === 'approved') return toast('Approved, ask your supervisor / อนุมัติแล้ว กรุณาแจ้งหัวหน้างาน', true);
  const ok = await choose(`Delete this entry? <small>ลบรายการนี้?</small><br>${hhmm(seg.start_ts)}–${endLabel(seg.end_ts)} ${esc(actName(seg.activity_key))}`,
    [{ value: true, html: 'Delete ลบ', cls: 'danger' }]);
  if (!ok) return;
  try {
    me = await api('/api/entry/delete', { id: seg.id });
    if (seg.batch) plan.day = null;  // reload packed tons next time
    toast('Deleted / ลบแล้ว');
    renderWork();
  } catch (e) { toast(e.message, true); }
}

// ---------------------------------------------------------------- boot

(async function boot() {
  try { await loadConfig(); } catch (e) { toast(e.message, true); return; }
  startClock();
  fillDays();
  resetWizard();
  await initLogin();
  $('#wz-back').onclick = back;
  $('#day').onchange = () => { day = $('#day').value; resetWizard(); refresh(); };
  $('#shift').onchange = changeShift;
  fillMonths();
  $$('#my-sum [data-view]').forEach((b) => (b.onclick = () => { sumView = b.dataset.view; renderSummary(); }));
  $('#my-month').onchange = renderSummary;
  $$('.btn-logout').forEach((b) => (b.onclick = logout));
  $$('.btn-change-pin').forEach((b) => (b.onclick = () => { lastPin = ''; openPinForm(false); }));
  $('#btn-pin-save').onclick = savePin;
  $('#pin-new2').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') savePin(); });
  $('#btn-pin-cancel').onclick = () => show('work');
  try { AUTH_TOKEN = localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { /* private mode */ }
  if (AUTH_TOKEN) await afterSignIn(); else showLogin();
  // Pick up changes made by a supervisor while the page was in the background.
  document.addEventListener('visibilitychange', () => { if (!document.hidden && me) refresh(); });
})();
