// Supervisor dashboard: in/out, tons packed, ton per task, customers, activities and free space over a date range.
// Charts are plain SVG so the page works without internet.
let dashData = null;

const SPACE_FIELDS = [['free_wh5', 'WH 5'], ['free_wh10', 'WH 10'], ['free_rack12', 'Rack 1-2'],
  ['free_rack34', 'Rack 3-4'], ['free_rack5', 'Rack 5'], ['free_rest', 'Rest rack']];
const HOURS_PER_TASK = 8;
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const dayLabel = (s) => new Date(s + 'T12:00').toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });
const dayLong = (s) => new Date(s + 'T12:00').toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short' });
const n2 = (v, d = 2) => (v ? (+v).toLocaleString('en-US', { maximumFractionDigits: d }) : '—');
const perTask = (tons, hours) => (hours > 0 && tons > 0 ? tons / (hours / HOURS_PER_TASK) : 0);
const spaceNum = (v) => {
  const m = String(v ?? '').replace(/,/g, '').match(/-?\d+(\.\d+)?/);
  return m ? +m[0] : null;
};

function setRange(kind) {
  const t = new Date(today() + 'T12:00');
  let a = new Date(t), b = new Date(t);
  if (kind === '7') a.setDate(t.getDate() - 6);
  if (kind === 'month') a = new Date(t.getFullYear(), t.getMonth(), 1, 12);
  if (kind === 'last') { a = new Date(t.getFullYear(), t.getMonth() - 1, 1, 12); b = new Date(t.getFullYear(), t.getMonth(), 0, 12); }
  $('#g-from').value = ymd(a);
  $('#g-to').value = ymd(b);
  loadDashboard();
}

async function loadDashboard() {
  if (!$('#g-from').value) { $('#g-to').value = today(); $('#g-from').value = today().slice(0, 8) + '01'; }
  try {
    dashData = await admin(`/api/admin/dashboard?from=${$('#g-from').value}&to=${$('#g-to').value}`);
  } catch (e) { return fail(e); }
  $('#g-updated').textContent = 'Updated ' + serverNow().toLocaleTimeString('en-GB');
  renderDashboard();
}

function summarise(d) {
  const days = [];
  for (let t = new Date(d.from + 'T12:00'); ymd(t) <= d.to; t.setDate(t.getDate() + 1)) days.push(ymd(t));
  const day = Object.fromEntries(days.map((k) => [k, { in: 0, out: 0, san: 0, abs: 0, tons: 0, packH: 0, wh: 0, packing: 0 }]));
  const cust = {}, act = {};
  const tot = { in: 0, out: 0, san: 0, abs: 0, tons: 0, packH: 0, wh: 0, packing: 0, pallets: 0 };
  for (const g of d.segments) {
    const a = ACT[g.activity_key];
    if (!a || (a.type !== 'wh' && a.type !== 'packing')) continue;
    const D = day[g.work_date];
    const h = +g.hours || 0, trips = +g.trips || 0, tons = +g.tons || 0;
    const pallets = a.qty && a.qty.en === 'Pallets' ? +g.qty || 0 : 0;
    const add = (o) => {
      o[a.type] = (o[a.type] || 0) + h;
      if (a.flow) o[a.flow] = (o[a.flow] || 0) + trips;
      if (a.tons) { o.tons = (o.tons || 0) + tons; o.packH = (o.packH || 0) + h; }
      if (g.product === 'SAN') o.san = (o.san || 0) + tons;
      if (g.product === 'ABS') o.abs = (o.abs || 0) + tons;
      o.pallets = (o.pallets || 0) + pallets;
    };
    add(tot);
    if (D) add(D);
    add(cust[g.customer || '—'] || (cust[g.customer || '—'] = {}));
    const r = act[g.activity_key] || (act[g.activity_key] = { people: new Set(), hours: 0, trips: 0, qty: 0, tons: 0, san: 0, abs: 0 });
    r.people.add(g.code + g.work_date);
    r.hours += h; r.trips += trips; r.qty += +g.qty || 0; r.tons += tons;
    if (g.product === 'SAN') r.san += tons;
    if (g.product === 'ABS') r.abs += tons;
  }
  // Free space: the most recently saved shift report of each day.
  const space = {};
  for (const r of d.reports) {
    const vals = SPACE_FIELDS.map(([k]) => spaceNum(r.extra[k]));
    if (vals.some((v) => v !== null)) space[r.date] = { shift: r.shift, vals };
  }
  return { days, day, cust, act, tot, space };
}

