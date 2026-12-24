// MDC10 Activity API: the Supabase Edge Function version of app/server.py.
// Same routes, rules and JSON as the local Python server, so the web pages work unchanged.
// Runtime-neutral (Web APIs only): index.ts runs it on Deno with Postgres; a test harness runs it on Node with PGlite.
import CONFIG from './config.json' with { type: 'json' };

// ---------------------------------------------------------------- database access

export type Row = Record<string, any>;
export interface Db {
  q(text: string, params?: unknown[]): Promise<Row[]>;
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
}
const one = async (db: Db, text: string, params: unknown[] = []) => (await db.q(text, params))[0];

export interface Env {
  adminPin: string;          // supervisor password (Supabase secret ADMIN_PIN)
  planKey?: string;          // daily plan sync (Supabase secret PLAN_SYNC_KEY); opens the plan import only
  tzOffsetHours: number;     // site clock, +7 for Bangkok
}

class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const C: any = CONFIG;
const ACTIVITIES: Record<string, any> = Object.fromEntries(C.activities.map((a: any) => [a.key, a]));
const SHIFTS: Record<string, any> = Object.fromEntries(C.shifts.map((s: any) => [s.code, s]));
const HOURS = C.hours;
const ROLES: Record<string, string> = { pack: 'Packer', fl: 'FL driver' };
const JOB_TYPES: Record<string, any> = Object.fromEntries(C.job_types.map((j: any) => [j.key, j]));
const PACK_TYPES: Record<string, any> = Object.fromEntries(C.pack_types.map((p: any) => [p.key, p]));
const MAX_TONS = 500;  // one packing entry; the column holds tons, the form takes kg
const DOWNTIME: Record<string, any> = Object.fromEntries(C.downtime_reasons.map((d: any) => [d.key, d]));
const CODE_RE = /^[A-Z]{2}\d+$/;
let TZ_MS = 7 * 3600e3;

// ---------------------------------------------------------------- time
// Dates are site wall-clock times held in the UTC fields of a Date, so all arithmetic stays naive like the Python version.

const pad = (n: number) => String(n).padStart(2, '0');
function now(): Date {
  return new Date(Math.floor((Date.now() + TZ_MS) / 1000) * 1000);
}
function fmt(d: Date | null): string | null {
  return d ? d.toISOString().slice(0, 19).replace('T', ' ') : null;
}
const ymd = (d: Date) => d.toISOString().slice(0, 10);

function parseTs(value: unknown): Date | null {
  if (value === null || value === undefined || value === '') return null;
  const v = String(value).trim().replace('T', ' ');
  const m = v.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (m) {
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)));
    if (fmt(d) === `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6] || '00'}`) return d;
  }
  throw new ApiError(400, `Invalid date/time: ${value}`);
}
function parseDay(value: unknown): Date | null {
  const m = String(value ?? '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return ymd(d) === m[0] ? d : null;
}
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86400e3);
const hoursBetween = (a: Date, b: Date) => Math.max(b.getTime() - a.getTime(), 0) / 3600e3;
const round = (v: number, d = 2) => Math.round(v * 10 ** d + (v >= 0 ? 1e-9 : -1e-9)) / 10 ** d;

// ---------------------------------------------------------------- hours rules (same as server.py)

function floorStep(h: number, minutes: number) {
  const step = minutes / 60;
  return round(Math.floor(h / step + 1e-6) * step, 2);
}
function dayType(shift: Row): string {
  if (C.holidays.includes(shift.work_date)) return 'off';
  return (SHIFTS[shift.shift_name] || {}).type || 'fixed';
}
function shiftWindow(shift: Row): [Date, Date] | null {
  const s = SHIFTS[shift.shift_name];
  if (!s || !s.start) return null;
  const day = parseDay(shift.work_date)!;
  const [sh, sm] = s.start.split(':').map(Number);
  const [eh, em] = s.end.split(':').map(Number);
  const start = new Date(day.getTime() + (sh * 60 + sm) * 60e3);
  let end = new Date(day.getTime() + (eh * 60 + em) * 60e3);
  if (end <= start) end = addDays(end, 1);
  return [start, end];
}
const breakFor = (span: number) => (span >= HOURS.break_after_hours ? HOURS.break_hours : 0);

// Hours of work recorded after the shift ends (break entries left out); time before the start is not OT.
function afterShift(segs: Row[], end: Date, at: Date): number {
  let total = 0;
  for (const s of segs) {
    if ((ACTIVITIES[s.activity_key] || {}).is_break) continue;
    const a = parseTs(s.start_ts)!, b = parseTs(s.end_ts) || at;
    if (b > end) total += hoursBetween(a > end ? a : end, b);
  }
  return total;
}

// On a shift day, work recorded after the shift ends is OT 1.5.
function computeHours(shift: Row, segs: Row[], at?: Date): [number, number, number] {
  const cin = parseTs(shift.clock_in)!;
  const cout = parseTs(shift.clock_out) || at || now();
  const span = hoursBetween(cin, cout);
  const kind = dayType(shift);
  if (kind === 'off') {
    const worked = Math.max(span - breakFor(span), 0);
    const cap = HOURS.off_day_ot15_cap;
    return [0, floorStep(Math.min(worked, cap), HOURS.ot_round_minutes), floorStep(Math.max(worked - cap, 0), HOURS.ot_round_minutes)];
  }
  if (kind === 'flex') return [floorStep(Math.max(span - breakFor(span), 0), HOURS.normal_round_minutes), 0, 0];
  const window = shiftWindow(shift);
  if (!window) {
    const worked = Math.max(span - breakFor(span), 0);
    const normal = Math.min(worked, 8);
    return [floorStep(normal, HOURS.normal_round_minutes), floorStep(worked - normal, HOURS.ot_round_minutes), 0];
  }
  const [start, end] = window;
  const inside = hoursBetween(cin > start ? cin : start, cout < end ? cout : end);
  const normal = Math.min(SHIFTS[shift.shift_name].normal_hours, Math.max(inside - breakFor(inside), 0));
  const ot15 = afterShift(segs, end, cout);
  return [floorStep(normal, HOURS.normal_round_minutes), floorStep(ot15, HOURS.ot_round_minutes), 0];
}

const segmentHours = (seg: Row, at: Date) => hoursBetween(parseTs(seg.start_ts)!, parseTs(seg.end_ts) || at);

function splitSegments(shift: Row, segs: Row[], at: Date): Map<number, [number, number, number]> {
  const kind = dayType(shift);
  const window = kind === 'fixed' ? shiftWindow(shift) : null;
  let used = 0;
  const out = new Map<number, [number, number, number]>();
  for (const seg of [...segs].sort((a, b) => (a.start_ts < b.start_ts ? -1 : 1))) {
    if ((ACTIVITIES[seg.activity_key] || {}).is_break) continue;
    const a = parseTs(seg.start_ts)!, b = parseTs(seg.end_ts) || at;
    const h = hoursBetween(a, b);
    if (kind === 'off') {
      const first = Math.max(Math.min(h, HOURS.off_day_ot15_cap - used), 0);
      out.set(seg.id, [0, first, h - first]);
      used += h;
    } else if (kind === 'flex' || !window) {
      out.set(seg.id, [h, 0, 0]);
    } else {
      const end = window[1];
      const normal = a < end ? hoursBetween(a, b < end ? b : end) : 0;
      out.set(seg.id, [normal, h - normal, 0]);
    }
  }
  return out;
}

