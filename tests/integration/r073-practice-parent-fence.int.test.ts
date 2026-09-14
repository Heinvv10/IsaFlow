// tests/integration/r073-practice-parent-fence.int.test.ts
//
// R-073. A practice child row carries its own company_id, but the FK to its
// parent practice row is tenant-agnostic and an FK check runs outside RLS, so a
// route that writes a body-supplied parent id with no tenant read on the path
// lets company A store company B's practice client (or group, category, work
// item) under A's company_id.
//
// Census by column (every FK into a practice_* table, fixture schema): the
// unfenced writers are the ones below. Driven through the real handlers —
// withAuth, CSRF, write-access — because the refusal has to be a 4xx that
// lands BEFORE the first write (withAuth COMMITs a 4xx). Each case asserts by
// outcome: nothing in A carries B's id afterwards, and the same call with A's
// own id still stores it, because a guard has to fail in both directions.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Pool } from 'pg';
import { randomUUID } from 'crypto';
import { SignJWT } from 'jose';
import { assertDisposable, request, response } from './mfa-impersonation-postgres.helpers';
import clientContacts from '../../pages/api/accounting/practice/client-contacts';
import clients from '../../pages/api/accounting/practice/clients';
import clientById from '../../pages/api/accounting/practice/clients/[id]';
import entryTemplates from '../../pages/api/accounting/practice/entry-templates';
import entryTemplateById from '../../pages/api/accounting/practice/entry-templates/[id]';
import jobById from '../../pages/api/accounting/practice/jobs/[id]';
import { createClientRateOverride } from '@/modules/accounting/services/practice/practiceClientRateOverrideService';
import { createClientRateOverride as createLegacyRateOverride } from '@/modules/accounting/services/practice/practiceStaffRateService';
import { PracticeParentNotInCompanyError } from '@/modules/accounting/services/practice/practiceParentFence';

const DATABASE_URL = process.env.DATABASE_URL;
const describeIfDb = DATABASE_URL && process.env.JWT_SECRET ? describe : describe.skip;

const A = randomUUID();
const B = randomUUID();
const USER = randomUUID();
const ids = () => ({ pc: randomUUID(), grp: randomUUID(), cat: randomUUID(), wi: randomUUID() });
const OWN = ids();
const FOREIGN = ids();
const TEMPLATE = randomUUID();
const JOB = randomUUID();

type Handler = (req: never, res: never) => Promise<unknown> | unknown;
type Parents = ReturnType<typeof ids>;
interface Case {
  name: string;
  handler: Handler;
  method: string;
  query?: Record<string, string>;
  body: (p: Parents) => Record<string, unknown>;
  /** Rows of company A carrying the parent id under test. */
  carried: (p: Parents) => Promise<number>;
}

