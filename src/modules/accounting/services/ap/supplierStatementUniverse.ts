/**
 * How many lines a supplier statement must account for, listed or excluded, counted by the database from the documents
 * themselves. It is the statement's completeness check, so it must not be worked out from the statement's own rows: a
 * document lost between the fetch and the lines has to make the two differ.
 */
import { sql } from '@/lib/neon';
import { documentInPopulationExpr } from '../shared/documentPopulation';
import { reversalDatesExpr } from './supplierLedgerRule';

export async function countSupplierStatementLines(companyId: string, supplierId: string, asAt: string): Promise<number> {
  // A line each time a document starts or stops counting: one for its own date if its journal stands then, one for every
  // later day with an odd number of reversals. One that never counts is named once, a deleted bill not at all.
  const [row] = (await sql`
    SELECT COALESCE(SUM(CASE WHEN c.changes > 0 THEN c.changes WHEN d.deleted THEN 0 ELSE 1 END), 0)::INT AS lines
      FROM (
        SELECT si.deleted_at IS NOT NULL AS deleted, ${sql.unsafe(documentInPopulationExpr('si'))} AS in_ledger,
               si.deleted_at IS NOT NULL AS voided, to_char(si.invoice_date, 'YYYY-MM-DD') AS date,
               ${reversalDatesExpr('si', companyId, asAt)} AS reversals
          FROM supplier_invoices si
         WHERE si.company_id = ${companyId}::UUID AND si.supplier_id = ${supplierId}::UUID AND si.invoice_date <= ${asAt}::DATE
        UNION ALL
        SELECT FALSE, sp.status IN ('processed', 'reconciled', 'paid', 'cancelled'), sp.status = 'cancelled',
               to_char(sp.payment_date, 'YYYY-MM-DD'), ${reversalDatesExpr('sp', companyId, asAt)}
          FROM supplier_payments sp
         WHERE sp.company_id = ${companyId}::UUID AND sp.supplier_id = ${supplierId}::UUID AND sp.payment_date <= ${asAt}::DATE
        UNION ALL
        SELECT FALSE, cn.status IN ('approved', 'partially_applied', 'applied', 'cancelled'), cn.status = 'cancelled',
               to_char(cn.credit_date, 'YYYY-MM-DD'), ${reversalDatesExpr('cn', companyId, asAt)}
          FROM credit_notes cn
         WHERE cn.company_id = ${companyId}::UUID AND cn.type = 'supplier' AND cn.supplier_id = ${supplierId}::UUID
           AND cn.credit_date <= ${asAt}::DATE
      ) d
     CROSS JOIN LATERAL (
       SELECT CASE WHEN NOT d.in_ledger OR (d.voided AND (d.reversals IS NULL
                    OR (NOT d.deleted AND cardinality(d.reversals) = 0))) THEN 0 ELSE
              ((SELECT COUNT(*) FROM unnest(d.reversals) AS r(day) WHERE r.day <= d.date) % 2 = 0)::INT
              + (SELECT COUNT(*) FROM (SELECT 1 FROM unnest(d.reversals) AS r(day) WHERE r.day > d.date AND r.day <= ${asAt}::TEXT
                                       GROUP BY r.day HAVING COUNT(*) % 2 = 1) flips) END AS changes
     ) c
  `) as { lines: number }[];
  return Number(row!.lines);
}
