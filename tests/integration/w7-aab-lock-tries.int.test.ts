/**
 * Wave 7 AAb (migration 1065): how it takes its locks while the app is in use. The file's own lock section runs in one
 * session beside live requests in others, POST /api/invite/<token> through its real route among them.
 *  1. Whatever a request holds or waits for at that moment, both finish: the request answers as always, the migration
 *     gets every lock, and its 15 s count from there.
 *  2. When the tables stay in use it gives up inside its limits, says that it can be run again and leaves no lock;
 *     between two tries it holds none, and a request waits for one try at most.
 */
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { Client, type PoolClient } from 'pg';
vi.mock('@/lib/auth/gotrueAdminUser', async () =>
  (await import('./helpers/fixtureGotrueLogin')).fixtureGotrueLogin((id) => `${id}@test.local`));
import inviteRoute from '../../pages/api/invite/[token]';
import { getAuthPool } from '@/lib/auth/authPool';
import { hashInviteToken } from '@/lib/auth/inviteToken';
import { getDbPool } from '@/lib/neon';
import { migrationAdminPool } from '@/lib/auth/migrationAdminPool';
import { callRoute } from './s07-users-privilege-columns.helpers';
import { fixture, newIds, setup, teardown } from './s07b-app-pool-login-role.helpers';

const FILE = readFileSync('scripts/migrations/sql/1065_ap_ar_actor_columns_text.sql', 'utf8');
const TRIES = FILE.slice(FILE.indexOf('-- BEGIN lock tries'), FILE.indexOf('-- END lock tries'));
const URL_ = process.env.DATABASE_URL!; // before setup() points the app's pools at the production logins
const ids = newIds();
const created: string[] = [];
const open: Client[] = [];
const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

beforeAll(() => setup(ids), 60_000);
afterAll(async () => {
  await Promise.all(open.map((c) => c.end()));
  await fixture.query('DELETE FROM company_users WHERE user_id = ANY($1)', [created]);
  await fixture.query('DELETE FROM users WHERE id = ANY($1)', [created]);
  await teardown(ids, [getAuthPool(), getDbPool(), migrationAdminPool()]);
});

async function session(): Promise<Client> {
  const db = new Client({ connectionString: URL_ });
  open.push(db);
  await db.connect();
  return db;
}
/** Another session that keeps `table` in use until released, or until the test ends. */
async function inUse(table: string, mode = 'ROW EXCLUSIVE') {
  const db = await session();
  await db.query('BEGIN');
  await db.query(`LOCK TABLE public.${table} IN ${mode} MODE`);
  let released: Promise<unknown> | undefined;
  const release = () => (released ??= db.query('ROLLBACK'));
  onTestFinished(async () => { await release(); });
  return release;
}

