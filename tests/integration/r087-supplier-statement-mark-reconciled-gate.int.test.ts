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
 *
 * Review round 1 (rev-r087a) added three more properties, each its own
 * `describe` below: M1 (fresh mismatch counts, not the stored header ones),
 * L3 (an already-reconciled statement refuses a second mark), and L2 (the
 * `FOR UPDATE` lock is load-bearing, proven with two real connections).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { Pool, type PoolClient } from 'pg';
import type { NextApiRequest, NextApiResponse } from 'next';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { als } from '@/lib/als';
import { sql } from '@/lib/neon';
import {
  markReconciled,
  ReconciliationVarianceError,
  ReconciliationAlreadyReconciledError,
} from '@/modules/accounting/services/capture/supplierStatementReconService';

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

async function makeReconciliation(
  supplierBalance: number, isaflowBalance: number, variance: number, supplierId: string = SUPPLIER,
) {
  const [row] = (await sql`
    INSERT INTO supplier_statement_reconciliations
      (company_id, supplier_id, source_document_id, statement_date,
       supplier_balance, isaflow_balance, variance, status, created_by)
    VALUES (${COMPANY}::UUID, ${supplierId}::UUID, ${DOCUMENT}::UUID, CURRENT_DATE,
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

  // Shared teardown for every describe in this file — company-scoped, so it
  // must run after ALL of them, not just the first.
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

  /**
   * Review round 1 (rev-r087a), M1: the gate recomputed the variance but
   * trusted the STORED `missing_in_isaflow_count` / `amount_diff_count`.
   * Exact shape measured by the reviewer (P2b): a statement with two matched
   * lines (100 + 100); both bills are then cancelled and one replacement
   * bill of 200 is captured. The stored counts stay 0 (nothing re-ran the
   * matcher); a fresh one shows both lines missing in IsaFlow.
   */
  describe('review round 1, M1 — fresh mismatch counts, not stale header ones', () => {
    const supplierM1 = randomUUID();
    let billA = '';
    let billB = '';
    let reconId = '';

    beforeAll(async () => {
      await sql`INSERT INTO suppliers (id, company_id, name) VALUES (${supplierM1}::UUID, ${COMPANY}::UUID, ${'R087 M1 supplier'})`;
      billA = ((await sql`
        INSERT INTO supplier_invoices (company_id, supplier_id, invoice_number, invoice_date, due_date,
          status, subtotal, tax_amount, total_amount, amount_paid, created_by)
        VALUES (${COMPANY}::UUID, ${supplierM1}::UUID, ${'R087-M1-A'}, CURRENT_DATE, CURRENT_DATE,
          'approved', 100, 0, 100, 0, ${USER}::UUID)
        RETURNING id`) as { id: string }[])[0]!.id;
      billB = ((await sql`
        INSERT INTO supplier_invoices (company_id, supplier_id, invoice_number, invoice_date, due_date,
          status, subtotal, tax_amount, total_amount, amount_paid, created_by)
        VALUES (${COMPANY}::UUID, ${supplierM1}::UUID, ${'R087-M1-B'}, CURRENT_DATE, CURRENT_DATE,
          'approved', 100, 0, 100, 0, ${USER}::UUID)
        RETURNING id`) as { id: string }[])[0]!.id;

      reconId = await makeReconciliation(200, 200, 0, supplierM1);
      await sql`
        INSERT INTO supplier_statement_lines
          (reconciliation_id, line_date, reference, description, debit, credit, matched_supplier_invoice_id, match_confidence)
        VALUES
          (${reconId}::UUID, CURRENT_DATE, ${'R087-M1-A'}, ${'matched A'}, 100, 0, ${billA}::UUID, 1.0),
          (${reconId}::UUID, CURRENT_DATE, ${'R087-M1-B'}, ${'matched B'}, 100, 0, ${billB}::UUID, 1.0)
      `;
      // As struck by the (simulated) prior Rematch: both lines tied, 0 missing.
      await sql`UPDATE supplier_statement_reconciliations
        SET missing_in_isaflow_count = 0, amount_diff_count = 0 WHERE id = ${reconId}::UUID`;

      // Cancel both matched bills; capture one replacement of the combined
      // total. Neither cancelled bill's line can fuzzy-match the 200 bill
      // (100 vs 200 is outside the ±0.5% window), so a fresh match calls both
      // lines missing in IsaFlow — the STORED header does not know this yet.
      await sql`UPDATE supplier_invoices SET status = 'cancelled' WHERE id IN (${billA}::UUID, ${billB}::UUID)`;
      await sql`
        INSERT INTO supplier_invoices (company_id, supplier_id, invoice_number, invoice_date, due_date,
          status, subtotal, tax_amount, total_amount, amount_paid, created_by)
        VALUES (${COMPANY}::UUID, ${supplierM1}::UUID, ${'R087-M1-C'}, CURRENT_DATE, CURRENT_DATE,
          'approved', 200, 0, 200, 0, ${USER}::UUID)`;
    }, 60000);

    afterAll(async () => {
      await sql`DELETE FROM supplier_statement_lines WHERE reconciliation_id = ${reconId}::UUID`;
      await sql`DELETE FROM supplier_statement_reconciliations WHERE id = ${reconId}::UUID`;
      await sql`DELETE FROM supplier_invoices WHERE supplier_id = ${supplierM1}::UUID`;
      await sql`DELETE FROM suppliers WHERE id = ${supplierM1}::UUID`;
    }, 60000);

    it('refuses: the header stored 0 missing lines, but a fresh match finds 2', async () => {
      // Premise: the recomputed variance alone ties (200 supplier vs 200 AP
      // ledger — R087-M1-C is the only open bill). Only the mismatch-count
      // recompute can catch this.
      await expect(markReconciled(COMPANY, reconId, USER)).rejects.toBeInstanceOf(ReconciliationVarianceError);

      const after = await reconStatus(reconId);
      expect(after.status).toBe('unreconciled');
      expect(after.reconciled_at).toBeNull();
    });
  });

  /**
   * Review round 1, L3: re-marking an already-reconciled statement must not
   * rewrite the variance/balance/reconciled_by it was reconciled at.
   */
  describe('review round 1, L3 — an already-reconciled statement refuses a second mark', () => {
    it('refuses without touching the row, and the message does not send the caller to Rematch (which would itself refuse)', async () => {
      const id = await makeReconciliation(300, 300, 0); // ties: would admit if re-evaluated
      await markReconciled(COMPANY, id, USER);
      const reconciled = await reconStatus(id);
      expect(reconciled.status).toBe('reconciled');

      // A backdated bill that would move the recompute if it ever ran again —
      // proving it does NOT run is the point.
      await sql`
        INSERT INTO supplier_invoices (company_id, supplier_id, invoice_number, invoice_date, due_date,
          status, subtotal, tax_amount, total_amount, amount_paid, created_by)
        VALUES (${COMPANY}::UUID, ${SUPPLIER}::UUID, ${'R087-L3-BACKDATED'}, CURRENT_DATE, CURRENT_DATE,
          'approved', 999, 0, 999, 0, ${USER}::UUID)`;

      const before = await reconStatus(id);
      await expect(markReconciled(COMPANY, id, 'a-different-user-id-' + randomUUID()))
        .rejects.toBeInstanceOf(ReconciliationAlreadyReconciledError);

      const after = await reconStatus(id);
      expect(after).toEqual(before); // variance/status/reconciled_at all unchanged

      let message = '';
      try {
        await markReconciled(COMPANY, id, USER);
      } catch (err) {
        message = String((err as Error).message);
      }
      expect(message.toLowerCase()).not.toContain('rematch');

      await sql`DELETE FROM supplier_invoices WHERE invoice_number = ${'R087-L3-BACKDATED'} AND company_id = ${COMPANY}::UUID`;
    });
  });

  /**
   * Review round 1, L2: no author test caught the `FOR UPDATE` being
   * removed. Two real connections: session A holds the row via a raw
   * `FOR UPDATE`, then changes the statement's own `supplier_balance` while
   * still holding it. `markReconciled` on session B must BLOCK rather than
   * read the pre-change header — proven by (1) it does not settle while A
   * holds the row, and (2) once A commits, B's outcome reflects A's write,
   * not the value read before A started.
   */
  describe('review round 1, L2 — the FOR UPDATE lock is load-bearing', () => {
    let pool: Pool;

    beforeAll(() => { pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 }); });
    afterAll(async () => { await pool.end(); });

    async function begin(): Promise<PoolClient> {
      const c = await pool.connect();
      await c.query('BEGIN');
      return c;
    }

    it('blocks markReconciled while another session holds the row, and sees that session\'s change once it commits', async () => {
      // Ties at creation — would ADMIT on a stale read.
      const id = await makeReconciliation(0, 0, 0);

      const a = await begin();
      const b = await pool.connect();
      try {
        await a.query('SELECT id FROM supplier_statement_reconciliations WHERE id = $1 FOR UPDATE', [id]);

        let settled = false;
        const bDone = als.run(
          { client: b, userId: USER, companyId: COMPANY, claims: {} } as never,
          () => markReconciled(COMPANY, id, USER),
        ).then((r) => r).catch((e: unknown) => e).finally(() => { settled = true; });

        await new Promise((r) => setTimeout(r, 700));
        expect(settled, 'markReconciled proceeded while another session held the row').toBe(false);

        // While A still holds the lock: move supplier_balance so it no longer
        // ties against the AP ledger (still 0). If B read the header BEFORE
        // this write (lock removed), it would incorrectly admit at 0/0.
        await a.query('UPDATE supplier_statement_reconciliations SET supplier_balance = $2 WHERE id = $1', [id, 999]);
        await a.query('COMMIT');

        const result = await bDone;
        expect(result).toBeInstanceOf(ReconciliationVarianceError);
      } finally {
        await b.query('COMMIT').catch(() => {});
        b.release();
        a.release();
      }
    }, 20000);
  });
});
