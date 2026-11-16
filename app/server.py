#!/usr/bin/env python3
"""MDC10 activity & time app.

Standard-library only: http.server + sqlite3. Start with `python3 server.py`
and open http://<this-pc-ip>:8080 on phones/tablets on the same network.
"""
import csv
import hashlib
import hmac
import io
import json
import math
import mimetypes
import os
import secrets
import socket
import sqlite3
import sys
import threading
import time
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import import_employees

BASE = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(BASE, 'static')
DB_PATH = os.environ.get('MDC10_DB') or os.path.join(BASE, 'data', 'activity.db')
TS = '%Y-%m-%d %H:%M:%S'

with open(os.path.join(BASE, 'config.json'), encoding='utf-8') as f:
    CONFIG = json.load(f)
ACTIVITIES = {a['key']: a for a in CONFIG['activities']}
SHIFTS = {s['code']: s for s in CONFIG['shifts']}
HOURS = CONFIG['hours']
DOWNTIME = {d['key']: d for d in CONFIG['downtime_reasons']}
ROLES = {'pack': 'Packer', 'fl': 'FL driver'}
JOB_TYPES = {j['key']: j for j in CONFIG['job_types']}
PACK_TYPES = {p['key']: p for p in CONFIG['pack_types']}
MAX_TONS = 500  # one packing entry; the column holds tons, the form takes kg

SCHEMA = """
CREATE TABLE IF NOT EXISTS employees(
  code TEXT PRIMARY KEY,
  prefix TEXT NOT NULL DEFAULT '',
  name_th TEXT NOT NULL DEFAULT '',
  name_en TEXT NOT NULL DEFAULT '',
  department TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS shifts(
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL REFERENCES employees(code),
  work_date TEXT NOT NULL,
  shift_name TEXT NOT NULL,
  clock_in TEXT NOT NULL,
  clock_out TEXT,
  normal_hrs REAL NOT NULL DEFAULT 0,
  ot15_hrs REAL NOT NULL DEFAULT 0,
  ot3_hrs REAL NOT NULL DEFAULT 0,
  hours_locked INTEGER NOT NULL DEFAULT 0,
  remark TEXT NOT NULL DEFAULT '',
  reviewed_by TEXT NOT NULL DEFAULT '',
  approved_by TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open');
CREATE INDEX IF NOT EXISTS ix_shifts_code ON shifts(code, work_date);
CREATE INDEX IF NOT EXISTS ix_shifts_date ON shifts(work_date);
CREATE TABLE IF NOT EXISTS activities(
  id INTEGER PRIMARY KEY,
  shift_id INTEGER NOT NULL REFERENCES shifts(id) ON DELETE CASCADE,
  activity_key TEXT NOT NULL,
  customer TEXT,
  support_site TEXT,
  eorder INTEGER,
  start_ts TEXT NOT NULL,
  end_ts TEXT,
  qty REAL,
  note TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS ix_act_shift ON activities(shift_id, start_ts);
CREATE TABLE IF NOT EXISTS packing_plan(
  batch TEXT PRIMARY KEY,
  plan_date TEXT NOT NULL,
  eta TEXT,
  line TEXT NOT NULL DEFAULT '',
  order_no TEXT NOT NULL DEFAULT '',
  material TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  product TEXT NOT NULL DEFAULT '',
  silo TEXT NOT NULL DEFAULT '',
  trip_no INTEGER,
  weight_kg REAL,
  vanbox TEXT NOT NULL DEFAULT '',
  cleaning TEXT NOT NULL DEFAULT '',
  released INTEGER NOT NULL DEFAULT 0,
  closed INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT '',
  updated TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_plan_date ON packing_plan(plan_date);
CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY,
  code TEXT NOT NULL REFERENCES employees(code),
  created TEXT NOT NULL,
  last_seen TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS shift_reports(
  work_date TEXT NOT NULL,
  shift TEXT NOT NULL,
  data TEXT NOT NULL,
  updated TEXT NOT NULL,
  PRIMARY KEY(work_date, shift));
"""


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


# ---------------------------------------------------------------- database

def connect():
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    con = sqlite3.connect(DB_PATH, timeout=10)
    con.row_factory = sqlite3.Row
    con.execute('PRAGMA foreign_keys = ON')
    con.execute('PRAGMA journal_mode = WAL')
    return con


def init_db():
    con = connect()
    con.executescript(SCHEMA)
    cols = [r['name'] for r in con.execute('PRAGMA table_info(activities)')]
    for col, kind in (('customer', 'TEXT'), ('trips', 'INTEGER'), ('product', 'TEXT'), ('tons', 'REAL'), ('batch', 'TEXT'),
                      ('downtime', 'TEXT'), ('role', 'TEXT'), ('job_type', 'TEXT'), ('job_no', 'TEXT'), ('pack_type', 'TEXT')):
        if col not in cols:
            con.execute('ALTER TABLE activities ADD COLUMN %s %s' % (col, kind))
    cols = [r['name'] for r in con.execute('PRAGMA table_info(packing_plan)')]
    for col in ('released', 'closed'):
        if col not in cols:
            con.execute('ALTER TABLE packing_plan ADD COLUMN %s INTEGER NOT NULL DEFAULT 0' % col)
    cols = [r['name'] for r in con.execute('PRAGMA table_info(employees)')]
    for col, kind in (('pin_hash', 'TEXT'), ('pin_changed', 'INTEGER NOT NULL DEFAULT 0')):
        if col not in cols:  # pin_hash NULL = still on the default PIN
            con.execute('ALTER TABLE employees ADD COLUMN %s %s' % (col, kind))
    with con:  # days started with the old clock-in screen: close them using their entries
        for r in con.execute('SELECT id, clock_in FROM shifts WHERE clock_out IS NULL').fetchall():
            con.execute('UPDATE activities SET end_ts = start_ts WHERE shift_id = ? AND end_ts IS NULL', (r['id'],))
            if not sync_day(con, r['id'], keep_empty=True):
                con.execute("UPDATE shifts SET clock_out = clock_in, status = 'closed' WHERE id = ?", (r['id'],))
    with con:
        for old, new in CONFIG.get('legacy_activity_keys', {}).items():
            con.execute('UPDATE activities SET activity_key = ? WHERE activity_key = ?', (new, old))
    if con.execute('SELECT COUNT(*) FROM employees').fetchone()[0] == 0:
        src = employee_source_path()
        if os.path.exists(src):
            n = import_employees.upsert(con, import_employees.load_employees(src))
            print('Imported %d employees from %s' % (n, os.path.basename(src)))
    con.close()


def employee_source_path():
    return os.path.normpath(os.path.join(BASE, CONFIG['employee_source']))


def now():
    return datetime.now().replace(microsecond=0)


def fmt(dt):
    return dt.strftime(TS) if dt else None


def parse_ts(value):
    """Accept 'YYYY-MM-DD HH:MM[:SS]' or the HTML datetime-local 'YYYY-MM-DDTHH:MM'."""
    if value in (None, ''):
        return None
    v = str(value).strip().replace('T', ' ')
    for pattern in (TS, '%Y-%m-%d %H:%M'):
        try:
            return datetime.strptime(v, pattern)
        except ValueError:
            pass
    raise ApiError(400, 'Invalid date/time: %s' % value)


def rows(cur):
    return [dict(r) for r in cur]


# ---------------------------------------------------------------- hours

def hours_between(a, b):
    return max((b - a).total_seconds(), 0) / 3600


def floor_step(h, minutes):
    step = minutes / 60
    return round(math.floor(h / step + 1e-6) * step, 2)


