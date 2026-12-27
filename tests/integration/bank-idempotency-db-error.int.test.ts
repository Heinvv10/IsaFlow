/**
 * A database error that aborts the request transaction is answered the same with an Idempotency-Key as without one,
 * also when it is storing the answer that fails: one whole error answer, nothing kept, and a resend stores it once.
 * Real PostgreSQL, real withAuth and real HTTP: a second answer written over the first only shows on the wire.
 */
import http from 'node:http';
import { apiResolver } from 'next/dist/server/api-utils/node/api-resolver';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The statement matching `at` is replaced by one that raises `code` in PostgreSQL, so the transaction really aborts,
 * or by `instead`.
 */
const fault = vi.hoisted(() => ({ at: null as RegExp | null, code: '', instead: '', fired: 0 }));
vi.mock('@/lib/neon', async (orig) => {
  const real = await orig<Record<string, unknown>>();
  type Sql = (strings: TemplateStringsArray, ...values: unknown[]) => unknown;
  const realSql = real.sql as Sql;
  const sql = Object.assign((strings: TemplateStringsArray, ...values: unknown[]) => {
    if (!fault.at?.test(strings.join('?'))) return realSql(strings, ...values);
    fault.fired += 1;
    const raise = fault.instead || `DO $$ BEGIN RAISE EXCEPTION 'injected' USING ERRCODE = '${fault.code}'; END $$`;
    return realSql(Object.assign([raise], { raw: [raise] }) as unknown as TemplateStringsArray); // lazy, as the real one
  }, realSql);
  return { ...real, sql };
});

import * as bulk from '../../pages/api/accounting/bank-bulk-accept';
import * as manual from '../../pages/api/accounting/bank-transactions-manual';
import * as transfers from '../../pages/api/accounting/bank-transfers';
import * as changeVat from '../../pages/api/accounting/bank-transactions-change-vat';
import { bankCompany, cleanupBankControlsA, type BankCompany } from './bank-controls-a.helpers';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { callRoute, createUser } from './r035-approval.helpers';
import { dataOf } from './r035-pr2.helpers';

assertDisposable();
const ROUTES = {
  'bank-bulk-accept': bulk, 'bank-transactions-change-vat': changeVat,
  'bank-transactions-manual': manual, 'bank-transfers': transfers,
};
type Route = keyof typeof ROUTES;
const csrf = 'idem-csrf-0123456789-0123456789-0123456789';
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const companies: string[] = [];
const tokens: Record<string, string> = {};
let user = '';
let server: http.Server;
let base = '';

