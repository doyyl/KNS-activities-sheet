// Supabase Edge Function entry: connects handler.ts to the project's Postgres database.
import postgres from 'npm:postgres@3.4.5';
import { handle, type Db } from './handler.ts';

// SUPABASE_DB_URL is provided to every Edge Function; prepare:false works through the connection pooler.
const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, { prepare: false, max: 3 });

function wrap(s: any): Db {
  return {
    q: (text, params = []) => s.unsafe(text, params as any[]),
    tx: (fn) => sql.begin((t: any) => fn(wrap(t))) as any,
  };
}
const db = wrap(sql);
const env = {
  adminPin: Deno.env.get('ADMIN_PIN') || '',
  planKey: Deno.env.get('PLAN_SYNC_KEY') || '',
  tzOffsetHours: Number(Deno.env.get('TZ_OFFSET_HOURS') || 7),
};

Deno.serve((req) => handle(req, db, env));