def day_type(shift):
    if shift['work_date'] in CONFIG['holidays']:
        return 'off'
    return SHIFTS.get(shift['shift_name'], {}).get('type', 'fixed')


def shift_window(shift):
    s = SHIFTS.get(shift['shift_name'])
    if not s or not s.get('start'):
        return None
    day = datetime.strptime(shift['work_date'], '%Y-%m-%d')
    sh, sm = map(int, s['start'].split(':'))
    eh, em = map(int, s['end'].split(':'))
    start = day.replace(hour=sh, minute=sm)
    end = day.replace(hour=eh, minute=em)
    if end <= start:
        end += timedelta(days=1)
    return start, end


def _break_for(span):
    return HOURS['break_hours'] if span >= HOURS['break_after_hours'] else 0


def _after_shift(segs, end, at):
    """Hours of work recorded after the shift ends (break entries left out); time before the start is not OT."""
    total = 0.0
    for s in segs:
        if ACTIVITIES.get(s['activity_key'], {}).get('is_break'):
            continue
        a, b = parse_ts(s['start_ts']), parse_ts(s['end_ts']) or at
        if b > end:
            total += hours_between(max(a, end), b)
    return total


def compute_hours(shift, segs, at=None):
    """Return (normal, ot15, ot3) following the rules seen in the Time Styrenix sheet.
    On a shift day, work recorded after the shift ends is OT 1.5."""
    cin = parse_ts(shift['clock_in'])
    cout = parse_ts(shift['clock_out']) or at or now()
    span = hours_between(cin, cout)
    kind = day_type(shift)
    if kind == 'off':
        worked = max(span - _break_for(span), 0)
        cap = HOURS['off_day_ot15_cap']
        return 0, floor_step(min(worked, cap), HOURS['ot_round_minutes']), \
            floor_step(max(worked - cap, 0), HOURS['ot_round_minutes'])
    if kind == 'flex':
        return floor_step(max(span - _break_for(span), 0), HOURS['normal_round_minutes']), 0, 0
    window = shift_window(shift)
    if window is None:  # unknown shift code: treat like an 8h day
        worked = max(span - _break_for(span), 0)
        normal = min(worked, 8)
        return floor_step(normal, HOURS['normal_round_minutes']), \
            floor_step(worked - normal, HOURS['ot_round_minutes']), 0
    start, end = window
    inside = hours_between(max(cin, start), min(cout, end))
    normal = min(SHIFTS[shift['shift_name']]['normal_hours'], max(inside - _break_for(inside), 0))
    ot15 = _after_shift(segs, end, cout)
    return floor_step(normal, HOURS['normal_round_minutes']), floor_step(ot15, HOURS['ot_round_minutes']), 0


def segment_hours(seg, at):
    return hours_between(parse_ts(seg['start_ts']), parse_ts(seg['end_ts']) or at)


def split_segments(shift, segs, at):
    """Split each non-break segment into (normal, ot15, ot3) hours, for the support-hours export."""
    kind = day_type(shift)
    window = shift_window(shift) if kind == 'fixed' else None
    used, out = 0.0, {}
    for seg in sorted(segs, key=lambda s: s['start_ts']):
        if ACTIVITIES.get(seg['activity_key'], {}).get('is_break'):
            continue
        a, b = parse_ts(seg['start_ts']), parse_ts(seg['end_ts']) or at
        h = hours_between(a, b)
        if kind == 'off':
            cap = HOURS['off_day_ot15_cap']
            first = max(min(h, cap - used), 0)
            out[seg['id']] = (0, first, h - first)
            used += h
        elif kind == 'flex' or window is None:
            out[seg['id']] = (h, 0, 0)
        else:
            end = window[1]
            normal = hours_between(a, min(b, end)) if a < end else 0
            out[seg['id']] = (normal, h - normal, 0)
    return out


def recalc(con, shift_id):
    shift = con.execute('SELECT * FROM shifts WHERE id = ?', (shift_id,)).fetchone()
    if shift and not shift['hours_locked'] and shift['clock_out']:
        segs = rows(con.execute('SELECT * FROM activities WHERE shift_id = ? ORDER BY start_ts, id', (shift_id,)))
        n, o15, o3 = compute_hours(shift, segs)
        con.execute('UPDATE shifts SET normal_hrs = ?, ot15_hrs = ?, ot3_hrs = ? WHERE id = ?',
                    (n, o15, o3, shift_id))


# ---------------------------------------------------------------- views

def shift_detail(con, shift_id, at=None):
    at = at or now()
    shift = con.execute(
        """SELECT s.*, e.name_th, e.name_en, e.department, e.prefix
           FROM shifts s JOIN employees e ON e.code = s.code WHERE s.id = ?""", (shift_id,)).fetchone()
    if not shift:
        raise ApiError(404, 'Shift not found')
    shift = dict(shift)
    segs = rows(con.execute('SELECT * FROM activities WHERE shift_id = ? ORDER BY start_ts, id', (shift_id,)))
    for s in segs:
        s['hours'] = round(segment_hours(s, at), 2)
    if not shift['clock_out'] and not shift['hours_locked']:
        shift['normal_hrs'], shift['ot15_hrs'], shift['ot3_hrs'] = compute_hours(shift, segs, at)
    by_activity = {}
    for s in segs:
        by_activity[s['activity_key']] = round(by_activity.get(s['activity_key'], 0) + s['hours'], 2)
    end = parse_ts(shift['clock_out']) or at
    span = hours_between(parse_ts(shift['clock_in']), end)
    shift['span_hrs'] = round(span, 2)
    shift['unassigned_hrs'] = round(max(span - sum(s['hours'] for s in segs), 0), 2)
    shift['by_activity'] = by_activity
    shift['segments'] = segs
    shift['current'] = next((s for s in segs if not s['end_ts']), None)
    return shift


def employee(con, code):
    e = con.execute('SELECT * FROM employees WHERE code = ?', ((code or '').strip().upper(),)).fetchone()
    if not e:
        raise ApiError(404, 'Employee code not found / ไม่พบรหัสพนักงาน')
    if not e['active']:
        raise ApiError(403, 'Employee is inactive / พนักงานถูกปิดการใช้งาน')
    e = dict(e)
    del e['pin_hash']
    return e


def open_shift_id(con, code):
    r = con.execute("SELECT id FROM shifts WHERE code = ? AND clock_out IS NULL ORDER BY clock_in DESC LIMIT 1",
                    (code,)).fetchone()
    return r['id'] if r else None


def _job(body):
    """Loading / unloading / preparation: which job it was (Export 3, Domestic 9+10...) and how it was packed."""
    job_type = (body.get('job_type') or '').strip() or None
    pack_type = (body.get('pack_type') or '').strip() or None
    if job_type not in (None, *JOB_TYPES) or pack_type not in (None, *PACK_TYPES):
        raise ApiError(400, 'Unknown job type / ประเภทงานไม่ถูกต้อง')
    return {'job_type': job_type, 'job_no': str(body.get('job_no') or '').strip()[:30] or None, 'pack_type': pack_type}


def _number(body, name, label, integer=False, required=False):
    v = body.get(name)
    if v in (None, ''):
        if required:
            raise ApiError(400, 'Please enter %s / กรุณากรอก%s' % label)
        return None
    try:
        v = float(v)
    except (TypeError, ValueError):
        raise ApiError(400, '%s must be a number / ต้องเป็นตัวเลข' % label[0])
    if v < 0 or (integer and v != int(v)):
        raise ApiError(400, '%s must be a whole number / ต้องเป็นจำนวนเต็ม' % label[0])
    if required and v == 0:
        raise ApiError(400, 'Please enter %s / กรุณากรอก%s' % label)
    return int(v) if integer else v


