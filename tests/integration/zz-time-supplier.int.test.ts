/** Temporary, never committed: how long a 10,000-line supplier statement takes on a throwaway database. */
import { expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { SignJWT } from 'jose';
import { sql } from '@/lib/neon';
import statementRoute from '../../pages/api/accounting/supplier-statement-detail';
import { fetchSupplierStatementData } from '@/modules/accounting/services/ap/supplierStatementService';
import { getSupplierStatementBalances } from '@/modules/accounting/services/ap/supplierStatementBalancesService';
import { assertDisposable, request, response } from './mfa-impersonation-postgres.helpers';
import { seedFiscalYears } from './helpers/fiscalYearSeed';

const COMPANY = randomUUID(); const USER = randomUUID(); const AS_AT = '2027-12-31';

it('times a 10,000-line statement', async () => {
  assertDisposable();
  await sql`INSERT INTO users (id, email, role, is_active) VALUES (${USER}, ${USER + '@test.local'}, 'admin', true)`;
  await sql`INSERT INTO companies (id, name) VALUES (${COMPANY}::UUID, ${'TIMING ' + COMPANY})`;
  await sql`INSERT INTO company_users (company_id, user_id, role) VALUES (${COMPANY}::UUID, ${USER}, 'admin')`;
  await seedFiscalYears(COMPANY, '2025-01-01', '2027-12-31');
  const supplier = ((await sql`INSERT INTO suppliers (company_id, name) VALUES (${COMPANY}::UUID, 'Big') RETURNING id`) as { id: string }[])[0]!.id;
  // 6,000 bills, 3,600 processed payments and 200 voided ones (two lines each): 10,000 lines, each with its journal.
  await sql`WITH d AS (SELECT gen_random_uuid() AS id, gen_random_uuid() AS je, g, DATE '2026-01-01' + (g % 300) AS day FROM generate_series(1, 6000) g),
    j AS (INSERT INTO gl_journal_entries (id, company_id, entry_number, entry_date, description, status, created_by, source)
          SELECT je, ${COMPANY}::UUID, 'TB-' || g, day, 'd', 'posted', ${USER}::UUID, 'manual' FROM d)
    INSERT INTO supplier_invoices (id, company_id, supplier_id, invoice_number, invoice_date, due_date, status, subtotal, tax_amount, total_amount, amount_paid, created_by, gl_journal_entry_id)
    SELECT id, ${COMPANY}::UUID, ${supplier}::UUID, 'B' || g, day, day, 'approved', 100, 15, 115, 0, ${USER}::UUID, je FROM d`;
  await sql`WITH d AS (SELECT gen_random_uuid() AS je, g, DATE '2026-01-01' + (g % 300) AS day FROM generate_series(1, 3800) g),
    j AS (INSERT INTO gl_journal_entries (id, company_id, entry_number, entry_date, description, status, created_by, source)
          SELECT je, ${COMPANY}::UUID, 'TP-' || g, day, 'd', 'posted', ${USER}::UUID, 'manual' FROM d)
    INSERT INTO supplier_payments (company_id, supplier_id, payment_number, payment_date, total_amount, status, created_by, gl_journal_entry_id)
    SELECT ${COMPANY}::UUID, ${supplier}::UUID, 'P' || g, day, 10, CASE WHEN g <= 200 THEN 'cancelled' ELSE 'processed' END, ${USER}::UUID, je FROM d`;
  await sql`INSERT INTO gl_journal_entries (company_id, entry_number, entry_date, description, status, created_by, source, reversal_of_id)
    SELECT ${COMPANY}::UUID, 'TR-' || sp.payment_number, sp.payment_date + 40, 'r', 'posted', ${USER}::UUID, 'manual', sp.gl_journal_entry_id
      FROM supplier_payments sp WHERE sp.company_id = ${COMPANY}::UUID AND sp.status = 'cancelled'`;
  for (const t of ['gl_journal_entries', 'supplier_invoices', 'supplier_payments', 'credit_notes']) await sql.unsafe(`ANALYZE ${t}`);

  const token = await new SignJWT({ sub: USER, aal: 'aal2' }).setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h').sign(new TextEncoder().encode(process.env.JWT_SECRET));
  const timed = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    let result!: T;
    for (const run of ['first', 'second']) {
      const start = performance.now();
      result = await fn();
      process.stdout.write(`TIMING ${label} ${run}: ${Math.round(performance.now() - start)} ms\n`);
    }
    return result;
  };
  const lines = await timed('page route', async () => {
    const req = request({ 'sb-access-token': token, active_company_id: COMPANY }, 'GET');
    (req as unknown as { query: unknown }).query = { supplier_id: supplier, as_at_date: AS_AT };
    const res = response();
    await (statementRoute as unknown as (a: unknown, b: unknown) => Promise<unknown>)(req, res.res);
    expect(res.state.statusCode).toBe(200);
    return (res.state.body as { data: { transactions: unknown[] } }).data.transactions.length;
  });
  expect(lines).toBe(10_000);
  const data = await timed('assistant statement (with the line count)', () => fetchSupplierStatementData(COMPANY, supplier, AS_AT));
  expect([data!.transactions.length, data!.universeTotal - data!.excluded.length]).toEqual([10_000, 10_000]);
  await timed('balances list, whole company', () => getSupplierStatementBalances(COMPANY, AS_AT));
}, 900_000);