/** The lock section, then 0.3 s in place of the rewrites, then COMMIT (it changes nothing). */
async function migrate(section = TRIES) {
  const db = await session();
  const pid = (await db.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
  let notice = '';
  db.on('notice', (n) => { notice += n.message ?? ''; });
  const run = async () => {
    const started = Date.now();
    await db.query('BEGIN');
    try {
      await db.query(section);
      const { since, wait } = (await db.query(`SELECT date_part('epoch', clock_timestamp())
        - current_setting('isaflow.m1065_start')::float8 AS since, current_setting('lock_timeout') AS wait`)).rows[0];
      const ms = Date.now() - started;
      await sleep(300);
      await db.query('COMMIT');
      return { result: 'ok', ms, since: since as number, wait: wait as string, notice };
    } catch (error) {
      await db.query('ROLLBACK');
      return { result: String((error as { code?: string }).code), ms: Date.now() - started, message: (error as Error).message };
    }
  };
  return { pid, done: run() };
}
const locksOf = async (pid: number) => (await fixture.query(
  `SELECT count(*)::int AS n FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
    WHERE l.pid = $1 AND c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace`, [pid])).rows[0].n as number;
const waiting = async (pid: number) => (await fixture.query(
  'SELECT wait_event_type AS type, wait_event AS event FROM pg_stat_activity WHERE pid = $1', [pid])).rows[0] as { type: string; event: string };

/** Accept a new invitation through the route, stopping after its membership write until `meanwhile` is over. */
async function accept(meanwhile: () => Promise<void>) {
  const id = crypto.randomUUID();
  const token = `w7-${crypto.randomUUID()}`;
  created.push(id);
  await fixture.query(`INSERT INTO company_invitations (company_id, email, role, invited_by, token, expires_at)
    VALUES ($1, $2, 'viewer', $3, $4, NOW() + interval '1 day')`, [ids.company, `${id}@test.local`, ids.me, hashInviteToken(token)]);
  const pool = migrationAdminPool();
  const connect = pool.connect.bind(pool) as (...a: unknown[]) => Promise<PoolClient>;
  let resumed = 0;
  const spy = vi.spyOn(pool, 'connect').mockImplementation((async (...a: unknown[]) => {
    const client = await connect(...a);
    if (a.length > 0) return client; // pool.query's own checkout
    const query = client.query.bind(client) as (...q: unknown[]) => Promise<unknown>;
    client.query = (async (...q: unknown[]) => {
      const answer = await query(...q);
      if (resumed === 0 && String(q[0]).includes('INSERT INTO company_users')) {
        await meanwhile();
        resumed = Date.now();
      }
      return answer;
    }) as unknown as typeof client.query;
    return client;
  }) as unknown as typeof pool.connect);
  try {
    const { status } = await callRoute(inviteRoute, { sub: id, method: 'POST', query: { token } });
    const member = (await fixture.query('SELECT role FROM company_users WHERE company_id = $1 AND user_id = $2', [ids.company, id])).rows;
    return { answer: { status, member }, ms: Date.now() - resumed };
  } finally {
    spy.mockRestore();
  }
}
const ACCEPTED = { status: 200, member: [{ role: 'viewer' }] };

describe('1: beside a live request both finish', () => {
  it.each<{ name: string; ms: number; table?: string }>([
    { name: 'the request goes on 0.3 s after the migration began', ms: 300 },
    { name: 'the request goes on 1.5 s after the migration began', ms: 1500 },
    { name: 'a third session keeps a rewritten table in use meanwhile', ms: 300, table: 'time_entries' },
    { name: 'a third session keeps users in use, so the migration is waiting for it', ms: 300, table: 'users' },
  ])('an invitation is accepted: $name', async ({ ms, table }) => {
    let migration: Awaited<ReturnType<typeof migrate>> | undefined;
    const release = table ? await inUse(table) : undefined;
    let released: Promise<unknown> = Promise.resolve();
    const accepted = await accept(async () => {
      migration = await migrate();
      await sleep(ms);
      if (table === 'users') expect(await waiting(migration.pid)).toEqual({ type: 'Lock', event: 'relation' });
      if (release) released = sleep(500).then(release);
    });
    await released;
    const done = await migration!.done;
    expect(accepted.answer).toEqual(ACCEPTED);
    expect(accepted.ms).toBeLessThan(4000); // one try's wait is 1 s at most; the rest is a busy server's
    expect(done).toMatchObject({ result: 'ok', wait: '5s', notice: expect.stringMatching(/tables locked at try \d+/) });
    // Its own 15 s start with the try that succeeded, so not before the request went on (50 ms for the timers). How
    // long the locks themselves take on a busy server does not count.
    expect(done.ms - 1000 * done.since!).toBeGreaterThan(ms - 50);
  }, 30_000);

  it.each([
    ['a membership alone, whose foreign key reads users at COMMIT', 'INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, $3)', null],
    ['users first, then a membership', 'SELECT role FROM users WHERE id = $2 AND $1::uuid IS NOT NULL AND $3::text IS NOT NULL',
      'INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, $3)'],
  ])('a request that writes %s', async (_name, first, then) => {
    for (const ms of [300, 1500]) {
      const id = crypto.randomUUID();
      created.push(id);
      await fixture.query(`INSERT INTO users (id, email, role, is_active, status) VALUES ($1, $2, 'viewer', true, 'active')`, [id, `${id}@test.local`]);
      const db = await session();
      await db.query('BEGIN');
      await db.query(first, [ids.company, id, 'viewer']);
      const migration = await migrate();
      await sleep(ms);
      if (then) await db.query(then, [ids.company, id, 'viewer']);
      await db.query('COMMIT');
      expect(await migration.done).toMatchObject({ result: 'ok' });
    }
  }, 30_000);
});

describe('2: when the tables stay in use', () => {
  it('gives up once its waits add up to 5 s, with no lock left, and lets requests through between tries', async () => {
    const release = await inUse('users', 'ACCESS SHARE');
    const migration = await migrate();
    let over = false;
    void migration.done.finally(() => { over = true; });
    const reader = await session();
    const waits: number[] = [];
    let pauses = 0;
    const read = (async () => {
      while (!over) {
        const started = Date.now();
        await reader.query('SELECT role FROM users LIMIT 1');
        waits.push(Date.now() - started);
        await sleep(20);
      }
    })();
    while (!over) {
      // Asked before and after, so that the count belongs to one pause.
      const before = await waiting(migration.pid);
      const held = await locksOf(migration.pid);
      const after = await waiting(migration.pid);
      if (before.event === 'PgSleep' && after.event === 'PgSleep') {
        pauses += 1;
        expect(held).toBe(0);
      }
      await sleep(20);
    }
    const done = await migration.done;
    await read;
    expect(done).toMatchObject({ result: '55P03', message: expect.stringMatching(/gave up after \d+ tries: .*Nothing was changed and no lock is left: run the release again/) });
    expect(Number(/held up for (\d+) ms/.exec(done.message!)![1])).toBeGreaterThanOrEqual(5000);
    expect(done.ms).toBeGreaterThan(5000);
    expect(done.ms).toBeLessThan(15_000);
    expect(pauses).toBeGreaterThan(0);
    expect(await locksOf(migration.pid)).toBe(0);
    expect(Math.max(...waits)).toBeGreaterThan(500); // it did wait behind a try
    expect(Math.max(...waits)).toBeLessThan(2500);
    await release();
    expect(await (await migrate()).done).toMatchObject({ result: 'ok' }); // and it can be run again
  }, 40_000);

  it('gives up at the end of its time when a table is never free, having held nobody up', async () => {
    const short = TRIES.replace("interval '60 seconds'", "interval '2 seconds'");
    expect(short).not.toBe(TRIES);
    const release = await inUse('company_users');
    const done = await (await migrate(short)).done;
    await release();
    expect(done).toMatchObject({ result: '55P03', message: expect.stringMatching(/"public\.company_users"|"company_users"/) });
    expect(done.ms).toBeGreaterThan(2000);
    expect(Number(/held up for (\d+) ms/.exec(done.message!)![1])).toBeLessThan(2000);
  }, 30_000);
});