def _downtime(body):
    """Packing stops: a list of {reason, minutes, note}, stored as JSON text (None when there are none)."""
    items = body.get('downtime') or []
    if isinstance(items, str):
        items = json.loads(items)
    out = []
    for d in items:
        reason = DOWNTIME.get(d.get('reason'))
        if not reason:
            raise ApiError(400, 'Please choose the downtime cause / กรุณาเลือกสาเหตุ downtime')
        minutes = _number(d, 'minutes', ('downtime minutes', 'จำนวนนาที downtime'), integer=True, required=True)
        note = (d.get('note') or '').strip()
        if reason.get('needs_note') and not note:
            raise ApiError(400, 'Please write the downtime reason / กรุณาเขียนเหตุผลของ downtime')
        out.append({'reason': reason['key'], 'minutes': minutes, 'note': note})
    return json.dumps(out, ensure_ascii=False, separators=(',', ':')) if out else None


def validate_segment(body):
    """Check an activity entry against its rules in config.json; returns the columns to store."""
    key = body.get('activity_key')
    act = ACTIVITIES.get(key)
    if not act:
        raise ApiError(400, 'Unknown activity')
    site = (body.get('support_site') or '').strip() or None
    if act.get('needs_site') and not site:
        raise ApiError(400, 'Please choose a site / กรุณาเลือกไซด์')
    customer = (body.get('customer') or '').strip() or None
    if act.get('needs_customer') is True and not customer:
        raise ApiError(400, 'Please choose a customer / กรุณาเลือกลูกค้า')
    product = (body.get('product') or '').strip() or None
    if act.get('products') and product not in act['products']:
        raise ApiError(400, 'Please choose %s / กรุณาเลือก %s' % ((' or '.join(act['products']),) * 2))
    role = (body.get('role') or 'pack') if act.get('products') else None  # packing: packer or forklift driver
    if role not in (None, 'pack', 'fl'):
        raise ApiError(400, 'Please choose packer or FL driver / กรุณาเลือกคนแพ็คหรือขับ FL')
    fl = role == 'fl'  # the FL driver records only the time
    eorder = body.get('eorder')
    eorder = None if eorder in (None, '') or not act.get('eorder') else (1 if eorder in (1, True, '1', 'true') else 0)
    rule = act.get('qty') or {}
    qty = _number(body, 'qty', (rule.get('en', 'Qty'), rule.get('th', 'จำนวน')), rule.get('integer'),
                  rule.get('required')) if rule and not fl else None
    trips = _number(body, 'trips', ('Trips', 'จำนวนเที่ยว'), integer=True) if act.get('trips') and not fl else None
    tons = _number(body, 'tons', ('Tons', 'จำนวนตัน'), required=act.get('tons') == 'required') \
        if act.get('tons') and not fl else None
    if tons is not None and tons > MAX_TONS:  # a page opened before the form changed to kg still sends kg
        raise ApiError(400, 'Weight is too large. Refresh the page and enter kg / น้ำหนักมากเกินไป กรุณารีเฟรชหน้าแล้วกรอกเป็นกิโลกรัม')
    job = _job(body) if act.get('eorder') else {'job_type': None, 'job_no': None, 'pack_type': None}
    return {'activity_key': key, 'customer': customer if act.get('needs_customer') else None, **job,
            'support_site': site if act.get('needs_site') else None, 'eorder': eorder, 'qty': qty,
            'trips': trips, 'product': product if act.get('products') else None, 'tons': tons,
            'batch': ((body.get('batch') or '').strip() or None) if act.get('products') and not fl else None,
            'downtime': _downtime(body) if act.get('products') and not fl else None, 'role': role,
            'note': (body.get('note') or '').strip()}


SEG_COLS = ('activity_key', 'customer', 'support_site', 'eorder', 'qty', 'trips', 'product', 'tons', 'batch', 'downtime', 'role',
            'job_type', 'job_no', 'pack_type', 'note')


def insert_segment(con, shift_id, f, start, end):
    con.execute('INSERT INTO activities(shift_id, start_ts, end_ts, %s) VALUES(?, ?, ?, %s)'
                % (', '.join(SEG_COLS), ', '.join('?' * len(SEG_COLS))),
                (shift_id, fmt(start), fmt(end)) + tuple(f[c] for c in SEG_COLS))


def update_segment(con, seg_id, shift_id, f, start, end):
    con.execute('UPDATE activities SET start_ts = ?, end_ts = ?, %s WHERE id = ? AND shift_id = ?'
                % ', '.join('%s = ?' % c for c in SEG_COLS),
                (fmt(start), fmt(end)) + tuple(f[c] for c in SEG_COLS) + (seg_id, shift_id))


def check_overlap(con, shift_id, start, end, exclude_id=None):
    clash = con.execute(
        'SELECT start_ts, end_ts FROM activities WHERE shift_id = ? AND id IS NOT ? '
        'AND start_ts < ? AND COALESCE(end_ts, ?) > ? ORDER BY start_ts LIMIT 1',
        (shift_id, exclude_id, fmt(end), fmt(end), fmt(start))).fetchone()
    if clash:
        raise ApiError(409, 'Time overlaps another entry %s–%s / เวลาซ้อนกับรายการอื่น'
                       % (clash['start_ts'][11:16], (clash['end_ts'] or '')[11:16]))


def sync_day(con, shift_id, keep_empty=False):
    """A day's start/end are its first and last entry (there is no clock in/out any more)."""
    r = con.execute('SELECT MIN(start_ts) a, MAX(COALESCE(end_ts, start_ts)) b, COUNT(*) n '
                    'FROM activities WHERE shift_id = ?', (shift_id,)).fetchone()
    if not r['n']:
        if not keep_empty:
            con.execute('DELETE FROM shifts WHERE id = ?', (shift_id,))
        return None
    con.execute("UPDATE shifts SET clock_in = ?, clock_out = ?, "
                "status = CASE WHEN status = 'approved' THEN status ELSE 'closed' END WHERE id = ?",
                (r['a'], r['b'], shift_id))
    recalc(con, shift_id)
    return shift_id


def check_day(value):
    try:
        day = datetime.strptime(value or '', '%Y-%m-%d')
    except ValueError:
        raise ApiError(400, 'Please choose a date / กรุณาเลือกวันที่')
    if day.date() > now().date():
        raise ApiError(400, 'Date is in the future / วันที่ยังมาไม่ถึง')
    if (now().date() - day.date()).days > CONFIG.get('entry_days_back', 7):
        raise ApiError(400, 'Too far back, ask your supervisor / ย้อนหลังเกินกำหนด กรุณาแจ้งหัวหน้างาน')
    return day


def resolve_range(day, start_v, end_v):
    """Hour ranges must lie inside the chosen day: 00:00 up to midnight (24:00)."""
    start, end = parse_ts(start_v), parse_ts(end_v)
    if not start or not end:
        raise ApiError(400, 'Please choose start and end time / กรุณาเลือกเวลาเริ่มและเวลาสิ้นสุด')
    if not (day <= start < end <= day + timedelta(days=1)):
        raise ApiError(400, 'End must be after start, up to midnight / เวลาสิ้นสุดต้องหลังเวลาเริ่ม (ไม่เกินเที่ยงคืน)')
    return start, end