async function recalc(db: Db, shiftId: number) {
  const shift = await one(db, 'SELECT * FROM shifts WHERE id = $1', [shiftId]);
  if (shift && !shift.hours_locked && shift.clock_out) {
    const segs = await db.q('SELECT * FROM activities WHERE shift_id = $1 ORDER BY start_ts, id', [shiftId]);
    const [n, o15, o3] = computeHours(shift, segs);
    await db.q('UPDATE shifts SET normal_hrs = $1, ot15_hrs = $2, ot3_hrs = $3 WHERE id = $4', [n, o15, o3, shiftId]);
  }
}

// ---------------------------------------------------------------- views

async function shiftDetail(db: Db, shiftId: number, at?: Date): Promise<Row> {
  at = at || now();
  const found = await one(db, `SELECT s.*, e.name_th, e.name_en, e.department, e.prefix
    FROM shifts s JOIN employees e ON e.code = s.code WHERE s.id = $1`, [shiftId]);
  if (!found) throw new ApiError(404, 'Shift not found');
  const shift: Row = { ...found };
  const segs = await db.q('SELECT * FROM activities WHERE shift_id = $1 ORDER BY start_ts, id', [shiftId]);
  for (const s of segs) s.hours = round(segmentHours(s, at), 2);
  if (!shift.clock_out && !shift.hours_locked) [shift.normal_hrs, shift.ot15_hrs, shift.ot3_hrs] = computeHours(shift, segs, at);
  const byActivity: Record<string, number> = {};
  for (const s of segs) byActivity[s.activity_key] = round((byActivity[s.activity_key] || 0) + s.hours, 2);
  const span = hoursBetween(parseTs(shift.clock_in)!, parseTs(shift.clock_out) || at);
  shift.span_hrs = round(span, 2);
  shift.unassigned_hrs = round(Math.max(span - segs.reduce((t, s) => t + s.hours, 0), 0), 2);
  shift.by_activity = byActivity;
  shift.segments = segs;
  shift.current = segs.find((s) => !s.end_ts) || null;
  return shift;
}

async function employee(db: Db, code: unknown): Promise<Row> {
  const e = await one(db, 'SELECT * FROM employees WHERE code = $1', [String(code || '').trim().toUpperCase()]);
  if (!e) throw new ApiError(404, 'Employee code not found / ไม่พบรหัสพนักงาน');
  if (!e.active) throw new ApiError(403, 'Employee is inactive / พนักงานถูกปิดการใช้งาน');
  const { pin_hash: _hidden, ...rest } = e;
  return rest;
}

async function openShiftId(db: Db, code: string) {
  const r = await one(db, 'SELECT id FROM shifts WHERE code = $1 AND clock_out IS NULL ORDER BY clock_in DESC LIMIT 1', [code]);
  return r ? r.id : null;
}

function num(body: Row, name: string, label: [string, string], integer = false, required = false): number | null {
  let v = body[name];
  if (v === null || v === undefined || v === '') {
    if (required) throw new ApiError(400, `Please enter ${label[0]} / กรุณากรอก${label[1]}`);
    return null;
  }
  v = Number(v);
  if (!Number.isFinite(v)) throw new ApiError(400, `${label[0]} must be a number / ต้องเป็นตัวเลข`);
  if (v < 0 || (integer && v !== Math.trunc(v))) throw new ApiError(400, `${label[0]} must be a whole number / ต้องเป็นจำนวนเต็ม`);
  if (required && v === 0) throw new ApiError(400, `Please enter ${label[0]} / กรุณากรอก${label[1]}`);
  return v;
}

const strip = (v: unknown) => String(v ?? '').trim() || null;
const truthy = (v: unknown) => v === 1 || v === true || v === '1' || v === 'true';

// Loading / unloading / preparation: which job it was (Export 3, Domestic 9+10...) and how it was packed.
function jobOf(body: Row) {
  const job_type = strip(body.job_type), pack_type = strip(body.pack_type);
  if ((job_type && !JOB_TYPES[job_type]) || (pack_type && !PACK_TYPES[pack_type])) {
    throw new ApiError(400, 'Unknown job type / ประเภทงานไม่ถูกต้อง');
  }
  return { job_type, job_no: String(body.job_no ?? '').trim().slice(0, 30) || null, pack_type };
}

// Packing stops: a list of {reason, minutes, note}, stored as JSON text (null when there are none).
function downtimeOf(body: Row): string | null {
  let items = body.downtime || [];
  if (typeof items === 'string') items = JSON.parse(items);
  const out = items.map((d: Row) => {
    const reason = DOWNTIME[d.reason];
    if (!reason) throw new ApiError(400, 'Please choose the downtime cause / กรุณาเลือกสาเหตุ downtime');
    const minutes = num(d, 'minutes', ['downtime minutes', 'จำนวนนาที downtime'], true, true);
    const note = String(d.note ?? '').trim();
    if (reason.needs_note && !note) throw new ApiError(400, 'Please write the downtime reason / กรุณาเขียนเหตุผลของ downtime');
    return { reason: reason.key, minutes, note };
  });
  return out.length ? JSON.stringify(out) : null;
}

function validateSegment(body: Row): Row {
  const key = body.activity_key;
  const act = ACTIVITIES[key];
  if (!act) throw new ApiError(400, 'Unknown activity');
  const site = strip(body.support_site);
  if (act.needs_site && !site) throw new ApiError(400, 'Please choose a site / กรุณาเลือกไซด์');
  const customer = strip(body.customer);
  if (act.needs_customer === true && !customer) throw new ApiError(400, 'Please choose a customer / กรุณาเลือกลูกค้า');
  const product = strip(body.product);
  if (act.products && !act.products.includes(product)) {
    const p = act.products.join(' or ');
    throw new ApiError(400, `Please choose ${p} / กรุณาเลือก ${p}`);
  }
  const role = act.products ? (body.role || 'pack') : null;  // packing: packer or forklift driver
  if (![null, 'pack', 'fl'].includes(role)) throw new ApiError(400, 'Please choose packer or FL driver / กรุณาเลือกคนแพ็คหรือขับ FL');
  const fl = role === 'fl';  // the FL driver records only the time
  const eo = body.eorder;
  const eorder = eo === null || eo === undefined || eo === '' || !act.eorder ? null : (truthy(eo) ? 1 : 0);
  const rule = act.qty || null;
  const qty = rule && !fl ? num(body, 'qty', [rule.en || 'Qty', rule.th || 'จำนวน'], !!rule.integer, !!rule.required) : null;
  const trips = act.trips && !fl ? num(body, 'trips', ['Trips', 'จำนวนเที่ยว'], true) : null;
  const tons = act.tons && !fl ? num(body, 'tons', ['Tons', 'จำนวนตัน'], false, act.tons === 'required') : null;
  if (tons !== null && tons > MAX_TONS) {  // a page opened before the form changed to kg still sends kg
    throw new ApiError(400, 'Weight is too large. Refresh the page and enter kg / น้ำหนักมากเกินไป กรุณารีเฟรชหน้าแล้วกรอกเป็นกิโลกรัม');
  }
  const job = act.eorder ? jobOf(body) : { job_type: null, job_no: null, pack_type: null };
  return {
    activity_key: key, customer: act.needs_customer ? customer : null, support_site: act.needs_site ? site : null, ...job,
    eorder, qty, trips, product: act.products ? product : null, tons,
    batch: act.products && !fl ? strip(body.batch) : null, downtime: act.products && !fl ? downtimeOf(body) : null, role, note: String(body.note ?? '').trim(),
  };
}