function planKpi() {
  const plan = dashData.plan || [];
  const planT = plan.reduce((t, r) => t + (r.weight_kg || 0) / 1000, 0);
  const packedT = plan.reduce((t, r) => t + Math.min(r.packed_t, (r.weight_kg || 0) / 1000), 0);
  return kpi('Plan packed <small>แพ็คตามแผน</small>', planT ? Math.round(packedT / planT * 100) + '%' : '—',
    planT ? `${n2(packedT, 1)} / ${n2(planT, 1)} t · ${plan.length} VB` : 'no plan loaded');
}

function renderDashboard() {
  const S = summarise(dashData);
  const { days, day, tot } = S;
  const spaceDays = Object.keys(S.space).sort();
  const lastSpace = spaceDays.length ? S.space[spaceDays[spaceDays.length - 1]] : null;
  const freeTotal = lastSpace ? lastSpace.vals.reduce((t, v) => t + (v || 0), 0) : 0;
  const tpt = perTask(tot.tons, tot.packH);

  $('#g-kpis').innerHTML = [
    kpi('Inbound <small>ขาเข้า</small>', n2(tot.in, 0), 'trips · unloading'),
    kpi('Outbound <small>ขาออก</small>', n2(tot.out, 0), 'trips · loading'),
    kpi('Tons packed <small>ตันที่แพ็ค</small>', n2(tot.tons), `SAN ${n2(tot.san)} · ABS ${n2(tot.abs)}`),
    planKpi(),
    kpi('Ton / task <small>ตันต่อ task</small>', tpt ? n2(tpt) : '—', `${n2(tot.packH / HOURS_PER_TASK)} tasks · ${n2(tot.packH)} h`),
    kpi('Pallets to rack <small>ขึ้น Rack</small>', n2(tot.pallets, 0)),
    kpi('WH hours <small>ชม. WH</small>', n2(tot.wh), `${n2(tot.wh / HOURS_PER_TASK)} tasks`),
    kpi('Packing hours <small>ชม. Packing</small>', n2(tot.packing), `${n2(tot.packing / HOURS_PER_TASK)} tasks`),
    kpi('Free space <small>พื้นที่ว่าง</small>', lastSpace ? n2(freeTotal, 0) : '—',
      lastSpace ? `latest ${dayLabel(spaceDays[spaceDays.length - 1])}` : 'no shift report yet', 'time'),
  ].join('');

  const col = (k) => days.map((x) => day[x][k] || 0);
  barChart($('#g-inout'), days, [
    { label: 'In ขาเข้า', values: col('in'), color: 'var(--s1)' },
    { label: 'Out ขาออก', values: col('out'), color: 'var(--s2)' }], { unit: 'trips' });
  barChart($('#g-tons'), days, [
    { label: 'SAN', values: col('san'), color: 'var(--s1)' },
    { label: 'ABS', values: col('abs'), color: 'var(--s2)' }], { stacked: true, unit: 't', digits: 2 });
  barChart($('#g-tpt'), days, [
    { label: 'Ton / task', values: days.map((x) => perTask(day[x].tons, day[x].packH)), color: 'var(--s1)' }],
  { unit: 't/task', digits: 2 });
  barChart($('#g-hours'), days, [
    { label: 'WH', values: col('wh'), color: 'var(--s1)' },
    { label: 'Packing', values: col('packing'), color: 'var(--s2)' }], { stacked: true, unit: 'h', digits: 2 });

  renderPlan(days, day);
  renderPeople();
  renderCustomers(S);
  renderActivities(S);
  renderSpace(S, spaceDays);
}

