/**
 * Supplier Invoice Detail API
 * GET /api/accounting/supplier-invoices-detail?id=UUID - Get invoice with items and,
 *   while it is unposted, its derived approval state (R-035)
 * PUT - Update draft invoice fields
 */

import type { NextApiRequest, NextApiResponse } from 'next';
import { withErrorHandler } from '@/lib/api-error-handler';
import { apiResponse } from '@/lib/apiResponse';
import { withAuth, type CompanyAuthedRequest, withWriteAccess} from '@/lib/auth';
import { withCsrf } from '@/lib/auth/withCsrf';
import { log } from '@/lib/logger';
import { respondIfLockTimeout } from '@/lib/apiDocumentLock';
import { sql } from '@/lib/neon';
import { getSupplierInvoiceById } from '@/modules/accounting/services/ap/supplierInvoiceService';
import { refreshAppBillLinks } from '@/modules/accounting/services/ap/billPurchaseOrderLinks';
import { withContentEditorStamp } from '@/modules/accounting/services/ap/supplierInvoiceContentEditor';
import { draftBillEditDueDate } from '@/modules/accounting/services/ap/draftBillDueDate';
import { describeApprovalGate } from '@/modules/accounting/services/gl/approvalGate';
import { postedBillCorrections, postedBillEditRefusal } from '@/modules/accounting/services/ap/postedBillEditMessage';
import { storedDocumentPostable } from '@/modules/accounting/services/shared/documentCurrency';

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const { companyId } = req as CompanyAuthedRequest;

  if (req.method === 'GET') {
    try {
      const id = req.query.id as string;
      if (!id) return apiResponse.badRequest(res, 'id query parameter is required');
      const invoice = await getSupplierInvoiceById(companyId, id);
      if (!invoice) return apiResponse.notFound(res, 'Supplier invoice', id);
      // R-035: the derived approval state, while the bill can still be approved.
      const approval = invoice.status === 'draft' || invoice.status === 'pending_approval'
        ? await describeApprovalGate(companyId, 'supplier_invoice', id) : null;
      const noAdditionalBill = postedBillCorrections(invoice.status).length > 0
        && !(await storedDocumentPostable(companyId, 'supplier_invoice', id));
      return apiResponse.success(res, { ...invoice, approval, noAdditionalBill });
    } catch (err) {
      log.error('Failed to get supplier invoice detail', { error: err }, 'accounting-api');
      return apiResponse.badRequest(res, 'Failed to get supplier invoice');
    }
  }

  if (req.method === 'PUT') {
    const { id, invoiceNumber, invoiceDate, dueDate, paymentTerms, notes } = req.body;
    if (!id) return apiResponse.badRequest(res, 'id is required');
    try {
      // R-035: an edit that moves the approval digest makes this user its author.
      const userId = (req as CompanyAuthedRequest).user.id;
      const updatedRows = await withContentEditorStamp(companyId, id, userId, async () => {
        // Part A: a terms-sourced due date follows a moved invoice date (read under the lock withContentEditorStamp took).
        const due = await draftBillEditDueDate(companyId, id, { invoiceDate, dueDate, paymentTerms });
        const edited = await sql`
        UPDATE supplier_invoices
        SET invoice_number = COALESCE(${invoiceNumber || null}, invoice_number),
            invoice_date = COALESCE(${invoiceDate || null}, invoice_date),
            due_date = COALESCE(${due.dueDate}, due_date),
            -- Migration 962: a due date this edit moves is a hand-set one (the SET reads the stored due_date); a re-dated one names its source.
            due_date_source = COALESCE(${due.source}, CASE WHEN ${due.dueDate}::DATE IS DISTINCT FROM due_date AND ${due.dueDate}::DATE IS NOT NULL
                                   THEN 'manual' ELSE due_date_source END),
            payment_terms = COALESCE(${paymentTerms || null}, payment_terms),
            notes = COALESCE(${notes || null}, notes),
            updated_at = NOW()
        WHERE id = ${id}::UUID AND company_id = ${companyId} AND status IN ('draft', 'pending_approval')
        RETURNING id
      `;
        // Migration 1006: the bill's `app` links are recomputed from what it says now, on every draft edit.
        if (edited.length > 0) await refreshAppBillLinks(companyId, id, userId);
        return edited;
      });
      if (updatedRows.length === 0) {
        const existing = await getSupplierInvoiceById(companyId, id);
        if (!existing) return apiResponse.notFound(res, 'Supplier invoice', id);
        // Status moved back to editable between the UPDATE and this read.
        if (existing.status === 'draft' || existing.status === 'pending_approval') {
          return apiResponse.conflict(res, 'The invoice changed while saving; reload and try again');
        }
        // #1659: a posted bill has no edit path; the refusal names its status, what is applied, and the steps that change it.
        return apiResponse.badRequest(res, postedBillEditRefusal({
          invoiceNumber: existing.invoiceNumber, status: existing.status, amountPaid: Number(existing.amountPaid ?? 0),
          noAdditionalBill: !(await storedDocumentPostable(companyId, 'supplier_invoice', id)),
        }));
      }
      log.info('Supplier invoice updated', { id });
      const updated = await getSupplierInvoiceById(companyId, id);
      return apiResponse.success(res, updated);
    } catch (err) {
      // A PO held by another request (the draft edit's link sync takes it FOR KEY SHARE): 503 + Retry-After, which withAuth rolls back.
      if (respondIfLockTimeout(res, err)) return;
      log.error('Failed to update supplier invoice', { error: err }, 'accounting-api');
      return apiResponse.badRequest(res, 'Failed to update');
    }
  }

  return apiResponse.methodNotAllowed(res, req.method || 'UNKNOWN', ['GET', 'PUT']);
}

 
export default withAuth(withErrorHandler(withCsrf(withWriteAccess(handler))));