const SEG_COLS = ['activity_key', 'customer', 'support_site', 'eorder', 'qty', 'trips', 'product', 'tons', 'batch', 'downtime', 'role',
  'job_type', 'job_no', 'pack_type', 'note'];

async function insertSegment(db: Db, shiftId: number, f: Row, start: Date, end: Date) {
  await db.q(`INSERT INTO activities(shift_id, start_ts, end_ts, ${SEG_COLS.join(', ')})
    VALUES($1, $2, $3, ${SEG_COLS.map((_, i) => '$' + (i + 4)).join(', ')})`,
  [shiftId, fmt(start), fmt(end), ...SEG_COLS.map((c) => f[c])]);
}

async function updateSegment(db: Db, segId: number, shiftId: number, f: Row, start: Date, end: Date) {
  await db.q(`UPDATE activities SET start_ts = $1, end_ts = $2, ${SEG_COLS.map((c, i) => `${c} = $${i + 3}`).join(', ')}
    WHERE id = $${SEG_COLS.length + 3} AND shift_id = $${SEG_COLS.length + 4}`,
  [fmt(start), fmt(end), ...SEG_COLS.map((c) => f[c]), segId, shiftId]);
}

async function checkOverlap(db: Db, shiftId: number, start: Date, end: Date, excludeId: number | null = null) {
  const clash = await one(db, `SELECT start_ts, end_ts FROM activities WHERE shift_id = $1 AND id IS DISTINCT FROM $2::int
    AND start_ts < $3 AND COALESCE(end_ts, $3) > $4 ORDER BY start_ts LIMIT 1`, [shiftId, excludeId, fmt(end), fmt(start)]);
  if (clash) {
    throw new ApiError(409, `Time overlaps another entry ${clash.start_ts.slice(11, 16)}–${(clash.end_ts || '').slice(11, 16)} / เวลาซ้อนกับรายการอื่น`);
  }
}

async function syncDay(db: Db, shiftId: number, keepEmpty = false) {
  const r = await one(db, `SELECT MIN(start_ts) a, MAX(COALESCE(end_ts, start_ts)) b, COUNT(*)::int n
    FROM activities WHERE shift_id = $1`, [shiftId]);
  if (!r.n) {
    if (!keepEmpty) await db.q('DELETE FROM shifts WHERE id = $1', [shiftId]);
    return null;
  }
  await db.q(`UPDATE shifts SET clock_in = $1, clock_out = $2,
    status = CASE WHEN status = 'approved' THEN status ELSE 'closed' END WHERE id = $3`, [r.a, r.b, shiftId]);
  await recalc(db, shiftId);
  return shiftId;
}

function checkDay(value: unknown): Date {
  const day = parseDay(value);
  if (!day) throw new ApiError(400, 'Please choose a date / กรุณาเลือกวันที่');
  const today = parseDay(ymd(now()))!;
  if (day > today) throw new ApiError(400, 'Date is in the future / วันที่ยังมาไม่ถึง');
  if ((today.getTime() - day.getTime()) / 86400e3 > (C.entry_days_back ?? 7)) {
    throw new ApiError(400, 'Too far back, ask your supervisor / ย้อนหลังเกินกำหนด กรุณาแจ้งหัวหน้างาน');
  }
  return day;
}

function resolveRange(day: Date, startV: unknown, endV: unknown): [Date, Date] {
  const start = parseTs(startV), end = parseTs(endV);
  if (!start || !end) throw new ApiError(400, 'Please choose start and end time / กรุณาเลือกเวลาเริ่มและเวลาสิ้นสุด');
  if (!(day <= start && start < end && end <= addDays(day, 1))) {
    throw new ApiError(400, 'End must be after start, up to midnight / เวลาสิ้นสุดต้องหลังเวลาเริ่ม (ไม่เกินเที่ยงคืน)');
  }
  return [start, end];
}

async function dayShiftId(db: Db, code: string, day: unknown) {
  const r = await one(db, 'SELECT id FROM shifts WHERE code = $1 AND work_date = $2 ORDER BY clock_in LIMIT 1', [code, day]);
  return r ? r.id : null;
}

async function editable(db: Db, sid: number | null) {
  if (sid && (await one(db, 'SELECT status FROM shifts WHERE id = $1', [sid])).status === 'approved') {
    throw new ApiError(409, 'This day is approved, ask your supervisor to change it / วันนี้อนุมัติแล้ว กรุณาแจ้งหัวหน้างาน');
  }
}

// ---------------------------------------------------------------- employee API

type Handler = (db: Db, q: Row, body: Row) => Promise<any>;

const apiMe: Handler = async (db, q) => {
  const e = await employee(db, q.code);
  const day = q.date || ymd(now());
  const sid = await dayShiftId(db, e.code, day);
  const last = await one(db, 'SELECT shift_name FROM shifts WHERE code = $1 ORDER BY work_date DESC, clock_in DESC LIMIT 1', [e.code]);
  return { employee: e, date: day, shift: sid ? await shiftDetail(db, sid) : null, last_shift_name: last ? last.shift_name : null };
};

const apiEntry: Handler = async (db, q, body) => {
  const e = await employee(db, body.code);
  const day = checkDay(body.date);
  const workDate = ymd(day);
  const shiftName = body.shift_name;
  if (!SHIFTS[shiftName]) throw new ApiError(400, 'Please choose a shift / กรุณาเลือกกะ');
  const f = validateSegment(body);
  const ranges = (body.ranges || [[body.start, body.end]]).map(([a, b]: unknown[]) => resolveRange(day, a, b))
    .sort((x: [Date, Date], y: [Date, Date]) => x[0].getTime() - y[0].getTime() || x[1].getTime() - y[1].getTime());
  await db.tx(async (t) => {
    await t.q('SELECT pg_advisory_xact_lock(hashtext($1))', [e.code]);  // one save at a time per person
    let sid = await dayShiftId(t, e.code, workDate);
    await editable(t, sid);
    if (!sid) {
      sid = (await one(t, `INSERT INTO shifts(code, work_date, shift_name, clock_in, clock_out, status)
        VALUES($1, $2, $3, $4, $5, 'closed') RETURNING id`,
      [e.code, workDate, shiftName, fmt(ranges[0][0]), fmt(ranges[ranges.length - 1][1])])).id;
    } else {
      await t.q('UPDATE shifts SET shift_name = $1 WHERE id = $2', [shiftName, sid]);
    }
    for (let i = 0; i < ranges.length; i++) {
      const [start, end] = ranges[i];
      if (i && start < ranges[i - 1][1]) throw new ApiError(400, 'Selected hours overlap / ชั่วโมงที่เลือกซ้อนกัน');
      await checkOverlap(t, sid, start, end);
      const row = i ? { ...f, qty: null, trips: null, tons: null, downtime: null } : f;  // amounts belong to the entry once
      await insertSegment(t, sid, row, start, end);
    }
    await syncDay(t, sid);
  });
  return apiMe(db, { code: e.code, date: workDate }, {});
};