// In-cell bar so a column reads at a glance; the number is always printed beside it.
const cellBar = (v, max, digits = 2) => (v ? `<div class="cell-bar"><i style="width:${Math.max(2, (v / max) * 60)}%"></i><span>${n2(v, digits)}</span></div>` : '—');

// Plan (van boxes by load date) vs tons packed per day, and progress per production order.
function renderPlan(days, day) {
  const plan = dashData.plan || [];
  const planDay = Object.fromEntries(days.map((d) => [d, 0]));
  for (const r of plan) if (r.plan_date in planDay) planDay[r.plan_date] += (r.weight_kg || 0) / 1000;
  barChart($('#g-plan'), days, [
    { label: 'Plan แผน', values: days.map((d) => planDay[d]), color: 'var(--plan)' },
    { label: 'Packed แพ็คได้', values: days.map((d) => day[d].tons || 0), color: 'var(--s1)' }], { unit: 't', digits: 2 });
  const orders = new Map();
  for (const r of plan) {
    const o = orders.get(r.order_no) || { r, trips: 0, planT: 0, packedT: 0, from: r.plan_date, to: r.plan_date };
    o.trips += 1; o.planT += (r.weight_kg || 0) / 1000; o.packedT += Math.min(r.packed_t, (r.weight_kg || 0) / 1000);
    if (r.plan_date < o.from) o.from = r.plan_date;
    if (r.plan_date > o.to) o.to = r.plan_date;
    orders.set(r.order_no, o);
  }
  $('#g-plan-orders').innerHTML = `<thead><tr><th>Order</th><th>Line</th><th>Material</th><th>Dates</th><th class="num">VB</th>
    <th class="num">Plan t</th><th class="num">Packed t</th><th>%</th></tr></thead><tbody>${[...orders.values()].map((o) => {
    const pct = o.planT ? Math.round(o.packedT / o.planT * 100) : 0;
    return `<tr><td><b>${esc(o.r.order_no)}</b></td><td>${esc(o.r.line)} <span class="tag prod">${esc(o.r.product)}</span></td>
      <td>${esc(o.r.description)}</td><td>${dayLabel(o.from)}${o.to !== o.from ? '–' + dayLabel(o.to) : ''}</td>
      <td class="num">${o.trips}</td><td class="num">${n2(o.planT)}</td><td class="num">${n2(o.packedT)}</td>
      <td><div class="cell-bar"><div class="progress ${pct >= 100 ? 'full' : ''}" style="flex:1"><i style="width:${Math.min(pct, 100)}%"></i></div><span>${pct}%</span></div></td></tr>`;
  }).join('') || '<tr><td colspan="8" class="muted">No packing plan in this range. ยังไม่มีแผน</td></tr>'}</tbody>`;
}

let openPerson = null;