def day_shift_id(con, code, day):
    r = con.execute('SELECT id FROM shifts WHERE code = ? AND work_date = ? ORDER BY clock_in LIMIT 1',
                    (code, day)).fetchone()
    return r['id'] if r else None


def _editable(con, sid):
    if sid and con.execute("SELECT status FROM shifts WHERE id = ?", (sid,)).fetchone()['status'] == 'approved':
        raise ApiError(409, 'This day is approved, ask your supervisor to change it / วันนี้อนุมัติแล้ว กรุณาแจ้งหัวหน้างาน')


# ---------------------------------------------------------------- employee API

def api_me(con, q, body):
    e = employee(con, q.get('code'))
    day = q.get('date') or now().strftime('%Y-%m-%d')
    sid = day_shift_id(con, e['code'], day)
    last = con.execute('SELECT shift_name FROM shifts WHERE code = ? ORDER BY work_date DESC, clock_in DESC LIMIT 1',
                       (e['code'],)).fetchone()
    return {'employee': e, 'date': day, 'shift': shift_detail(con, sid) if sid else None,
            'last_shift_name': last['shift_name'] if last else None}


def api_entry(con, q, body):
    """Save one activity for one or more hour ranges of a day; the day record is created on the first entry."""
    e = employee(con, body.get('code'))
    day = check_day(body.get('date'))
    work_date = day.strftime('%Y-%m-%d')
    shift_name = body.get('shift_name')
    if shift_name not in SHIFTS:
        raise ApiError(400, 'Please choose a shift / กรุณาเลือกกะ')
    f = validate_segment(body)
    ranges = sorted(resolve_range(day, a, b) for a, b in (body.get('ranges') or [[body.get('start'), body.get('end')]]))
    with con:
        con.execute('BEGIN IMMEDIATE')
        sid = day_shift_id(con, e['code'], work_date)
        _editable(con, sid)
        if not sid:
            sid = con.execute('INSERT INTO shifts(code, work_date, shift_name, clock_in, clock_out, status) '
                              "VALUES(?, ?, ?, ?, ?, 'closed')",
                              (e['code'], work_date, shift_name, fmt(ranges[0][0]), fmt(ranges[-1][1]))).lastrowid
        else:
            con.execute('UPDATE shifts SET shift_name = ? WHERE id = ?', (shift_name, sid))
        for i, (start, end) in enumerate(ranges):
            if i and start < ranges[i - 1][1]:
                raise ApiError(400, 'Selected hours overlap / ชั่วโมงที่เลือกซ้อนกัน')
            check_overlap(con, sid, start, end)
            row = dict(f)
            if i:  # amounts belong to the entry once, not to every range
                row.update(qty=None, trips=None, tons=None, downtime=None)
            insert_segment(con, sid, row, start, end)
        sync_day(con, sid)
    return api_me(con, {'code': e['code'], 'date': work_date}, None)


def api_entry_delete(con, q, body):
    e = employee(con, body.get('code'))
    seg = con.execute('SELECT a.shift_id, s.work_date FROM activities a JOIN shifts s ON s.id = a.shift_id '
                      'WHERE a.id = ? AND s.code = ?', (body.get('id'), e['code'])).fetchone()
    if not seg:
        raise ApiError(404, 'Entry not found')
    with con:
        _editable(con, seg['shift_id'])
        con.execute('DELETE FROM activities WHERE id = ?', (body.get('id'),))
        sync_day(con, seg['shift_id'])
    return api_me(con, {'code': e['code'], 'date': seg['work_date']}, None)


def api_day_shift(con, q, body):
    e = employee(con, body.get('code'))
    if body.get('shift_name') not in SHIFTS:
        raise ApiError(400, 'Unknown shift')
    sid = day_shift_id(con, e['code'], body.get('date'))
    if sid:
        with con:
            _editable(con, sid)
            con.execute('UPDATE shifts SET shift_name = ? WHERE id = ?', (body['shift_name'], sid))
            recalc(con, sid)
    return api_me(con, {'code': e['code'], 'date': body.get('date')}, None)


# ---------------------------------------------------------------- supervisor API

def api_board(con, q, body):
    day = q.get('date') or now().strftime('%Y-%m-%d')
    at = now()
    ids = [r['id'] for r in con.execute(
        'SELECT id FROM shifts WHERE work_date = ? OR clock_out IS NULL ORDER BY clock_in, code, id', (day,))]
    shifts = [shift_detail(con, i, at) for i in ids]
    present = {s['code'] for s in shifts if s['work_date'] == day}
    missing = [dict(r) for r in con.execute(
        'SELECT code, name_th, name_en, department FROM employees WHERE active = 1 ORDER BY department, code')
        if r['code'] not in present]
    used = {g['batch'] for s in shifts for g in s['segments'] if g['batch']}  # van boxes packed today, whatever their plan date
    packed = [r for r in plan_rows(con, '0000-01-01', '9999-12-31') if r['batch'] in used] if used else []
    return {'date': day, 'shifts': shifts, 'missing': missing, 'plan': plan_rows(con, day, day), 'packed': packed}


def api_shift_get(con, q, body):
    return shift_detail(con, int(q.get('id', 0)))


def api_shift_save(con, q, body):
    sid = int(body.get('id', 0))
    shift = con.execute('SELECT * FROM shifts WHERE id = ?', (sid,)).fetchone()
    if not shift:
        raise ApiError(404, 'Shift not found')
    cin = parse_ts(body.get('clock_in', shift['clock_in']))
    cout = parse_ts(body.get('clock_out', shift['clock_out']))
    if not cin:
        raise ApiError(400, 'Clock-in time is required')
    if cout and cout <= cin:
        raise ApiError(400, 'Clock-out must be after clock-in')
    shift_name = body.get('shift_name', shift['shift_name'])
    if shift_name not in SHIFTS:
        raise ApiError(400, 'Unknown shift')
    locked = 1 if body.get('hours_locked', shift['hours_locked']) in (1, True, '1', 'true') else 0
    status = body.get('status', shift['status'])
    if status not in ('open', 'closed', 'approved'):
        raise ApiError(400, 'Bad status')
    if not cout:
        status = 'open'
    elif status == 'open':
        status = 'closed'
    with con:
        con.execute(
            """UPDATE shifts SET clock_in = ?, clock_out = ?, work_date = ?, shift_name = ?, hours_locked = ?,
               remark = ?, reviewed_by = ?, approved_by = ?, status = ? WHERE id = ?""",
            (fmt(cin), fmt(cout), cin.strftime('%Y-%m-%d'), shift_name, locked,
             body.get('remark', shift['remark']), body.get('reviewed_by', shift['reviewed_by']),
             body.get('approved_by', shift['approved_by']), status, sid))
        if locked:
            con.execute('UPDATE shifts SET normal_hrs = ?, ot15_hrs = ?, ot3_hrs = ? WHERE id = ?',
                        (float(body.get('normal_hrs') or 0), float(body.get('ot15_hrs') or 0),
                         float(body.get('ot3_hrs') or 0), sid))
        else:
            recalc(con, sid)
    return shift_detail(con, sid)


def api_shift_new(con, q, body):
    e = employee(con, body.get('code'))
    cin = parse_ts(body.get('clock_in'))
    cout = parse_ts(body.get('clock_out'))
    if not cin:
        raise ApiError(400, 'Clock-in time is required')
    if cout and cout <= cin:
        raise ApiError(400, 'Clock-out must be after clock-in')
    if body.get('shift_name') not in SHIFTS:
        raise ApiError(400, 'Unknown shift')
    if not cout and open_shift_id(con, e['code']):
        raise ApiError(409, 'This employee already has an open shift')
    with con:
        sid = con.execute(
            'INSERT INTO shifts(code, work_date, shift_name, clock_in, clock_out, status) VALUES(?,?,?,?,?,?)',
            (e['code'], cin.strftime('%Y-%m-%d'), body['shift_name'], fmt(cin), fmt(cout),
             'closed' if cout else 'open')).lastrowid
        recalc(con, sid)
    return shift_detail(con, sid)