const apiEntryDelete: Handler = async (db, q, body) => {
  const e = await employee(db, body.code);
  const id = Number(body.id) || 0;
  const seg = await one(db, `SELECT a.shift_id, s.work_date FROM activities a JOIN shifts s ON s.id = a.shift_id
    WHERE a.id = $1 AND s.code = $2`, [id, e.code]);
  if (!seg) throw new ApiError(404, 'Entry not found');
  await db.tx(async (t) => {
    await editable(t, seg.shift_id);
    await t.q('DELETE FROM activities WHERE id = $1', [id]);
    await syncDay(t, seg.shift_id);
  });
  return apiMe(db, { code: e.code, date: seg.work_date }, {});
};

const apiDayShift: Handler = async (db, q, body) => {
  const e = await employee(db, body.code);
  if (!SHIFTS[body.shift_name]) throw new ApiError(400, 'Unknown shift');
  const sid = await dayShiftId(db, e.code, body.date);
  if (sid) {
    await db.tx(async (t) => {
      await editable(t, sid);
      await t.q('UPDATE shifts SET shift_name = $1 WHERE id = $2', [body.shift_name, sid]);
      await recalc(t, sid);
    });
  }
  return apiMe(db, { code: e.code, date: body.date }, {});
};

// ---------------------------------------------------------------- supervisor API

const apiBoard: Handler = async (db, q) => {
  const day = q.date || ymd(now());
  const at = now();
  const ids = await db.q('SELECT id FROM shifts WHERE work_date = $1 OR clock_out IS NULL ORDER BY clock_in, code, id', [day]);
  const shifts = [];
  for (const r of ids) shifts.push(await shiftDetail(db, r.id, at));
  const present = new Set(shifts.filter((s) => s.work_date === day).map((s) => s.code));
  const missing = (await db.q('SELECT code, name_th, name_en, department FROM employees WHERE active = 1 ORDER BY department, code'))
    .filter((r) => !present.has(r.code));
  const used = new Set(shifts.flatMap((s) => s.segments.map((g: Row) => g.batch)).filter(Boolean));  // van boxes packed today, whatever their plan date
  const packed = used.size ? (await planRows(db, '0000-01-01', '9999-12-31')).filter((r) => used.has(r.batch)) : [];
  return { date: day, shifts, missing, plan: await planRows(db, day, day), packed };
};

const apiShiftGet: Handler = (db, q) => shiftDetail(db, Number(q.id) || 0);

const pick = (body: Row, key: string, fallback: unknown) => (key in body ? body[key] : fallback);

const apiShiftSave: Handler = async (db, q, body) => {
  const sid = Number(body.id) || 0;
  const shift = await one(db, 'SELECT * FROM shifts WHERE id = $1', [sid]);
  if (!shift) throw new ApiError(404, 'Shift not found');
  const cin = parseTs(pick(body, 'clock_in', shift.clock_in));
  const cout = parseTs(pick(body, 'clock_out', shift.clock_out));
  if (!cin) throw new ApiError(400, 'Clock-in time is required');
  if (cout && cout <= cin) throw new ApiError(400, 'Clock-out must be after clock-in');
  const shiftName = pick(body, 'shift_name', shift.shift_name) as string;
  if (!SHIFTS[shiftName]) throw new ApiError(400, 'Unknown shift');
  const locked = truthy(pick(body, 'hours_locked', shift.hours_locked)) ? 1 : 0;
  let status = pick(body, 'status', shift.status) as string;
  if (!['open', 'closed', 'approved'].includes(status)) throw new ApiError(400, 'Bad status');
  if (!cout) status = 'open';
  else if (status === 'open') status = 'closed';
  await db.tx(async (t) => {
    await t.q(`UPDATE shifts SET clock_in = $1, clock_out = $2, work_date = $3, shift_name = $4, hours_locked = $5,
      remark = $6, reviewed_by = $7, approved_by = $8, status = $9 WHERE id = $10`,
    [fmt(cin), fmt(cout), ymd(cin), shiftName, locked, pick(body, 'remark', shift.remark) ?? '',
      pick(body, 'reviewed_by', shift.reviewed_by) ?? '', pick(body, 'approved_by', shift.approved_by) ?? '', status, sid]);
    if (locked) {
      await t.q('UPDATE shifts SET normal_hrs = $1, ot15_hrs = $2, ot3_hrs = $3 WHERE id = $4',
        [Number(body.normal_hrs) || 0, Number(body.ot15_hrs) || 0, Number(body.ot3_hrs) || 0, sid]);
    } else {
      await recalc(t, sid);
    }
  });
  return shiftDetail(db, sid);
};

const apiShiftNew: Handler = async (db, q, body) => {
  const e = await employee(db, body.code);
  const cin = parseTs(body.clock_in), cout = parseTs(body.clock_out);
  if (!cin) throw new ApiError(400, 'Clock-in time is required');
  if (cout && cout <= cin) throw new ApiError(400, 'Clock-out must be after clock-in');
  if (!SHIFTS[body.shift_name]) throw new ApiError(400, 'Unknown shift');
  if (!cout && await openShiftId(db, e.code)) throw new ApiError(409, 'This employee already has an open shift');
  const sid = await db.tx(async (t) => {
    const id = (await one(t, `INSERT INTO shifts(code, work_date, shift_name, clock_in, clock_out, status)
      VALUES($1, $2, $3, $4, $5, $6) RETURNING id`,
    [e.code, ymd(cin), body.shift_name, fmt(cin), fmt(cout), cout ? 'closed' : 'open'])).id;
    await recalc(t, id);
    return id;
  });
  return shiftDetail(db, sid);
};

const apiShiftDelete: Handler = async (db, q, body) => {
  await db.q('DELETE FROM shifts WHERE id = $1', [Number(body.id) || 0]);
  return { ok: true };
};

const apiSegmentSave: Handler = async (db, q, body) => {
  const sid = Number(body.shift_id) || 0;
  if (!await one(db, 'SELECT 1 FROM shifts WHERE id = $1', [sid])) throw new ApiError(404, 'Shift not found');
  const f = validateSegment(body);
  const start = parseTs(body.start_ts), end = parseTs(body.end_ts);
  if (!start || !end) throw new ApiError(400, 'Start and end time are required');
  if (end <= start) throw new ApiError(400, 'End must be after start');
  const segId = body.id ? Number(body.id) : null;
  await db.tx(async (t) => {
    await checkOverlap(t, sid, start, end, segId);
    if (segId) await updateSegment(t, segId, sid, f, start, end);
    else await insertSegment(t, sid, f, start, end);
    await syncDay(t, sid, true);
  });
  return shiftDetail(db, sid);
};

const apiSegmentDelete: Handler = async (db, q, body) => {
  const id = Number(body.id) || 0;
  const seg = await one(db, 'SELECT shift_id FROM activities WHERE id = $1', [id]);
  if (!seg) throw new ApiError(404, 'Activity not found');
  await db.tx(async (t) => {
    await t.q('DELETE FROM activities WHERE id = $1', [id]);
    await syncDay(t, seg.shift_id, true);
  });
  return shiftDetail(db, seg.shift_id);
};

const apiReportGet: Handler = async (db, q) => {
  const r = await one(db, 'SELECT data, updated FROM shift_reports WHERE work_date = $1 AND shift = $2', [q.date ?? null, q.shift ?? null]);
  return { data: r ? JSON.parse(r.data) : {}, updated: r ? r.updated : null };
};

