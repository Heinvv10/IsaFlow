/**
 * R-087 review round 2 (rev-r087b) — properties that need their own file.
 *
 * Split out of r087-supplier-statement-mark-reconciled-gate.int.test.ts (L4:
 * that file was 459 lines against the 300-line limit) along a real seam:
 * every test here calls `markReconciled` DIRECTLY (never through the HTTP
 * route), so none of it needs the withAuth/withCsrf/withWriteAccess mocks or
 * req()/res() helpers the route-level file still uses for its two base cases.
 *
 * - M1 (MEDIUM, "SPLIT"): an admit persists the fresh lines, not just the
 *   fresh counts.
 * - L2, corrected: the "ties at creation" fixture actually ties, plus a
 *   genuine concurrent double-mark test (two real transactions, matching how
 *   `withAuth` wraps a real request) — the shape a bare, un-transacted
 *   `markReconciled` call cannot prove (mutation MB2).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { Pool, type PoolClient } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { als } from '@/lib/als';
import { sql } from '@/lib/neon';
import {
  markReconciled,
  ReconciliationVarianceError,
  ReconciliationAlreadyReconciledError,
} from '@/modules/accounting/services/capture/supplierStatementReconService';

const describeIfDb = process.env.DATABASE_URL ? describe : describe.skip;

const COMPANY = randomUUID();
const USER = randomUUID();
const DOCUMENT = randomUUID();

async function makeReconciliation(
  supplierId: string, supplierBalance: number, isaflowBalance: number, variance: number,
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

describeIfDb('R-087 review round 2 — properties needing real concurrency or a fresh company', () => {
  beforeAll(async () => {
    assertDisposable();
    await sql`INSERT INTO companies (id, name, registration_number) VALUES (${COMPANY}::UUID, ${'R087 R2 ' + COMPANY}, ${COMPANY.slice(0, 8)})`;
    await sql`INSERT INTO users (id, email, role, is_active) VALUES (${USER}, ${USER + '@test.local'}, 'admin', true)`;
    await sql`INSERT INTO company_users (company_id, user_id, role) VALUES (${COMPANY}::UUID, ${USER}, 'admin')`;
    await sql`INSERT INTO captured_documents (id, file_name, file_type) VALUES (${DOCUMENT}::UUID, ${'r087r2.pdf'}, ${'pdf'})`;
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

  /**
   * Finding 1 (MEDIUM, "SPLIT"): an admitted mark used to write only the
   * header's fresh variance/counts and leave `supplier_statement_lines` (and
   * `missing_in_statement_count`) at whatever the last Rematch produced —
   * permanently, since Rematch refuses a reconciled row. Exact shape the
   * reviewer measured: one matched line (X, 100), one synthetic
   * `missing_in_statement` line for a second bill (Y, 50, not on the
   * statement). Y is then cancelled — the admit must persist the fresh
   * lines, not just the fresh counts, so the reconciled record cannot
   * disagree with itself about what is missing.
   */
  describe('M1 — an admit persists the fresh lines, not just the fresh counts', () => {
    const supplierSplit = randomUUID();
    let billX = '';
    let reconId = '';

    beforeAll(async () => {
      await sql`INSERT INTO suppliers (id, company_id, name) VALUES (${supplierSplit}::UUID, ${COMPANY}::UUID, ${'R087 SPLIT supplier'})`;
      billX = ((await sql`
        INSERT INTO supplier_invoices (company_id, supplier_id, invoice_number, invoice_date, due_date,
          status, subtotal, tax_amount, total_amount, amount_paid, created_by)
        VALUES (${COMPANY}::UUID, ${supplierSplit}::UUID, ${'R087-SPLIT-X'}, CURRENT_DATE, CURRENT_DATE,
          'approved', 100, 0, 100, 0, ${USER}::UUID)
        RETURNING id`) as { id: string }[])[0]!.id;
      const billY = ((await sql`
        INSERT INTO supplier_invoices (company_id, supplier_id, invoice_number, invoice_date, due_date,
          status, subtotal, tax_amount, total_amount, amount_paid, created_by)
        VALUES (${COMPANY}::UUID, ${supplierSplit}::UUID, ${'R087-SPLIT-Y'}, CURRENT_DATE, CURRENT_DATE,
          'approved', 50, 0, 50, 0, ${USER}::UUID)
        RETURNING id`) as { id: string }[])[0]!.id;

      // Statement: balance 100, one line (X, matched). Y is on the ledger but
      // not on the statement — a synthetic `missing_in_statement` line, the
      // shape `buildInserts` creates for an unmatched invoice.
      reconId = await makeReconciliation(supplierSplit, 100, 150, -50);
      await sql`
        INSERT INTO supplier_statement_lines
          (reconciliation_id, line_date, reference, description, debit, credit, matched_supplier_invoice_id, match_confidence, mismatch_reason)
        VALUES
          (${reconId}::UUID, CURRENT_DATE, ${'R087-SPLIT-X'}, ${'matched X'}, 100, 0, ${billX}::UUID, 1.0, NULL),
          (${reconId}::UUID, CURRENT_DATE, ${'R087-SPLIT-Y'}, ${'Invoice R087-SPLIT-Y in ledger but absent from statement'}, 50, 0, ${billY}::UUID, NULL, 'missing_in_statement')
      `;
      await sql`UPDATE supplier_statement_reconciliations
        SET missing_in_isaflow_count = 0, missing_in_statement_count = 1, amount_diff_count = 0
        WHERE id = ${reconId}::UUID`;

      // Y is cancelled — it drops out of the fresh population entirely, so a
      // fresh match no longer sees it as missing from the statement. X is
      // untouched, so the fresh match still ties X and the variance still
      // recomputes to 0 (statement balance 100 == the one open bill, X, 100).
      await sql`UPDATE supplier_invoices SET status = 'cancelled' WHERE id = ${billY}::UUID`;
    }, 60000);

    afterAll(async () => {
      await sql`DELETE FROM supplier_statement_lines WHERE reconciliation_id = ${reconId}::UUID`;
      await sql`DELETE FROM supplier_statement_reconciliations WHERE id = ${reconId}::UUID`;
      await sql`DELETE FROM supplier_invoices WHERE supplier_id = ${supplierSplit}::UUID`;
      await sql`DELETE FROM suppliers WHERE id = ${supplierSplit}::UUID`;
    }, 60000);

    it('the reconciled record\'s lines and counts describe the SAME fresh match — no missing_in_statement line survives once its bill is gone', async () => {
      await expect(markReconciled(COMPANY, reconId, USER)).resolves.toBeUndefined();

      const [header] = (await sql`
        SELECT status, missing_in_isaflow_count, missing_in_statement_count, amount_diff_count
        FROM supplier_statement_reconciliations WHERE id = ${reconId}::UUID
      `) as { status: string; missing_in_isaflow_count: number; missing_in_statement_count: number; amount_diff_count: number }[];
      expect(header).toEqual({
        status: 'reconciled', missing_in_isaflow_count: 0, missing_in_statement_count: 0, amount_diff_count: 0,
      });

      const lines = (await sql`
        SELECT reference, mismatch_reason FROM supplier_statement_lines
        WHERE reconciliation_id = ${reconId}::UUID
        ORDER BY reference
      `) as { reference: string; mismatch_reason: string | null }[];
      // The stale Y line (missing_in_statement, naming a now-cancelled bill)
      // must be GONE, not merely uncounted — persistLinesAndUpdateCounts
      // deletes and rebuilds the line set from the fresh match.
      expect(lines).toEqual([{ reference: 'R087-SPLIT-X', mismatch_reason: null }]);
    });
  });

  /**
   * Finding 2: the round-1 L2 fixture used a supplier carrying an open bill,
   * so its "ties at creation" premise was false and the test proved nothing
   * about the lock. `supplierL2` here carries no bills, so (0, 0, 0)
   * genuinely ties. Also adds the concurrent double-mark test the finding
   * asked for — a bare, un-transacted `markReconciled` call lets its own
   * `FOR UPDATE` auto-commit and release after the first SELECT, which is
   * exactly the gap mutation MB2 exploits, so this test wraps each call in
   * its own explicit transaction, the shape `withAuth` gives a real request.
   */
  describe('L2 (round 1, corrected) — the FOR UPDATE lock is load-bearing', () => {
    const supplierL2 = randomUUID();
    let pool: Pool;

    beforeAll(async () => {
      pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
      await sql`INSERT INTO suppliers (id, company_id, name) VALUES (${supplierL2}::UUID, ${COMPANY}::UUID, ${'R087 L2 supplier'})`;
    });
    afterAll(async () => {
      await pool.end();
      await sql`DELETE FROM suppliers WHERE id = ${supplierL2}::UUID`;
    });

    async function begin(): Promise<PoolClient> {
      const c = await pool.connect();
      await c.query('BEGIN');
      return c;
    }

    it('blocks markReconciled while another session holds the row, and sees that session\'s change once it commits', async () => {
      // supplierL2 carries no bills — this genuinely ties at creation.
      const id = await makeReconciliation(supplierL2, 0, 0, 0);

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

    it('two concurrent marks on a tying statement: exactly one wins, the other is rejected as already-reconciled', async () => {
      const id = await makeReconciliation(supplierL2, 0, 0, 0);
      const userA = randomUUID();
      const userB = randomUUID();

      const a = await pool.connect();
      const b = await pool.connect();
      try {
        await a.query('BEGIN');
        await als.run(
          { client: a, userId: userA, companyId: COMPANY, claims: {} } as never,
          () => markReconciled(COMPANY, id, userA),
        );
        // A has admitted and written status='reconciled' on its own
        // uncommitted transaction — the row lock from its FOR UPDATE is
        // still held until A commits below.

        await b.query('BEGIN');
        let bSettled = false;
        const bDone = als.run(
          { client: b, userId: userB, companyId: COMPANY, claims: {} } as never,
          () => markReconciled(COMPANY, id, userB),
        ).then((r) => r).catch((e: unknown) => e).finally(() => { bSettled = true; });

        await new Promise((r) => setTimeout(r, 700));
        expect(bSettled, 'B proceeded while A still held the row uncommitted').toBe(false);

        await a.query('COMMIT');

        const bResult = await bDone;
        await b.query('ROLLBACK').catch(() => {});
        expect(bResult).toBeInstanceOf(ReconciliationAlreadyReconciledError);

        const [row] = (await sql`
          SELECT status, reconciled_by FROM supplier_statement_reconciliations WHERE id = ${id}::UUID
        `) as { status: string; reconciled_by: string }[];
        expect(row).toEqual({ status: 'reconciled', reconciled_by: userA });
      } finally {
        await a.query('COMMIT').catch(() => {});
        await b.query('ROLLBACK').catch(() => {});
        a.release();
        b.release();
      }
    }, 20000);
  });
});