def api_shift_delete(con, q, body):
    with con:
        con.execute('DELETE FROM shifts WHERE id = ?', (int(body.get('id', 0)),))
    return {'ok': True}


def api_segment_save(con, q, body):
    sid = int(body.get('shift_id', 0))
    if not con.execute('SELECT 1 FROM shifts WHERE id = ?', (sid,)).fetchone():
        raise ApiError(404, 'Shift not found')
    f = validate_segment(body)
    start, end = parse_ts(body.get('start_ts')), parse_ts(body.get('end_ts'))
    if not start or not end:
        raise ApiError(400, 'Start and end time are required')
    if end <= start:
        raise ApiError(400, 'End must be after start')
    seg_id = int(body['id']) if body.get('id') else None
    with con:
        check_overlap(con, sid, start, end, seg_id)
        if seg_id:
            update_segment(con, seg_id, sid, f, start, end)
        else:
            insert_segment(con, sid, f, start, end)
        sync_day(con, sid, keep_empty=True)
    return shift_detail(con, sid)


def api_segment_delete(con, q, body):
    seg = con.execute('SELECT shift_id FROM activities WHERE id = ?', (int(body.get('id', 0)),)).fetchone()
    if not seg:
        raise ApiError(404, 'Activity not found')
    with con:
        con.execute('DELETE FROM activities WHERE id = ?', (int(body['id']),))
        sync_day(con, seg['shift_id'], keep_empty=True)
    return shift_detail(con, seg['shift_id'])


def api_report_get(con, q, body):
    r = con.execute('SELECT data, updated FROM shift_reports WHERE work_date = ? AND shift = ?',
                    (q.get('date'), q.get('shift'))).fetchone()
    return {'data': json.loads(r['data']) if r else {}, 'updated': r['updated'] if r else None}


def api_report_save(con, q, body):
    if not body.get('date') or not body.get('shift'):
        raise ApiError(400, 'Date and shift are required')
    with con:
        con.execute('INSERT OR REPLACE INTO shift_reports(work_date, shift, data, updated) VALUES(?,?,?,?)',
                    (body['date'], body['shift'], json.dumps(body.get('data') or {}, ensure_ascii=False), fmt(now())))
    return api_report_get(con, {'date': body['date'], 'shift': body['shift']}, None)


# ---------------------------------------------------------------- packing plan (van box trips)

PLAN_FIELDS = ('plan_date', 'eta', 'line', 'order_no', 'material', 'description', 'product', 'silo', 'trip_no',
               'weight_kg', 'vanbox', 'cleaning')


def plan_rows(con, d_from, d_to):
    """Plan lines between two dates with the tons packed so far against each batch."""
    return rows(con.execute(
        """SELECT p.*, COALESCE(SUM(a.tons), 0) AS packed_t, COUNT(a.id) AS entries
           FROM packing_plan p LEFT JOIN activities a ON a.batch = p.batch
           WHERE p.plan_date BETWEEN ? AND ? GROUP BY p.batch ORDER BY p.plan_date, p.eta, p.line, p.batch""",
        (d_from, d_to)))


def api_plan(con, q, body):
    """For the packing screen: the day's van boxes, plus recent and coming ones not fully packed yet."""
    day = (q.get('date') or now().strftime('%Y-%m-%d'))[:10]
    first = (datetime.strptime(day, '%Y-%m-%d') - timedelta(days=CONFIG.get('plan_days_back', 3))).strftime('%Y-%m-%d')
    out = [r for r in plan_rows(con, first, '9999-12-31') if not r['closed']
           and (r['plan_date'] == day or r['packed_t'] * 1000 < (r['weight_kg'] or 0))]
    return {'date': day, 'plan': out}


def api_plan_admin(con, q, body):
    return {'from': q.get('from'), 'to': q.get('to'), 'plan': plan_rows(con, q.get('from'), q.get('to'))}


def api_recalc(con, q, body):
    """Work out normal / OT again for every finished day that the supervisor did not set by hand."""
    ids = [r['id'] for r in con.execute('SELECT id FROM shifts WHERE hours_locked = 0 AND clock_out IS NOT NULL ORDER BY id')]
    with con:
        for i in ids:
            recalc(con, i)
    return {'recalculated': len(ids)}


def api_plan_release(con, q, body):
    """The supervisor stars van boxes for the packers ('released'), or closes boxes that will not be packed ('closed')."""
    batches = [str(b) for b in body.get('batches') or []]
    with con:
        for col in ('released', 'closed'):
            if col in body:
                con.executemany('UPDATE packing_plan SET %s = ? WHERE batch = ?' % col,
                                [(1 if body[col] else 0, b) for b in batches])
    return {'ok': True}


def api_plan_import(con, q, body):
    d_from, d_to, src = body.get('from'), body.get('to'), body.get('source') or ''
    new = body.get('rows') or []
    for r in new:
        if not (r.get('batch') and r.get('plan_date')) or not (d_from <= r['plan_date'] <= d_to):
            raise ApiError(400, 'Each plan line needs a batch and a date inside %s..%s' % (d_from, d_to))
    batches = [r['batch'].strip() for r in new]
    with con:
        old = [r['batch'] for r in con.execute('SELECT batch FROM packing_plan WHERE plan_date BETWEEN ? AND ?', (d_from, d_to))]
        gone = [b for b in old if b not in batches]
        con.executemany('DELETE FROM packing_plan WHERE batch = ?', [(b,) for b in gone])
        for r in new:
            vals = [r.get(f) if r.get(f) is not None else ('' if f not in ('trip_no', 'weight_kg', 'eta') else None)
                    for f in PLAN_FIELDS]
            con.execute('INSERT INTO packing_plan(batch, %s, source, updated) VALUES(?, %s, ?, ?) '
                        'ON CONFLICT(batch) DO UPDATE SET %s, source = excluded.source, updated = excluded.updated'
                        % (', '.join(PLAN_FIELDS), ', '.join('?' * len(PLAN_FIELDS)),
                           ', '.join('%s = excluded.%s' % (f, f) for f in PLAN_FIELDS)),
                        [r['batch'].strip()] + vals + [src, fmt(now())])
    return {'imported': len(new), 'removed': len(gone)}


def range_data(con, d_from, d_to, code=None):
    """Entries and days worked between two dates, for the dashboards."""
    try:
        days = (datetime.strptime(d_to, '%Y-%m-%d') - datetime.strptime(d_from, '%Y-%m-%d')).days
    except (TypeError, ValueError):
        raise ApiError(400, 'Choose a date range')
    if not 0 <= days <= 92:
        raise ApiError(400, 'Choose a range of up to 3 months / เลือกช่วงไม่เกิน 3 เดือน')
    at = now()
    where, args = 's.work_date BETWEEN ? AND ?', [d_from, d_to]
    if code:
        where += ' AND s.code = ?'
        args.append(code)
    segs = rows(con.execute(
        f"""SELECT a.activity_key, a.customer, a.support_site, a.product, a.start_ts, a.end_ts,
                  a.qty, a.trips, a.tons, a.batch, a.downtime, a.role, a.job_type, a.job_no, a.pack_type, s.work_date, s.code
           FROM activities a JOIN shifts s ON s.id = a.shift_id
           WHERE {where} ORDER BY s.work_date, a.start_ts, s.code, a.id""", args))
    for s in segs:
        s['hours'] = round(segment_hours(s, at), 2)
        del s['start_ts'], s['end_ts']
    shifts = rows(con.execute(
        f"""SELECT s.code, s.work_date, s.shift_name, s.clock_in, s.clock_out, s.normal_hrs, s.ot15_hrs, s.ot3_hrs,
                  s.status, e.name_th, e.name_en, e.department
           FROM shifts s JOIN employees e ON e.code = s.code WHERE {where} ORDER BY s.work_date, s.code, s.clock_in, s.id""", args))
    return {'from': d_from, 'to': d_to, 'segments': segs, 'shifts': shifts}