const apiReportSave: Handler = async (db, q, body) => {
  if (!body.date || !body.shift) throw new ApiError(400, 'Date and shift are required');
  await db.q(`INSERT INTO shift_reports(work_date, shift, data, updated) VALUES($1, $2, $3, $4)
    ON CONFLICT(work_date, shift) DO UPDATE SET data = excluded.data, updated = excluded.updated`,
  [body.date, body.shift, JSON.stringify(body.data || {}), fmt(now())]);
  return apiReportGet(db, { date: body.date, shift: body.shift }, {});
};

// ---------------------------------------------------------------- packing plan (van box trips)

const PLAN_FIELDS = ['plan_date', 'eta', 'line', 'order_no', 'material', 'description', 'product', 'silo', 'trip_no',
  'weight_kg', 'vanbox', 'cleaning'];

// Plan lines between two dates with the tons packed so far against each batch.
const planRows = (db: Db, dFrom: unknown, dTo: unknown) => db.q(`SELECT p.*, COALESCE(SUM(a.tons), 0)::float8 AS packed_t,
    COUNT(a.id)::int AS entries
  FROM packing_plan p LEFT JOIN activities a ON a.batch = p.batch
  WHERE p.plan_date BETWEEN $1 AND $2 GROUP BY p.batch ORDER BY p.plan_date, p.eta, p.line, p.batch`, [dFrom ?? null, dTo ?? null]);

// For the packing screen: the day's van boxes, plus recent and coming ones not fully packed yet.
const apiPlan: Handler = async (db, q) => {
  const day = parseDay(q.date || ymd(now()));
  if (!day) throw new ApiError(400, 'Bad date');
  const d = ymd(day);
  const plan = (await planRows(db, ymd(addDays(day, -(C.plan_days_back ?? 3))), '9999-12-31'))
    .filter((r) => !r.closed && (r.plan_date === d || r.packed_t * 1000 < (r.weight_kg || 0)));
  return { date: d, plan };
};

const apiPlanAdmin: Handler = async (db, q) => ({ from: q.from ?? null, to: q.to ?? null, plan: await planRows(db, q.from, q.to) });

// Work out normal / OT again for every finished day that the supervisor did not set by hand.
const apiRecalc: Handler = async (db) => {
  const ids = await db.q('SELECT id FROM shifts WHERE hours_locked = 0 AND clock_out IS NOT NULL ORDER BY id');
  await db.tx(async (t) => { for (const r of ids) await recalc(t, r.id); });
  return { recalculated: ids.length };
};

// The supervisor stars van boxes for the packers ('released'), or closes boxes that will not be packed ('closed').
const apiPlanRelease: Handler = async (db, q, body) => {
  const batches: string[] = (body.batches || []).map(String);
  await db.tx(async (t) => {
    for (const col of ['released', 'closed']) {
      if (!(col in body)) continue;
      for (const b of batches) await t.q(`UPDATE packing_plan SET ${col} = $1 WHERE batch = $2`, [body[col] ? 1 : 0, b]);
    }
  });
  return { ok: true };
};

const apiPlanImport: Handler = async (db, q, body) => {
  const dFrom = body.from, dTo = body.to, src = body.source || '';
  const rows: Row[] = body.rows || [];
  for (const r of rows) {
    if (!(r.batch && r.plan_date) || !(dFrom <= r.plan_date && r.plan_date <= dTo)) {
      throw new ApiError(400, `Each plan line needs a batch and a date inside ${dFrom}..${dTo}`);
    }
  }
  // Everything goes to the database in two statements: one round trip per box made a full month take over a minute.
  // A batch listed twice keeps its last line; ON CONFLICT cannot update the same row twice in one statement.
  const byBatch = new Map<string, Row>();
  for (const r of rows) {
    const batch = String(r.batch).trim();
    const line: Row = { batch };
    for (const f of PLAN_FIELDS) line[f] = r[f] ?? (['trip_no', 'weight_kg', 'eta'].includes(f) ? null : '');
    byBatch.set(batch, line);
  }
  // ::text::jsonb, so the driver sends the JSON as it is instead of encoding it a second time.
  const lines = JSON.stringify([...byBatch.values()]);
  const cols = PLAN_FIELDS.join(', ');
  let removed = 0;
  await db.tx(async (t) => {
    const gone = await t.q(`DELETE FROM packing_plan WHERE plan_date BETWEEN $1 AND $2
      AND batch NOT IN (SELECT x->>'batch' FROM jsonb_array_elements($3::text::jsonb) x) RETURNING batch`, [dFrom, dTo, lines]);
    removed = gone.length;
    await t.q(`INSERT INTO packing_plan(batch, ${cols}, source, updated)
      SELECT batch, ${cols}, $2::text, $3::text FROM jsonb_populate_recordset(NULL::packing_plan, $1::text::jsonb)
      ON CONFLICT(batch) DO UPDATE SET ${PLAN_FIELDS.map((f) => `${f} = excluded.${f}`).join(', ')},
      source = excluded.source, updated = excluded.updated`, [lines, src, fmt(now())]);
  });
  return { imported: rows.length, removed };
};

async function rangeData(db: Db, dFrom: unknown, dTo: unknown, code: string | null = null): Promise<Row> {
  const a = parseDay(dFrom), b = parseDay(dTo);
  if (!a || !b) throw new ApiError(400, 'Choose a date range');
  const days = (b.getTime() - a.getTime()) / 86400e3;
  if (!(days >= 0 && days <= 92)) throw new ApiError(400, 'Choose a range of up to 3 months / เลือกช่วงไม่เกิน 3 เดือน');
  const at = now();
  let where = 's.work_date BETWEEN $1 AND $2';
  const args: unknown[] = [dFrom, dTo];
  if (code) { where += ' AND s.code = $3'; args.push(code); }
  const segs = await db.q(`SELECT a.activity_key, a.customer, a.support_site, a.product, a.start_ts, a.end_ts,
      a.qty, a.trips, a.tons, a.batch, a.downtime, a.role, a.job_type, a.job_no, a.pack_type, s.work_date, s.code
    FROM activities a JOIN shifts s ON s.id = a.shift_id WHERE ${where} ORDER BY s.work_date, a.start_ts, s.code, a.id`, args);
  const segments = segs.map(({ start_ts, end_ts, ...rest }) => ({ ...rest, hours: round(segmentHours({ start_ts, end_ts }, at), 2) }));
  const shifts = await db.q(`SELECT s.code, s.work_date, s.shift_name, s.clock_in, s.clock_out, s.normal_hrs, s.ot15_hrs, s.ot3_hrs,
      s.status, e.name_th, e.name_en, e.department
    FROM shifts s JOIN employees e ON e.code = s.code WHERE ${where} ORDER BY s.work_date, s.code, s.clock_in, s.id`, args);
  return { from: dFrom, to: dTo, segments, shifts };
}

const apiDashboard: Handler = async (db, q) => {
  const data = await rangeData(db, q.from, q.to);
  data.reports = (await db.q('SELECT * FROM shift_reports WHERE work_date BETWEEN $1 AND $2 ORDER BY work_date, updated', [data.from, data.to]))
    .map((r) => ({ date: r.work_date, shift: r.shift, updated: r.updated, extra: (JSON.parse(r.data) || {}).extra || {} }));
  data.plan = await planRows(db, data.from, data.to);
  return data;
};

const apiMySummary: Handler = async (db, q) => {
  const e = await employee(db, q.code);
  const month = q.month || ymd(now()).slice(0, 7);
  const first = parseDay(month + '-01');
  if (!first) throw new ApiError(400, 'Bad month');
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0));
  const data = await rangeData(db, ymd(first), ymd(last), e.code);
  data.month = month;
  return data;
};

