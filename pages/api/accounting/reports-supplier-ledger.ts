/**
 * Supplier Transaction Ledger API
 * GET /api/accounting/reports-supplier-ledger?supplierId=&dateFrom=&dateTo=
 *
 * Returns a single supplier's invoices, credit notes, payments and reversals with a running balance, by the one rule of
 * ap/supplierLedgerRule. A date range opens with what was owed before it.
 */

import type { NextApiRequest, NextApiResponse } from 'next';
import { sql } from '@/lib/neon';
import { withErrorHandler } from '@/lib/api-error-handler';
import { apiResponse } from '@/lib/apiResponse';
import { withAuth, type CompanyAuthedRequest } from '@/lib/auth';
import { log } from '@/lib/logger';
import { fmtDate } from '@/lib/fmtDate';
import { isRealCalendarDate } from '@/lib/validation';
import {
  approvedNotPaidCents, fetchSupplierDocuments, movementColumns, supplierMovements,
} from '@/modules/accounting/services/ap/supplierLedgerRule';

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
  /** Approved payments not yet processed, dated up to dateTo: not taken off the balance. */
  approved_not_paid: number;
  transactions: LedgerRow[];
}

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
    return apiResponse.badRequest(res, 'The start date must be on or before the end date.');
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

    // Everything up to dateTo (today without one); what falls before dateFrom is the opening balance.
    const asAt = dateToVal ?? fmtDate(new Date());
    const documents = await fetchSupplierDocuments(companyId, asAt, supplierId);

    // In cents, so a long ledger does not drift.
    let cents = 0;
    let openingCents = 0;
    const transactions: LedgerRow[] = [];
    for (const m of supplierMovements(documents, asAt)) {
      cents += m.cents;
      if (dateFromVal !== null && m.date < dateFromVal) {
        openingCents = cents;
        continue;
      }
      const { up, down } = movementColumns(m);
      transactions.push({
        type: m.reversal ? 'reversal' : m.document.kind,
        transaction_id: m.document.id,
        reference: m.document.reference,
        transaction_date: m.date,
        debit: up,
        credit: down,
        status: m.document.kind === 'payment' ? 'paid' : m.document.status,
        running_balance: cents / 100,
      });
    }

    const result: LedgerResult = {
      supplier_name: supplierName,
      opening_balance: openingCents / 100,
      closing_balance: cents / 100,
      approved_not_paid: approvedNotPaidCents(documents) / 100,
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
