/**
 * THROWAWAY spike tool — never merge.
 *
 * The repo's real applier (scripts/apply-migrations.ts) assumes a database whose
 * history predates migration 220: 220_multi_company_scoping.sql references
 * `companies` and `company_users`, which are only created by 236_multi_entity.sql.
 * A fresh database therefore cannot be built by a single ordered pass.
 *
 * This applier runs every *.sql in numeric order, catching failures, and repeats
 * the whole set until a pass makes no progress. Most migrations are IF NOT EXISTS
 * guarded, so repeated passes converge. Each file is executed in its own
 * transaction so a failure leaves nothing behind.
 */
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import pg from 'pg';

const DIR = join(process.cwd(), 'scripts', 'migrations', 'sql');

async function main() {
  const url = process.env.SPIKE_DATABASE_URL;
  if (!url) throw new Error('SPIKE_DATABASE_URL required');
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  const client = await pool.connect();

  const files = readdirSync(DIR).filter(f => f.endsWith('.sql')).sort();
  let pending = files.slice();
  const failures = new Map<string, string>();

  for (let pass = 1; pass <= 8 && pending.length > 0; pass++) {
    const stillPending: string[] = [];
    for (const f of pending) {
      const sql = readFileSync(join(DIR, f), 'utf8');
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('COMMIT');
        failures.delete(f);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        stillPending.push(f);
        failures.set(f, (err as Error).message);
      }
    }
    process.stdout.write(`pass ${pass}: applied ${pending.length - stillPending.length}, pending ${stillPending.length}\n`);
    if (stillPending.length === pending.length) { pending = stillPending; break; }
    pending = stillPending;
  }

  for (const f of pending) process.stdout.write(`UNAPPLIED ${f}: ${failures.get(f)}\n`);
  client.release();
  await pool.end();
}

main().catch(err => { process.stderr.write(String(err) + '\n'); process.exit(1); });