const apiEmployees: Handler = (db) =>
  db.q('SELECT code, prefix, name_th, name_en, department, active, pin_changed FROM employees ORDER BY active DESC, department, code');

const apiResetPin: Handler = async (db, q, body) => {
  const code = String(body.code || '').trim().toUpperCase();
  await db.tx(async (t) => {
    await t.q('UPDATE employees SET pin_hash = NULL, pin_changed = 0 WHERE code = $1', [code]);
    await t.q('DELETE FROM sessions WHERE code = $1', [code]);
  });
  return apiEmployees(db, q, body);
};

const apiEmployeeSave: Handler = async (db, q, body) => {
  const code = String(body.code || '').trim().toUpperCase();
  if (!CODE_RE.test(code)) throw new ApiError(400, 'Code must look like OP1234 or AD1234');
  await db.q(`INSERT INTO employees(code, prefix, name_th, name_en, department, active) VALUES($1, $2, $3, $4, $5, $6)
    ON CONFLICT(code) DO UPDATE SET prefix = excluded.prefix, name_th = excluded.name_th,
    name_en = excluded.name_en, department = excluded.department, active = excluded.active`,
  [code, body.prefix ?? '', body.name_th ?? '', body.name_en ?? '', body.department ?? '', truthy(body.active ?? true) ? 1 : 0]);
  return apiEmployees(db, q, body);
};

const apiImport: Handler = async () => {
  throw new ApiError(400, 'Excel import is only in the office version. Add or edit employees on this tab. / เพิ่มพนักงานในแท็บนี้แทน');
};

// ---------------------------------------------------------------- exports (CSV, same columns as server.py)

const nameOf = (e: Row) => e.name_en || e.name_th;
const splitThai = (e: Row) => {
  const s = String(e.name_th || e.name_en || '').trim();
  const i = s.search(/\s/);
  return i < 0 ? [s, ''] : [s.slice(0, i), s.slice(i).trim()];
};
const downtimeCols = (text: string | null) => {
  const items: Row[] = text ? JSON.parse(text) : [];
  return [blank(items.reduce((t, d) => t + d.minutes, 0) || null),
    items.map((d) => `${(DOWNTIME[d.reason] || {}).en || d.reason} ${d.minutes} min${d.note ? ` (${d.note})` : ''}`).join('; ')];
};
const blank = (v: unknown) => (v === null || v === undefined || v === 0 ? '' : typeof v === 'number' ? round(v, 3) : v);
const hm = (ts: string | null) => (ts ? ts.slice(11, 16) : '');
const sum = (list: Row[], f: (g: Row) => number) => list.reduce((t, g) => t + (f(g) || 0), 0);

async function exportRows(db: Db, kind: string, dFrom: string, dTo: string): Promise<unknown[][]> {
  const at = now();
  const ids = await db.q('SELECT id FROM shifts WHERE work_date BETWEEN $1 AND $2 ORDER BY work_date, code, clock_in, id', [dFrom, dTo]);
  const shifts: Row[] = [];
  for (const r of ids) shifts.push(await shiftDetail(db, r.id, at));
  const out: unknown[][] = [];
  if (kind === 'time') {
    out.push(['EmployeeCode', 'Prefix', 'FirstName', 'LastName', 'DateStamp', 'Department', 'InTime', 'OutTime',
      'ShiftName', 'nWorkUnit', 'nOT1_5', 'nOT3', 'nSickLeave', 'nPersonalLeave', 'nVacation', 'Status']);
    for (const s of shifts) {
      const [first, last] = splitThai(s);
      out.push([s.code, s.prefix, first, last, s.work_date, s.department, hm(s.clock_in), hm(s.clock_out),
        s.shift_name, s.normal_hrs, s.ot15_hrs, s.ot3_hrs, 0, 0, 0, s.status]);
    }
  } else if (kind === 'activity') {
    const acts = C.activities;
    out.push(['Date', 'EmployeeCode', 'Name', 'Department', 'ShiftName', 'InTime', 'OutTime', 'Normal hours', 'OT1.5', 'OT3',
      ...acts.map((a: any) => `${a.group || ''} | ${a.en} (hrs)`),
      'Trips', 'Tons', 'Tons SAN', 'Tons ABS', 'Use E-order (hrs)', 'No E-order (hrs)', 'Unassigned (hrs)', 'Status',
      'Reviewed by', 'Approved by', 'Remark']);
    for (const s of shifts) {
      const g = s.segments as Row[];
      out.push([s.work_date, s.code, nameOf(s), s.department, s.shift_name, hm(s.clock_in), hm(s.clock_out),
        s.normal_hrs, s.ot15_hrs, s.ot3_hrs, ...acts.map((a: any) => s.by_activity[a.key] || 0),
        blank(sum(g, (x) => x.trips)), blank(sum(g, (x) => x.tons)),
        blank(sum(g.filter((x) => x.product === 'SAN'), (x) => x.tons)), blank(sum(g.filter((x) => x.product === 'ABS'), (x) => x.tons)),
        round(sum(g.filter((x) => x.eorder === 1), (x) => x.hours), 2), round(sum(g.filter((x) => x.eorder === 0), (x) => x.hours), 2),
        s.unassigned_hrs, s.status, s.reviewed_by, s.approved_by, s.remark]);
    }
  } else if (kind === 'support') {
    out.push(['Date', 'OP', 'Name', 'Department', 'Support to other Site', 'Normal hours', 'OT1.5', 'OT3', 'Total hours', 'Remark']);
    for (const s of shifts) {
      const split = splitSegments(s, s.segments, at);
      const sites = new Map<string, [number, number, number, string[]]>();
      for (const g of s.segments as Row[]) {
        if (g.activity_key !== 'support') continue;
        const k = g.support_site || '';
        if (!sites.has(k)) sites.set(k, [0, 0, 0, []]);
        const t = sites.get(k)!;
        (split.get(g.id) || [0, 0, 0]).forEach((v, i) => { t[i] = (t[i] as number) + v; });
        if (g.note) t[3].push(g.note);
      }
      for (const [site, [n, o15, o3, notes]] of sites) {
        out.push([s.work_date, s.code, nameOf(s), s.department, site, round(n), round(o15), round(o3), round(n + o15 + o3), notes.join('; ')]);
      }
    }
  } else if (kind === 'tp') {
    // Task = 8 hours, as in the TP sheet (Fixed / Overtime columns per activity).
    out.push(['Date', 'Cost center', 'Activity', 'Product', 'Fixed (tasks)', 'Overtime (tasks)', 'Subtotal employees',
      'Normal hours', 'OT hours', 'Ton', 'Trips', 'Qty', 'Qty unit', 'People']);
    const totals = new Map<string, { day: string; key: string; prod: string; n: number; ot: number; qty: number; tons: number; trips: number; people: Set<string> }>();
    for (const s of shifts) {
      const split = splitSegments(s, s.segments, at);
      for (const g of s.segments as Row[]) {
        const parts = split.get(g.id);
        if (!parts) continue;
        const k = JSON.stringify([s.work_date, g.activity_key, g.product || '']);
        if (!totals.has(k)) totals.set(k, { day: s.work_date, key: g.activity_key, prod: g.product || '', n: 0, ot: 0, qty: 0, tons: 0, trips: 0, people: new Set() });
        const t = totals.get(k)!;
        t.n += parts[0]; t.ot += parts[1] + parts[2];
        t.qty += g.qty || 0; t.tons += g.tons || 0; t.trips += g.trips || 0;
        t.people.add(s.code);
      }
    }
    const order: Record<string, number> = Object.fromEntries(C.activities.map((a: any, i: number) => [a.key, i]));
    const list = [...totals.values()].sort((x, y) => (x.day < y.day ? -1 : x.day > y.day ? 1 : 0) ||
      (order[x.key] ?? 99) - (order[y.key] ?? 99) || (x.prod < y.prod ? -1 : x.prod > y.prod ? 1 : 0));
    for (const t of list) {
      const a = ACTIVITIES[t.key] || { en: t.key };
      out.push([t.day, a.group || '', a.en, t.prod, round(t.n / 8, 4), round(t.ot / 8, 4), round((t.n + t.ot) / 8, 4),
        round(t.n), round(t.ot), blank(t.tons), blank(t.trips), blank(t.qty), (a.qty || {}).en || '', t.people.size]);
    }
  } else if (kind === 'customer') {
    out.push(['Date', 'OP', 'Name', 'Department', 'Customer', 'Cost center', 'Activity', 'Activity (TH)', 'Product',
      'Hours', 'Ton', 'Trips', 'Qty', 'Entries']);
    for (const s of shifts) {
      const groups = new Map<string, [number, number, number, number, number]>();
      for (const g of s.segments as Row[]) {
        if (!g.customer) continue;
        const k = JSON.stringify([g.customer, g.activity_key, g.product || '']);
        if (!groups.has(k)) groups.set(k, [0, 0, 0, 0, 0]);
        const t = groups.get(k)!;
        t[0] += g.hours; t[1] += g.tons || 0; t[2] += g.trips || 0; t[3] += g.qty || 0; t[4] += 1;
      }
      for (const k of [...groups.keys()].sort()) {
        const [cust, key, prod] = JSON.parse(k);
        const [h, tons, trips, qty, n] = groups.get(k)!;
        const a = ACTIVITIES[key] || { en: key, th: '' };
        out.push([s.work_date, s.code, nameOf(s), s.department, cust, a.group || '', a.en, a.th, prod, round(h), blank(tons), blank(trips), blank(qty), n]);
      }
    }
  } else if (kind === 'raw') {
    out.push(['SegmentID', 'Date', 'OP', 'Name', 'Department', 'ShiftName', 'Cost center', 'Activity', 'Activity (TH)',
      'Customer', 'Support site', 'Product', 'Role', 'Batch', 'E-order', 'Start', 'End', 'Hours', 'Ton', 'Trips', 'Qty', 'Job', 'Job no', 'Pack',
      'Downtime (min)', 'Downtime', 'Note']);
    for (const s of shifts) {
      for (const g of s.segments as Row[]) {
        const a = ACTIVITIES[g.activity_key] || { en: g.activity_key, th: '' };
        const eo = g.eorder === 1 ? 'Use' : g.eorder === 0 ? 'No' : '';
        out.push([g.id, s.work_date, s.code, nameOf(s), s.department, s.shift_name, a.group || '', a.en, a.th,
          g.customer || '', g.support_site || '', g.product || '', ROLES[g.role] || '', g.batch || '', eo, g.start_ts, g.end_ts || '', g.hours,
          blank(g.tons), blank(g.trips), blank(g.qty), JOB_TYPES[g.job_type]?.en || '', g.job_no || '', PACK_TYPES[g.pack_type]?.en || '',
          ...downtimeCols(g.downtime), g.note]);
      }
    }
  } else {
    throw new ApiError(400, 'Unknown export');
  }
  return out;
}