describeIfDb('R-073 — every practice write that stores a body parent id refuses a foreign one', () => {
  let pool: Pool;
  let token = '';
  let seq = 0;

  const count = async (text: string, params: unknown[]): Promise<number> =>
    Number((await pool.query(text, params)).rows[0].n);
  const inA = (table: string, column: string, id: string) =>
    count(`SELECT count(*) AS n FROM ${table} WHERE company_id = $1 AND ${column} = $2`, [A, id]);
  const onRow = (table: string, column: string, rowId: string, id: string) =>
    count(`SELECT count(*) AS n FROM ${table} WHERE company_id = $1 AND id = $2 AND ${column} = $3`, [A, rowId, id]);

  async function call(c: Pick<Case, 'handler' | 'method' | 'query'>, body: Record<string, unknown>) {
    const req = request({ 'sb-access-token': token, active_company_id: A }, c.method) as never as
      { body: unknown; query: Record<string, string>; url: string };
    req.body = body;
    req.query = c.query ?? {};
    req.url = '/api/accounting/practice/r073-fence-fixture';
    const out = response();
    await c.handler(req as never, out.res as never);
    return out.state;
  }

  const CASES: Case[] = [
    { name: 'client-contacts POST (client_id)', handler: clientContacts, method: 'POST',
      body: (p) => ({ clientId: p.pc, name: `Fence contact ${++seq}` }),
      carried: (p) => inA('practice_client_contacts', 'client_id', p.pc) },
    { name: 'clients POST (client_group_id)', handler: clients, method: 'POST',
      body: (p) => ({ legalName: `Fence client ${++seq}`, billingModel: 'hourly', status: 'active', clientGroupId: p.grp }),
      carried: (p) => count(
        `SELECT count(*) AS n FROM practice_clients WHERE company_id = $1 AND client_group_id = $2 AND id <> $3`,
        [A, p.grp, OWN.pc]) },
    { name: 'clients/[id] PUT (client_group_id)', handler: clientById, method: 'PUT', query: { id: OWN.pc },
      body: (p) => ({ clientGroupId: p.grp }),
      carried: (p) => onRow('practice_clients', 'client_group_id', OWN.pc, p.grp) },
    { name: 'entry-templates POST (practice_client_id)', handler: entryTemplates, method: 'POST',
      body: (p) => ({ name: `Fence tpl ${++seq}`, practiceClientId: p.pc }),
      carried: (p) => count(
        `SELECT count(*) AS n FROM practice_entry_templates WHERE company_id = $1 AND practice_client_id = $2 AND id <> $3`,
        [A, p.pc, TEMPLATE]) },
    { name: 'entry-templates POST (job_category_id)', handler: entryTemplates, method: 'POST',
      body: (p) => ({ name: `Fence tpl ${++seq}`, jobCategoryId: p.cat }),
      carried: (p) => inA('practice_entry_templates', 'job_category_id', p.cat) },
    { name: 'entry-templates POST (work_item_id)', handler: entryTemplates, method: 'POST',
      body: (p) => ({ name: `Fence tpl ${++seq}`, workItemId: p.wi }),
      carried: (p) => inA('practice_entry_templates', 'work_item_id', p.wi) },
    { name: 'entry-templates/[id] PUT (practice_client_id)', handler: entryTemplateById, method: 'PUT',
      query: { id: TEMPLATE },
      body: (p) => ({ practiceClientId: p.pc }),
      carried: (p) => onRow('practice_entry_templates', 'practice_client_id', TEMPLATE, p.pc) },
    { name: 'entry-templates/[id] PUT (work_item_id)', handler: entryTemplateById, method: 'PUT',
      query: { id: TEMPLATE },
      body: (p) => ({ workItemId: p.wi }),
      carried: (p) => onRow('practice_entry_templates', 'work_item_id', TEMPLATE, p.wi) },
    { name: 'jobs/[id] PUT (practice_client_id)', handler: jobById, method: 'PUT', query: { id: JOB },
      body: (p) => ({ practiceClientId: p.pc }),
      carried: (p) => onRow('practice_jobs', 'practice_client_id', JOB, p.pc) },
  ];

  beforeAll(async () => {
    assertDisposable();
    pool = new Pool({ connectionString: DATABASE_URL, max: 2 });
    await pool.query('INSERT INTO companies (id, name, is_active) VALUES ($1, $2, true), ($3, $4, true)',
      [A, 'R073 Co A', B, 'R073 Co B']);
    await pool.query("INSERT INTO users (id, email, role, is_active) VALUES ($1, $2, 'admin', true)",
      [USER, `r073-${USER}@isaflow.test`]);
    await pool.query("INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'admin')", [A, USER]);
    for (const [co, p] of [[A, OWN], [B, FOREIGN]] as const) {
      await pool.query('INSERT INTO practice_client_groups (id, company_id, name) VALUES ($1, $2, $3)',
        [p.grp, co, `R073 group ${co}`]);
      await pool.query(
        `INSERT INTO practice_clients (id, company_id, legal_name, billing_model, status)
         VALUES ($1, $2, $3, 'hourly', 'active')`, [p.pc, co, `R073 client ${co}`]);
      await pool.query('INSERT INTO practice_job_categories (id, company_id, name) VALUES ($1, $2, $3)',
        [p.cat, co, `R073 cat ${co}`]);
      await pool.query('INSERT INTO practice_work_items (id, company_id, category_id, name) VALUES ($1, $2, $3, $4)',
        [p.wi, co, p.cat, `R073 wi ${co}`]);
    }
    await pool.query('INSERT INTO practice_entry_templates (id, company_id, user_id, name) VALUES ($1, $2, $3, $4)',
      [TEMPLATE, A, USER, 'R073 seeded template']);
    await pool.query('INSERT INTO practice_jobs (id, company_id, practice_client_id, title) VALUES ($1, $2, $3, $4)',
      [JOB, A, OWN.pc, 'R073 seeded job']);
    token = await new SignJWT({ sub: USER, aal: 'aal2' })
      .setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h')
      .sign(new TextEncoder().encode(process.env.JWT_SECRET));
  });

  afterAll(async () => {
    if (!pool) return;
    try {
      for (const t of ['practice_client_rate_overrides', 'practice_client_contacts', 'practice_entry_templates', 'practice_jobs', 'practice_work_items',
        'practice_job_categories', 'practice_clients', 'practice_client_groups', 'company_users']) {
        await pool.query(`DELETE FROM ${t} WHERE company_id = ANY($1::uuid[])`, [[A, B]]);
      }
      await pool.query('DELETE FROM companies WHERE id = ANY($1::uuid[])', [[A, B]]);
      await pool.query('DELETE FROM users WHERE id = $1', [USER]);
    } finally {
      await pool.end();
    }
  });

  it.each(CASES)('$name refuses company B\'s parent with a 400 and stores nothing', async (c) => {
    const state = await call(c, c.body(FOREIGN));
    expect(state.statusCode, JSON.stringify(state.body)).toBe(400);
    expect(await c.carried(FOREIGN)).toBe(0);
  });

  it.each(CASES)('$name still stores company A\'s own parent', async (c) => {
    const state = await call(c, c.body(OWN));
    expect(state.statusCode, JSON.stringify(state.body)).toBeLessThan(300);
    expect(await c.carried(OWN)).toBe(1);
  });

  it('client-contacts POST answers 400, not 500, for a clientId that is not a UUID', async () => {
    const before = await count('SELECT count(*) AS n FROM practice_client_contacts WHERE company_id = $1', [A]);
    const state = await call({ handler: clientContacts, method: 'POST' }, { clientId: 'not-a-uuid', name: 'Bad id' });
    expect(state.statusCode).toBe(400);
    expect(await count('SELECT count(*) AS n FROM practice_client_contacts WHERE company_id = $1', [A])).toBe(before);
  });

  // The routed override path checks the client in the route; the fence also sits
  // in both services, so a caller that skips the route (the deprecated legacy
  // shape has no route at all) cannot plant a foreign client either.
  it.each([
    ['practiceClientRateOverrideService', (c: string) => createClientRateOverride(A, c,
      { staffUserId: USER, ratePerHour: 500, effectiveFrom: '2026-01-01' })],
    ['practiceStaffRateService (deprecated)', (c: string) => createLegacyRateOverride(A,
      { clientId: c, userId: USER, rate: 500, effectiveFrom: '2026-01-01' })],
  ] as const)('%s.createClientRateOverride refuses company B\'s client and stores nothing', async (_n, create) => {
    await expect(create(FOREIGN.pc)).rejects.toBeInstanceOf(PracticeParentNotInCompanyError);
    expect(await inA('practice_client_rate_overrides', 'client_id', FOREIGN.pc)).toBe(0);
    // The override service reads the row back joined to auth.users, which the
    // schema fixture does not carry, so its own-client call can fail AFTER the
    // insert. What matters here is that the fence let it through to the insert.
    const own = await create(OWN.pc).then(() => null, (e: unknown) => e);
    expect(own).not.toBeInstanceOf(PracticeParentNotInCompanyError);
    expect(await inA('practice_client_rate_overrides', 'client_id', OWN.pc)).toBeGreaterThan(0);
  });
});
