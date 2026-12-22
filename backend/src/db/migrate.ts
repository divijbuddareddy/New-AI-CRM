import { Db } from './db';
import { migrations } from './migrations';

export async function migrate(db: Db, log = console.log) {
  await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  const applied = new Set((await db.query<{ id: string }>('SELECT id FROM schema_migrations')).map((r) => r.id));
  for (const m of migrations) {
    if (applied.has(m.id)) continue;
    await db.tx(async () => {
      for (const stmt of splitSql(m.sql)) await db.query(stmt);
      await db.query('INSERT INTO schema_migrations (id) VALUES (?)', [m.id]);
    });
    log(`[migrate] applied ${m.id}`);
  }
}

/** Split a migration into statements (no semicolons inside our DDL strings). */
function splitSql(sql: string) {
  return sql
    .split(/;\s*\n/)
    .map((s) =>
      s
        .split('\n')
        .filter((l) => !l.trim().startsWith('--'))
        .join('\n')
        .trim(),
    )
    .filter(Boolean);
}
