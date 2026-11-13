#!/bin/sh
# Copy the office app's pages and settings into the cloud project (run after changing app/static or app/config.json).
set -e
HERE="$(cd "$(dirname "$0")/.." && pwd)"
APP="$HERE/../app"
cp "$APP"/static/*.html "$APP"/static/*.js "$APP"/static/*.css "$HERE/web/"
python3 - "$APP/config.json" "$HERE/supabase/functions/api/config.json" <<'PY'
import json, sys
c = json.load(open(sys.argv[1], encoding='utf-8'))
for k in ('admin_pin', 'port', 'employee_source'):  # office-only settings; the cloud password is the ADMIN_PIN secret
    c.pop(k, None)
json.dump(c, open(sys.argv[2], 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
PY
echo "Synced web/ and supabase/functions/api/config.json"
