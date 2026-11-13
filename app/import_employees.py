#!/usr/bin/env python3
"""Import employees from the Time Styrenix Offsite workbook into the app database.

Reads the "Master" sheet (code, English name, department) and "Sheet1"
(code, Thai prefix/first/last name, department) using only the standard library.

Usage:  python3 import_employees.py [path/to/workbook.xlsx]
"""
import os
import re
import sys
import zipfile
import xml.etree.ElementTree as ET

NS = {
    'm': 'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
    'r': 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
}
CODE_RE = re.compile(r'^[A-Z]{2}\d+$')


def _col_index(ref):
    n = 0
    for ch in re.match(r'[A-Z]+', ref).group():
        n = n * 26 + ord(ch) - 64
    return n - 1


def read_xlsx(path):
    """Return {sheet_name: [[cell values...], ...]} for every sheet."""
    z = zipfile.ZipFile(path)
    shared = []
    if 'xl/sharedStrings.xml' in z.namelist():
        for si in ET.fromstring(z.read('xl/sharedStrings.xml')).findall('m:si', NS):
            shared.append(''.join(t.text or '' for t in si.iter('{%s}t' % NS['m'])))
    wb = ET.fromstring(z.read('xl/workbook.xml'))
    rels = ET.fromstring(z.read('xl/_rels/workbook.xml.rels'))
    targets = {r.get('Id'): r.get('Target') for r in rels}
    sheets = {}
    for sh in wb.find('m:sheets', NS):
        target = targets[sh.get('{%s}id' % NS['r'])].lstrip('/')
        if not target.startswith('xl/'):
            target = 'xl/' + target
        rows = []
        for row in ET.fromstring(z.read(target)).find('m:sheetData', NS):
            vals = {}
            for c in row:
                v = c.find('m:v', NS)
                if v is not None:
                    vals[_col_index(c.get('r'))] = shared[int(v.text)] if c.get('t') == 's' else v.text
                else:
                    inline = c.find('m:is', NS)
                    if inline is not None:
                        vals[_col_index(c.get('r'))] = ''.join(t.text or '' for t in inline.iter('{%s}t' % NS['m']))
            width = max(vals) + 1 if vals else 0
            rows.append([(vals.get(i) or '').strip() for i in range(width)])
        sheets[sh.get('name')] = rows
    return sheets


def _cell(row, i):
    return row[i] if i < len(row) else ''


def load_employees(path):
    """Merge Master + Sheet1 into a list of employee dicts keyed by code."""
    sheets = read_xlsx(path)
    emps = {}
    for row in sheets.get('Master', []):
        code = _cell(row, 0).upper()
        if not CODE_RE.match(code):
            continue
        name = _cell(row, 2)
        emps[code] = {
            'code': code, 'prefix': '', 'name_th': '',
            'name_en': '' if name.startswith('#') else re.sub(r'\s+', ' ', name),
            'department': _cell(row, 3),
        }
    for row in sheets.get('Sheet1', [])[1:]:
        code = _cell(row, 0).upper()
        if not CODE_RE.match(code):
            continue
        e = emps.setdefault(code, {'code': code, 'prefix': '', 'name_th': '', 'name_en': '', 'department': ''})
        e['prefix'] = _cell(row, 1) or e['prefix']
        thai = ' '.join(p for p in (_cell(row, 2), _cell(row, 3)) if p)
        e['name_th'] = thai or e['name_th']
        e['department'] = e['department'] or _cell(row, 5)
    return list(emps.values())


def upsert(con, emps):
    """Insert new employees; refresh names/department of existing ones without touching 'active'."""
    with con:
        for e in emps:
            con.execute(
                """INSERT INTO employees(code, prefix, name_th, name_en, department, active)
                   VALUES(:code, :prefix, :name_th, :name_en, :department, 1)
                   ON CONFLICT(code) DO UPDATE SET
                     prefix     = CASE WHEN excluded.prefix     <> '' THEN excluded.prefix     ELSE prefix     END,
                     name_th    = CASE WHEN excluded.name_th    <> '' THEN excluded.name_th    ELSE name_th    END,
                     name_en    = CASE WHEN excluded.name_en    <> '' THEN excluded.name_en    ELSE name_en    END,
                     department = CASE WHEN excluded.department <> '' THEN excluded.department ELSE department END""",
                e)
    return len(emps)


def main():
    import server  # imported here to avoid a circular import at module load
    path = sys.argv[1] if len(sys.argv) > 1 else server.employee_source_path()
    if not os.path.exists(path):
        sys.exit('Workbook not found: %s' % path)
    con = server.connect()
    con.executescript(server.SCHEMA)
    n = upsert(con, load_employees(path))
    total = con.execute('SELECT COUNT(*) FROM employees').fetchone()[0]
    print('Imported %d employees from %s (database now has %d).' % (n, os.path.basename(path), total))


if __name__ == '__main__':
    main()