function toCsv(rows: unknown[][]): string {
  const cell = (v: unknown) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

// ---------------------------------------------------------------- sign-in

const SESSION_DAYS = 60;
const MAX_TRIES = 5, LOCK_SECONDS = 300;
const ADMIN_KEY = '__admin__', ADMIN_MAX_TRIES = 10;
const defaultPin = () => String(C.default_employee_pin ?? '1234');

const hex = (buf: ArrayBuffer | Uint8Array) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const unhex = (s: string) => new Uint8Array((s.match(/../g) || []).map((h) => parseInt(h, 16)));
function sameText(a: string, b: string) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}
// PBKDF2-SHA256, 100k rounds, 'salt$digest' in hex: the same format as server.py, so migrated PINs keep working.
async function pbkdf2(pin: string, salt: Uint8Array) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100_000 }, key, 256));
}
async function hashPin(pin: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return hex(salt) + '$' + await pbkdf2(pin, salt);
}
async function pinOk(stored: string | null, pin: string) {
  if (!stored) return sameText(pin, defaultPin());
  const [salt, digest] = stored.split('$');
  return sameText(await pbkdf2(pin, unhex(salt)), digest);
}

async function lockedOut(db: Db, key: string) {
  const r = await one(db, 'SELECT locked_until FROM login_fails WHERE code = $1', [key]);
  return !!r && r.locked_until > Date.now() / 1000;
}
async function recordFail(db: Db, key: string, maxTries: number) {
  const r = await one(db, `INSERT INTO login_fails(code, tries, locked_until) VALUES($1, 1, 0)
    ON CONFLICT(code) DO UPDATE SET tries = login_fails.tries + 1 RETURNING tries`, [key]);
  if (r.tries >= maxTries) await db.q('UPDATE login_fails SET tries = 0, locked_until = $2 WHERE code = $1', [key, Date.now() / 1000 + LOCK_SECONDS]);
}
const clearFails = (db: Db, key: string) => db.q('DELETE FROM login_fails WHERE code = $1', [key]);

const apiLogin: Handler = async (db, q, body) => {
  const code = String(body.code || '').trim().toUpperCase();
  const pin = String(body.pin ?? '');
  if (await lockedOut(db, code)) throw new ApiError(429, 'Too many wrong PINs, try again in 5 minutes / ใส่ PIN ผิดหลายครั้ง ลองใหม่ใน 5 นาที');
  const e = await employee(db, code);
  const stored = (await one(db, 'SELECT pin_hash FROM employees WHERE code = $1', [code])).pin_hash;
  if (!await pinOk(stored, pin)) {
    await recordFail(db, code, MAX_TRIES);
    throw new ApiError(401, 'Wrong PIN / PIN ไม่ถูกต้อง');
  }
  await clearFails(db, code);
  const token = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  await db.q('DELETE FROM sessions WHERE last_seen < $1', [fmt(addDays(now(), -SESSION_DAYS))]);
  await db.q('INSERT INTO sessions(token, code, created, last_seen) VALUES($1, $2, $3, $3)', [token, code, fmt(now())]);
  return { token, employee: e };
};

async function sessionCode(db: Db, token: string) {
  const r = await one(db, 'SELECT code, last_seen FROM sessions WHERE token = $1', [token || '']);
  if (!r || parseTs(r.last_seen)! < addDays(now(), -SESSION_DAYS)) throw new ApiError(401, 'Please sign in again / กรุณาเข้าสู่ระบบใหม่');
  if (r.last_seen.slice(0, 10) !== ymd(now())) await db.q('UPDATE sessions SET last_seen = $1 WHERE token = $2', [fmt(now()), token]);
  return r.code as string;
}

