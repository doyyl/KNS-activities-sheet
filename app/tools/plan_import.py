"""Load the packing plan (van box trips) from the "Master data" sheet of the monthly Vanbox planning workbook.

    python3 tools/plan_import.py master.tsv                                    # check only: prints the trips found
    python3 tools/plan_import.py master.tsv --url http://localhost:8080 --pin 1234
    python3 tools/plan_import.py master.tsv --url https://mdc10-activity.vercel.app --pin-file ../cloud/.secrets.env

master.tsv is the sheet's rows, tab separated (header row included). Each van box trip with a "Date Load" becomes one
plan line; rows without one (unscheduled orders, "Fill Silo" bulk, "pack onsite") are left out. The plan for the
dates in the file is replaced; packing already recorded against a batch keeps its link.
"""
import argparse
import json
import re
import sys
import urllib.error
import urllib.request
from datetime import datetime

THAI_MONTHS = {'ม.ค.': 1, 'ก.พ.': 2, 'มี.ค.': 3, 'เม.ย.': 4, 'พ.ค.': 5, 'มิ.ย.': 6,
               'ก.ค.': 7, 'ส.ค.': 8, 'ก.ย.': 9, 'ต.ค.': 10, 'พ.ย.': 11, 'ธ.ค.': 12}
COLS = {'line': 'Production line', 'order': 'Order', 'material': 'Material Number', 'desc': 'Material description',
        'batch': 'Batch', 'eta': 'ETA Vanbox', 'silo': 'Silo', 'trip': 'VB Trip no.', 'weight': 'Weight',
        'month': 'Month', 'day': 'Date Load', 'vanbox': 'Vanbox number', 'cleaning': 'Check Vanbox cleanning'}


def product_of(desc):
    d = desc.upper()
    return 'SAN' if 'ABSOLAN' in d else 'ABS' if 'ABSOLAC' in d else ''


def number(v):
    v = (v or '').replace(',', '').strip()
    return float(v) if re.fullmatch(r'-?\d+(\.\d+)?', v) else None


def parse(path):
    lines = [l.rstrip('\n').split('\t') for l in open(path, encoding='utf-8') if l.strip()]
    head = [h.strip() for h in lines[0]]
    idx = {k: head.index(v) for k, v in COLS.items()}
    rows, skipped = [], []
    for cells in lines[1:]:
        cells += [''] * (len(head) - len(cells))
        get = lambda k: cells[idx[k]].strip()
        try:
            eta = datetime.strptime(get('eta'), '%m/%d/%y %H:%M')
        except ValueError:
            eta = None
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


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('tsv')
    ap.add_argument('--url')
    ap.add_argument('--pin')
    ap.add_argument('--pin-file', help='env file with ADMIN_PIN=...')
    ap.add_argument('--source', default='Vanbox planning - Master data')
    a = ap.parse_args()
    rows, skipped = parse(a.tsv)
    days = sorted({r['plan_date'] for r in rows})
    print('%d van box trips, %s to %s, %.1f t' % (len(rows), days[0], days[-1], sum(r['weight_kg'] or 0 for r in rows) / 1000))
    print('Left out (no Date Load): %s' % (', '.join(skipped) or '-'))
    if not a.url:
        for r in rows:
            print('  %s  %s  %-6s %-4s %-22s %6.0f kg  %s' % (r['plan_date'], r['eta'][5:16], r['line'], r['product'],
                                                             r['batch'], r['weight_kg'] or 0, r['vanbox']))
        return
    pin = a.pin
    if a.pin_file:
        pin = dict(l.strip().split('=', 1) for l in open(a.pin_file) if '=' in l and not l.startswith('#'))['ADMIN_PIN']
    body = json.dumps({'from': days[0], 'to': days[-1], 'source': a.source, 'rows': rows}).encode()
    req = urllib.request.Request(a.url.rstrip('/') + '/api/admin/plan/import', body,
                                 {'Content-Type': 'application/json', 'X-Admin-Pin': pin})
    try:
        r = json.load(urllib.request.urlopen(req))
    except urllib.error.HTTPError as e:
        sys.exit('Import failed: %s' % e.read().decode())
    print('Imported: %d trips (%d removed from the old plan)' % (r['imported'], r['removed']))


if __name__ == '__main__':
    main()
