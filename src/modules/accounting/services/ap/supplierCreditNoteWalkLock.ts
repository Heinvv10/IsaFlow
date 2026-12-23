/** The open bills a supplier credit note naming none may lower, held before its journal is numbered. */
import { lockInvoicesForUpdate } from '../shared/creditNoteApplicationWrites';
import { fetchOpenSupplierBills } from './supplierAutoAllocate';

export async function holdOpenSupplierBills(companyId: string, supplierId: string): Promise<void> {
  const open = await fetchOpenSupplierBills(companyId, supplierId, true, { forUpdate: false });
  if (open.length > 0) await lockInvoicesForUpdate('approveCreditNote', companyId, 'supplier', open.map((b) => b.invoiceId));
}