const apiLogout: Handler = async (db, q, body) => {
  await db.q('DELETE FROM sessions WHERE token = $1', [body.token ?? '']);
  return { ok: true };
};

const apiChangePin: Handler = async (db, q, body) => {
  const code = body.code;
  const oldPin = String(body.old_pin ?? ''), newPin = String(body.new_pin ?? '');
  const stored = (await one(db, 'SELECT pin_hash FROM employees WHERE code = $1', [code])).pin_hash;
  if (!await pinOk(stored, oldPin)) throw new ApiError(400, 'Current PIN is wrong / PIN เดิมไม่ถูกต้อง');
  if (!/^\d{4,6}$/.test(newPin)) throw new ApiError(400, 'PIN must be 4-6 digits / PIN ต้องเป็นตัวเลข 4-6 หลัก');
  if (newPin === defaultPin()) throw new ApiError(400, `Choose a PIN other than ${defaultPin()} / ห้ามใช้ ${defaultPin()}`);
  const hashed = await hashPin(newPin);
  await db.tx(async (t) => {
    await t.q('UPDATE employees SET pin_hash = $1, pin_changed = 1 WHERE code = $2', [hashed, code]);
    await t.q('DELETE FROM sessions WHERE code = $1 AND token != $2', [code, body.token ?? '']);
  });
  return { ok: true };
};

const apiSession: Handler = async (db, q) => {
  const e = await employee(db, q.code);
  const r = await one(db, 'SELECT pin_changed FROM employees WHERE code = $1', [e.code]);
  return { employee: e, must_change_pin: !r.pin_changed };
};

// ---------------------------------------------------------------- routing

// Employee endpoints: the signed-in code comes from the session token, never from the request.
const EMP_GET: Record<string, Handler> = {
  '/api/me': apiMe, '/api/me/summary': apiMySummary, '/api/session': apiSession, '/api/plan': apiPlan,
};
const EMP_POST: Record<string, Handler> = {
  '/api/entry': apiEntry, '/api/entry/delete': apiEntryDelete, '/api/day/shift': apiDayShift,
  '/api/pin': apiChangePin, '/api/logout': apiLogout,
};
const ADMIN_GET: Record<string, Handler> = {
  '/api/admin/board': apiBoard, '/api/admin/shift': apiShiftGet, '/api/admin/report': apiReportGet,
  '/api/admin/employees': apiEmployees, '/api/admin/dashboard': apiDashboard, '/api/admin/plan': apiPlanAdmin,
};
const ADMIN_POST: Record<string, Handler> = {
  '/api/admin/shift': apiShiftSave, '/api/admin/shift/new': apiShiftNew, '/api/admin/shift/delete': apiShiftDelete,
  '/api/admin/segment': apiSegmentSave, '/api/admin/segment/delete': apiSegmentDelete, '/api/admin/report': apiReportSave,
  '/api/admin/employee': apiEmployeeSave, '/api/admin/import': apiImport, '/api/admin/employee/reset_pin': apiResetPin,
  '/api/admin/plan/import': apiPlanImport, '/api/admin/plan/release': apiPlanRelease,
  '/api/admin/recalc': apiRecalc,
};

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'content-type, x-token, x-admin-pin, authorization, apikey',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};
function json(status: number, payload: unknown) {
  return new Response(JSON.stringify(payload), {
    status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS },
  });
}

async function checkAdmin(db: Db, env: Env, req: Request, q: Row) {
  if (!env.adminPin) throw new ApiError(500, 'ADMIN_PIN is not set on the server');
  if (await lockedOut(db, ADMIN_KEY)) throw new ApiError(429, 'Too many wrong passwords, try again in 5 minutes / ลองใหม่ใน 5 นาที');
  const pin = req.headers.get('X-Admin-Pin') || q.pin || '';
  if (!sameText(String(pin), env.adminPin)) {
    await recordFail(db, ADMIN_KEY, ADMIN_MAX_TRIES);
    throw new ApiError(401, 'Wrong PIN / รหัสไม่ถูกต้อง');
  }
}

export async function handle(req: Request, db: Db, env: Env): Promise<Response> {
  TZ_MS = env.tzOffsetHours * 3600e3;
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  const url = new URL(req.url);
  // Works behind the Vercel rewrite (/api/...) and when called directly (/functions/v1/api/...).
  let path = url.pathname.replace(/\/+$/, '');
  const at = path.indexOf('/api/');
  path = at >= 0 ? path.slice(at) : path;
  const q: Row = Object.fromEntries(url.searchParams);
  const method = req.method;
  let body: Row = {};
  if (method === 'POST') {
    try { body = JSON.parse((await req.text()) || '{}'); } catch { return json(400, { error: 'Invalid JSON' }); }
  }
  try {
    if (path === '/api/config') {
      return json(200, {
        site_name: C.site_name, activities: C.activities, support_sites: C.support_sites, customers: C.customers,
        work_types: C.work_types, shifts: C.shifts, downtime_reasons: C.downtime_reasons,
        job_types: C.job_types, pack_types: C.pack_types, attendance_departments: C.attendance_departments ?? [], cloud: true, now: fmt(now()),
      });
    }
    if (path === '/api/employees' && method === 'GET') {
      return json(200, await db.q('SELECT code, name_th, name_en, department FROM employees WHERE active = 1 ORDER BY code'));
    }
    const emp = method === 'GET' ? EMP_GET : EMP_POST;
    const admin = method === 'GET' ? ADMIN_GET : ADMIN_POST;
    let result: any;
    if (path === '/api/login' && method === 'POST') {
      result = await apiLogin(db, q, body);
    } else if (emp[path]) {
      const token = req.headers.get('X-Token') || '';
      q.code = body.code = await sessionCode(db, token);
      body.token = token;
      result = await emp[path](db, q, body);
    } else if (path === '/api/admin/login') {
      await checkAdmin(db, env, req, q);
      await clearFails(db, ADMIN_KEY);
      result = { ok: true };
    } else if (path === '/api/admin/export' && method === 'GET') {
      await checkAdmin(db, env, req, q);
      const kind = q.kind || 'time';
      const dFrom = q.from || ymd(now());
      const dTo = q.to || dFrom;
      if (!parseDay(dFrom) || !parseDay(dTo)) throw new ApiError(400, 'Choose a date range');
      const csv = '﻿' + toCsv(await exportRows(db, kind, dFrom, dTo));
      return new Response(csv, {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store', ...CORS,
          'Content-Disposition': `attachment; filename="MDC10_${kind}_${dFrom}_to_${dTo}.csv"`,
        },
      });
    } else if (admin[path]) {
      const key = req.headers.get('X-Plan-Key') || '';
      const planSync = path === '/api/admin/plan/import' && !!env.planKey && sameText(key, env.planKey);
      // A wrong sync key must not count as a wrong supervisor password, or it would lock the supervisors out.
      if (key && !planSync) throw new ApiError(401, 'Wrong plan sync key');
      if (!planSync) await checkAdmin(db, env, req, q);
      result = await admin[path](db, q, body);
    } else {
      throw new ApiError(404, 'Not found');
    }
    if (result && typeof result === 'object' && !Array.isArray(result) && !('now' in result)) result.now = fmt(now());
    return json(200, result);
  } catch (e) {
    if (e instanceof ApiError) return json(e.status, { error: e.message });
    console.error(e);
    return json(500, { error: 'Server error: ' + (e instanceof Error ? e.message : String(e)) });
  }
}
