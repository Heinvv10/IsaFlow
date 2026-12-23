/**
 * A database error that aborts the request transaction is answered the same with an Idempotency-Key as without one.
 * Real PostgreSQL, real withAuth and real HTTP: a second answer written over the first only shows on the wire.
 */
import http from 'node:http';
import { apiResolver } from 'next/dist/server/api-utils/node/api-resolver';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/** The statement matching `at` is replaced by one that raises `code` in PostgreSQL, so the transaction really aborts. */
const fault = vi.hoisted(() => ({ at: null as RegExp | null, code: '', fired: 0 }));
vi.mock('@/lib/neon', async (orig) => {
  const real = await orig<Record<string, unknown>>();
  type Sql = (strings: TemplateStringsArray, ...values: unknown[]) => unknown;
  const realSql = real.sql as Sql;
  const sql = Object.assign((strings: TemplateStringsArray, ...values: unknown[]) => {
    if (!fault.at?.test(strings.join('?'))) return realSql(strings, ...values);
    fault.fired += 1;
    const raise = `DO $$ BEGIN RAISE EXCEPTION 'injected' USING ERRCODE = '${fault.code}'; END $$`;
    return realSql(Object.assign([raise], { raw: [raise] }) as unknown as TemplateStringsArray); // lazy, as the real one
  }, realSql);
  return { ...real, sql };
});

import * as bulk from '../../pages/api/accounting/bank-bulk-accept';
import * as manual from '../../pages/api/accounting/bank-transactions-manual';
import * as changeVat from '../../pages/api/accounting/bank-transactions-change-vat';
import { bankCompany, cleanupBankControlsA, type BankCompany } from './bank-controls-a.helpers';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { callRoute, createUser } from './r035-approval.helpers';
import { dataOf } from './r035-pr2.helpers';

assertDisposable();
const ROUTES = { 'bank-bulk-accept': bulk, 'bank-transactions-change-vat': changeVat };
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

/** One company with a request ready to send and the number of journals it stores when it goes through. */
const ready: Record<Route, () => Promise<{ f: BankCompany; body: unknown; adds: number }>> = {
  'bank-bulk-accept': async () => {
    const f = await bankCompany(pool, [[user, 'admin']], companies);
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
    const f = await bankCompany(pool, [[user, 'admin']], companies);
    const made = await callRoute(manual.default, tokens[user]!, f.c, 'POST', { type: 'spend', bankAccountId: f.bank,
      date: '2026-09-01', amount: 103, allocationType: 'account', contraAccountId: f.expA, reference: 'IDEM',
      description: 'IDEM' }, '/api/accounting/bank-transactions-manual');
    const id = dataOf<{ bankTransactionId: string }>(made).bankTransactionId;
    return { f, body: { transactionIds: [id], vatCode: 'exempt' }, adds: 2 }; // the reversal and the new journal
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
  Object.assign(fault, { at, code, fired: 0 });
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
