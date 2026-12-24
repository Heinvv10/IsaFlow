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

// No paging and no cut: the page and the PDF made from it carry a running balance, so a short list would end on a figure
// that is not the balance. A statement too long for one page is refused instead. Measured on the page and its PDF: 10,000
// lines take seconds; 20,000 take over 1 GB in the browser tab.
const STATEMENT_LINE_LIMIT = 10_000;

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
    if (all.length > STATEMENT_LINE_LIMIT) {
      return apiResponse.badRequest(res, `This statement has ${all.length.toLocaleString('en-US')} lines, more than the `
        + `${STATEMENT_LINE_LIMIT.toLocaleString('en-US')} one statement can show. Choose a shorter period on the supplier `
        + 'ledger report, or an earlier statement date.');
    }

    return apiResponse.success(res, {
      supplier,
      asAtDate,
      transactions: all,
      summary: {
        totalInvoiced: totals.invoice / 100,
        totalPaid: totals.payment / 100,
        totalReturns: totals.credit_note / 100,
        balance: running / 100,
        approvedNotPaid: approvedNotPaidCents(documents) / 100,
      },
    });
  } catch (err) {
    log.error('Supplier statement detail failed', { error: err }, 'accounting-api');
    return apiResponse.internalError(res, err, 'Failed to load supplier statement');
  }
}));
