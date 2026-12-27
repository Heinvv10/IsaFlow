/**
 * Fixture for invite-accept-membership-twin-race.int.test.ts: the company_users writers (both accept routes and the
 * admin portal's add-to-company) racing one membership into migration 1065's second unique key.
 *
 * The window is inside one INSERT statement, between the arbiter's pre-check (after the BEFORE-row triggers) and the
 * index inserts, so no statement-level pause reaches it. A test-only BEFORE INSERT trigger, for rows of the race
 * company written by the writers' roles (migration_admin, platform_admin; the suite's own seed rows pass untouched),
 * does two things:
 *   - holds each insert on a shared advisory lock this file holds exclusively, and lets go once both inserts wait
 *     there, so the two reach the pre-check together;
 *   - pads the row's role with '#pad#' and 1 MB of text, so the heap insert TOASTs it (milliseconds, where the window
 *     was microseconds) after the pre-check and before the index inserts. Without it a loaded or single-core
 *     database server ran each insert whole before the other and almost never raced them; with it the race came in
 *     nearly every round, on one core too. Roles are read back with the padding cut off (`roleOf`).
 * zz_: BEFORE-row triggers fire in name order, so the role guards judge the real role before it is padded. A run
 * killed before uninstallGate leaves a trigger that matches only that run's random company id.
 *
 * A raced round is seen from the client side: each 23505 on the case key raised on the accept routes' pool
 * (migration_admin) or the admin portal's (platform_admin) is counted, caught by the writer or not.
 */
import type pg from 'pg';
import { migrationAdminPool } from '@/lib/auth/migrationAdminPool';
import { getPlatformAdminPool } from '@/lib/auth/withPlatformAdmin.pools';
import { MEMBERSHIP_CASE_KEY } from '@/lib/companyMembershipInsert';
import { admin, type Answer, pool } from './admin-delete-user-invitations.helpers';
import { request, response } from './mfa-impersonation-postgres.helpers';
import { signSession } from './r-032-fake-gotrue.helpers';

const GATE_KEY = 7_014_065;
const PAD_MD5S = 32768; // 32-character md5s: 1 MB of role text

/** 23505s on the case key, by the pool that saw them. */
export const twins = { accept: 0, admin: 0 };

function watch(target: pg.Pool, side: keyof typeof twins): void {
  const realConnect = target.connect.bind(target) as (...a: unknown[]) => unknown;
  const wrap = (client: pg.PoolClient | undefined): pg.PoolClient | undefined => {
    if (!client || (client as unknown as { invtwin?: true }).invtwin) return client;
    (client as unknown as { invtwin?: true }).invtwin = true;
    const realQuery = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
    (client as unknown as { query: unknown }).query = async (...args: unknown[]) => {
      try {
        return await realQuery(...args);
      } catch (err) {
        const e = err as { code?: string; constraint?: string };
        if (e.code === '23505' && e.constraint === MEMBERSHIP_CASE_KEY) twins[side] += 1;
        throw err;
      }
    };
    return client;
  };
  (target as unknown as { connect: unknown }).connect = (...args: unknown[]) => {
    if (typeof args[0] === 'function') {
      const cb = args[0] as (e: unknown, c: pg.PoolClient | undefined, d: unknown) => void;
      return realConnect((e: unknown, c: pg.PoolClient | undefined, d: unknown) => cb(e, wrap(c), d));
    }
    return (realConnect() as Promise<pg.PoolClient>).then(wrap);
  };
}

let gate: pg.PoolClient;
let fn = '';

/** The gate on inserts into `company`'s memberships, and the pool watchers. */
export async function installGate(company: string): Promise<void> {
  watch(migrationAdminPool(), 'accept');
  watch(getPlatformAdminPool(), 'admin');
  fn = `zz_invtwin_gate_${company.replace(/-/g, '')}`;
  await pool.query(`CREATE FUNCTION public.${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      NEW.role := NEW.role || '#pad#' || (SELECT pg_catalog.string_agg(pg_catalog.md5(pg_catalog.random()::text), '')
                                            FROM pg_catalog.generate_series(1, ${PAD_MD5S}));
      PERFORM pg_catalog.pg_advisory_lock_shared(${GATE_KEY});
      PERFORM pg_catalog.pg_advisory_unlock_shared(${GATE_KEY});
      RETURN NEW;
    END $$`);
  await pool.query(`CREATE TRIGGER ${fn} BEFORE INSERT ON public.company_users FOR EACH ROW
    WHEN (NEW.company_id = '${company}'::uuid AND current_user IN ('migration_admin', 'platform_admin'))
    EXECUTE FUNCTION public.${fn}()`);
  gate = await pool.connect();
}

export async function uninstallGate(): Promise<void> {
  if (!fn) return;
  await gate?.query('SELECT pg_catalog.pg_advisory_unlock_all()');
  gate?.release();
  await pool.query(`DROP TRIGGER IF EXISTS ${fn} ON public.company_users`);
  await pool.query(`DROP FUNCTION IF EXISTS public.${fn}()`);
}

/** Resolves once `n` inserts wait on the gate (fails after 10 s: a writer never reached its insert). */
async function waiting(n: number): Promise<void> {
  const until = Date.now() + 10000;
  for (;;) {
    const { rows } = await pool.query(
      `SELECT count(*)::int n FROM pg_locks WHERE locktype = 'advisory' AND objid = $1 AND NOT granted`, [GATE_KEY]);
    if (rows[0].n >= n) return;
    if (Date.now() > until) throw new Error(`only ${rows[0].n} of ${n} inserts reached the gate`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Both writers started with the gate shut, opened once both inserts wait there; their answers, and the 23505s seen. */
export async function gated(a: () => Promise<Answer>, b: () => Promise<Answer>): Promise<{
  answers: [Answer, Answer]; seen: { accept: number; admin: number };
}> {
  const before = { ...twins };
  await gate.query('SELECT pg_catalog.pg_advisory_lock($1)', [GATE_KEY]);
  let released = false;
  try {
    const both = Promise.all([a(), b()]);
    await waiting(2);
    await gate.query('SELECT pg_catalog.pg_advisory_unlock($1)', [GATE_KEY]);
    released = true;
    const answers = await both;
    return { answers, seen: { accept: twins.accept - before.accept, admin: twins.admin - before.admin } };
  } finally {
    if (!released) await gate.query('SELECT pg_catalog.pg_advisory_unlock($1)', [GATE_KEY]);
  }
}

/** POST /api/admin/users/<id>/add-to-company as the super admin (aal2). */
export async function adminAdd(userId: string, company: string, role = 'viewer'): Promise<Answer> {
  const route = (await import('../../pages/api/admin/users/[id]/add-to-company')).default;
  const jar = { 'sb-access-token': await signSession(admin, crypto.randomUUID(), 'aal2') };
  const req = request(jar, 'POST') as unknown as { body: unknown; url: string; query: Record<string, string> };
  req.query = { id: userId };
  req.body = { company_id: company, role };
  req.url = '/api/admin/users/x/add-to-company';
  const result = response();
  await (route as unknown as (q: never, s: never) => Promise<unknown>)(req as never, result.res as never);
  return { status: result.state.statusCode, body: result.state.body as Answer['body'] };
}

/** The user's role in `company`, the gate's padding cut off; undefined without a membership. */
export async function roleOf(userId: string, company: string): Promise<string | undefined> {
  const { rows } = await pool.query(
    `SELECT split_part(role, '#pad#', 1) AS role FROM company_users WHERE company_id = $1 AND user_id = $2`, [company, userId]);
  return rows[0]?.role as string | undefined;
}
