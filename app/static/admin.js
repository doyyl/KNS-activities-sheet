// Supervisor screen: live board, day summary with automatic checks, shift report, employees, exports.
const PIN_KEY = 'mdc10.pin';
let PIN = '';
let board = null;
let reviewId = null;
let employees = [];
let refreshTimer = null;

const PLAN_ROWS = [
  ['export_prepare', 'Export', 'Prepare'], ['export_load', 'Export', 'Load'],
  ['domestic_prepare', 'Domestics', 'Prepare'], ['domestic_load', 'Domestics', 'Load'],
  ['transfer_prepare', 'Transfer', 'Prepare'], ['transfer_load', 'Transfer', 'Load'],
  ['inbound_unload', 'Inbound', 'Unload'], ['inbound_import', 'Inbound', 'Import'],
];
const EXTRA_FIELDS = [
  ['not_on_plan', 'Reason not on plan สาเหตุที่ไม่ได้ตามแผน'],
  ['help_needed', 'Help needed สิ่งที่ให้ช่วยแก้ปัญหา'],
  ['rest_count', 'Rest collected จำนวน Rest ที่เก็บ'],
  ['clean_area', 'Cleaning area พื้นที่ทำความสะอาด'],
  ['free_wh5', 'Free space Warehouse 5'], ['free_wh10', 'Free space Warehouse 10'],
  ['free_rack12', 'Free space Rack 1-2'], ['free_rack34', 'Free space Rack 3-4'],
  ['free_rack5', 'Free space Rack 5'], ['free_rest', 'Free space Rest rack'],
];

