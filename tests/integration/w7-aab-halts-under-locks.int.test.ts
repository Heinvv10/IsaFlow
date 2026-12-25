/**
 * Wave 7 AAb (migration 1065): its two halts are asked before the locks and once more under them, by one function. The
 * whole file runs through the release's applyOne here while another session changes who may approve, or adds an account,
 * between two tries. It then stops with the same message as before the locks: a count and the fix.
 */
import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it, onTestFinished } from 'vitest';
import { Client, Pool } from 'pg';
import { applyOne } from '../../scripts/lib/migrationFiles';
import { allowCapitalUserIds } from './caseTwinIndex.helpers';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
afterAll(() => pool.end());

const NAME = '1065_ap_ar_actor_columns_text.sql';
const FILE = readFileSync(`scripts/migrations/sql/${NAME}`, 'utf8');
const TAG = `${Date.now()}`;

async function session(): Promise<Client> {
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  onTestFinished(() => db.end());
  return db;
}
const locksOf = async (pid: number) => (await pool.query(
  "SELECT count(*)::int AS n FROM pg_locks WHERE pid = $1 AND locktype = 'relation'", [pid])).rows[0].n as number;

/**
 * Runs the file while `change` is made in an open transaction, which keeps its table in use; commits that once the
 * migration has let go after a try. Returns how the migration ended.
 */
async function appliedBeside(change: string, values: string[]): Promise<{ code: string; message: string; locks: number }> {
  const [other, runner] = [await session(), await session()];
  const pid = (await runner.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
  await other.query('BEGIN');
  await other.query(change, values);
  const ended = applyOne(runner, { version: '1065', name: NAME, content: FILE, checksum: 'never stored' })
    .then(() => ({ code: 'applied', message: '' }), (error: Error & { code?: string }) => ({ code: String(error.code), message: error.message }));
  const paused = async () => (await pool.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event = 'PgSleep'", [pid])).rowCount === 1;
  for (let i = 0; i < 500 && !(await paused()); i++) await new Promise((resolve) => { setTimeout(resolve, 10); });
  expect(await paused()).toBe(true); // past the first count, before the locks
  await other.query('COMMIT');
  return { ...(await ended), locks: await locksOf(pid) };
}

describe('between the first count and the locks', () => {
  it('a member who may approve from then on halts it, by count', async () => {
    const [bot, company] = [`import-bot-w7halt-${TAG}`, crypto.randomUUID()];
    await pool.query("INSERT INTO companies(id, name) VALUES($1, 'w7 halt')", [company]);
    await pool.query("INSERT INTO users(id, email, role, is_active) VALUES($1, $2, 'viewer', true)", [bot, `${bot}@example.invalid`]);
    onTestFinished(async () => {
      await pool.query('DELETE FROM company_users WHERE user_id = $1', [bot]);
      await pool.query('DELETE FROM users WHERE id = $1', [bot]);
      await pool.query('DELETE FROM companies WHERE id = $1', [company]);
    });
    const end = await appliedBeside("INSERT INTO company_users(company_id, user_id, role) VALUES($1, $2, 'admin')", [company, bot]);
    expect(end).toMatchObject({ code: '23514', locks: 0 });
    expect(end.message).toMatch(/^1065: 1 active membership\(s\) that can approve .* Fix: suspend those users[\s\S]*was rolled back\. Nothing was changed\./);
    expect(end.message).not.toContain(bot);
  }, 30_000);

  describe('an account', () => {
    allowCapitalUserIds();

    it('whose id holds a capital halts it, by count', async () => {
      const id = `Late-w7halt-${TAG}`;
      onTestFinished(async () => { await pool.query('DELETE FROM users WHERE id = $1', [id]); });
      const end = await appliedBeside("INSERT INTO users(id, email, role, is_active) VALUES($1, $2, 'viewer', true)", [id, `${TAG}-late@example.invalid`]);
      expect(end).toMatchObject({ code: '23514', locks: 0 });
      expect(end.message).toMatch(/^1065: 1 user id\(s\) hold a capital letter.* Fix: delete the accounts no record names/);
      expect(end.message).not.toContain(id);
    }, 30_000);
  });
});