def api_dashboard(con, q, body):
    data = range_data(con, q.get('from'), q.get('to'))
    data['reports'] = [{'date': r['work_date'], 'shift': r['shift'], 'updated': r['updated'],
                        'extra': (json.loads(r['data']) or {}).get('extra') or {}}
                       for r in con.execute('SELECT * FROM shift_reports WHERE work_date BETWEEN ? AND ? ORDER BY work_date, updated',
                                            (data['from'], data['to']))]
    data['plan'] = plan_rows(con, data['from'], data['to'])
    return data


def api_my_summary(con, q, body):
    e = employee(con, q.get('code'))
    month = q.get('month') or now().strftime('%Y-%m')
    try:
        first = datetime.strptime(month + '-01', '%Y-%m-%d')
    except ValueError:
        raise ApiError(400, 'Bad month')
    last = (first.replace(day=28) + timedelta(days=4)).replace(day=1) - timedelta(days=1)
    data = range_data(con, first.strftime('%Y-%m-%d'), last.strftime('%Y-%m-%d'), e['code'])
    data['month'] = month
    return data


def api_employees(con, q, body):
    return rows(con.execute('SELECT code, prefix, name_th, name_en, department, active, pin_changed '
                            'FROM employees ORDER BY active DESC, department, code'))


def api_reset_pin(con, q, body):
    code = (body.get('code') or '').strip().upper()
    with con:
        con.execute('UPDATE employees SET pin_hash = NULL, pin_changed = 0 WHERE code = ?', (code,))
        con.execute('DELETE FROM sessions WHERE code = ?', (code,))
    return api_employees(con, q, body)


def api_employee_save(con, q, body):
    code = (body.get('code') or '').strip().upper()
    if not import_employees.CODE_RE.match(code):
        raise ApiError(400, 'Code must look like OP1234 or AD1234')
    with con:
        con.execute(
            """INSERT INTO employees(code, prefix, name_th, name_en, department, active) VALUES(?,?,?,?,?,?)
               ON CONFLICT(code) DO UPDATE SET prefix=excluded.prefix, name_th=excluded.name_th,
               name_en=excluded.name_en, department=excluded.department, active=excluded.active""",
            (code, body.get('prefix', ''), body.get('name_th', ''), body.get('name_en', ''),
             body.get('department', ''), 1 if body.get('active', True) in (1, True, '1', 'true') else 0))
    return api_employees(con, q, body)


def api_import(con, q, body):
    src = employee_source_path()
    if not os.path.exists(src):
        raise ApiError(404, 'Workbook not found: %s' % src)
    n = import_employees.upsert(con, import_employees.load_employees(src))
    return {'imported': n, 'employees': api_employees(con, q, body)}


# ---------------------------------------------------------------- exports

def _name(e):
    return e['name_en'] or e['name_th']


def _split_thai(e):
    parts = (e['name_th'] or e['name_en']).split(None, 1)
    return (parts + ['', ''])[:2]


def _blank(v):
    return '' if v in (None, 0) else (round(v, 3) if isinstance(v, float) else v)