function renderPeople() {
  const d = dashData;
  const f = $('#g-pfilter').value.trim().toLowerCase();
  const people = {};
  for (const s of d.shifts) (people[s.code] || (people[s.code] = { emp: s, shifts: [], segs: [] })).shifts.push(s);
  for (const g of d.segments) if (people[g.code]) people[g.code].segs.push(g);
  const list = Object.values(people).map((p) => ({ ...p, t: workTotals(p.segs, p.shifts) }))
    .filter((p) => !f || [p.emp.code, p.emp.name_th, p.emp.name_en, p.emp.department].join(' ').toLowerCase().includes(f))
    .sort((a, b) => b.t.hours - a.t.hours);
  const mx = (k) => Math.max(...list.map((p) => p.t[k]), 0);
  const max = { hours: mx('hours'), trips: mx('trips'), tons: mx('tons'), pallets: mx('pallets') };
  const detail = (p) => `<tr class="person-days"><td colspan="12"><table class="tbl inner"><thead><tr><th>Date</th><th>Shift</th>
    <th>Time</th><th class="num">Hours</th><th class="num">Normal</th><th class="num">OT</th><th>Work งานที่ทำ</th>
    <th class="num">Trips</th><th class="num">Tons</th><th class="num">Pallets</th></tr></thead><tbody>${
  p.shifts.slice().reverse().map((s) => {
    const t = workTotals(p.segs.filter((g) => g.work_date === s.work_date), [s]);
    const acts = Object.entries(t.acts).sort((x, y) => y[1].hours - x[1].hours).map(([k, r]) =>
      `<span class="chip">${esc(actName(k))} <b>${fmtH(r.hours)}</b></span>`).join('');
    return `<tr><td>${dayLong(s.work_date)}</td><td>${esc(s.shift_name)}</td><td>${hhmm(s.clock_in)}–${hhmm(s.clock_out)}</td>
      <td class="num">${fmtH(t.hours)}</td><td class="num">${fmtH(t.normal)}</td><td class="num">${fmtH(t.ot)}</td>
      <td><div class="chips">${acts || '—'}</div></td><td class="num">${n2(t.trips, 0)}</td>
      <td class="num">${n2(t.tons)}</td><td class="num">${n2(t.pallets, 0)}</td></tr>`;
  }).join('')}</tbody></table></td></tr>`;
  $('#g-people').innerHTML = `<thead><tr><th>Code</th><th>Name ชื่อ</th><th class="num">Days</th><th>Hours ชั่วโมงงาน</th>
    <th class="num">Normal</th><th class="num">OT</th><th class="num">WH h</th><th class="num">Packing h</th>
    <th>Trips เที่ยว</th><th>Tons ตัน</th><th class="num">Ton/task</th><th>Pallets</th></tr></thead><tbody>${
  list.map((p) => `<tr class="clickable${openPerson === p.emp.code ? ' open' : ''}" data-code="${esc(p.emp.code)}">
      <td><b>${esc(p.emp.code)}</b><br><small>${esc(p.emp.department)}</small></td><td>${esc(empName(p.emp))}</td>
      <td class="num">${p.t.days.size}</td><td>${cellBar(p.t.hours, max.hours)}</td>
      <td class="num">${fmtH(p.t.normal)}</td><td class="num">${fmtH(p.t.ot)}</td>
      <td class="num">${n2(p.t.wh)}</td><td class="num">${n2(p.t.packing)}</td>
      <td>${cellBar(p.t.trips, max.trips, 0)}</td>
      <td>${cellBar(p.t.tons, max.tons)}${p.t.san && p.t.abs ? `<small>SAN ${n2(p.t.san)} · ABS ${n2(p.t.abs)}</small>` : ''}</td>
      <td class="num">${n2(p.t.tpt)}</td><td>${cellBar(p.t.pallets, max.pallets, 0)}</td></tr>
      ${openPerson === p.emp.code ? detail(p) : ''}`).join('') ||
      '<tr><td colspan="12" class="muted">No one recorded work in this range.</td></tr>'}</tbody>`;
  $$('#g-people tr.clickable').forEach((tr) => (tr.onclick = () => {
    openPerson = openPerson === tr.dataset.code ? null : tr.dataset.code;
    renderPeople();
  }));
}

function renderCustomers(S) {
  const list = Object.entries(S.cust).sort((a, b) => ((b[1].wh || 0) + (b[1].packing || 0)) - ((a[1].wh || 0) + (a[1].packing || 0)));
  const max = (k) => Math.max(...list.map(([, r]) => r[k] || 0), 0);
  const mx = { wh: max('wh'), packing: max('packing'), in: max('in'), out: max('out'), tons: max('tons'), pallets: max('pallets') };
  $('#g-cust').innerHTML = `<thead><tr><th>Customer ลูกค้า</th><th>WH hours</th><th>Packing hours</th><th>In trips ขาเข้า</th>
    <th>Out trips ขาออก</th><th>Pallets to rack</th><th>Tons ตัน</th><th class="num">Ton/task</th></tr></thead><tbody>${
  list.map(([c, r]) => `<tr><td><b>${esc(c === '—' ? '(no customer)' : c)}</b></td>
      <td>${cellBar(r.wh, mx.wh)}</td><td>${cellBar(r.packing, mx.packing)}</td><td>${cellBar(r.in, mx.in, 0)}</td>
      <td>${cellBar(r.out, mx.out, 0)}</td><td>${cellBar(r.pallets, mx.pallets, 0)}</td>
      <td>${cellBar(r.tons, mx.tons)}${r.san && r.abs ? `<small>SAN ${n2(r.san)} · ABS ${n2(r.abs)}</small>` : ''}</td>
      <td class="num">${n2(perTask(r.tons, r.packH))}</td></tr>`).join('') ||
      '<tr><td colspan="8" class="muted">No warehouse or packing work in this range.</td></tr>'}</tbody>`;
}

