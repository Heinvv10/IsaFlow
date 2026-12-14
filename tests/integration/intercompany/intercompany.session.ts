/** Sessions for the intercompany (1000 + 1002) suites: app_user as withAuth opens one, the table owner, and the exact refusal of a statement. */
import type { Pool, PoolClient } from 'pg';
import { restoreTriggerModes } from '../helpers/triggerModes';

async function open(pool: Pool, user: string | null, company: string, role: 'app_user' | 'migration_admin' | null): Promise<PoolClient> {
  const client = await pool.connect();
  await client.query('BEGIN');
  if (role) await client.query(`SET LOCAL ROLE ${role}`);
  if (user) await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: user })]);
  await client.query("SELECT set_config('app.current_company_id', $1, true)", [company]);
  return client;
}

async function run<T>(client: PoolClient, fn: (q: PoolClient) => Promise<T>, commit: boolean): Promise<T> {
  try {
    const out = await fn(client);
    await client.query(commit ? 'COMMIT' : 'ROLLBACK');
    return out;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/** A session as withAuth opens one (app_user, the member's claims, the active company). Rolled back unless `commit`. */
export async function asAppUser<T>(pool: Pool, user: string, company: string, fn: (q: PoolClient) => Promise<T>, commit = false): Promise<T> {
  return run(await open(pool, user, company, 'app_user'), fn, commit);
}

/**
 * The same claims on the table OWNER's privileges (postgres, a superuser here): no column grant and no RLS stands
 * between a statement and the trigger, so a test sees the trigger's own refusal. `user` null = no session user.
 */
export async function asOwner<T>(pool: Pool, user: string | null, company: string, fn: (q: PoolClient) => Promise<T>, commit = false): Promise<T> {
  return run(await open(pool, user, company, null), fn, commit);
}

/**
 * The same claims as the definers' OWNER (migration_admin: bypasses row security, holds the table grants), the one role the messages guard lets
 * write a document message: how a fixture plants one with the guard's other rules (connection, group, write role, source document) still running.
 */
export async function asDefiner<T>(pool: Pool, user: string | null, company: string, fn: (q: PoolClient) => Promise<T>, commit = false): Promise<T> {
  return run(await open(pool, user, company, 'migration_admin'), fn, commit);
}

/** 'ok', or `<SQLSTATE>: <message>` of the refusal. Runs in a savepoint so the session stays usable. */
export async function outcome(q: PoolClient, text: string, params: unknown[] = []): Promise<string> {
  await q.query('SAVEPOINT ic_probe');
  try {
    await q.query(text, params);
    await q.query('RELEASE SAVEPOINT ic_probe');
    return 'ok';
  } catch (err) {
    await q.query('ROLLBACK TO SAVEPOINT ic_probe');
    const e = err as { code?: string; message?: string };
    return `${e.code}: ${e.message}`;
  }
}

export const count = async (q: Pool | PoolClient, text: string, params: unknown[] = []): Promise<number> =>
  Number((await q.query(text, params)).rows[0].n);

/** The pair in the table's order. */
export const pairOf = (x: string, y: string) => (x.toLowerCase() < y.toLowerCase() ? [x, y] : [y, x]) as [string, string];


/**
 * Run `fn` with one trigger of `table` disabled for the transaction (a superuser's DDL), and put back in the mode it was
 * found in before COMMIT (trg_intercompany_transaction_parties_immutable is ENABLE as migrated: putting it back as
 * ENABLE ALWAYS changed it for every later suite; triggerModeGuard.ts fails a suite that does).
 */
export async function withoutTrigger<T>(pool: Pool, table: string, trigger: string, fn: (q: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const mode = String((await client.query('SELECT tgenabled::text AS m FROM pg_trigger WHERE tgrelid = $1::regclass AND tgname = $2',
      [table, trigger])).rows[0]?.m);
    await client.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
    const out = await fn(client);
    await restoreTriggerModes(client, [{ rel: table, name: trigger, mode }]);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

