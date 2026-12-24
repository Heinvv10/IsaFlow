/**
 * Customer invoice create under an `Idempotency-Key`, through the real route and the real withAuth, for a company on the
 * PAYG plan: one key is one invoice, one number and one charge, whether the repeat comes after or during the first
 * request. A request that fails part-way keeps nothing, and a request without a key behaves as before.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';

vi.mock('@/lib/logger', async (orig) => (await import('./bank-idempotency.helpers')).loggerWithFault(await orig()));
vi.mock('@/lib/neon', async (orig) => (await import('./bank-idempotency.helpers')).neonWithFault(await orig()));

import customerInvoicesCreate from '../../pages/api/accounting/customer-invoices-create';
import { getFlowCost } from '@/modules/billing/services/flowOperationCatalog';
import { faults, resetFaults } from './bank-idempotency.helpers';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { callRoute, createUser } from './r035-approval.helpers';
import { cleanupPr4, invoiceCompany } from './r035-pr4.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const companies: string[] = [];
const tokens: Record<string, string> = {};
const customers: Record<string, string> = {};
let a = '';
let b = '';
let f = '';
let g = '';
let createdPlan: string | null = null;
const COST = getFlowCost('invoice.create');

beforeAll(async () => {
  a = await createUser(pool, tokens);
  b = await createUser(pool, tokens);
  f = await invoiceCompany(pool, [[a, 'owner'], [b, 'admin']], companies);
  g = await invoiceCompany(pool, [[a, 'owner']], companies);
  for (const c of [f, g]) {
    customers[c] = crypto.randomUUID();
    await pool.query('INSERT INTO customers(id, company_id, name) VALUES($1, $2, $3)', [customers[c], c, 'idempotent create']);
  }
  createdPlan = (await pool.query(
    `INSERT INTO plans (code, name) VALUES ('payg', 'Create PAYG') ON CONFLICT (code) DO NOTHING RETURNING id`)).rows[0]?.id ?? null;
  await pool.query(`INSERT INTO subscriptions (company_id, plan_id, status) SELECT $1, id, 'active' FROM plans WHERE code = 'payg'`, [f]);
  await pool.query(`INSERT INTO flow_wallet (company_id, balance_flows) VALUES ($1, 10000)
    ON CONFLICT (company_id) DO UPDATE SET balance_flows = 10000`, [f]);
}, 60_000);
beforeEach(() => resetFaults());
afterAll(async () => {
  // flow_ledger refuses DELETE (append-only), and a company delete cascades into it: clear this company's rows first.
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL session_replication_role = replica');
    await c.query('DELETE FROM flow_ledger WHERE company_id = ANY($1)', [companies]);
    await c.query('COMMIT');
  } finally {
    c.release();
  }
  await pool.query('DELETE FROM flow_wallet WHERE company_id = ANY($1)', [companies]);
  await pool.query('DELETE FROM subscriptions WHERE company_id = ANY($1)', [companies]);
  if (createdPlan) await pool.query('DELETE FROM plans WHERE id = $1', [createdPlan]);
  await cleanupPr4(pool, companies, [a, b]); // ends the pool; the keys go with their companies (ON DELETE CASCADE)
});

const key = () => crypto.randomUUID();
const bodyFor = (company: string, description = 'Consulting') => ({
  clientId: customers[company], invoiceDate: '2026-09-01', items: [{ description, quantity: 1, unitPrice: 100 }],
});
const create = (body: unknown, k?: string, company = f, user = a) => callRoute(customerInvoicesCreate, tokens[user]!, company, 'POST', body,
  '/api/accounting/customer-invoices-create', {}, k ? { 'idempotency-key': k } : {});
type Result = Awaited<ReturnType<typeof create>>;
const answer = (r: Result) => ({ status: r.state.statusCode, body: r.state.body });
const idOf = (r: Result) => (r.state.body as { data: { id: string } }).data.id;
const one = async (text: string, params: unknown[]) => Number((await pool.query(text, params)).rows[0]?.n ?? 0);
/** Everything a create writes, for one company. */
const written = async (c = f) => ({
  invoices: await one('SELECT COUNT(*)::INT AS n FROM customer_invoices WHERE company_id = $1', [c]),
  lines: await one('SELECT COUNT(*)::INT AS n FROM customer_invoice_items WHERE invoice_id IN (SELECT id FROM customer_invoices WHERE company_id = $1)', [c]),
  nextNumber: await one(`SELECT next_number AS n FROM company_document_numbers WHERE company_id = $1 AND document_type = 'customer_invoice'`, [c]),
  journals: await one('SELECT COUNT(*)::INT AS n FROM gl_journal_entries WHERE company_id = $1', [c]),
  balance: await one('SELECT balance_flows AS n FROM flow_wallet WHERE company_id = $1', [c]),
});
const oneMore = (before: Awaited<ReturnType<typeof written>>) =>
  ({ ...before, invoices: before.invoices + 1, lines: before.lines + 1, nextNumber: before.nextNumber + 1, balance: before.balance - COST });
