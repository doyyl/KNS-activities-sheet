"""Copy the office SQLite data into a SQL file that loads it into Supabase.

    python3 tools/export_data.py            -> supabase/migrations/<time>_import_data.sql

Run it just before switching over, so the cloud starts with the latest records.
Sessions are not copied: everyone signs in again (their PINs are kept).
"""
import os
import sqlite3
import sys
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, '..', '..', 'app', 'data', 'activity.db')
TABLES = {
    'employees': ['code', 'prefix', 'name_th', 'name_en', 'department', 'active', 'pin_hash', 'pin_changed'],
    'shifts': ['id', 'code', 'work_date', 'shift_name', 'clock_in', 'clock_out', 'normal_hrs', 'ot15_hrs', 'ot3_hrs',
               'hours_locked', 'remark', 'reviewed_by', 'approved_by', 'status'],
    'activities': ['id', 'shift_id', 'activity_key', 'customer', 'support_site', 'eorder', 'start_ts', 'end_ts', 'qty',
                   'note', 'trips', 'product', 'tons', 'batch', 'downtime', 'role', 'job_type', 'job_no', 'pack_type'],
    'shift_reports': ['work_date', 'shift', 'data', 'updated'],
    'packing_plan': ['batch', 'plan_date', 'eta', 'line', 'order_no', 'material', 'description', 'product', 'silo',
                     'trip_no', 'weight_kg', 'vanbox', 'cleaning', 'released', 'closed', 'source', 'updated'],
}


def lit(v):
    if v is None:
        return 'NULL'
    if isinstance(v, (int, float)):
        return repr(v)
    return "'" + str(v).replace("'", "''") + "'"


def main():
    con = sqlite3.connect(SRC)
    out = ['-- Data copied from the office app on %s' % datetime.now().strftime('%Y-%m-%d %H:%M'), 'BEGIN;']
    counts = {}
    for table, cols in TABLES.items():
        rows = con.execute('SELECT %s FROM %s' % (', '.join(cols), table)).fetchall()
        counts[table] = len(rows)
        for r in rows:
            out.append('INSERT INTO %s(%s) VALUES(%s) ON CONFLICT DO NOTHING;' % (table, ', '.join(cols), ', '.join(lit(v) for v in r)))
    for table in ('shifts', 'activities'):
        out.append("SELECT setval(pg_get_serial_sequence('%s', 'id'), COALESCE((SELECT MAX(id) FROM %s), 0) + 1, false);" % (table, table))
    out.append('COMMIT;')
    name = os.path.join(HERE, '..', 'supabase', 'migrations', datetime.now().strftime('%Y%m%d%H%M%S') + '_import_data.sql')
    with open(name, 'w', encoding='utf-8') as f:
        f.write('\n'.join(out) + '\n')
    print('Wrote %s' % os.path.normpath(name))
    for t, n in counts.items():
        print('  %-14s %d rows' % (t, n))


if __name__ == '__main__':
    main()