function renderActivities(S) {
  const body = CFG.work_types.filter((t) => t.key === 'wh' || t.key === 'packing').map((t) => {
    const acts = CFG.activities.filter((a) => a.type === t.key && S.act[a.key]);
    if (!acts.length) return '';
    return `<tr class="grp"><td colspan="8">${esc(t.icon || '')} ${esc(t.en)} <small>${esc(t.th)}</small></td></tr>` + acts.map((a) => {
      const r = S.act[a.key];
      return `<tr><td>${actLabel(a.key)}</td><td class="num">${r.people.size}</td><td class="num">${n2(r.hours)}</td>
        <td class="num">${n2(r.hours / HOURS_PER_TASK)}</td><td class="num">${n2(r.trips, 0)}</td>
        <td class="num">${r.qty ? n2(r.qty) + (a.qty ? ` <small>${esc(a.qty.en)}</small>` : '') : '—'}</td>
        <td class="num">${n2(r.tons)}${r.san && r.abs ? `<br><small>SAN ${n2(r.san)} · ABS ${n2(r.abs)}</small>` : ''}</td>
        <td class="num">${a.tons ? n2(perTask(r.tons, r.hours)) : '—'}</td></tr>`;
    }).join('');
  }).join('');
  $('#g-act').innerHTML = `<thead><tr><th>Activity กิจกรรม</th><th class="num">Man-days</th><th class="num">Hours</th>
    <th class="num">Tasks (h÷8)</th><th class="num">Trips</th><th class="num">Qty</th><th class="num">Tons</th>
    <th class="num">Ton/task</th></tr></thead><tbody>${body || '<tr><td colspan="8" class="muted">No warehouse or packing work in this range.</td></tr>'}</tbody>`;
}

function renderSpace(S, spaceDays) {
  const max = SPACE_FIELDS.map((_, i) => Math.max(...spaceDays.map((d) => S.space[d].vals[i] || 0), 0));
  $('#g-space').innerHTML = `<thead><tr><th>Date</th><th>Shift</th>${SPACE_FIELDS.map(([, l]) => `<th>${l}</th>`).join('')}
    <th class="num">Total</th></tr></thead><tbody>${spaceDays.slice().reverse().map((d) => {
    const r = S.space[d];
    return `<tr><td>${dayLong(d)}</td><td>${esc(r.shift)}</td>${r.vals.map((v, i) =>
      `<td>${v === null ? '—' : cellBar(v, max[i], 0) || '0'}</td>`).join('')}
      <td class="num"><b>${n2(r.vals.reduce((t, v) => t + (v || 0), 0), 0)}</b></td></tr>`;
  }).join('') || `<tr><td colspan="9" class="muted">No free space recorded in this range. Fill in "Free space" on the Shift report tab.
    กรอกพื้นที่ว่างได้ที่แท็บ Shift report</td></tr>`}</tbody>`;
}

// ---------------------------------------------------------------- SVG bar chart

function niceMax(v) {
  if (v <= 0) return 0;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m >= v);
}

