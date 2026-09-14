/**
 * Approved credit notes applied to NO document — the credit leg of both
 * subledgers, read by one query so the two sides cannot disagree about it.
 *
 * AP used to have none: `apSubledgerService` said "AP has no
 * unallocated-credit-note leg in this schema", which was false — a supplier
 * credit note may be raised with no `supplier_invoice_id` (`creditNoteLinkService`
 * accepts it) and approving it debits the payable control account. The control
 * account carried the credit and the subledger did not, so
 * `reconcile_subledger` left 230 unexplained on books that tie (R-084).
 */

import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import type { SubledgerDocument } from './subledgerTypes';
import { toDocument } from './subledgerShared';

export interface CreditNoteLeg {
  /** Negative: a credit note reduces what is owed. */
  creditNotes: SubledgerDocument[];
  rows: DbRow[];
}

export async function getUnallocatedCreditNotes(
  companyId: string,
  side: 'ar' | 'ap',
  asAtDate: string,
): Promise<CreditNoteLeg> {
  const rows = (await (side === 'ar'
    ? sql`
      SELECT cn.id, cn.credit_note_number AS document_number, cn.client_id AS entity_id,
             c.name AS entity_name, cn.credit_date AS document_date, cn.credit_date AS due_date,
             cn.total_amount, 0 AS amount_paid, cn.total_amount AS balance, cn.created_at
      FROM credit_notes cn
      LEFT JOIN customers c ON c.id = cn.client_id AND c.company_id = ${companyId}::UUID
      WHERE cn.company_id = ${companyId}::UUID
        AND cn.type = 'customer'
        AND cn.status = 'approved'
        AND cn.customer_invoice_id IS NULL
        -- A credit note granted after the reporting date had not reduced what
        -- was owed on that date.
        AND cn.credit_date <= ${asAtDate}::DATE
      ORDER BY cn.credit_date, cn.id`
    : sql`
      SELECT cn.id, cn.credit_note_number AS document_number, cn.supplier_id AS entity_id,
             s.name AS entity_name, cn.credit_date AS document_date, cn.credit_date AS due_date,
             cn.total_amount, 0 AS amount_paid, cn.total_amount AS balance, cn.created_at
      FROM credit_notes cn
      LEFT JOIN suppliers s ON s.id = cn.supplier_id AND s.company_id = ${companyId}::UUID
      WHERE cn.company_id = ${companyId}::UUID
        AND cn.type = 'supplier'
        AND cn.status = 'approved'
        AND cn.supplier_invoice_id IS NULL
        AND cn.credit_date <= ${asAtDate}::DATE
      ORDER BY cn.credit_date, cn.id`)) as DbRow[];

  return {
    creditNotes: rows.map((r) => {
      const doc = toDocument(r);
      return { ...doc, balance: -doc.balance };
    }),
    rows,
  };
}
