# MDC10 Activity app: cloud version (Supabase + Vercel)

This version runs the same app on the internet, so you don't need the office computer.

- **Supabase** stores the data (Postgres) and runs the API as one Edge Function, `api`.
- **Vercel** hosts the web pages and forwards `/api/...` to that function, so the pages work unchanged.

```
phone/PC ──► Vercel (web/)  ──/api/*──►  Supabase Edge Function "api"  ──►  Supabase Postgres
```

| Folder | What it is |
|---|---|
| `web/` | The pages (copied from `app/static`) plus `vercel.json` (the `/api` forwarding) |
| `supabase/functions/api/` | `handler.ts` is the API, a port of `app/server.py` with the same rules and JSON. `index.ts` connects it to Postgres. `config.json` holds the activities, customers and shifts. |
| `supabase/migrations/` | Database tables. Row Level Security is on, so the public key can't read anything. |
| `tools/sync.sh` | Copies changes made in `app/static` or `app/config.json` into this folder |
| `tools/export_data.py` | Copies the office data (`app/data/activity.db`) into a SQL file for Supabase |

## Differences from the office version

- The supervisor password is the Supabase secret `ADMIN_PIN`, not `admin_pin` in config.json. Use a long password, because the site is on the internet.
- After 10 wrong supervisor passwords, supervisor sign-in locks for 5 minutes. After 5 wrong employee PINs, that employee locks for 5 minutes.
- There is no Excel re-import button. Add and edit employees on the Employees tab.
- Times use Bangkok time (`TZ_OFFSET_HOURS`, default 7).

## Deploy (first time)

All commands run from this `cloud` folder. You don't need to install anything: `npx` downloads the tools.

1. **Sign in (each opens a browser):**
   ```bash
   npx supabase login
   npx vercel login
   ```
2. **Create the Supabase project**, e.g. in the dashboard: region *Southeast Asia (Singapore)*. Keep the database password.
3. **Link and create the tables:**
   ```bash
   npx supabase link --project-ref <project-ref>
   npx supabase db push
   ```
4. **Set the supervisor password and deploy the API:**
   ```bash
   npx supabase secrets set ADMIN_PIN='<long supervisor password>'
   npx supabase functions deploy api --no-verify-jwt
   ```
5. **Point the web pages at the project.** In `web/vercel.json`, replace `SUPABASE_PROJECT_REF` with `<project-ref>`. Then:
   ```bash
   cd web && npx vercel deploy --prod
   ```
6. **Move the office data across.** Do this when nobody is recording, right before switching:
   ```bash
   python3 tools/export_data.py      # writes supabase/migrations/<time>_import_data.sql
   npx supabase db push
   ```
   Employees keep their PINs but sign in once more. Stop using the office app after this.

## Daily packing plan sync

Every day at 06:30, 09:00 and 20:00 (Bangkok), a Claude cloud scheduled task downloads the monthly "Vanbox planning" workbooks from SharePoint (through the Microsoft
365 connector) and runs `python3 app/tools/plan_import.py --daily <workbooks> --url https://mdc10-activity.vercel.app`.

- `--months` prints which monthly workbooks are needed today. Around a month end that is two.
- Only the plan from 3 days ago onwards is replaced. Stars and closed boxes stay. If a workbook is missing or its
  columns changed, nothing is imported.
- It signs in with `PLAN_SYNC_KEY`, which can only import the plan. The same value is set as a Supabase secret and as an
  environment variable of the Claude cloud environment. To stop the sync's access, unset the Supabase secret.
- The **Update plan** button still works for an update during the day.

## Changing things later

- **Pages or config.json:** edit them in `app/`, run `tools/sync.sh`, then:
  - pages: `cd web && npx vercel deploy --prod`
  - config.json: `npx supabase functions deploy api --no-verify-jwt`
- **API rules:** change both `app/server.py` and `supabase/functions/api/handler.ts`, so the two versions stay the same.