function roundTop(x, y, w, h, r) {
  r = Math.min(r, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

function barChart(el, labels, series, { stacked = false, unit = '', digits = 0 } = {}) {
  const W = Math.max(el.clientWidth, 280), H = 210, m = { t: 10, r: 6, b: 24, l: 40 };
  const n = labels.length;
  const totals = labels.map((_, i) => (stacked ? series.reduce((t, s) => t + s.values[i], 0) : Math.max(...series.map((s) => s.values[i]))));
  const max = niceMax(Math.max(...totals, 0));
  const legend = series.length > 1 ? `<div class="legend">${series.map((s) =>
    `<span><i style="background:${s.color}"></i>${esc(s.label)}</span>`).join('')}</div>` : '';
  if (!max) { el.innerHTML = legend + '<div class="viz-empty muted">No data in this range · ไม่มีข้อมูล</div>'; return; }
  const iw = W - m.l - m.r, ih = H - m.t - m.b, band = iw / n;
  const y = (v) => m.t + ih - (v / max) * ih;
  let svg = '';
  for (const t of [0, max / 2, max]) {
    svg += `<line class="grid" x1="${m.l}" x2="${W - m.r}" y1="${y(t)}" y2="${y(t)}"/>
      <text class="axis" x="${m.l - 6}" y="${y(t) + 4}" text-anchor="end">${n2(t, 1) === '—' ? 0 : n2(t, 1)}</text>`;
  }
  const step = Math.ceil(n / Math.max(1, Math.floor(iw / 52)));
  labels.forEach((l, i) => {
    const x0 = m.l + i * band;
    if (stacked) {
      const w = Math.min(band * 0.62, 30), x = x0 + (band - w) / 2;
      let acc = 0;
      series.forEach((s, k) => {
        const v = s.values[i];
        if (!v) return;
        const top = y(acc + v), bottom = y(acc);
        const h = Math.max(bottom - top - (acc ? 2 : 0), 1);
        const isTop = series.slice(k + 1).every((o) => !o.values[i]);
        svg += isTop ? `<path d="${roundTop(x, top, w, h, 4)}" fill="${s.color}"/>`
          : `<rect x="${x}" y="${top}" width="${w}" height="${h}" fill="${s.color}"/>`;
        acc += v;
      });
    } else {
      const k = series.length, w = Math.min((band * 0.7 - (k - 1) * 2) / k, 18);
      const x = x0 + (band - (w * k + (k - 1) * 2)) / 2;
      series.forEach((s, j) => {
        const v = s.values[i];
        if (v) svg += `<path d="${roundTop(x + j * (w + 2), y(v), w, ih + m.t - y(v), 4)}" fill="${s.color}"/>`;
      });
    }
    if (i % step === 0) svg += `<text class="axis" x="${x0 + band / 2}" y="${H - 6}" text-anchor="middle">${dayLabel(l)}</text>`;
    svg += `<rect class="hit" data-i="${i}" x="${x0}" y="${m.t}" width="${band}" height="${ih}"/>`;
  });
  el.innerHTML = `${legend}<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img">${svg}</svg>`;
  const tip = $('#viz-tip') || document.body.appendChild(Object.assign(document.createElement('div'), { id: 'viz-tip', className: 'viz-tip hidden' }));
  $$('.hit', el).forEach((r) => {
    r.onmouseenter = r.onmousemove = (ev) => {
      const i = +r.dataset.i;
      $$('.hit', el).forEach((o) => o.classList.toggle('on', o === r));
      tip.innerHTML = `<b>${dayLong(labels[i])}</b>${series.map((s) =>
        `<div><i style="background:${s.color}"></i>${esc(s.label)} <b>${n2(s.values[i], digits) === '—' ? 0 : n2(s.values[i], digits)}</b> ${unit}</div>`).join('')}${
        stacked && series.length > 1 ? `<div class="muted">Total ${n2(totals[i], digits) === '—' ? 0 : n2(totals[i], digits)} ${unit}</div>` : ''}`;
      tip.classList.remove('hidden');
      const tx = Math.min(ev.clientX + 14, window.innerWidth - tip.offsetWidth - 8);
      tip.style.left = tx + 'px';
      tip.style.top = (ev.clientY + 14) + 'px';
    };
    r.onmouseleave = () => { tip.classList.add('hidden'); r.classList.remove('on'); };
  });
}

(function wireDashboard() {
  $('#g-from').onchange = $('#g-to').onchange = loadDashboard;
  $('#g-pfilter').oninput = () => dashData && renderPeople();
  $$('[data-range]').forEach((b) => (b.onclick = () => setRange(b.dataset.range)));
  let t;
  window.addEventListener('resize', () => {
    clearTimeout(t);
    t = setTimeout(() => { if (dashData && !$('#tab-dash').classList.contains('hidden')) renderDashboard(); }, 200);
  });
})();
