/**
 * Supplier Transaction Ledger API
 * GET /api/accounting/reports-supplier-ledger?supplierId=&dateFrom=&dateTo=
 *
 * Returns a single supplier's invoices, credit notes and payments with a running balance. A date range opens with what
 * was owed before it, from the same three sources.
 */

import type { NextApiRequest, NextApiResponse } from 'next';
import { sql } from '@/lib/neon';
import { withErrorHandler } from '@/lib/api-error-handler';
import { apiResponse } from '@/lib/apiResponse';
import { withAuth, type CompanyAuthedRequest } from '@/lib/auth';
import { log } from '@/lib/logger';
import { fmtDate } from '@/lib/fmtDate';
import { isRealCalendarDate } from '@/lib/validation';
import { SUPPLIER_BILL_COUNTS, SUPPLIER_CREDIT_NOTE_COUNTS, SUPPLIER_PAYMENT_COUNTS } from '@/modules/accounting/services/ap/supplierLedgerRule';
import { documentInLedgerAsAtFragment } from '@/modules/accounting/services/shared/softDeleteLedgerPresence';

interface LedgerRow {
  type: string;
  transaction_id: string;
  reference: string | null;
  transaction_date: string;
  debit: number;
  credit: number;
  status: string;
  running_balance: number;
}

interface LedgerResult {
  supplier_name: string;
  opening_balance: number;
  closing_balance: number;
  transactions: LedgerRow[];
}

type DbRow = {
  type: string;
  transaction_id: string;
  reference: string | null;
  transaction_date: Date | string;
  debit: string | number;
  credit: string | number;
  status: string;
};

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    return apiResponse.methodNotAllowed(res, req.method ?? 'UNKNOWN', ['GET']);
  }

  const { companyId } = req as CompanyAuthedRequest;
  const { supplierId, dateFrom, dateTo } = req.query;

  if (!supplierId || typeof supplierId !== 'string') {
    return apiResponse.badRequest(res, 'supplierId is required');
  }

  // The opening balance is split off by comparing these as text, so only a real YYYY-MM-DD may pass.
  for (const [name, value] of [['dateFrom', dateFrom], ['dateTo', dateTo]] as const) {
    if (value !== undefined && value !== '' && (typeof value !== 'string' || !isRealCalendarDate(value))) {
      return apiResponse.badRequest(res, `${name} must be a real date (YYYY-MM-DD)`);
    }
  }

  const dateFromVal = typeof dateFrom === 'string' && dateFrom ? dateFrom : null;
  const dateToVal = typeof dateTo === 'string' && dateTo ? dateTo : null;
  if (dateFromVal !== null && dateToVal !== null && dateFromVal > dateToVal) {
    return apiResponse.badRequest(res, 'dateFrom must not be after dateTo');
  }

  try {
    // Resolve supplier name
    const supplierRows = (await sql`
      SELECT name
      FROM suppliers
      WHERE id = ${supplierId}
        AND company_id = ${companyId}
        AND deleted_at IS NULL
      LIMIT 1
    `) as { name: string }[];

    if (!supplierRows.length) {
      return apiResponse.notFound(res, 'Supplier', supplierId);
    }

    const supplierName = (supplierRows[0] as { name: string }).name;

    // Everything up to dateTo; what falls before dateFrom is the opening balance, so both follow one set of rules.
    const rows = (await sql`
      SELECT
        'invoice'                                         AS type,
        si.id                                             AS transaction_id,
        si.invoice_number                                 AS reference,
        si.invoice_date                                   AS transaction_date,
        si.total_amount                                   AS debit,
        0                                                 AS credit,
        si.status,
        0                                                 AS day_order
      FROM supplier_invoices si
      WHERE si.company_id = ${companyId}
        AND si.supplier_id = ${supplierId}
        -- Which bills, payments and credit notes count is the supplier statement's rule (ap/supplierLedgerRule).
        AND ${sql.unsafe(SUPPLIER_BILL_COUNTS)}
        -- A soft-deleted bill leaves when the delete's reversal reaches the ledger: dated to dateTo, or to today
        -- without one (a NULL date would drop every deleted bill).
        AND ${documentInLedgerAsAtFragment('si', dateToVal ?? fmtDate(new Date()), companyId)}
        AND (${dateToVal}::date IS NULL OR si.invoice_date <= ${dateToVal}::date)

      UNION ALL

      SELECT
        'payment'                                         AS type,
        sp.id                                             AS transaction_id,
        COALESCE(sp.reference, sp.payment_number)         AS reference,
        sp.payment_date                                   AS transaction_date,
        0                                                 AS debit,
        sp.total_amount                                   AS credit,
        'paid'                                            AS status,
        2                                                 AS day_order
      FROM supplier_payments sp
      WHERE sp.company_id = ${companyId}
        AND sp.supplier_id = ${supplierId}
        AND ${sql.unsafe(SUPPLIER_PAYMENT_COUNTS)}
        AND (${dateToVal}::date IS NULL OR sp.payment_date <= ${dateToVal}::date)

      UNION ALL

      SELECT
        'credit_note'                                     AS type,
        cn.id                                             AS transaction_id,
        cn.credit_note_number                             AS reference,
        cn.credit_date                                    AS transaction_date,
        0                                                 AS debit,
        cn.total_amount                                   AS credit,
        cn.status,
        1                                                 AS day_order
      FROM credit_notes cn
      WHERE cn.company_id = ${companyId}
        AND cn.supplier_id = ${supplierId}
        AND ${sql.unsafe(SUPPLIER_CREDIT_NOTE_COUNTS)}
        AND (${dateToVal}::date IS NULL OR cn.credit_date <= ${dateToVal}::date)

      -- Within a day, the statement's order: bills, credit notes, payments, each by id.
      ORDER BY transaction_date ASC, day_order ASC, transaction_id ASC
    `) as DbRow[];

    // In cents, so a long ledger does not drift.
    let cents = 0;
    let openingCents = 0;
    const transactions: LedgerRow[] = [];
    for (const row of rows) {
      const debit = Number(row.debit) || 0;
      const credit = Number(row.credit) || 0;
      cents += Math.round(debit * 100) - Math.round(credit * 100);
      const date = fmtDate(row.transaction_date);
      if (dateFromVal !== null && date < dateFromVal) {
        openingCents = cents;
        continue;
      }
      transactions.push({
        type: row.type,
        transaction_id: row.transaction_id,
        reference: row.reference,
        transaction_date: date,
        debit,
        credit,
        status: row.status,
        running_balance: cents / 100,
      });
    }

    const openingBalance = openingCents / 100;
    const closingBalance = cents / 100;

    const result: LedgerResult = {
      supplier_name: supplierName,
      opening_balance: openingBalance,
      closing_balance: closingBalance,
      transactions,
    };

    return apiResponse.success(res, result);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    log.error('Supplier ledger report failed', { error: message, supplierId }, 'accounting-api');
    return apiResponse.internalError(res, err, 'Failed to generate supplier ledger');
  }
}

export default withAuth(withErrorHandler(handler as Parameters<typeof withAuth>[0]));