const admin = (path, body) => api(path, body, { 'X-Admin-Pin': PIN });
const today = () => {
  const d = serverNow();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const toLocalInput = (ts) => (ts ? ts.slice(0, 16).replace(' ', 'T') : '');

// People the app expects an entry from every day (config attendance_departments; empty = everyone active).
const expected = (list) => (CFG.attendance_departments && CFG.attendance_departments.length
  ? list.filter((e) => CFG.attendance_departments.includes(e.department)) : list);

// Automatic checks on one person's day. The supervisor sees these instead of an approval step.
function shiftFlags(s, people, boxes) {
  const out = [];
  const add = (key, en, th) => out.push({ key, en, th });
  const kind = (x) => { const c = CFG.shifts.find((y) => y.code === x.shift_name) || {}; return c.type === 'off' ? 'off' : c.start ? 'fixed' : 'flex'; };
  const hasBreak = s.segments.some((g) => (ACT[g.activity_key] || {}).is_break);
  const span = +s.span_hrs || 0;
  const gap = (+s.unassigned_hrs || 0) - (!hasBreak && span >= 5 ? 1 : 0);  // the unpaid hour counts as the break
  if (!s.segments.length) add('empty', 'No entries', 'ไม่มีงานที่บันทึก');
  else if (gap > 0.5) add('gap', `${fmtH(gap)} h not recorded`, 'มีช่วงเวลาที่ไม่ได้บันทึกงาน');
  if (span > 12 || s.segments.some((g) => (g.end_ts || '').slice(11, 16) === '00:00')) add('long', `${fmtH(span)} h day`, 'ทำงานเกิน 12 ชม. หรือจบเที่ยงคืนพอดี');
  if (s.segments.length && span >= 5 && !hasBreak) add('no_break', 'No break recorded', 'ไม่ได้บันทึกเวลาพัก');
  for (const batch of new Set(s.segments.filter((g) => g.batch && g.tons).map((g) => g.batch))) {
    const box = boxes.find((b) => b.batch === batch);
    const kg = box ? box.packed_t * 1000 : 0;
    if (box && box.weight_kg && (kg > box.weight_kg * 1.2 || kg < box.weight_kg * 0.5)) {
      add('weight', `${batch}: ${Math.round(kg).toLocaleString('en-US')} of ${Math.round(box.weight_kg).toLocaleString('en-US')} kg`, 'น้ำหนักที่แพ็คไม่ตรงแผนตู้');
    }
  }
  const kinds = new Set(people.map(kind));
  if (kind(s) !== 'flex' && kinds.has('off') && kinds.has('fixed')) add('day_type', 'OFF and normal shift on the same day', 'วันเดียวกันมีคนลง OFF และคนลงกะปกติ');
  else if (kind(s) === 'fixed' && new Date(s.work_date + 'T12:00').getDay() === 0) add('day_type', 'Normal shift on a Sunday', 'ลงกะปกติในวันอาทิตย์');
  return out;
}
const flagTags = (flags) => flags.map((f) => `<span class="tag warn" title="${esc(f.th)}">${esc(f.en)}</span>`).join(' ');
let onlyFlagged = false, lastBoard = null;
const shiftOptions = (sel) => CFG.shifts.map((s) =>
  `<option value="${esc(s.code)}" ${s.code === sel ? 'selected' : ''}>${esc(s.label)}</option>`).join('');

// ---------------------------------------------------------------- login & tabs

async function login(pin) {
  await api('/api/admin/login?pin=' + encodeURIComponent(pin));
  PIN = pin;
  try { sessionStorage.setItem(PIN_KEY, pin); } catch (e) { /* ignore */ }
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  openTab('board');
  admin('/api/admin/employees').then((list) => { employees = list; fillEmpCodes(); }).catch(() => {});
}

function openTab(name) {
  $$('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  $$('.tab').forEach((t) => t.classList.toggle('hidden', t.id !== 'tab-' + name));
  clearInterval(refreshTimer);
  if (name === 'board') { loadBoard(); refreshTimer = setInterval(loadBoard, 30000); }
  if (name === 'review') { loadDash(); if (reviewId) openReview(reviewId); }
  if (name === 'report') loadReport();
  if (name === 'dash') loadDashboard();
  if (name === 'employees') loadEmployees();
  if (name === 'export') renderExport();
}

function fail(e) {
  toast(e.message, true);
  if (e.status === 401 && PIN) { try { sessionStorage.removeItem(PIN_KEY); } catch (x) { /* ignore */ } location.reload(); }
}

// ---------------------------------------------------------------- board

function lastEntry(s) {
  const g = s.segments[s.segments.length - 1];
  if (!g) return '<span class="muted">no entries</span>';
  const extra = g.customer || g.support_site;
  return `${actLabel(g.activity_key)}${extra ? ' · ' + esc(extra) : ''} <small>${hhmm(g.start_ts)}–${g.end_ts ? hhmm(g.end_ts) : ''}</small>`;
}

async function loadBoard() {
  try {
    board = await admin('/api/admin/board?date=' + $('#b-date').value);
  } catch (e) { return fail(e); }
  $('#b-updated').textContent = 'Updated ' + serverNow().toLocaleTimeString('en-GB');
  const rowsHtml = board.shifts.map((s) => `
    <tr class="clickable" data-id="${s.id}">
      <td><b>${esc(s.code)}</b></td><td>${esc(empName(s))}</td><td>${esc(s.department)}</td>
      <td>${esc(s.shift_name)}${s.work_date !== board.date ? ` <small>${esc(s.work_date)}</small>` : ''}</td>
      <td>${hhmm(s.clock_in)}</td><td>${s.clock_out ? hhmm(s.clock_out) : '—'}</td>
      <td>${lastEntry(s)}</td>
      <td class="num">${fmtH(s.normal_hrs)}</td><td class="num">${fmtH(s.ot15_hrs)}</td><td class="num">${fmtH(s.ot3_hrs)}</td>
      <td class="num">${s.unassigned_hrs > 0.25 ? `<span style="color:var(--warn)">${fmtH(s.unassigned_hrs)}</span>` : fmtH(s.unassigned_hrs)}</td>
    </tr>`).join('');
  $('#b-table').innerHTML = `<thead><tr><th>Code</th><th>Name</th><th>Dept</th><th>Shift</th><th>Start</th><th>End</th>
    <th>Last entry ล่าสุด</th><th class="num">Normal</th><th class="num">OT1.5</th><th class="num">OT3</th>
    <th class="num">Gaps</th></tr></thead>
    <tbody>${rowsHtml || '<tr><td colspan="11" class="muted">No work recorded yet. ยังไม่มีการบันทึกงาน</td></tr>'}</tbody>`;
  $$('#b-table tr.clickable').forEach((tr) => (tr.onclick = () => { reviewId = +tr.dataset.id; $('#d-date').value = $('#b-date').value; openTab('review'); }));
  $('#b-missing-n').textContent = `(${expected(board.missing).length})`;
  $('#b-missing').innerHTML = expected(board.missing).map((e) =>
    `<span class="chip" title="${esc(e.department)}">${esc(e.code)} ${esc(empName(e))}</span>`).join('');
}

// ---------------------------------------------------------------- day summary

const num = (v) => +v || 0;
const fmtN = (v, d = 0) => (v ? (+v).toLocaleString('en-US', { maximumFractionDigits: d }) : '—');
const kpi = (label, value, sub = '', cls = '') =>
  `<div class="kpi ${cls}"><span>${label}</span><b>${value}</b>${sub ? `<small>${sub}</small>` : ''}</div>`;

function shiftDays(delta) {
  const d = new Date($('#d-date').value + 'T12:00');
  d.setDate(d.getDate() + delta);
  $('#d-date').value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  closeReview();
  loadDash();
}

async function loadDash() {
  let b;
  try { b = await admin('/api/admin/board?date=' + $('#d-date').value); } catch (e) { return fail(e); }
  $('#d-updated').textContent = 'Updated ' + serverNow().toLocaleTimeString('en-GB');
  renderDash(b);
}

function renderDash(b) {
  lastBoard = b;
  const people = b.shifts.filter((s) => s.work_date === b.date);
  const missing = expected(b.missing);
  for (const s of people) s.flags = shiftFlags(s, people, b.packed || []);
  const flagged = people.filter((s) => s.flags.length);
  const segs = people.flatMap((s) => s.segments.map((g) => ({ ...g, who: s })));
  const work = segs.filter((g) => !(ACT[g.activity_key] || {}).is_break);
  const sum = (list, f) => list.reduce((t, x) => t + num(f(x)), 0);
  const tons = (p) => sum(work.filter((g) => !p || g.product === p), (g) => g.tons);
  const pallets = sum(work.filter((g) => ACT[g.activity_key] && ACT[g.activity_key].qty &&
    ACT[g.activity_key].qty.en === 'Pallets'), (g) => g.qty);
  const starts = people.map((s) => s.clock_in).filter(Boolean).sort();
  const ends = people.map((s) => s.clock_out).filter(Boolean).sort();
  const notes = segs.filter((g) => (g.note || '').trim());
  const remarks = people.filter((s) => (s.remark || '').trim());
  const ot = sum(people, (s) => num(s.ot15_hrs) + num(s.ot3_hrs));

  $('#d-kpis').innerHTML = [
    kpi('People worked <small>คนมาทำงาน</small>', `${people.length}<small> / ${people.length + missing.length}</small>`,
      `${missing.length} no entries ยังไม่บันทึก`),
    kpi('Start – End <small>เริ่ม – จบ</small>', starts.length ? `${hhmm(starts[0])}–${hhmm(ends[ends.length - 1])}` : '—',
      'earliest start · latest end', 'time'),
    kpi('Hours <small>ชั่วโมงรวม</small>', fmtH(sum(work, (g) => g.hours)),
      `Normal ${fmtH(sum(people, (s) => s.normal_hrs))} · OT ${fmtH(ot)}`),
    kpi('Tons <small>ตัน</small>', fmtN(tons(), 2), `SAN ${fmtN(tons('SAN'), 2)} · ABS ${fmtN(tons('ABS'), 2)}`),
    kpi('Trips <small>เที่ยว</small>', fmtN(sum(work, (g) => g.trips))),
    kpi('Pallets to rack <small>ขึ้น Rack</small>', fmtN(pallets)),
    kpi('Problems <small>ปัญหาที่แจ้ง</small>', notes.length + remarks.length, '', notes.length + remarks.length ? 'warn' : ''),
    kpi('To check <small>ต้องตรวจ</small>', flagged.length, `${people.length - flagged.length} with no warnings`,
      flagged.length ? 'warn' : 'ok'),
  ].join('');

  // Work done: one row per activity, grouped by work type.
  const byAct = {};
  for (const g of segs) {
    const r = byAct[g.activity_key] || (byAct[g.activity_key] = { who: new Set(), cust: new Set(), hours: 0, fl: 0, trips: 0, tons: 0, san: 0, abs: 0, qty: 0 });
    r.who.add(g.who.code);
    const c = g.customer || g.support_site;
    if (c) r.cust.add(c);
    if (g.role === 'fl') r.fl += num(g.hours);
    r.hours += num(g.hours); r.trips += num(g.trips); r.tons += num(g.tons); r.qty += num(g.qty);
    if (g.product === 'SAN') r.san += num(g.tons);
    if (g.product === 'ABS') r.abs += num(g.tons);
  }
  const workRows = CFG.work_types.map((t) => {
    const acts = CFG.activities.filter((a) => a.type === t.key && byAct[a.key]);
    if (!acts.length) return '';
    return `<tr class="grp"><td colspan="7">${esc(t.icon || '')} ${esc(t.en)} <small>${esc(t.th)}</small></td></tr>` +
      acts.map((a) => {
        const r = byAct[a.key];
        const tonTxt = r.tons ? `${fmtN(r.tons, 2)}${r.san && r.abs ? `<br><small>SAN ${fmtN(r.san, 2)} · ABS ${fmtN(r.abs, 2)}</small>`
          : r.san ? ' <small>SAN</small>' : r.abs ? ' <small>ABS</small>' : ''}` : '—';
        return `<tr><td>${actLabel(a.key)}${r.cust.size ? `<br><small>${[...r.cust].map(esc).join(', ')}</small>` : ''}</td>
          <td class="num">${r.who.size}</td><td class="num">${fmtH(r.hours)}${r.fl ? `<br><small>FL ${fmtH(r.fl)}</small>` : ''}</td><td class="num">${fmtN(r.trips)}</td>
          <td class="num">${tonTxt}</td><td class="num">${r.qty ? fmtN(r.qty, 2) + (a.qty ? ` <small>${esc(a.qty.en)}</small>` : '') : '—'}</td></tr>`;
      }).join('');
  }).join('');
  $('#d-work').innerHTML = `<thead><tr><th>Activity กิจกรรม</th><th class="num">People</th><th class="num">Hours</th>
    <th class="num">Trips</th><th class="num">Tons</th><th class="num">Qty</th></tr></thead>
    <tbody>${workRows || '<tr><td colspan="6" class="muted">No work recorded. ยังไม่มีการบันทึกงาน</td></tr>'}</tbody>`;

  // Problems: what employees typed, then automatic checks.
  const probItem = (s, when, what, text, cls = '') => `<div class="prob ${cls}" data-id="${s.id}">
    <div class="prob-head"><b>${esc(s.code)} ${esc(empName(s))}</b> <small>${when}</small></div>
    <div class="prob-what">${what}</div>${text ? `<div class="prob-text">${esc(text)}</div>` : ''}</div>`;
  const problems = [
    ...notes.sort((x, y) => x.start_ts.localeCompare(y.start_ts)).map((g) =>
      probItem(g.who, `${hhmm(g.start_ts)}–${g.end_ts ? hhmm(g.end_ts) : ''}`, actLabel(g.activity_key) +
        (g.customer ? ` · ${esc(g.customer)}` : ''), g.note)),
    ...remarks.map((s) => probItem(s, 'day remark', 'Remark หมายเหตุ', s.remark)),
    ...flagged.map((s) => probItem(s, '', s.flags.map((f) => `⚠ ${esc(f.en)} <small>${esc(f.th)}</small>`).join('<br>'), '', 'auto')),
  ];
  $('#d-prob-n').textContent = `(${notes.length + remarks.length})`;
  $('#d-problems').innerHTML = problems.join('') || '<div class="muted" style="margin-top:8px">No problems reported ✔ ไม่มีปัญหาที่แจ้ง</div>';

  // Who worked
  const peopleRows = people.filter((s) => !onlyFlagged || s.flags.length).sort((x, y) => (x.clock_in || '').localeCompare(y.clock_in || '')).map((s) => {
    const acts = Object.entries(s.by_activity).sort((x, y) => y[1] - x[1]).map(([k, h]) =>
      `<span class="chip">${esc(actName(k))} <b>${fmtH(h)}</b></span>`).join('');
    const n = s.segments.filter((g) => (g.note || '').trim()).length + ((s.remark || '').trim() ? 1 : 0);
    const t = workTotals(s.segments);
    return `<tr class="clickable" data-id="${s.id}">
      <td><b>${esc(s.code)}</b><br><small>${esc(s.department)}</small></td><td>${esc(empName(s))}</td><td>${esc(s.shift_name)}</td>
      <td>${hhmm(s.clock_in)}</td><td>${s.clock_out ? hhmm(s.clock_out) : '—'}</td>
      <td class="num">${fmtH(s.normal_hrs)}</td><td class="num">${fmtH(num(s.ot15_hrs) + num(s.ot3_hrs))}</td>
      <td><div class="chips">${acts || '<span class="muted">—</span>'}</div></td>
      <td class="num">${fmtN(t.trips)}</td>
      <td class="num">${fmtN(t.tons, 2)}${t.san && t.abs ? `<br><small>SAN ${fmtN(t.san, 2)} · ABS ${fmtN(t.abs, 2)}</small>` : ''}</td>
      <td class="num">${fmtN(t.pallets)}</td>
      <td class="num">${s.unassigned_hrs > 0.25 ? `<span class="warn-txt">${fmtH(s.unassigned_hrs)}</span>` : '—'}</td>
      <td>${n ? `<span class="tag warn">${n} ⚠</span>` : ''}</td><td>${flagTags(s.flags) || '<span class="tag ok">✔</span>'}</td></tr>`;
  }).join('');
  $('#d-people').innerHTML = `<thead><tr><th>Code</th><th>Name ชื่อ</th><th>Shift</th><th>Start</th><th>End</th>
    <th class="num">Normal</th><th class="num">OT</th><th>Work งานที่ทำ (hours)</th><th class="num">Trips</th><th class="num">Tons</th><th class="num">Pallets</th><th class="num">Gaps</th>
    <th>Problems</th><th>Check ตรวจ</th></tr></thead>
    <tbody>${peopleRows || '<tr><td colspan="14" class="muted">No one recorded work on this day.</td></tr>'}</tbody>`;
  $$('#d-people tr.clickable, #d-problems .prob').forEach((el) => (el.onclick = () => openReview(+el.dataset.id)));

  renderDayPlan(b.plan || []);
  renderDowntime(segs);

  $('#d-missing-n').textContent = `(${missing.length})`;
  $('#d-missing').innerHTML = missing.map((e) =>
    `<span class="chip" title="${esc(e.department)}">${esc(e.code)} ${esc(empName(e))}</span>`).join('');
}

const progress = (done, total) => {
  const pct = total > 0 ? Math.min(done / total, 1) : 0;
  return `<div class="progress ${pct >= 1 ? 'full' : ''}"><i style="width:${(pct * 100).toFixed(1)}%"></i></div>`;
};

function renderDayPlan(rows) {
  const planT = rows.reduce((t, r) => t + (r.weight_kg || 0) / 1000, 0);
  const packedT = rows.reduce((t, r) => t + Math.min(r.packed_t, (r.weight_kg || 0) / 1000), 0);
  $('#d-plan-sum').textContent = rows.length
    ? `(${rows.length} van boxes · plan ${fmtN(planT, 1)} t · packed ${fmtN(packedT, 1)} t · ${planT ? Math.round(packedT / planT * 100) : 0}%)` : '';
  $('#d-plan').innerHTML = `<thead><tr><th title="Mark ★ for packers (all unpacked boxes show anyway)">★<br><input type="checkbox" class="plan-rel" id="plan-rel-all"
    ${rows.length && rows.every((r) => r.released) ? 'checked' : ''}></th><th>ETA</th><th>Line</th><th>Product</th><th>Material</th><th>Batch</th><th>Van box</th>
    <th>VB</th><th class="num">Plan t</th><th class="num">Packed t</th><th>Progress</th>
    <th title="Close a van box that will not be packed: it leaves the packers' list">Done<br><small>ปิดตู้</small></th></tr></thead><tbody>${rows.map((r) => {
    const t = (r.weight_kg || 0) / 1000;
    return `<tr ${r.closed ? 'class="muted"' : ''}><td><input type="checkbox" class="plan-rel" data-batch="${esc(r.batch)}" ${r.released ? 'checked' : ''}></td>
      <td>${esc((r.eta || '').slice(5, 16))}</td><td>${esc(r.line)}</td><td><span class="tag prod">${esc(r.product)}</span></td>
      <td>${esc(r.description)}<br><small>Order ${esc(r.order_no)} · ${esc(r.material)}</small></td><td>${esc(r.batch)}</td>
      <td>${esc(r.vanbox) || '—'}</td><td>${esc(r.cleaning) || '—'}</td><td class="num">${fmtN(t, 2)}</td>
      <td class="num">${fmtN(r.packed_t, 2)}</td><td>${progress(r.packed_t, t)}</td>
      <td><input type="checkbox" class="plan-close" data-batch="${esc(r.batch)}" ${r.closed ? 'checked' : ''}></td></tr>`;
  }).join('') || '<tr><td colspan="12" class="muted">No van boxes planned for this day. ไม่มีแผนตู้วันนี้</td></tr>'}</tbody>`;
  $$('#d-plan .plan-rel[data-batch]').forEach((c) => (c.onchange = () => releasePlan([c.dataset.batch], c.checked)));
  $$('#d-plan .plan-close').forEach((c) => (c.onchange = async () => {
    try {
      await admin('/api/admin/plan/release', { batches: [c.dataset.batch], closed: c.checked });
      toast(c.checked ? 'Van box closed / ปิดตู้แล้ว' : 'Van box reopened / เปิดตู้อีกครั้ง');
    } catch (e) { fail(e); }
    loadDash();
  }));
  if ($('#plan-rel-all')) $('#plan-rel-all').onchange = (ev) =>
    releasePlan($$('#d-plan .plan-rel[data-batch]').map((c) => c.dataset.batch), ev.target.checked);
}

// Ticking a van box releases it to the packers' phones.
async function releasePlan(batches, released) {
  try {
    await admin('/api/admin/plan/release', { batches, released });
    toast(released ? 'Marked ★ for packers / ติดดาวให้พนักงานแล้ว' : 'Star removed / เอาดาวออกแล้ว');
  } catch (e) { fail(e); }
  loadDash();
}

function renderDowntime(segs) {
  const list = segs.flatMap((g) => downtimeOf(g).map((d) => ({ ...d, g })));
  const total = list.reduce((t, d) => t + d.minutes, 0);
  const by = {};
  for (const d of list) by[d.reason] = (by[d.reason] || 0) + d.minutes;
  $('#d-dt-sum').textContent = list.length ? `(${list.length} stops · ${total} min = ${fmtH(total / 60)} h)` : '';
  $('#d-dt-chips').innerHTML = Object.entries(by).sort((x, y) => y[1] - x[1]).map(([k, m]) =>
    `<span class="chip">${esc(dtReason(k).en)} <small>${esc(dtReason(k).th)}</small> <b>${m} min</b></span>`).join('');
  $('#d-dt').innerHTML = list.length ? `<thead><tr><th>Time</th><th>Who</th><th>Activity / van box</th><th>Cause สาเหตุ</th>
    <th class="num">Min</th><th>Reason / detail เหตุผล</th></tr></thead><tbody>${list.sort((x, y) => x.g.start_ts.localeCompare(y.g.start_ts)).map((d) =>
    `<tr class="clickable" data-id="${d.g.who.id}"><td>${hhmm(d.g.start_ts)}–${hhmm(d.g.end_ts)}</td><td>${esc(d.g.who.code)} ${esc(empName(d.g.who))}</td>
      <td>${actLabel(d.g.activity_key)}${d.g.product ? ` <span class="tag prod">${esc(d.g.product)}</span>` : ''}${d.g.batch ? `<br><small>📦 ${esc(d.g.batch)}</small>` : ''}</td>
      <td>${esc(dtReason(d.reason).en)}<br><small>${esc(dtReason(d.reason).th)}</small></td><td class="num">${d.minutes}</td>
      <td>${esc(d.note) || '—'}</td></tr>`).join('')}</tbody>`
    : '<tbody><tr><td class="muted">No downtime reported ✔ ไม่มี downtime</td></tr></tbody>';
  $$('#d-dt tr.clickable').forEach((el) => (el.onclick = () => openReview(+el.dataset.id)));
}

function openReview(id) {
  reviewId = id;
  loadReview(id).then(() => $('#r-panel').scrollIntoView({ behavior: 'smooth', block: 'start' }));
}

function closeReview() {
  reviewId = null;
  $('#r-panel').classList.add('hidden');
}

// ---------------------------------------------------------------- review one person

async function loadReview(id) {
  try { renderReview(await admin('/api/admin/shift?id=' + id)); } catch (e) { fail(e); }
}

function segRow(seg, shiftId) {
  const s = seg || { activity_key: CFG.activities[0].key, start_ts: '', end_ts: '', note: '', qty: null, eorder: null };
  const groups = [...new Set(CFG.activities.map((a) => a.group || ''))];
  const acts = groups.map((g) => `<optgroup label="${esc(g)}">${CFG.activities.filter((a) => (a.group || '') === g).map((a) =>
    `<option value="${esc(a.key)}" ${a.key === s.activity_key ? 'selected' : ''}>${esc(a.en)}</option>`).join('')}</optgroup>`).join('');
  const sites = ['<option value=""></option>'].concat(CFG.support_sites.map((x) =>
    `<option ${x === s.support_site ? 'selected' : ''}>${esc(x)}</option>`)).join('');
  const custs = ['<option value=""></option>'].concat(CFG.customers.map((x) =>
    `<option ${x === s.customer ? 'selected' : ''}>${esc(x)}</option>`)).join('');
  const prods = ['<option value=""></option>'].concat(['SAN', 'ABS'].map((x) =>
    `<option ${x === s.product ? 'selected' : ''}>${x}</option>`)).join('');
  const jobs = '<option value=""></option>' + CFG.job_types.map((x) =>
    `<option value="${esc(x.key)}" ${x.key === s.job_type ? 'selected' : ''}>${esc(x.short)}</option>`).join('');
  const packs = '<option value=""></option>' + CFG.pack_types.map((x) =>
    `<option value="${esc(x.key)}" ${x.key === s.pack_type ? 'selected' : ''}>${esc(x.en)}</option>`).join('');
  const eo = [['', '—'], ['1', 'Use'], ['0', 'No']].map(([v, l]) =>
    `<option value="${v}" ${String(s.eorder ?? '') === v ? 'selected' : ''}>${l}</option>`).join('');
  return `<tr data-id="${seg ? seg.id : ''}" data-shift="${shiftId}" data-downtime="${esc(s.downtime || '')}">
    <td><select name="activity_key">${acts}</select></td>
    <td><select name="customer">${custs}</select></td>
    <td><select name="support_site">${sites}</select></td>
    <td><select name="eorder">${eo}</select></td>
    <td style="white-space:nowrap"><select name="job_type">${jobs}</select><input name="job_no" value="${esc(s.job_no)}" style="width:60px" placeholder="No."><select name="pack_type">${packs}</select></td>
    <td><input name="start_ts" type="datetime-local" value="${toLocalInput(s.start_ts)}"></td>
    <td><input name="end_ts" type="datetime-local" value="${toLocalInput(s.end_ts)}"></td>
    <td><select name="product">${prods}</select></td>
    <td><select name="role"><option value="pack">Packer</option><option value="fl" ${s.role === 'fl' ? 'selected' : ''}>FL driver</option></select></td>
    <td><input name="batch" value="${esc(s.batch)}" style="width:130px" placeholder="—"></td>
    <td><input name="kg" type="number" step="any" value="${s.tons == null ? '' : Math.round(s.tons * 1e6) / 1000}" style="width:80px"></td>
    <td><input name="trips" type="number" step="1" value="${s.trips ?? ''}" style="width:60px"></td>
    <td><input name="qty" type="number" step="any" value="${s.qty ?? ''}" style="width:70px"></td>
    <td><input name="note" value="${esc(s.note)}">${downtimeOf(s).map((d) => `<div class="muted" style="font-size:.85rem">⏸ ${esc(dtText(d))}</div>`).join('')}</td>
    <td class="num">${seg ? fmtH(seg.hours) : ''}</td>
    <td style="white-space:nowrap"><button class="btn small seg-save">${seg ? 'Save' : '+ Add'}</button>
      ${seg ? '<button class="btn small seg-del">✕</button>' : ''}</td></tr>`;
}

function renderReview(s) {
  reviewId = s.id;
  if ($('#tab-review').classList.contains('hidden') === false) loadDash();
  const p = $('#r-panel');
  p.classList.remove('hidden');
  const actRows = CFG.activities.filter((a) => s.by_activity[a.key]).map((a) =>
    `<span class="chip">${esc(a.en)}: <b>${fmtH(s.by_activity[a.key])}</b></span>`).join('');
  p.innerHTML = `
    <div class="card">
      <div class="person"><div><h1 style="margin:0">${esc(s.code)} ${esc(empName(s))}</h1>
        <div class="muted">${esc(s.name_en ? s.name_th : '')} · ${esc(s.department)} · ${esc(s.work_date)}</div></div>
        <div><button id="r-close" class="btn small">✕ Close</button></div></div>
      <div class="grid2">
        <div><label>Shift กะ</label><select id="r-shift">${shiftOptions(s.shift_name)}</select></div>
        <div><label>Start เริ่ม</label><input id="r-in" type="datetime-local" value="${toLocalInput(s.clock_in)}"></div>
        <div><label>End สิ้นสุด</label><input id="r-out" type="datetime-local" value="${toLocalInput(s.clock_out)}"></div>
        <div><label>Remark หมายเหตุ</label><input id="r-remark" value="${esc(s.remark)}"></div>
      </div>
      <div class="grid2">
        <div><label>Normal hours ปกติ</label><input id="r-normal" type="number" step="0.05" value="${s.normal_hrs}"></div>
        <div><label>OT 1.5</label><input id="r-ot15" type="number" step="0.5" value="${s.ot15_hrs}"></div>
        <div><label>OT 3</label><input id="r-ot3" type="number" step="0.5" value="${s.ot3_hrs}"></div>
        <div><label><input id="r-lock" type="checkbox" style="width:auto" ${s.hours_locked ? 'checked' : ''}>
          Set hours manually <small>แก้ชั่วโมงเอง</small></label>
          <div class="muted" style="font-size:.85rem">Unticked = calculated from clock times and shift rules.</div></div>
      </div>
      <div class="chips" style="margin-top:12px">${actRows}
        <span class="chip">Not recorded: <b>${fmtH(s.unassigned_hrs)}</b></span></div>
      <div class="toolbar" style="margin-top:14px">
        <button id="r-save" class="btn primary">Save <small>บันทึก</small></button>
        <button id="r-delete" class="btn danger">Delete shift</button>
      </div>
    </div>
    <div class="card scroll-x"><b>Activities กิจกรรม</b>
      <table class="tbl"><thead><tr><th>Activity</th><th>Customer</th><th>Site</th><th>E-order</th><th>Job ref</th><th>Start</th><th>End</th><th>SAN/ABS</th><th>Role</th><th>Batch</th><th>kg</th><th>Trips</th><th>Pallets/Qty</th>
        <th>Note</th><th class="num">Hours</th><th></th></tr></thead>
        <tbody>${s.segments.map((g) => segRow(g, s.id)).join('')}${segRow(null, s.id)}</tbody></table></div>`;

  const lockSync = () => ['#r-normal', '#r-ot15', '#r-ot3'].forEach((id) => ($(id).disabled = !$('#r-lock').checked));
  $('#r-lock').onchange = lockSync;
  lockSync();
  const collect = (extra = {}) => ({
    id: s.id, shift_name: $('#r-shift').value, clock_in: $('#r-in').value, clock_out: $('#r-out').value,
    remark: $('#r-remark').value,
    hours_locked: $('#r-lock').checked, normal_hrs: $('#r-normal').value, ot15_hrs: $('#r-ot15').value,
    ot3_hrs: $('#r-ot3').value, status: s.status === 'approved' ? 'closed' : s.status, ...extra,
  });
  $('#r-save').onclick = async () => {
    try { renderReview(await admin('/api/admin/shift', collect())); toast('Saved / บันทึกแล้ว'); } catch (e) { fail(e); }
  };
  $('#r-delete').onclick = async () => {
    const ok = await choose(`Delete this shift and all its activities?<br><small>${esc(s.code)} ${esc(s.work_date)}</small>`,
      [{ value: true, html: 'Delete ลบ', cls: 'danger' }]);
    if (!ok) return;
    try { await admin('/api/admin/shift/delete', { id: s.id }); closeReview(); loadDash(); toast('Deleted'); } catch (e) { fail(e); }
  };
  $('#r-close').onclick = () => { closeReview(); window.scrollTo({ top: 0, behavior: 'smooth' }); };
  $$('#r-panel tbody tr').forEach((tr) => {
    const val = (n) => $(`[name="${n}"]`, tr).value;
    $('.seg-save', tr).onclick = async () => {
      try {
        renderReview(await admin('/api/admin/segment', {
          id: tr.dataset.id || null, shift_id: +tr.dataset.shift, activity_key: val('activity_key'),
          customer: val('customer'), support_site: val('support_site'), eorder: val('eorder'), start_ts: val('start_ts'), end_ts: val('end_ts'),
          qty: val('qty'), tons: val('kg') === '' ? '' : +val('kg') / 1000, trips: val('trips'), product: val('product'), role: val('role'), batch: val('batch'), note: val('note'),
          job_type: val('job_type'), job_no: val('job_no'), pack_type: val('pack_type'),
          downtime: tr.dataset.downtime || null,
        }));
        toast('Saved / บันทึกแล้ว');
      } catch (e) { fail(e); }
    };
    const del = $('.seg-del', tr);
    if (del) del.onclick = async () => {
      try { renderReview(await admin('/api/admin/segment/delete', { id: +tr.dataset.id })); } catch (e) { fail(e); }
    };
  });
}

async function addShift() {
  try {
    const s = await admin('/api/admin/shift/new', {
      code: $('#n-code').value.trim().toUpperCase(), shift_name: $('#n-shift').value,
      clock_in: $('#n-in').value, clock_out: $('#n-out').value,
    });
    toast('Shift added');
    $('#d-date').value = s.work_date;
    renderReview(s);
  } catch (e) { fail(e); }
}

// ---------------------------------------------------------------- shift report

async function loadReport() {
  const date = $('#s-date').value, shift = $('#s-shift').value;
  let rep, b;
  try {
    [rep, b] = await Promise.all([
      admin(`/api/admin/report?date=${date}&shift=${encodeURIComponent(shift)}`),
      admin('/api/admin/board?date=' + date),
    ]);
  } catch (e) { return fail(e); }
  const d = rep.data || {};
  const eq = d.equipment || {};
  $('#s-updated').textContent = rep.updated ? 'Saved ' + rep.updated : 'Not saved yet';
  const isNight = (s) => s.shift_name === 'NIGHT';
  const people = b.shifts.filter((s) => s.work_date === date && (shift === 'Night') === isNight(s));
  $('#s-manpower').innerHTML = `<thead><tr><th>รหัส</th><th>ชื่อ-สกุล</th><th>หน้าที่</th><th>เวลาทำงาน</th>
    <th class="num">ปกติ</th><th class="num">OT1.5</th><th class="num">OT3</th><th>FL No.</th><th>Tablet No.</th><th>Phone No.</th></tr></thead>
    <tbody>${people.map((s) => {
      const q = eq[s.code] || {};
      return `<tr data-code="${esc(s.code)}"><td>${esc(s.code)}</td><td>${esc(empName(s))}</td><td>${esc(s.department)}</td>
      <td>${hhmm(s.clock_in)}–${s.clock_out ? hhmm(s.clock_out) : ''}</td><td class="num">${fmtH(s.normal_hrs)}</td>
      <td class="num">${fmtH(s.ot15_hrs)}</td><td class="num">${fmtH(s.ot3_hrs)}</td>
      <td><input name="fl" value="${esc(q.fl)}"></td><td><input name="tablet" value="${esc(q.tablet)}"></td>
      <td><input name="phone" value="${esc(q.phone)}"></td></tr>`;
    }).join('') || '<tr><td colspan="10" class="muted">No one on this shift.</td></tr>'}</tbody>`;
  const plan = d.plan || {};
  $('#s-plan').innerHTML = `<thead><tr><th></th><th>Activity กิจกรรม</th><th>Plan แพลน</th><th>Actual จำนวนที่ได้</th><th>Remark หมายเหตุ</th></tr></thead>
    <tbody>${PLAN_ROWS.map(([k, grp, act]) => {
      const r = plan[k] || {};
      return `<tr data-k="${k}"><td><b>${grp}</b></td><td>${act}</td><td><input name="plan" value="${esc(r.plan)}"></td>
        <td><input name="actual" value="${esc(r.actual)}"></td><td><input name="remark" value="${esc(r.remark)}"></td></tr>`;
    }).join('')}</tbody>`;
  const support = [];
  for (const s of people) {
    for (const g of s.segments) if (g.activity_key === 'support') support.push([s, g]);
  }
  $('#s-support').innerHTML = `<thead><tr><th>OP</th><th>Name</th><th>Site</th><th>Time</th><th class="num">Hours</th></tr></thead>
    <tbody>${support.map(([s, g]) => `<tr><td>${esc(s.code)}</td><td>${esc(empName(s))}</td><td>${esc(g.support_site)}</td>
      <td>${hhmm(g.start_ts)}–${g.end_ts ? hhmm(g.end_ts) : 'now'}</td><td class="num">${fmtH(g.hours)}</td></tr>`).join('') ||
      '<tr><td colspan="5" class="muted">None</td></tr>'}</tbody>`;
  $('#s-extra').innerHTML = EXTRA_FIELDS.map(([k, label]) =>
    `<div><label>${label}</label><input data-extra="${k}" value="${esc((d.extra || {})[k])}"></div>`).join('');
  $('#s-handover').value = d.handover || '';
}

async function saveReport() {
  const data = { plan: {}, equipment: {}, extra: {}, handover: $('#s-handover').value };
  $$('#s-plan tbody tr').forEach((tr) => {
    data.plan[tr.dataset.k] = Object.fromEntries($$('input', tr).map((i) => [i.name, i.value]));
  });
  $$('#s-manpower tbody tr[data-code]').forEach((tr) => {
    data.equipment[tr.dataset.code] = Object.fromEntries($$('input', tr).map((i) => [i.name, i.value]));
  });
  $$('[data-extra]').forEach((i) => (data.extra[i.dataset.extra] = i.value));
  try {
    const r = await admin('/api/admin/report', { date: $('#s-date').value, shift: $('#s-shift').value, data });
    $('#s-updated').textContent = 'Saved ' + r.updated;
    toast('Report saved / บันทึกแล้ว');
  } catch (e) { fail(e); }
}

// ---------------------------------------------------------------- employees

function empRow(e, isNew) {
  return `<tr data-code="${esc(e.code)}">
    <td>${isNew ? '<input name="code" placeholder="OP1234" style="width:100px">' : `<b>${esc(e.code)}</b>`}</td>
    <td><input name="prefix" value="${esc(e.prefix)}" style="width:70px"></td>
    <td><input name="name_th" value="${esc(e.name_th)}"></td>
    <td><input name="name_en" value="${esc(e.name_en)}"></td>
    <td><input name="department" value="${esc(e.department)}" list="dept-list" style="width:130px"></td>
    <td><input name="active" type="checkbox" style="width:auto" ${e.active ? 'checked' : ''}></td>
    <td>${isNew ? '' : e.pin_changed ? '<span class="status approved">Own PIN</span>' : '<span class="status closed">1234</span>'}</td>
    <td style="white-space:nowrap"><button class="btn small e-save">Save</button>
      ${isNew ? '' : '<button class="btn small e-reset">Reset PIN</button>'}</td></tr>`;
}

function renderEmployees(newRow) {
  const f = $('#e-filter').value.trim().toLowerCase();
  const list = employees.filter((e) => !f || [e.code, e.name_th, e.name_en, e.department].join(' ').toLowerCase().includes(f));
  const depts = [...new Set(employees.map((e) => e.department).filter(Boolean))];
  $('#e-table').innerHTML = `<thead><tr><th>Code</th><th>Prefix</th><th>Thai name ชื่อไทย</th><th>English name</th>
    <th>Department</th><th>Active</th><th>PIN</th><th></th></tr></thead>
    <tbody>${newRow ? empRow({ prefix: '', name_th: '', name_en: '', department: '', active: 1 }, true) : ''}
    ${list.map((e) => empRow(e)).join('')}</tbody>
    <datalist id="dept-list">${depts.map((d) => `<option value="${esc(d)}">`).join('')}</datalist>`;
  $$('#e-table .e-reset').forEach((b) => (b.onclick = async () => {
    const code = b.closest('tr').dataset.code;
    const ok = await choose(`Reset the PIN of ${esc(code)} to the default (1234)?<br><small>รีเซ็ต PIN เป็น 1234 พนักงานต้องตั้ง PIN ใหม่ตอนเข้าครั้งถัดไป</small>`,
      [{ value: true, html: 'Reset PIN', cls: 'danger' }]);
    if (!ok) return;
    try { employees = await admin('/api/admin/employee/reset_pin', { code }); renderEmployees(); toast('PIN reset / รีเซ็ตแล้ว'); } catch (e) { fail(e); }
  }));
  $$('#e-table .e-save').forEach((b) => (b.onclick = async () => {
    const tr = b.closest('tr');
    const v = (n) => $(`[name="${n}"]`, tr);
    try {
      employees = await admin('/api/admin/employee', {
        code: v('code') ? v('code').value : tr.dataset.code, prefix: v('prefix').value, name_th: v('name_th').value,
        name_en: v('name_en').value, department: v('department').value, active: v('active').checked,
      });
      renderEmployees();
      fillEmpCodes();
      toast('Saved / บันทึกแล้ว');
    } catch (e) { fail(e); }
  }));
}

async function loadEmployees() {
  try { employees = await admin('/api/admin/employees'); } catch (e) { return fail(e); }
  renderEmployees();
}

function fillEmpCodes() {
  $('#emp-codes').innerHTML = employees.filter((e) => e.active).map((e) =>
    `<option value="${esc(e.code)}">${esc(empName(e))}</option>`).join('');
}

// ---------------------------------------------------------------- export

function renderExport() {
  const links = [
    ['tp', 'TP task sheet', 'Fixed / Overtime tasks (hours ÷ 8) and qty per activity per day, for the TP 2026 file'],
    ['time', 'Time sheet', 'Same columns as "Time Styrenix Offsite" (nWorkUnit, nOT1_5, nOT3)'],
    ['activity', 'Activity summary', 'Hours per activity per employee per day (Act sheet)'],
    ['customer', 'Customer hours', 'Hours per customer and activity per person per day'],
    ['support', 'Support hrs', 'Support to other site: Normal / OT1.5 / OT3 per site'],
    ['raw', 'Raw activity log', 'Every timer entry with start/end time'],
  ];
  const build = () => {
    const from = $('#x-from').value, to = $('#x-to').value;
    $('#x-links').innerHTML = links.map(([k, t, d]) => `<a class="btn" style="text-decoration:none;margin-bottom:10px"
      href="/api/admin/export?kind=${k}&from=${from}&to=${to}&pin=${encodeURIComponent(PIN)}">⬇ ${t}<small>${d}</small></a>`).join('');
  };
  $('#x-from').onchange = $('#x-to').onchange = build;
  build();
}

// ---------------------------------------------------------------- boot

(async function boot() {
  try { await loadConfig(); } catch (e) { return toast(e.message, true); }
  startClock();
  if (CFG.cloud) $('#e-import').classList.add('hidden');  // no Excel file on the cloud server
  const d = today();
  const monthStart = d.slice(0, 8) + '01';
  $('#b-date').value = $('#d-date').value = $('#s-date').value = $('#x-to').value = d;
  $('#x-from').value = monthStart;
  $('#n-shift').innerHTML = shiftOptions('D12');
  $$('.tabs button').forEach((b) => (b.onclick = () => openTab(b.dataset.tab)));
  $('#b-date').onchange = loadBoard;
  $('#b-refresh').onclick = loadBoard;
  $('#n-add').onclick = addShift;
  $('#d-date').onchange = () => { closeReview(); loadDash(); };
  $('#d-refresh').onclick = loadDash;
  $('#d-only-flagged').onchange = (ev) => { onlyFlagged = ev.target.checked; if (lastBoard) renderDash(lastBoard); };
  $('#plan-file').onchange = (ev) => { const f = ev.target.files[0]; ev.target.value = ''; if (f) uploadPlan(f); };
  $('#d-prev').onclick = () => shiftDays(-1);
  $('#d-next').onclick = () => shiftDays(1);
  $('#s-load').onclick = loadReport;
  $('#s-date').onchange = $('#s-shift').onchange = loadReport;
  $('#s-save').onclick = saveReport;
  $('#e-filter').oninput = () => renderEmployees();
  $('#e-add').onclick = () => renderEmployees(true);
  $('#e-import').onclick = async () => {
    try { const r = await admin('/api/admin/import', {}); employees = r.employees; renderEmployees(); fillEmpCodes();
      toast(`Imported ${r.imported} employees`); } catch (e) { fail(e); }
  };
  $('#btn-pin').onclick = () => login($('#pin').value).catch(fail);
  $('#pin').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') $('#btn-pin').click(); });

  let saved = '';
  try { saved = sessionStorage.getItem(PIN_KEY) || ''; } catch (e) { /* ignore */ }
  if (saved) {
    try { await login(saved); } catch (e) { $('#login').classList.remove('hidden'); }
  } else $('#login').classList.remove('hidden');
})();
