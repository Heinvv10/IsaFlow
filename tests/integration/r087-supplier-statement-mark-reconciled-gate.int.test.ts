/**
 * R-087 — the mark-reconciled route refuses a non-zero variance, recomputed
 * at the moment of the call, before any write. Previously the route wrote
 * `status = 'reconciled'` unconditionally; only the UI's `canReconcile` flag
 * (now `canMarkReconciled`, shared with the server) stopped the button.
 *
 * Only the request wrappers (withAuth/withCsrf/withWriteAccess) are stubbed,
 * same as k074 — withErrorHandler and the service run for real against the
 * disposable fixture, so this exercises the actual status code the route
 * returns and confirms the row is untouched on refusal.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import type { NextApiRequest, NextApiResponse } from 'next';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { sql } from '@/lib/neon';

vi.mock('@/lib/auth', () => ({
  withAuth: (fn: unknown) => fn,
}));
vi.mock('@/lib/auth/withCsrf', () => ({ withCsrf: (fn: unknown) => fn }));
vi.mock('@/lib/auth/withWriteAccess', () => ({ withWriteAccess: (fn: unknown) => fn }));

const describeIfDb = process.env.DATABASE_URL ? describe : describe.skip;

const COMPANY = randomUUID();
const USER = randomUUID();
const SUPPLIER = randomUUID();
const DOCUMENT = randomUUID();

async function makeReconciliation(supplierBalance: number, isaflowBalance: number, variance: number) {
  const [row] = (await sql`
    INSERT INTO supplier_statement_reconciliations
      (company_id, supplier_id, source_document_id, statement_date,
       supplier_balance, isaflow_balance, variance, status, created_by)
    VALUES (${COMPANY}::UUID, ${SUPPLIER}::UUID, ${DOCUMENT}::UUID, CURRENT_DATE,
      ${supplierBalance}, ${isaflowBalance}, ${variance}, 'unreconciled', ${USER}::UUID)
    RETURNING id
  `) as { id: string }[];
  return row!.id;
}

async function reconStatus(id: string) {
  const [row] = (await sql`
    SELECT status, variance, reconciled_at FROM supplier_statement_reconciliations WHERE id = ${id}::UUID
  `) as { status: string; variance: string; reconciled_at: string | null }[];
  return row!;
}

function req(id: string): NextApiRequest {
  return {
    method: 'POST',
    url: `/api/accounting/supplier-statements/${id}/mark-reconciled`,
    headers: {},
    query: { id },
    companyId: COMPANY,
    user: { id: USER },
  } as unknown as NextApiRequest;
}

function res() {
  const state = { statusCode: 200, body: undefined as unknown };
  const r = {
    status(code: number) { state.statusCode = code; return r; },
    json(body: unknown) { state.body = body; return r; },
    setHeader() { return r; },
    end() { return r; },
  } as unknown as NextApiResponse;
  return { res: r, state };
}

describeIfDb('R-087 mark-reconciled variance gate — real route', () => {
  beforeAll(async () => {
    assertDisposable();
    await sql`INSERT INTO companies (id, name, registration_number) VALUES (${COMPANY}::UUID, ${'R087 ' + COMPANY}, ${COMPANY.slice(0, 8)})`;
    await sql`INSERT INTO users (id, email, role, is_active) VALUES (${USER}, ${USER + '@test.local'}, 'admin', true)`;
    await sql`INSERT INTO company_users (company_id, user_id, role) VALUES (${COMPANY}::UUID, ${USER}, 'admin')`;
    await sql`INSERT INTO suppliers (id, company_id, name) VALUES (${SUPPLIER}::UUID, ${COMPANY}::UUID, ${'R087 supplier'})`;
    await sql`INSERT INTO captured_documents (id, file_name, file_type) VALUES (${DOCUMENT}::UUID, ${'r087.pdf'}, ${'pdf'})`;
    // A bill the supplier's statement never claims — the recompute must find
    // it and refuse, regardless of what the header's stored variance says.
    await sql`
      INSERT INTO supplier_invoices (company_id, supplier_id, invoice_number, invoice_date, due_date,
        status, subtotal, tax_amount, total_amount, amount_paid, created_by)
      VALUES (${COMPANY}::UUID, ${SUPPLIER}::UUID, ${'R087-BILL'}, CURRENT_DATE, CURRENT_DATE,
        'approved', 300, 0, 300, 0, ${USER}::UUID)`;
  }, 60000);

  afterAll(async () => {
    await sql`DELETE FROM supplier_statement_lines WHERE reconciliation_id IN
      (SELECT id FROM supplier_statement_reconciliations WHERE company_id = ${COMPANY}::UUID)`;
    await sql`DELETE FROM supplier_statement_reconciliations WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM supplier_invoices WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM captured_documents WHERE id = ${DOCUMENT}::UUID`;
    await sql`DELETE FROM suppliers WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM company_users WHERE user_id = ${USER}`;
    await sql`DELETE FROM companies WHERE id = ${COMPANY}::UUID`;
    await sql`DELETE FROM users WHERE id = ${USER}`;
  }, 60000);

  it('refuses with a 4xx and writes nothing when the header STORED a nil variance but the AP ledger owes 300 more', async () => {
    // The route module is imported after the mocks above are hoisted.
    const { default: handler } = await import(
      '../../pages/api/accounting/supplier-statements/[id]/mark-reconciled'
    );
    const id = await makeReconciliation(0, 0, 0); // stale-clean: struck before R087-BILL existed
    const { res: r, state } = res();

    await (handler as unknown as (a: unknown, b: unknown) => Promise<void>)(req(id), r);

    expect(state.statusCode).toBeGreaterThanOrEqual(400);
    expect(state.statusCode).toBeLessThan(500);
    const after = await reconStatus(id);
    expect(after.status).toBe('unreconciled');
    expect(after.reconciled_at).toBeNull();
  });

  it('admits and writes when the recomputed variance ties the AP ledger', async () => {
    const { default: handler } = await import(
      '../../pages/api/accounting/supplier-statements/[id]/mark-reconciled'
    );
    // Supplier claims exactly the 300 we owe on the ledger.
    const id = await makeReconciliation(300, 300, 0);
    const { res: r, state } = res();

    await (handler as unknown as (a: unknown, b: unknown) => Promise<void>)(req(id), r);

    expect(state.statusCode).toBe(200);
    const after = await reconStatus(id);
    expect(after.status).toBe('reconciled');
    expect(after.reconciled_at).not.toBeNull();
  });
});
