/**
 * The two accept routes inserting the SAME membership at the same instant. company_users is unique twice over the
 * pair: company_users_company_id_user_id_key (company_id, user_id), the ON CONFLICT arbiter both routes name, and,
 * since migration 1065, company_users_company_id_lower_user_id_key (company_id, lower(user_id)). ON CONFLICT
 * arbitrates only on the index it names, so when both inserts pass the arbiter's pre-check before either one's
 * entry lands, the second waits on the first in the OTHER unique index and, once the first commits, raises 23505
 * there instead of taking DO UPDATE. That error was a 500 for the losing route. The loser must get the refusal it
 * gets in the serial order (POST /api/invite/<t> 404, POST /api/invitations/<t>/accept 410), never a 500.
 *
 * The window is inside one INSERT statement, between the arbiter's pre-check (after the BEFORE-row triggers) and
 * the index inserts, so no statement-level pause reaches it. A test-only BEFORE INSERT trigger, on this suite's
 * invited company only, does two things. It holds each insert on a shared advisory lock this file holds exclusively,
 * and lets go once both inserts wait there, so the two reach the pre-check together. And it pads the row's role with
 * 1 MB of text, so the heap insert TOASTs it (milliseconds, where the window was microseconds) after the pre-check
 * and before the index inserts. Without the padding a loaded or single-core database server ran each insert whole
 * before the other and almost never raced them; with it the race came in nearly every round, on one core too. The
 * padded role is written only to this suite's company and is never read as a role here. The rounds go on until
 * each route has lost such a round (a 23505 on that index seen on the accept routes' pool; the route that raised it
 * is the one refused), up to MAX_ROUNDS. Every round must end consistent. Disposable fixture only.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import type pg from 'pg';
import { migrationAdminPool } from '@/lib/auth/migrationAdminPool';
import {
  companies, invitationRow, invite, legacyAccept, memberships, newAccept, pool, seedUser, setup, teardown,
} from './admin-delete-user-invitations.helpers';

const [HOME, OTHER] = companies;
const GATE_KEY = 7_014_065; // the advisory key the trigger waits on
const TWIN_INDEX = 'company_users_company_id_lower_user_id_key';
const MAX_ROUNDS = 100;
const PAD_MD5S = 32768; // 32-character md5s: 1 MB of role text
const fn = `zz_invtwin_gate_${OTHER.replace(/-/g, '')}`;

/** 23505s on TWIN_INDEX raised to the accept routes' pool (migration_admin), caught by a route or not. */
let twins = 0;
function watchTwinErrors(): void {
  const target = migrationAdminPool();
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
        if (e.code === '23505' && e.constraint === TWIN_INDEX) twins += 1;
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

beforeAll(async () => {
  await setup();
  watchTwinErrors();
  // Only this suite's invited company: no other insert reaches the gate. zz_: BEFORE-row triggers fire in name order,
  // so the role guards have judged the real role before it is padded. A run killed before afterAll leaves a trigger
  // that matches only this run's random company id.
  await pool.query(`CREATE FUNCTION public.${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      NEW.role := NEW.role || (SELECT pg_catalog.string_agg(pg_catalog.md5(pg_catalog.random()::text), '')
                                 FROM pg_catalog.generate_series(1, ${PAD_MD5S}));
      PERFORM pg_catalog.pg_advisory_lock_shared(${GATE_KEY});
      PERFORM pg_catalog.pg_advisory_unlock_shared(${GATE_KEY});
      RETURN NEW;
    END $$`);
  await pool.query(`CREATE TRIGGER ${fn} BEFORE INSERT ON public.company_users FOR EACH ROW
    WHEN (NEW.company_id = '${OTHER}'::uuid) EXECUTE FUNCTION public.${fn}()`);
  gate = await pool.connect();
}, 60000);

afterAll(async () => {
  try {
    await gate?.query('SELECT pg_catalog.pg_advisory_unlock_all()');
    gate?.release();
    await pool.query(`DROP TRIGGER IF EXISTS ${fn} ON public.company_users`);
    await pool.query(`DROP FUNCTION IF EXISTS public.${fn}()`);
  } finally {
    await teardown();
  }
});

/** Resolves once `n` backends wait on the gate (fails after 10 s: a route never reached its insert). */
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

it('the loser of two simultaneous membership inserts is refused as in the serial order, never a 500', async () => {
  /** Rounds that raced into TWIN_INDEX, by the route that lost them (its status: 404 legacy, 410 fresh). */
  const lost = { legacy: 0, fresh: 0 };
  let rounds = 0;
  while ((lost.legacy === 0 || lost.fresh === 0) && rounds < MAX_ROUNDS) {
    rounds += 1;
    const u = await seedUser({ memberOf: [HOME] });
    const token = await invite(OTHER, u.email, { gotrueUserId: u.id });
    const before = twins;
    await gate.query('SELECT pg_catalog.pg_advisory_lock($1)', [GATE_KEY]);
    let released = false;
    try {
      const both = Promise.all([legacyAccept(u.id, token), newAccept(token)]);
      await waiting(2);
      await gate.query('SELECT pg_catalog.pg_advisory_unlock($1)', [GATE_KEY]);
      released = true;
      const [legacy, fresh] = await both;
      const seen = JSON.stringify({ round: rounds, twins: twins - before, legacy: legacy.body, fresh: fresh.body });
      expect([legacy.status, fresh.status].filter((s) => s >= 500), seen).toEqual([]);
      expect([legacy.status, fresh.status].sort(), seen).toEqual(legacy.status === 200 ? [200, 410] : [200, 404]);
      expect(await invitationRow(token)).toEqual({ accepted_at: expect.any(Date) });
      expect(await memberships(u.id)).toBe(2);
      if (twins > before) lost[legacy.status === 200 ? 'fresh' : 'legacy'] += 1;
    } finally {
      if (!released) await gate.query('SELECT pg_catalog.pg_advisory_unlock($1)', [GATE_KEY]);
    }
  }
  // Each route's retry was reached: a round in which it raced into TWIN_INDEX and lost.
  expect(Math.min(lost.legacy, lost.fresh), `${TWIN_INDEX} races lost by route in ${rounds} rounds: ${JSON.stringify(lost)}`)
    .toBeGreaterThan(0);
}, 120000);
