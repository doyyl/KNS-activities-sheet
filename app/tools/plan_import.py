"""Load the packing plan (van box trips) from the "Master data" sheet of the monthly Vanbox planning workbook.

    python3 tools/plan_import.py master.tsv                                    # check only: prints the trips found
    python3 tools/plan_import.py master.tsv --url http://localhost:8080 --pin 1234
    python3 tools/plan_import.py master.tsv --url https://mdc10-activity.vercel.app --pin-file ../cloud/.secrets.env
    python3 tools/plan_import.py --months                                      # which monthly workbooks the daily sync needs
    python3 tools/plan_import.py --daily dec.xlsx jan.xlsx --url https://...   # daily sync; key from $PLAN_SYNC_KEY

master.tsv is the sheet's rows, tab separated (header row included). Each van box trip with a "Date Load" becomes one
plan line; rows without one (unscheduled orders, "Fill Silo" bulk, "pack onsite") are left out. The plan for the
dates in the file is replaced; packing already recorded against a batch keeps its link.

.xlsx workbooks are read directly (standard library only). With --daily, give the workbooks oldest month first: they
are merged (the later file wins for a batch), and only the plan from 3 days ago onwards is replaced, so history stays.
"""
import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from datetime import datetime, timedelta

THAI_MONTHS = {'ม.ค.': 1, 'ก.พ.': 2, 'มี.ค.': 3, 'เม.ย.': 4, 'พ.ค.': 5, 'มิ.ย.': 6,
               'ก.ค.': 7, 'ส.ค.': 8, 'ก.ย.': 9, 'ต.ค.': 10, 'พ.ย.': 11, 'ธ.ค.': 12}
COLS = {'line': 'Production line', 'order': 'Order', 'material': 'Material Number', 'desc': 'Material description',
        'batch': 'Batch', 'eta': 'ETA Vanbox', 'silo': 'Silo', 'trip': 'VB Trip no.', 'weight': 'Weight',
        'month': 'Month', 'day': 'Date Load', 'vanbox': 'Vanbox number', 'cleaning': 'Check Vanbox cleanning'}


DAYS_BACK = 3     # same as plan_days_back in config.json: older plan days are history
DAYS_AHEAD = 10   # from this many days before a month starts, its workbook is wanted too
MAX_AHEAD = 100   # a load date further away than this is a typing mistake in the workbook
NS = '{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'
REL_ID = '{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id'


def product_of(desc):
    d = desc.upper()
    return 'SAN' if 'ABSOLAN' in d else 'ABS' if 'ABSOLAC' in d else ''


def number(v):
    v = (v or '').replace(',', '').strip()
    return float(v) if re.fullmatch(r'-?\d+(\.\d+)?', v) else None


def col_index(ref):
    n = 0
    for c in re.match('[A-Z]+', ref).group():
        n = n * 26 + ord(c) - 64
    return n - 1


def read_xlsx(path):
    """Rows of the "Master data" sheet as lists of text, from its header row on."""
    with zipfile.ZipFile(path) as z:
        rels = {r.get('Id'): r.get('Target') for r in ET.fromstring(z.read('xl/_rels/workbook.xml.rels'))}
        sheets = {s.get('name').strip().lower(): rels[s.get(REL_ID)]
                  for s in ET.fromstring(z.read('xl/workbook.xml')).iter(NS + 'sheet')}
        if 'master data' not in sheets:
            raise ValueError('no "Master data" sheet')
        target = sheets['master data']
        sheet = ET.fromstring(z.read(target.lstrip('/') if target.startswith('/') else 'xl/' + target))
        shared = []
        if 'xl/sharedStrings.xml' in z.namelist():
            # Text runs only: <rPh> holds phonetic hints, not cell text.
            for si in ET.fromstring(z.read('xl/sharedStrings.xml')):
                shared.append(''.join(t.text or '' for t in si.findall(NS + 't') + si.findall(NS + 'r/' + NS + 't')))
    out = []
    for row in sheet.iter(NS + 'row'):
        cells = []
        for c in row.iter(NS + 'c'):
            v, kind = c.find(NS + 'v'), c.get('t')
            if kind == 'inlineStr':
                text = ''.join(t.text or '' for t in c.iter(NS + 't'))
            elif v is None or kind == 'e':
                continue
            else:
                text = shared[int(v.text)] if kind == 's' else v.text or ''
            i = col_index(c.get('r'))
            cells += [''] * (i + 1 - len(cells))
            cells[i] = text
        out.append(cells)
    for i, cells in enumerate(out):
        names = [c.strip() for c in cells]
        if 'Production line' in names and 'Batch' in names:
            return out[i:]
    raise ValueError('header row with "Production line" not found')