beforeAll(async () => {
  user = await createUser(pool, tokens);
  const ctx = { previewModeId: 'a'.repeat(32), previewModeEncryptionKey: 'b'.repeat(64), previewModeSigningKey: 'c'.repeat(64) };
  server = http.createServer((req, res) => {
    void apiResolver(req, res, {}, ROUTES[req.url!.split('/').pop() as Route], ctx as never, false);
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/accounting/`;
}, 60_000);
afterAll(async () => {
  server.closeAllConnections();
  server.close();
  await pool.query('DELETE FROM http_idempotency_keys WHERE company_id = ANY($1)', [companies]);
  await pool.query('UPDATE bank_transactions SET auto_post_run_id = NULL WHERE company_id = ANY($1)', [companies]);
  await pool.query('DELETE FROM bank_transactions WHERE company_id = ANY($1)', [companies]);
  await cleanupBankControlsA(pool, companies, [user]); // ends the pool
}, 120_000);

const count = async (text: string, params: unknown[]) => Number((await pool.query(text, params)).rows[0].n);
const journals = (f: BankCompany) => count('SELECT COUNT(*)::INT AS n FROM gl_journal_entries WHERE company_id = $1', [f.c]);
const claims = (f: BankCompany, key: string) => count(
  'SELECT COUNT(*)::INT AS n FROM http_idempotency_keys WHERE company_id = $1 AND idempotency_key = $2', [f.c, key]);

/** The answer as the browser receives it; a body that is not whole JSON stays a string. */
async function post(f: BankCompany, route: Route, body: unknown, key?: string) {
  const res = await fetch(base + route, {
    method: 'POST', signal: AbortSignal.timeout(30_000), body: JSON.stringify(body),
    headers: {
      'content-type': 'application/json', 'x-csrf-token': csrf, ...(key && { 'idempotency-key': key }),
      cookie: `sb-access-token=${tokens[user]}; active_company_id=${f.c}; isaflow_csrf=${csrf}`,
    },
  });
  const text = await res.text();
  let json: unknown = text;
  try {
    const { meta: _meta, ...rest } = JSON.parse(text) as Record<string, unknown>;
    json = rest;
  } catch { /* left as received */ }
  return { status: res.status, retryAfter: res.headers.get('retry-after'), body: json };
}

const newCompany = () => bankCompany(pool, [[user, 'admin']], companies);
const manualBody = (f: BankCompany, amount: number) => ({ type: 'spend', bankAccountId: f.bank, date: '2026-09-01', amount,
  allocationType: 'account', contraAccountId: f.expA, reference: 'IDEM', description: 'IDEM' });

/** One company with a request ready to send and the number of journals it stores when it goes through. */
const ready: Record<Route, () => Promise<{ f: BankCompany; body: unknown; adds: number }>> = {
  'bank-bulk-accept': async () => {
    const f = await newCompany();
    await pool.query(`INSERT INTO bank_auto_post_settings(company_id, enabled, min_confidence, amount_cap, llm_enabled,
      llm_min_confidence, llm_amount_cap) VALUES($1, false, 0.90, 0, false, 0.95, 0)`, [f.c]);
    for (const amount of [-101, -102]) {
      await pool.query(`INSERT INTO bank_transactions(company_id, bank_account_id, transaction_date, amount, description,
        status, suggested_gl_account_id, suggested_confidence, suggested_strategy)
        VALUES($1, $2, '2026-09-01', $3, 'IDEM line', 'imported', $4, 0.97, 'history')`, [f.c, f.bank, amount, f.expA]);
    }
    const seen = await callRoute(bulk.default, tokens[user]!, f.c, 'GET', undefined, '/api/accounting/bank-bulk-accept',
      { bankAccountId: f.bank });
    return { f, body: { action: 'confirm', previewToken: dataOf<{ previewToken: string }>(seen).previewToken }, adds: 2 };
  },
  'bank-transactions-change-vat': async () => {
    const f = await newCompany();
    const made = await callRoute(manual.default, tokens[user]!, f.c, 'POST', manualBody(f, 103),
      '/api/accounting/bank-transactions-manual');
    const id = dataOf<{ bankTransactionId: string }>(made).bankTransactionId;
    return { f, body: { transactionIds: [id], vatCode: 'exempt' }, adds: 2 }; // the reversal and the new journal
  },
  'bank-transactions-manual': async () => {
    const f = await newCompany();
    return { f, body: manualBody(f, 104), adds: 1 };
  },
  'bank-transfers': async () => {
    const f = await newCompany();
    return { f, body: { fromAccountId: f.bank, toAccountId: f.bank2, amount: 105, transferDate: '2026-09-01', reference: 'IDEM' }, adds: 1 };
  },
};

/** Fails without a key and with one, then retries the key: same answer, nothing stored, stored once on the retry. */
async function check(route: Route, failing: (f: BankCompany, send: () => Promise<void>) => Promise<void>,
  status: number, retryAfter: string | null) {
  const { f, body, adds } = await ready[route]();
  const before = await journals(f);
  const key = crypto.randomUUID();
  let plain: Awaited<ReturnType<typeof post>> | undefined;
  let keyed: typeof plain;
  await failing(f, async () => {
    plain = await post(f, route, body);
    keyed = await post(f, route, body, key);
  });
  expect(plain).toMatchObject({ status, retryAfter, body: { success: false } });
  expect(keyed).toEqual(plain);
  expect(await journals(f)).toBe(before);
  expect(await claims(f, key)).toBe(0);
  const retry = await post(f, route, body, key);
  expect(retry).toMatchObject({ status: 200, body: { success: true } });
  expect(await journals(f)).toBe(before + adds);
  expect(await post(f, route, body, key)).toEqual(retry);
  expect(await journals(f)).toBe(before + adds);
}

const injected = (at: RegExp, code: string) => async (_f: BankCompany, send: () => Promise<void>) => {
  Object.assign(fault, { at, code, instead: '', fired: 0 });
  try { await send(); } finally { fault.at = null; }
  expect(fault.fired).toBe(2); // once per send: the pattern still names a statement the route runs
};

describe('a database error with an Idempotency-Key', () => {
  it('change VAT, lock timeout: the whole 503 with Retry-After', () => check(
    'bank-transactions-change-vat', injected(/FROM vat_period_locks/, '55P03'), 503, '2'), 60_000);

  it('bulk accept, deadlock after the lines: the whole 503 with Retry-After', () => check(
    'bank-bulk-accept', injected(/UPDATE bank_auto_post_runs SET posted_count/, '40P01'), 503, '2'), 60_000);

  it('bulk accept, SQL error after the lines: the whole 500', () => check(
    'bank-bulk-accept', injected(/UPDATE bank_auto_post_runs SET posted_count/, '22012'), 500, null), 60_000);

  it('bulk accept while another connection holds the bank account: the whole 503', () => check(
    'bank-bulk-accept', async (f, send) => {
      const holder = await pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM gl_accounts WHERE id = $1 FOR UPDATE', [f.bank]);
        await send();
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
    }, 503, '2'), 60_000);
});

/** The handler has answered; then writing that answer onto the claim fails. */
async function storeFails(route: Route, how: { code?: string; instead?: string }, status: number, code: string,
  retryAfter: string | null) {
  const { f, body, adds } = await ready[route]();
  const before = await journals(f);
  const key = crypto.randomUUID();
  Object.assign(fault, { at: /UPDATE http_idempotency_keys SET status_code/, code: '', instead: '', fired: 0, ...how });
  let failed: Awaited<ReturnType<typeof post>>;
  try { failed = await post(f, route, body, key); } finally { fault.at = null; }
  expect(fault.fired).toBe(1);
  expect(failed).toMatchObject({ status, retryAfter, body: { success: false } }); // a cut-off body stays a string
  expect(JSON.stringify(failed.body)).toContain(code);
  expect(await journals(f)).toBe(before);
  expect(await claims(f, key)).toBe(0);
  const retry = await post(f, route, body, key);
  expect(retry).toMatchObject({ body: { success: true } });
  expect([200, 201]).toContain(retry.status);
  expect(await journals(f)).toBe(before + adds);
  expect(await post(f, route, body, key)).toEqual(retry);
  expect(await journals(f)).toBe(before + adds);
}

describe('storing the answer fails', () => {
  it('bank transfer, statement cancelled: the whole 500', () => storeFails(
    'bank-transfers', { code: '57014' }, 500, 'INTERNAL_SERVER_ERROR', null), 60_000);

  it('manual bank transaction, deadlock: the whole 503 with Retry-After', () => storeFails(
    'bank-transactions-manual', { code: '40P01' }, 503, 'ROW_LOCK_TIMEOUT', '2'), 60_000);

  it('change VAT, lock timeout: the whole 503 with Retry-After', () => storeFails(
    'bank-transactions-change-vat', { code: '55P03' }, 503, 'ROW_LOCK_TIMEOUT', '2'), 60_000);

  it('bulk accept, statement cancelled: the whole 500', () => storeFails(
    'bank-bulk-accept', { code: '57014' }, 500, 'INTERNAL_SERVER_ERROR', null), 60_000);

  it('no claim left to store it on: rolled back, not posted twice by the resend', () => storeFails(
    'bank-transfers', { instead: 'SELECT 1 WHERE false' }, 500, 'INTERNAL_SERVER_ERROR', null), 60_000);
});