const claims = (k: string, c = f) => one(
  'SELECT COUNT(*)::INT AS n FROM http_idempotency_keys WHERE company_id = $1 AND idempotency_key = $2', [c, k]);
const until = async (done: () => boolean) => {
  const end = Date.now() + 15_000;
  while (!done() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  expect(done()).toBe(true);
};

describe('one key, one invoice', () => {
  beforeAll(async () => { expect((await create(bodyFor(f, 'First of all'))).state.statusCode).toBe(201); }); // seeds the number counter

  it('a repeat after the answer (lost on its way back) gets the first answer, and writes and charges nothing', async () => {
    const k = key();
    const before = await written();
    const first = await create(bodyFor(f), k);
    expect(first.state.statusCode, JSON.stringify(first.state.body)).toBe(201);
    const again = await create(bodyFor(f), k);
    expect(answer(again)).toEqual(answer(first));
    expect(await written()).toEqual(oneMore(before));
    expect(again.headers.get('x-flow-cost')).toBeUndefined();
  });

  it('only a repeated answer says it is one', async () => {
    const k = key();
    const first = await create(bodyFor(f), k);
    expect(first.headers.get('idempotent-replayed')).toBeUndefined();
    expect((await create(bodyFor(f), k)).headers.get('idempotent-replayed')).toBe('true');
    expect((await create(bodyFor(f))).headers.get('idempotent-replayed')).toBeUndefined();
  });

  it('a key on another method is not answered with the stored create', async () => {
    const k = key();
    expect((await create(bodyFor(f), k)).state.statusCode).toBe(201);
    const before = await written();
    const put = await callRoute(customerInvoicesCreate, tokens[a]!, f, 'PUT', bodyFor(f),
      '/api/accounting/customer-invoices-create', {}, { 'idempotency-key': k });
    expect(put.state.statusCode).toBe(405);
    expect(await written()).toEqual(before);
  });

  it('a repeat is not answered without a valid CSRF token or once write access is gone', async () => {
    const k = key();
    const first = await create(bodyFor(f), k, f, b);
    expect(first.state.statusCode).toBe(201);
    const badToken = await callRoute(customerInvoicesCreate, tokens[b]!, f, 'POST', bodyFor(f),
      '/api/accounting/customer-invoices-create', {}, { 'idempotency-key': k, 'x-csrf-token': 'another-token' });
    expect(badToken.state.statusCode).toBe(403);
    expect(JSON.stringify(badToken.state.body)).not.toContain(idOf(first));
    const role = (value: string) => pool.query('UPDATE company_users SET role = $3 WHERE company_id = $1 AND user_id = $2', [f, b, value]);
    await role('viewer');
    try {
      const viewer = await create(bodyFor(f), k, f, b);
      expect(viewer.state.statusCode).toBe(403);
      expect(JSON.stringify(viewer.state.body)).not.toContain(idOf(first));
    } finally {
      await role('admin');
    }
  });

  const untimed = (r: Result) => {
    const { meta: _timestamp, ...body } = r.state.body as Record<string, unknown>;
    return { status: r.state.statusCode, body };
  };
  /** A database error inside the create: the answer a key gets is the one without a key, and nothing is kept. */
  const sameAsWithoutKey = async (body: unknown, status: number) => {
    const k = key();
    const before = await written();
    const plain = await create(body);
    const keyed = await create(body, k);
    expect(plain.state.statusCode, JSON.stringify(plain.state.body)).toBe(status);
    expect(untimed(keyed)).toEqual(untimed(plain));
    expect(keyed.headers.get('retry-after')).toBe(plain.headers.get('retry-after'));
    expect({ ...(await written()), claims: await claims(k) }).toEqual({ ...before, claims: 0 });
    return { plain, keyed };
  };

  it('a SQL error inside the create is answered the same with a key', async () => {
    await sameAsWithoutKey(bodyFor(f, 'a NUL \u0000 the database refuses'), 500);
  });

  it('a held invoice number is answered the same with a key, and the retry creates once', async () => {
    const before = await written();
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM company_document_numbers
        WHERE company_id = $1 AND document_type = 'customer_invoice' FOR UPDATE`, [f]);
      const { plain } = await sameAsWithoutKey(bodyFor(f), 503);
      expect(plain.headers.get('retry-after')).toBeDefined();
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect((await create(bodyFor(f), key())).state.statusCode).toBe(201);
    expect(await written()).toEqual(oneMore(before));
  }, 60_000);

  it('two requests at once: one creates, the other gets the same answer', async () => {
    const k = key();
    const before = await written();
    const [x, y] = await Promise.all([create(bodyFor(f), k), create(bodyFor(f), k)]);
    expect([x.state.statusCode, y.state.statusCode], JSON.stringify([x.state.body, y.state.body])).toEqual([201, 201]);
    expect(answer(x)).toEqual(answer(y));
    expect(await written()).toEqual(oneMore(before));
  });

  it('a repeat that arrives while the first is still writing waits for it', async () => {
    const k = key();
    const before = await written();
    let release: () => void = () => {};
    faults.gate = new Promise<void>((resolve) => { release = resolve; });
    faults.holdAfterSql = /INSERT INTO customer_invoice_items/;
    const first = create(bodyFor(f), k);
    await until(() => faults.held);
    let answered = false;
    const second = create(bodyFor(f), k).then((r) => { answered = true; return r; });
    await new Promise((r) => setTimeout(r, 750));
    expect(answered).toBe(false);
    release();
    expect(answer(await second)).toEqual(answer(await first));
    expect(await written()).toEqual(oneMore(before));
  }, 30_000);

  it('when the first takes longer than the wait, the repeat is told to retry and writes nothing', async () => {
    const k = key();
    const before = await written();
    let release: () => void = () => {};
    faults.gate = new Promise<void>((resolve) => { release = resolve; });
    faults.holdAfterSql = /INSERT INTO customer_invoice_items/;
    const first = create(bodyFor(f), k);
    await until(() => faults.held);
    const second = await create(bodyFor(f), k);
    release();
    expect(second.state.statusCode, JSON.stringify(second.state.body)).toBe(503);
    expect(second.headers.get('retry-after')).toBeDefined();
    const done = await first;
    expect(done.state.statusCode).toBe(201);
    expect(answer(await create(bodyFor(f), k))).toEqual(answer(done));
    expect(await written()).toEqual(oneMore(before));
  }, 30_000);

  it('the same key with another body is refused 422 and nothing is written', async () => {
    const k = key();
    expect((await create(bodyFor(f), k)).state.statusCode).toBe(201);
    const before = await written();
    const other = await create(bodyFor(f, 'Something else'), k);
    expect(other.state.statusCode).toBe(422);
    expect(await written()).toEqual(before);
  });

  it('the same key from another company is its own request', async () => {
    const k = key();
    const first = await create(bodyFor(f), k);
    const before = await written(g);
    const theirs = await create(bodyFor(g), k, g);
    expect(theirs.state.statusCode, JSON.stringify(theirs.state.body)).toBe(201);
    expect(idOf(theirs)).not.toBe(idOf(first));
    expect((await written(g)).invoices).toBe(before.invoices + 1);
  });

  it('the same key from another user of the company is refused, not answered with the first invoice', async () => {
    const k = key();
    const first = await create(bodyFor(f), k);
    const before = await written();
    const other = await create(bodyFor(f), k, f, b);
    expect(other.state.statusCode).toBe(422);
    expect(JSON.stringify(other.state.body)).not.toContain(idOf(first));
    expect(await written()).toEqual(before);
  });

  it('a failure part-way keeps nothing, and the same key then creates it once', async () => {
    const k = key();
    const before = await written();
    faults.afterSql = /INSERT INTO customer_invoice_items/;
    const crashed = await create(bodyFor(f), k);
    expect(faults.fired).toHaveLength(1);
    expect(crashed.state.statusCode).toBe(500);
    expect({ ...(await written()), claims: await claims(k) }).toEqual({ ...before, claims: 0 });
    const again = await create(bodyFor(f), k);
    expect(again.state.statusCode, JSON.stringify(again.state.body)).toBe(201);
    expect(await written()).toEqual(oneMore(before));
  });

  it('an answer that cannot be stored keeps nothing and is refunded, and the same key then creates once', async () => {
    const k = key();
    const before = await written();
    faults.afterSql = /UPDATE http_idempotency_keys SET status_code/;
    const failed = await create(bodyFor(f), k);
    expect(faults.fired).toHaveLength(1);
    expect(answer(failed)).toMatchObject({ status: 500, body: { success: false } });
    // The handler had succeeded, so the meter's refund is the one started after the rollback, which nothing awaits.
    await vi.waitFor(async () => expect({ ...(await written()), claims: await claims(k) }).toEqual({ ...before, claims: 0 }),
      { timeout: 5_000 });
    expect((await create(bodyFor(f), k)).state.statusCode).toBe(201);
    expect(await written()).toEqual(oneMore(before));
  });

  it('a refused request frees its key for the corrected one', async () => {
    const k = key();
    const before = await written();
    expect((await create({ ...bodyFor(f), items: [{ description: 'Negative', quantity: -1, unitPrice: 100 }] }, k)).state.statusCode).toBe(400);
    expect(await claims(k)).toBe(0);
    expect((await create(bodyFor(f), k)).state.statusCode).toBe(201);
    expect(await written()).toEqual(oneMore(before));
  });

  it('after 24 h the key has expired: the same key creates again', async () => {
    const k = key();
    const before = await written();
    const first = await create(bodyFor(f), k);
    await pool.query(`UPDATE http_idempotency_keys SET created_at = now() - interval '25 hours' WHERE company_id = $1 AND idempotency_key = $2`, [f, k]);
    expect(idOf(await create(bodyFor(f), k))).not.toBe(idOf(first));
    expect((await written()).invoices).toBe(before.invoices + 2);
  });

  it('without a key (a page opened before this change) two requests create two invoices', async () => {
    const before = await written();
    await create(bodyFor(f));
    await create(bodyFor(f));
    expect((await written()).invoices).toBe(before.invoices + 2);
  });
});