def eta_of(v):
    """An Excel date number, or text like "11/3/26 19:00"; to the minute."""
    if re.fullmatch(r'\d+(\.\d+)?', v) and float(v) > 1:
        return (datetime(1899, 12, 30) + timedelta(seconds=round(float(v) * 86400))).replace(second=0)
    try:
        return datetime.strptime(v, '%m/%d/%y %H:%M')
    except ValueError:
        return None


def parse(path):
    if path.lower().endswith('.xlsx'):
        lines = read_xlsx(path)
    else:
        lines = [l.rstrip('\n').split('\t') for l in open(path, encoding='utf-8') if l.strip()]
    head = [' '.join(h.split()) for h in lines[0]]  # some headers have a line break inside
    missing = [v for v in COLS.values() if v not in head]
    if missing:
        raise ValueError('column not found: %s' % ', '.join(missing))
    idx = {k: head.index(v) for k, v in COLS.items()}
    rows, skipped = [], []
    for cells in lines[1:]:
        cells += [''] * (len(head) - len(cells))
        get = lambda k: cells[idx[k]].strip()
        eta = eta_of(get('eta'))
        month, day = THAI_MONTHS.get(get('month')), number(get('day'))
        if not (get('line') and get('batch') and eta and month and day):
            if get('batch'):
                skipped.append(get('batch'))
            continue
        year = eta.year + (1 if month < eta.month and eta.month == 12 else 0)
        rows.append({
            'plan_date': '%04d-%02d-%02d' % (year, month, int(day)), 'eta': eta.strftime('%Y-%m-%d %H:%M:%S'),
            'line': get('line'), 'order_no': get('order'), 'material': get('material'), 'description': get('desc'),
            'batch': get('batch'), 'product': product_of(get('desc')), 'silo': get('silo'),
            'trip_no': int(number(get('trip')) or 0) or None, 'weight_kg': number(get('weight')),
            'vanbox': get('vanbox'), 'cleaning': get('cleaning'),
        })
    return rows, skipped


def bangkok_today():
    return (datetime.utcnow() + timedelta(hours=7)).replace(hour=0, minute=0, second=0, microsecond=0)


def months_needed(today):
    """(year, month, required) of the workbooks the daily sync reads, oldest first. A coming month may not exist yet."""
    out, d, last = [], today - timedelta(days=DAYS_BACK), today + timedelta(days=DAYS_AHEAD)
    while (d.year, d.month) <= (last.year, last.month):
        out.append((d.year, d.month, (d.year, d.month) <= (today.year, today.month)))
        d = (d.replace(day=1) + timedelta(days=32)).replace(day=1)
    return out


