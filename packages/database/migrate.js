import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { db, one, transaction } from './index.js';
const directory = new URL('./migrations/', import.meta.url);
try {
  await transaction(async cx => {
    await cx.query('SELECT pg_advisory_xact_lock(475218888)');
    await cx.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz DEFAULT now())');
    for (const name of (await readdir(directory)).filter(name => /^\d+\.sql$/.test(name)).sort()) {
      const sql = await readFile(new URL(name, directory), 'utf8');
      const hash = createHash('sha256').update(sql).digest('hex');
      const seen = await one('SELECT sha256 FROM schema_migrations WHERE name=$1', [name], cx);
      if (seen && seen.sha256 !== hash) throw new Error('Migration changed: ' + name);
      if (!seen) {
        await cx.query(sql);
        await cx.query('INSERT INTO schema_migrations(name,sha256) VALUES ($1,$2)', [name,hash]);
        console.log('Applied', name);
      }
    }
  });
} finally {
  await db.end();
}
