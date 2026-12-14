/**
 * Customer Sales Orders API
 * GET  — list orders (search, status, limit, offset)
 * GET  — get single order (?id=UUID) with items
 * POST — create order
 * PUT  — update order (draft only, requires id in body)
 * DELETE — delete order (draft only, requires id in body)
 *
 * Per-line VAT (migration 1064, salesOrderLineVat): each item sends `vat_type` (standard | zero_rated | exempt), or the
 * legacy `tax_rate`, never both on one order; `amounts_are` 'exclusive' (default; an edit: the stored mode) | 'inclusive'.
 * STRICTER than before 1064: `tax_rate` must be a number from 0 to 100 (400), and only the standard rate on the order
 * date or 0 is accepted (400 INVOICE_LINE_VAT_REFUSED; a 14% line is refused). A company not registered for VAT may send
 * no VAT at all (400 INVOICE_VAT_NOT_REGISTERED): omit `tax_rate` or send 0. On an edit send each stored line's `id`
 * (getSalesOrder's items[].id) to keep its type; an edit that resends the lines as stored keeps their figures. An
 * optional header field left out of an edit body (delivery_date, reference, notes, internal_notes) is kept; null or '' clears it.
 */

import type { NextApiResponse } from 'next';
import { withErrorHandler } from '@/lib/api-error-handler';
import { apiResponse } from '@/lib/apiResponse';
import { CustomerNotInCompanyError } from '@/modules/accounting/services/core/contactDirectoryService';
import { withAuth, type CompanyAuthedRequest, type AuthenticatedNextApiRequest, withWriteAccess} from '@/lib/auth';
import { withCsrf } from '@/lib/auth/withCsrf';
import {
  getSalesOrders,
  getSalesOrder,
  createSalesOrder,
  updateSalesOrder,
  deleteSalesOrder,
} from '@/modules/accounting/services/ar/salesOrderService';
import { LineValidationError } from '@/modules/accounting/services/ar/quoteService';
import { InvoiceLineVatRefusal, InvoiceVatNotRegisteredRefusal } from '@/modules/accounting/services/ar/invoiceLineVatTypes';

async function handler(req: AuthenticatedNextApiRequest, res: NextApiResponse) {
  const { companyId } = req as CompanyAuthedRequest;

  if (req.method === 'GET') {
    const { id, status, search, limit, offset } = req.query;
    if (id) {
      const order = await getSalesOrder(companyId, id as string);
      if (!order) return apiResponse.notFound(res, 'Sales Order', id as string);
      return apiResponse.success(res, order);
    }
    const result = await getSalesOrders(companyId, {
      status: status as string,
      search: search as string,
      limit: limit ? Number(limit) : undefined,
      offset: offset ? Number(offset) : undefined,
    });
    return apiResponse.success(res, result);
  }

  if (req.method === 'POST') {
    const userId = req.user.id;
    try {
      const order = await createSalesOrder(companyId, req.body, userId);
      return apiResponse.created(res, order);
    } catch (err) {
      if (err instanceof LineValidationError) return apiResponse.badRequest(res, err.message);
      if (err instanceof CustomerNotInCompanyError) return apiResponse.badRequest(res, err.message);
      // Migration 1064: a line's VAT type refused (salesOrderLineVat), before any write.
      if (err instanceof InvoiceLineVatRefusal || err instanceof InvoiceVatNotRegisteredRefusal) return apiResponse.badRequest(res, err.message, { code: err.code });
      throw err;
    }
  }

  if (req.method === 'PUT') {
    const { id, ...input } = req.body;
    if (!id) return apiResponse.badRequest(res, 'id is required');
    try {
      const order = await updateSalesOrder(companyId, id, input, req.user.id);
      if (!order) return apiResponse.badRequest(res, 'Sales order not found or not in draft status');
      return apiResponse.success(res, order);
    } catch (err) {
      if (err instanceof LineValidationError) return apiResponse.badRequest(res, err.message);
      if (err instanceof CustomerNotInCompanyError) return apiResponse.badRequest(res, err.message);
      // Migration 1064: a line's VAT type refused (salesOrderLineVat), before any write.
      if (err instanceof InvoiceLineVatRefusal || err instanceof InvoiceVatNotRegisteredRefusal) return apiResponse.badRequest(res, err.message, { code: err.code });
      throw err;
    }
  }

  if (req.method === 'DELETE') {
    const { id } = req.body;
    if (!id) return apiResponse.badRequest(res, 'id is required');
    const deleted = await deleteSalesOrder(companyId, id);
    if (!deleted) return apiResponse.badRequest(res, 'Sales order not found or not in draft status');
    return apiResponse.success(res, { deleted: true });
  }

  return apiResponse.methodNotAllowed(res, req.method || 'UNKNOWN', ['GET', 'POST', 'PUT', 'DELETE']);
}

 
export default withAuth(withErrorHandler(withCsrf(withWriteAccess(handler))));