def merge_daily(parsed, today):
    """Merge the monthly workbooks. Returns rows, from, to: the part of the plan that the daily sync replaces."""
    by_batch = {}
    for rows in parsed:
        if not rows:
            raise ValueError('a workbook has no van box trips with a Date Load')
        for r in rows:
            by_batch[r['batch']] = r
    d_from = (today - timedelta(days=DAYS_BACK)).strftime('%Y-%m-%d')
    limit = (today + timedelta(days=MAX_AHEAD)).strftime('%Y-%m-%d')
    far = [r for r in by_batch.values() if r['plan_date'] > limit]
    if far:
        raise ValueError('load date looks wrong: %s' % ', '.join('%s %s' % (r['batch'], r['plan_date']) for r in far))
    rows = [r for r in by_batch.values() if r['plan_date'] >= d_from]
    if not rows:
        raise ValueError('no van box trips from %s on' % d_from)
    # To the end of this month at least, so a box taken off the last days of the plan goes away too.
    month_end = (today.replace(day=1) + timedelta(days=32)).replace(day=1) - timedelta(days=1)
    return rows, d_from, max(month_end.strftime('%Y-%m-%d'), max(r['plan_date'] for r in rows))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('files', nargs='*', metavar='file', help='.xlsx workbook or .tsv of the Master data sheet')
    ap.add_argument('--daily', action='store_true', help='merge the monthly workbooks and replace only the current plan')
    ap.add_argument('--months', action='store_true', help='print the monthly workbooks that --daily needs today')
    ap.add_argument('--url')
    ap.add_argument('--pin')
    ap.add_argument('--pin-file', help='env file with ADMIN_PIN=...')
    ap.add_argument('--source', default='Vanbox planning - Master data')
    a = ap.parse_args()
    today = bangkok_today()
    if a.months:
        for y, m, required in months_needed(today):
            print('%04d-%02d %s' % (y, m, 'required' if required else 'if it exists'))
        return
    if not a.files or (len(a.files) > 1 and not a.daily):
        ap.error('give one file, or several with --daily')
    parsed, skipped = [], []
    for f in a.files:
        try:
            rows, left = parse(f)
        except (OSError, ValueError, KeyError, zipfile.BadZipFile, ET.ParseError) as e:
            sys.exit('Nothing imported. %s: %s' % (os.path.basename(f), e))
        parsed.append(rows)
        skipped += left
    if a.daily:
        need = sum(required for _, _, required in months_needed(today))
        if len(a.files) < need:
            sys.exit('Nothing imported. %d monthly workbooks are required today, got %d (see --months)' % (need, len(a.files)))
        try:
            rows, d_from, d_to = merge_daily(parsed, today)
        except ValueError as e:
            sys.exit('Nothing imported. %s' % e)
    else:
        rows = parsed[0]
        if not rows:
            sys.exit('Nothing imported. No van box trips with a Date Load found')
        days = sorted(r['plan_date'] for r in rows)
        d_from, d_to = days[0], days[-1]
    print('%d van box trips, %s to %s, %.1f t' % (len(rows), d_from, d_to, sum(r['weight_kg'] or 0 for r in rows) / 1000))
    print('Left out (no Date Load): %s' % (', '.join(skipped) or '-'))
    if not a.url:
        for r in rows:
            print('  %s  %s  %-6s %-4s %-22s %6.0f kg  %s' % (r['plan_date'], r['eta'][5:16], r['line'], r['product'],
                                                             r['batch'], r['weight_kg'] or 0, r['vanbox']))
        return
    pin = a.pin
    if a.pin_file:
        pin = dict(l.strip().split('=', 1) for l in open(a.pin_file) if '=' in l and not l.startswith('#'))['ADMIN_PIN']
    key = os.environ.get('PLAN_SYNC_KEY')
    if not (pin or key):
        sys.exit('Nothing imported. Set PLAN_SYNC_KEY, or give --pin / --pin-file')
    auth = {'X-Admin-Pin': pin} if pin else {'X-Plan-Key': key}
    body = json.dumps({'from': d_from, 'to': d_to, 'source': a.source, 'rows': rows}).encode()
    req = urllib.request.Request(a.url.rstrip('/') + '/api/admin/plan/import', body, {'Content-Type': 'application/json', **auth})
    try:
        r = json.load(urllib.request.urlopen(req, timeout=60))
    except urllib.error.HTTPError as e:
        sys.exit('Import failed: %s' % e.read().decode())
    except urllib.error.URLError as e:
        sys.exit('Import failed, could not reach the app: %s' % e.reason)
    print('Imported: %d trips (%d removed from the old plan)' % (r['imported'], r['removed']))


if __name__ == '__main__':
    main()