def export_rows(con, kind, d_from, d_to):
    at = now()
    ids = [r['id'] for r in con.execute(
        'SELECT id FROM shifts WHERE work_date BETWEEN ? AND ? ORDER BY work_date, code, clock_in, id', (d_from, d_to))]
    shifts = [shift_detail(con, i, at) for i in ids]
    hhmm = lambda ts: ts[11:16] if ts else ''
    if kind == 'time':
        yield ['EmployeeCode', 'Prefix', 'FirstName', 'LastName', 'DateStamp', 'Department', 'InTime', 'OutTime',
               'ShiftName', 'nWorkUnit', 'nOT1_5', 'nOT3', 'nSickLeave', 'nPersonalLeave', 'nVacation', 'Status']
        for s in shifts:
            first, last = _split_thai(s)
            yield [s['code'], s['prefix'], first, last, s['work_date'], s['department'], hhmm(s['clock_in']),
                   hhmm(s['clock_out']), s['shift_name'], s['normal_hrs'], s['ot15_hrs'], s['ot3_hrs'], 0, 0, 0,
                   s['status']]
    elif kind == 'activity':
        acts = CONFIG['activities']
        yield (['Date', 'EmployeeCode', 'Name', 'Department', 'ShiftName', 'InTime', 'OutTime', 'Normal hours',
                'OT1.5', 'OT3'] + ['%s | %s (hrs)' % (a.get('group', ''), a['en']) for a in acts] +
               ['Trips', 'Tons', 'Tons SAN', 'Tons ABS', 'Use E-order (hrs)', 'No E-order (hrs)',
                'Unassigned (hrs)', 'Status', 'Reviewed by', 'Approved by',
                'Remark'])
        for s in shifts:
            use = sum(g['hours'] for g in s['segments'] if g['eorder'] == 1)
            no = sum(g['hours'] for g in s['segments'] if g['eorder'] == 0)
            yield ([s['work_date'], s['code'], _name(s), s['department'], s['shift_name'], hhmm(s['clock_in']),
                    hhmm(s['clock_out']), s['normal_hrs'], s['ot15_hrs'], s['ot3_hrs']] +
                   [s['by_activity'].get(a['key'], 0) for a in acts] +
                   [_blank(sum(g['trips'] or 0 for g in s['segments'])),
                    _blank(sum(g['tons'] or 0 for g in s['segments'])),
                    _blank(sum(g['tons'] or 0 for g in s['segments'] if g['product'] == 'SAN')),
                    _blank(sum(g['tons'] or 0 for g in s['segments'] if g['product'] == 'ABS')),
                    round(use, 2), round(no, 2), s['unassigned_hrs'], s['status'], s['reviewed_by'],
                    s['approved_by'], s['remark']])
    elif kind == 'support':
        yield ['Date', 'OP', 'Name', 'Department', 'Support to other Site', 'Normal hours', 'OT1.5', 'OT3',
               'Total hours', 'Remark']
        for s in shifts:
            split = split_segments(s, s['segments'], at)
            sites = {}
            for g in s['segments']:
                if g['activity_key'] != 'support':
                    continue
                t = sites.setdefault(g['support_site'] or '', [0, 0, 0, []])
                for i, v in enumerate(split.get(g['id'], (0, 0, 0))):
                    t[i] += v
                if g['note']:
                    t[3].append(g['note'])
            for site, (n, o15, o3, notes) in sites.items():
                yield [s['work_date'], s['code'], _name(s), s['department'], site, round(n, 2), round(o15, 2),
                       round(o3, 2), round(n + o15 + o3, 2), '; '.join(notes)]
    elif kind == 'tp':
        # Task = 8 hours, as in the TP sheet (Fixed / Overtime columns per activity).
        yield ['Date', 'Cost center', 'Activity', 'Product', 'Fixed (tasks)', 'Overtime (tasks)',
               'Subtotal employees', 'Normal hours', 'OT hours', 'Ton', 'Trips', 'Qty', 'Qty unit', 'People']
        totals = {}
        for s in shifts:
            split = split_segments(s, s['segments'], at)
            for g in s['segments']:
                if g['id'] not in split:
                    continue
                n, o15, o3 = split[g['id']]
                t = totals.setdefault((s['work_date'], g['activity_key'], g['product'] or ''), [0, 0, 0, 0, 0, set()])
                t[0] += n
                t[1] += o15 + o3
                t[2] += g['qty'] or 0
                t[3] += g['tons'] or 0
                t[4] += g['trips'] or 0
                t[5].add(s['code'])
        order = {a['key']: i for i, a in enumerate(CONFIG['activities'])}
        for (day, key, prod), (n, ot, qty, tons, trips, people) in sorted(
                totals.items(), key=lambda kv: (kv[0][0], order.get(kv[0][1], 99), kv[0][2])):
            a = ACTIVITIES.get(key, {'en': key})
            yield [day, a.get('group', ''), a['en'], prod, round(n / 8, 4), round(ot / 8, 4), round((n + ot) / 8, 4),
                   round(n, 2), round(ot, 2), _blank(tons), _blank(trips), _blank(qty),
                   (a.get('qty') or {}).get('en', ''), len(people)]
    elif kind == 'customer':
        yield ['Date', 'OP', 'Name', 'Department', 'Customer', 'Cost center', 'Activity', 'Activity (TH)', 'Product',
               'Hours', 'Ton', 'Trips', 'Qty', 'Entries']
        for s in shifts:
            groups = {}
            for g in s['segments']:
                if not g['customer']:
                    continue
                t = groups.setdefault((g['customer'], g['activity_key'], g['product'] or ''), [0, 0, 0, 0, 0])
                t[0] += g['hours']
                t[1] += g['tons'] or 0
                t[2] += g['trips'] or 0
                t[3] += g['qty'] or 0
                t[4] += 1
            for (cust, key, prod), (h, tons, trips, qty, n) in sorted(groups.items()):
                a = ACTIVITIES.get(key, {'en': key, 'th': ''})
                yield [s['work_date'], s['code'], _name(s), s['department'], cust, a.get('group', ''), a['en'], a['th'],
                       prod, round(h, 2), _blank(tons), _blank(trips), _blank(qty), n]
    elif kind == 'raw':
        yield ['SegmentID', 'Date', 'OP', 'Name', 'Department', 'ShiftName', 'Cost center', 'Activity',
               'Activity (TH)', 'Customer', 'Support site', 'Product', 'Role', 'Batch', 'E-order', 'Start', 'End', 'Hours', 'Ton',
               'Trips', 'Qty', 'Job', 'Job no', 'Pack', 'Downtime (min)', 'Downtime', 'Note']
        for s in shifts:
            for g in s['segments']:
                a = ACTIVITIES.get(g['activity_key'], {'en': g['activity_key'], 'th': ''})
                eo = {1: 'Use', 0: 'No'}.get(g['eorder'], '')
                yield [g['id'], s['work_date'], s['code'], _name(s), s['department'], s['shift_name'],
                       a.get('group', ''), a['en'],
                       a['th'], g['customer'] or '', g['support_site'] or '', g['product'] or '', ROLES.get(g['role'], ''), g['batch'] or '', eo, g['start_ts'],
                       g['end_ts'] or '', g['hours'], _blank(g['tons']), _blank(g['trips']), _blank(g['qty']),
                       JOB_TYPES.get(g['job_type'], {}).get('en', ''), g['job_no'] or '', PACK_TYPES.get(g['pack_type'], {}).get('en', ''),
                       *_downtime_cols(g['downtime']), g['note']]
    else:
        raise ApiError(400, 'Unknown export')


def _downtime_cols(text):
    items = json.loads(text) if text else []
    return [_blank(sum(d['minutes'] for d in items) or None),
            '; '.join('%s %d min%s' % (DOWNTIME.get(d['reason'], {}).get('en', d['reason']), d['minutes'],
                                       ' (%s)' % d['note'] if d['note'] else '') for d in items)]


# ---------------------------------------------------------------- employee sign-in

SESSION_DAYS = 60
MAX_TRIES, LOCK_SECONDS = 5, 300
_fails = {}  # code -> [wrong tries, locked until]
_fails_lock = threading.Lock()


def default_pin():
    return str(CONFIG.get('default_employee_pin', '1234'))


def hash_pin(pin):
    salt = secrets.token_hex(16)
    return salt + '$' + hashlib.pbkdf2_hmac('sha256', pin.encode(), bytes.fromhex(salt), 100_000).hex()


def pin_ok(stored, pin):
    if not stored:
        return hmac.compare_digest(pin, default_pin())
    salt, digest = stored.split('$', 1)
    return hmac.compare_digest(hashlib.pbkdf2_hmac('sha256', pin.encode(), bytes.fromhex(salt), 100_000).hex(), digest)


def check_pin_format(pin):
    if not (pin.isdigit() and 4 <= len(pin) <= 6):
        raise ApiError(400, 'PIN must be 4-6 digits / PIN ต้องเป็นตัวเลข 4-6 หลัก')


def api_login(con, q, body):
    code = (body.get('code') or '').strip().upper()
    pin = str(body.get('pin') or '')
    with _fails_lock:
        tries, until = _fails.get(code, [0, 0])
        if until > time.time():
            raise ApiError(429, 'Too many wrong PINs, try again in 5 minutes / ใส่ PIN ผิดหลายครั้ง ลองใหม่ใน 5 นาที')
    e = employee(con, code)
    stored = con.execute('SELECT pin_hash FROM employees WHERE code = ?', (code,)).fetchone()['pin_hash']
    if not pin_ok(stored, pin):
        with _fails_lock:
            tries += 1
            _fails[code] = [0, time.time() + LOCK_SECONDS] if tries >= MAX_TRIES else [tries, 0]
        raise ApiError(401, 'Wrong PIN / PIN ไม่ถูกต้อง')
    with _fails_lock:
        _fails.pop(code, None)
    token = secrets.token_urlsafe(32)
    with con:
        con.execute("DELETE FROM sessions WHERE last_seen < ?", (fmt(now() - timedelta(days=SESSION_DAYS)),))
        con.execute('INSERT INTO sessions(token, code, created, last_seen) VALUES(?,?,?,?)', (token, code, fmt(now()), fmt(now())))
    return {'token': token, 'employee': e}


def session_code(con, token):
    r = con.execute('SELECT code, last_seen FROM sessions WHERE token = ?', (token or '',)).fetchone()
    if not r or parse_ts(r['last_seen']) < now() - timedelta(days=SESSION_DAYS):
        raise ApiError(401, 'Please sign in again / กรุณาเข้าสู่ระบบใหม่')
    if r['last_seen'][:10] != fmt(now())[:10]:
        with con:
            con.execute('UPDATE sessions SET last_seen = ? WHERE token = ?', (fmt(now()), token))
    return r['code']


def api_logout(con, q, body):
    with con:
        con.execute('DELETE FROM sessions WHERE token = ?', (body.get('token'),))
    return {'ok': True}


