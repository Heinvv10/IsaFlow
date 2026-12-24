/**
 * Supplier Statement Detail API
 * GET /api/accounting/supplier-statement-detail?supplier_id=UUID
 * Returns full transaction history (invoices, payments, returns, reversals) with running balance, by the one rule of
 * ap/supplierLedgerRule.
 */

import type { NextApiRequest, NextApiResponse } from 'next';
import { sql } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { apiResponse } from '@/lib/apiResponse';
import { withAuth, type CompanyAuthedRequest } from '@/lib/auth';
import { withErrorHandler } from '@/lib/api-error-handler';
import { log } from '@/lib/logger';
import { isUuidParam, isRealCalendarDate } from '@/lib/validation';
import {
  approvedNotPaidCents, fetchSupplierDocuments, movementColumns, reversalLabel, supplierMovements,
} from '@/modules/accounting/services/ap/supplierLedgerRule';

interface Transaction {
  id: string;
  date: string;
  type: 'invoice' | 'payment' | 'debit_note' | 'reversal';
  reference: string;
  description: string;
  debit: number;
  credit: number;
  balance: number;
}

// P3.4: this endpoint has no offset-pagination UI (single full-history view with a running balance), and offset paging
// would break the running-balance math. The returned list is capped as a safety valve; balances and totals are worked
// out over every document.
const STATEMENT_ROW_CEILING = 2000;

export default withAuth(withErrorHandler(async (req: NextApiRequest, res: NextApiResponse) => {
  if (req.method !== 'GET') return apiResponse.methodNotAllowed(res, req.method || '', ['GET']);

  const { companyId } = req as CompanyAuthedRequest;
  const { supplier_id } = req.query;
  if (!isUuidParam(supplier_id)) return apiResponse.badRequest(res, 'supplier_id must be a valid UUID');

  const asAtDate = req.query.as_at_date ?? fmtDate(new Date());
  if (typeof asAtDate !== 'string' || !isRealCalendarDate(asAtDate)) {
    return apiResponse.badRequest(res, 'as_at_date must be a valid calendar date');
  }

  try {
    // Get supplier info
    const supplierRows = await sql`
      SELECT id, name, email, phone FROM suppliers WHERE id = ${supplier_id} AND company_id = ${companyId}
    `;
    if (supplierRows.length === 0) return apiResponse.notFound(res, 'Supplier', supplier_id as string);
    const supplier = supplierRows[0] as { id: string; name: string; email: string | null; phone: string | null };

    const documents = await fetchSupplierDocuments(companyId, asAtDate, supplier_id as string);

    // Running balance and totals in cents, over every line; a reversal takes its document out of its total.
    let running = 0;
    const totals = { invoice: 0, payment: 0, credit_note: 0 };
    const all: Transaction[] = supplierMovements(documents, asAtDate).map((m) => {
      const { up, down } = movementColumns(m);
      const d = m.document;
      running += m.cents;
      totals[d.kind] += d.kind === 'invoice' ? m.cents : -m.cents;
      const kind = d.kind === 'credit_note' ? 'debit_note' as const : d.kind;
      const fallback = { invoice: 'Supplier Invoice', payment: 'Payment', debit_note: 'Debit Note' }[kind];
      return {
        id: d.id,
        date: m.date,
        type: m.reversal ? 'reversal' : kind,
        reference: d.number || '-',
        description: m.reversal ? reversalLabel(d) : d.description || fallback,
        debit: up,
        credit: down,
        balance: running / 100,
      };
    });
    const truncated = all.length > STATEMENT_ROW_CEILING;
    if (truncated) {
      log.warn('Supplier statement detail hit the per-entity row ceiling', {
        supplier_id, ceiling: STATEMENT_ROW_CEILING,
      }, 'accounting-api');
    }

    return apiResponse.success(res, {
      supplier,
      asAtDate,
      transactions: all.slice(0, STATEMENT_ROW_CEILING),
      summary: {
        totalInvoiced: totals.invoice / 100,
        totalPaid: totals.payment / 100,
        totalReturns: totals.credit_note / 100,
        balance: running / 100,
        approvedNotPaid: approvedNotPaidCents(documents) / 100,
      },
    }, undefined, 200, { truncated });
  } catch (err) {
    log.error('Supplier statement detail failed', { error: err }, 'accounting-api');
    return apiResponse.internalError(res, err, 'Failed to load supplier statement');
  }
}));
