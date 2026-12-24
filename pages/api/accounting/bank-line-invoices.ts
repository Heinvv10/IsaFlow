/**
 * GET /api/accounting/bank-line-invoices?id=<bank line uuid>: the bills / invoices the line's payment paid, with each
 * line's CC1 / CC2 / BU. 404 for a line that is not the active company's.
 */
import type { NextApiResponse } from 'next';
import { withErrorHandler } from '@/lib/api-error-handler';
import { apiResponse } from '@/lib/apiResponse';
import { withAuth, type CompanyAuthedRequest } from '@/lib/auth';
import { UUID } from '@/lib/schemas/common';
import { getBankLineInvoices } from '@/modules/accounting/services/bank/bankLineInvoiceService';

async function handler(req: CompanyAuthedRequest, res: NextApiResponse) {
  if (req.method !== 'GET') return apiResponse.methodNotAllowed(res, req.method ?? 'UNKNOWN', ['GET']);
  const id = UUID.safeParse(req.query.id);
  if (!id.success) return apiResponse.badRequest(res, 'id is required');
  const result = await getBankLineInvoices(req.companyId, id.data);
  return result ? apiResponse.success(res, result) : apiResponse.notFound(res, 'Bank line');
}

export default withAuth(withErrorHandler(handler));