def api_change_pin(con, q, body):
    code = body['code']
    old, new = str(body.get('old_pin') or ''), str(body.get('new_pin') or '')
    stored = con.execute('SELECT pin_hash FROM employees WHERE code = ?', (code,)).fetchone()['pin_hash']
    if not pin_ok(stored, old):
        raise ApiError(400, 'Current PIN is wrong / PIN เดิมไม่ถูกต้อง')
    check_pin_format(new)
    if new == default_pin():
        raise ApiError(400, 'Choose a PIN other than %s / ห้ามใช้ %s' % (default_pin(), default_pin()))
    with con:
        con.execute('UPDATE employees SET pin_hash = ?, pin_changed = 1 WHERE code = ?', (hash_pin(new), code))
        con.execute('DELETE FROM sessions WHERE code = ? AND token != ?', (code, body.get('token')))
    return {'ok': True}


def api_session(con, q, body):
    e = employee(con, q['code'])
    changed = con.execute('SELECT pin_changed FROM employees WHERE code = ?', (e['code'],)).fetchone()[0]
    return {'employee': e, 'must_change_pin': not changed}


# ---------------------------------------------------------------- HTTP

# Employee endpoints: the signed-in code comes from the session token, never from the request.
EMP_GET = {'/api/me': api_me, '/api/me/summary': api_my_summary, '/api/session': api_session, '/api/plan': api_plan}
EMP_POST = {'/api/entry': api_entry, '/api/entry/delete': api_entry_delete, '/api/day/shift': api_day_shift,
            '/api/pin': api_change_pin, '/api/logout': api_logout}
ADMIN_GET = {'/api/admin/board': api_board, '/api/admin/shift': api_shift_get,
             '/api/admin/report': api_report_get, '/api/admin/employees': api_employees,
             '/api/admin/dashboard': api_dashboard, '/api/admin/plan': api_plan_admin}
ADMIN_POST = {'/api/admin/shift': api_shift_save, '/api/admin/shift/new': api_shift_new,
              '/api/admin/shift/delete': api_shift_delete, '/api/admin/segment': api_segment_save,
              '/api/admin/segment/delete': api_segment_delete, '/api/admin/report': api_report_save,
              '/api/admin/employee': api_employee_save, '/api/admin/import': api_import,
              '/api/admin/employee/reset_pin': api_reset_pin, '/api/admin/plan/import': api_plan_import,
              '/api/admin/plan/release': api_plan_release, '/api/admin/recalc': api_recalc}


class Handler(BaseHTTPRequestHandler):
    server_version = 'MDC10Activity/1.0'

    def log_message(self, fmt_, *args):
        sys.stderr.write('%s  %s\n' % (self.log_date_time_string(), fmt_ % args))

    def _send(self, status, payload, ctype='application/json; charset=utf-8', extra=None):
        data = payload if isinstance(payload, bytes) else json.dumps(payload, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def _is_admin(self, q):
        pin = self.headers.get('X-Admin-Pin') or q.get('pin') or ''
        return hmac.compare_digest(str(pin), str(CONFIG['admin_pin']))

    def _dispatch(self, method):
        url = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(url.query).items()}
        path = url.path.rstrip('/') or '/'
        if not path.startswith('/api/'):
            return self._static(path) if method == 'GET' else self._send(405, {'error': 'Method not allowed'})
        body = {}
        if method == 'POST':
            length = int(self.headers.get('Content-Length') or 0)
            try:
                body = json.loads(self.rfile.read(length) or b'{}')
            except ValueError:
                return self._send(400, {'error': 'Invalid JSON'})
        con = connect()
        try:
            if path == '/api/config':
                return self._send(200, {'site_name': CONFIG['site_name'], 'activities': CONFIG['activities'],
                                        'support_sites': CONFIG['support_sites'],
                                        'customers': CONFIG['customers'], 'work_types': CONFIG['work_types'], 'shifts': CONFIG['shifts'],
                                        'downtime_reasons': CONFIG['downtime_reasons'],
                                        'job_types': CONFIG['job_types'], 'pack_types': CONFIG['pack_types'],
                                        'attendance_departments': CONFIG.get('attendance_departments', []),
                                        'now': fmt(now())})
            if path == '/api/employees' and method == 'GET':
                return self._send(200, rows(con.execute(
                    'SELECT code, name_th, name_en, department FROM employees WHERE active = 1 ORDER BY code')))
            emp = EMP_GET if method == 'GET' else EMP_POST
            admin = ADMIN_GET if method == 'GET' else ADMIN_POST
            if path == '/api/login' and method == 'POST':
                result = api_login(con, q, body)
            elif path in emp:
                token = self.headers.get('X-Token') or ''
                q['code'] = body['code'] = session_code(con, token)
                body['token'] = token
                result = emp[path](con, q, body)
            elif path == '/api/admin/login':
                if not self._is_admin(q):
                    raise ApiError(401, 'Wrong PIN / รหัสไม่ถูกต้อง')
                result = {'ok': True}
            elif path == '/api/admin/export' and method == 'GET':
                if not self._is_admin(q):
                    raise ApiError(401, 'Wrong PIN')
                return self._export(con, q)
            elif path in admin:
                if not self._is_admin(q):
                    raise ApiError(401, 'Wrong PIN / รหัสไม่ถูกต้อง')
                result = admin[path](con, q, body)
            else:
                raise ApiError(404, 'Not found')
            if isinstance(result, dict):
                result.setdefault('now', fmt(now()))
            self._send(200, result)
        except ApiError as e:
            self._send(e.status, {'error': e.message})
        except (ValueError, TypeError, KeyError) as e:
            self._send(400, {'error': 'Bad request: %s' % e})
        finally:
            con.close()

    def _export(self, con, q):
        kind = q.get('kind', 'time')
        d_from = q.get('from') or now().strftime('%Y-%m-%d')
        d_to = q.get('to') or d_from
        buf = io.StringIO()
        writer = csv.writer(buf)
        for r in export_rows(con, kind, d_from, d_to):
            writer.writerow(r)
        name = 'MDC10_%s_%s_to_%s.csv' % (kind, d_from, d_to)
        self._send(200, ('﻿' + buf.getvalue()).encode('utf-8'), 'text/csv; charset=utf-8',
                   {'Content-Disposition': 'attachment; filename="%s"' % name})

    def _static(self, path):
        if path in ('/', ''):
            path = '/index.html'
        elif path == '/admin':
            path = '/admin.html'
        full = os.path.realpath(os.path.join(STATIC, path.lstrip('/')))
        if not full.startswith(os.path.realpath(STATIC) + os.sep) or not os.path.isfile(full):
            return self._send(404, b'Not found', 'text/plain')
        ctype = mimetypes.guess_type(full)[0] or 'application/octet-stream'
        if ctype.startswith('text/') or ctype.endswith('javascript'):
            ctype += '; charset=utf-8'
        with open(full, 'rb') as f:
            self._send(200, f.read(), ctype)

    def do_GET(self):
        self._dispatch('GET')

    def do_POST(self):
        self._dispatch('POST')


def lan_ip():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(('10.255.255.255', 1))
        return s.getsockname()[0]
    except OSError:
        return '127.0.0.1'
    finally:
        s.close()


def main():
    init_db()
    port = int(os.environ.get('PORT') or CONFIG['port'])
    httpd = ThreadingHTTPServer(('0.0.0.0', port), Handler)
    ip = lan_ip()
    print('MDC10 Activity app running.')
    print('  Employees : http://%s:%d/' % (ip, port))
    print('  Supervisor: http://%s:%d/admin  (PIN in config.json)' % (ip, port))
    print('Press Ctrl+C to stop.')
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print('\nStopped.')


if __name__ == '__main__':
    main()
