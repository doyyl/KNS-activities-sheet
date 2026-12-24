// Supervisor: update the packing plan from the monthly Vanbox planning workbook (.xlsx, sheet "Master data").
// Same rules as tools/plan_import.py: each van box trip with a "Date Load" becomes one plan line.
const XLSX_URL = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';
const THAI_MONTHS = { 'ม.ค.': 1, 'ก.พ.': 2, 'มี.ค.': 3, 'เม.ย.': 4, 'พ.ค.': 5, 'มิ.ย.': 6,
  'ก.ค.': 7, 'ส.ค.': 8, 'ก.ย.': 9, 'ต.ค.': 10, 'พ.ย.': 11, 'ธ.ค.': 12 };
const PLAN_COLS = { line: 'Production line', order: 'Order', material: 'Material Number', desc: 'Material description',
  batch: 'Batch', eta: 'ETA Vanbox', silo: 'Silo', trip: 'VB Trip no.', weight: 'Weight', month: 'Month',
  day: 'Date Load', vanbox: 'Vanbox number', cleaning: 'Check Vanbox cleanning' };

function loadXlsx() {
  if (window.XLSX) return Promise.resolve(window.XLSX);
  return new Promise((ok, bad) => {
    const s = document.createElement('script');
    s.src = XLSX_URL;
    s.onload = () => ok(window.XLSX);
    s.onerror = () => bad(new Error('Could not load the Excel reader (no internet?) / โหลดตัวอ่าน Excel ไม่ได้'));
    document.head.appendChild(s);
  });
}

const cellText = (v) => String(v ?? '').trim();
const cellNum = (v) => {
  if (typeof v === 'number') return v;
  const t = cellText(v).replace(/,/g, '');
  return /^-?\d+(\.\d+)?$/.test(t) ? +t : null;
};

// ETA as [year, month, day, hour, minute]: an Excel date number, or text like "11/3/26 19:00".
function etaParts(v) {
  if (typeof v === 'number' && v > 1) {
    const d = new Date(Math.round((v - 25569) * 86400) * 1000);
    return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes()];
  }
  const m = cellText(v).match(/^(\d{1,2})\/(\d{1,2})\/(\d{2})\s+(\d{1,2}):(\d{2})/);
  return m ? [2000 + +m[3], +m[1], +m[2], +m[4], +m[5]] : null;
}

function parseMasterData(XLSX, wb) {
  const name = wb.SheetNames.find((n) => n.trim().toLowerCase() === 'master data');
  if (!name) throw new Error('This file has no "Master data" sheet / ไม่พบ sheet "Master data"');
  const grid = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, defval: '' });
  const h = grid.findIndex((r) => r.map(cellText).includes('Production line') && r.map(cellText).includes('Batch'));
  if (h < 0) throw new Error('Header row with "Production line" not found / ไม่พบหัวตาราง');
  const head = grid[h].map((v) => cellText(v).replace(/\s+/g, ' '));  // some headers have a line break inside
  const idx = {};
  for (const [k, label] of Object.entries(PLAN_COLS)) {
    idx[k] = head.indexOf(label);
    if (idx[k] < 0) throw new Error(`Column "${label}" not found / ไม่พบคอลัมน์ "${label}"`);
  }
  const pad2 = (n) => String(n).padStart(2, '0');
  const rows = [], skipped = [];
  for (const cells of grid.slice(h + 1)) {
    const get = (k) => cells[idx[k]];
    const batch = cellText(get('batch'));
    const eta = etaParts(get('eta'));
    const month = THAI_MONTHS[cellText(get('month'))], day = cellNum(get('day'));
    if (!(cellText(get('line')) && batch && eta && month && day)) {
      if (batch) skipped.push(batch);
      continue;
    }
    const year = eta[0] + (month < eta[1] && eta[1] === 12 ? 1 : 0);
    const desc = cellText(get('desc')), up = desc.toUpperCase();
    rows.push({
      plan_date: `${year}-${pad2(month)}-${pad2(Math.trunc(day))}`,
      eta: `${eta[0]}-${pad2(eta[1])}-${pad2(eta[2])} ${pad2(eta[3])}:${pad2(eta[4])}:00`,
      line: cellText(get('line')), order_no: cellText(get('order')), material: cellText(get('material')),
      description: desc, batch, product: up.includes('ABSOLAN') ? 'SAN' : up.includes('ABSOLAC') ? 'ABS' : '',
      silo: cellText(get('silo')), trip_no: Math.trunc(cellNum(get('trip')) || 0) || null,
      weight_kg: cellNum(get('weight')), vanbox: cellText(get('vanbox')), cleaning: cellText(get('cleaning')),
    });
  }
  return { rows, skipped };
}

async function uploadPlan(file) {
  try {
    const XLSX = await loadXlsx();
    const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
    const { rows, skipped } = parseMasterData(XLSX, wb);
    if (!rows.length) throw new Error('No van box trips with a Date Load found / ไม่พบตู้ที่มีวันโหลด');
    const days = rows.map((r) => r.plan_date).sort();
    const tons = rows.reduce((t, r) => t + (r.weight_kg || 0), 0) / 1000;
    const msg = `${file.name}\n\n${rows.length} van boxes, ${days[0]} to ${days[days.length - 1]}, ${fmtN(tons, 1)} t\n` +
      `${rows.length} ตู้ ${fmtN(tons, 1)} ตัน\n\n` +
      (skipped.length ? `Left out (no Date Load) ไม่มีวันโหลด: ${skipped.join(', ')}\n\n` : '') +
      'The plan for these dates will be replaced. Ticks stay. แทนแผนช่วงวันนี้ (ติ๊กเดิมยังอยู่)';
    if (!confirm(msg)) return;
    const r = await admin('/api/admin/plan/import', { from: days[0], to: days[days.length - 1], source: 'Excel: ' + file.name, rows });
    toast(`Plan updated: ${r.imported} van boxes (${r.removed} removed) / อัปเดตแผนแล้ว`);
    loadDash();
  } catch (e) { fail(e); }
}
