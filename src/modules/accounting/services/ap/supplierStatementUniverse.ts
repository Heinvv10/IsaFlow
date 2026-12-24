/**
 * How many lines a supplier statement must account for, listed or excluded, counted by the database from the documents
 * themselves. It is the statement's completeness check, so it must not be worked out from the statement's own rows: a
 * document lost between the fetch and the lines has to make the two differ.
 */
import { sql } from '@/lib/neon';
import { documentInPopulationExpr } from '../shared/documentPopulation';
import { documentInLedgerAsAtFragment } from '../shared/softDeleteLedgerPresence';
import { reversedOnExpr } from './supplierLedgerRule';

export async function countSupplierStatementLines(companyId: string, supplierId: string, asAt: string): Promise<number> {
  // One line a document, and a second one where it was voided after its own date, on or before the as-at date.
  const [row] = (await sql`
    SELECT COALESCE(SUM(CASE WHEN d.voided AND d.reversed_on > d.date AND d.reversed_on <= ${asAt}::TEXT
                             THEN 2 ELSE 1 END), 0)::INT AS lines
      FROM (
        SELECT NOT ${documentInLedgerAsAtFragment('si', asAt, companyId)} AS voided,
               to_char(si.invoice_date, 'YYYY-MM-DD') AS date, ${reversedOnExpr('si', companyId, asAt)} AS reversed_on
          FROM supplier_invoices si
         WHERE si.company_id = ${companyId}::UUID AND si.supplier_id = ${supplierId}::UUID AND si.invoice_date <= ${asAt}::DATE
           AND (${documentInLedgerAsAtFragment('si', asAt, companyId)}
             OR (si.deleted_at IS NOT NULL AND ${sql.unsafe(documentInPopulationExpr('si'))}
                 AND ${reversedOnExpr('si', companyId, asAt)} > to_char(si.invoice_date, 'YYYY-MM-DD')))
        UNION ALL
        SELECT sp.status = 'cancelled', to_char(sp.payment_date, 'YYYY-MM-DD'), ${reversedOnExpr('sp', companyId, asAt)}
          FROM supplier_payments sp
         WHERE sp.company_id = ${companyId}::UUID AND sp.supplier_id = ${supplierId}::UUID AND sp.payment_date <= ${asAt}::DATE
        UNION ALL
        SELECT cn.status = 'cancelled', to_char(cn.credit_date, 'YYYY-MM-DD'), ${reversedOnExpr('cn', companyId, asAt)}
          FROM credit_notes cn
         WHERE cn.company_id = ${companyId}::UUID AND cn.type = 'supplier' AND cn.supplier_id = ${supplierId}::UUID
           AND cn.credit_date <= ${asAt}::DATE
      ) d
  `) as { lines: number }[];
  return Number(row!.lines);
}
