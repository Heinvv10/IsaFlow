/**
 * The line items of a supplier invoice raised from a captured document —
 * written in ONE place for both capture routes (R-092).
 *
 * `capture/[id]/post` used to write none: its every draft carried a header and
 * no lines, so `approveSupplierInvoice` built a journal of VAT and AP only and
 * refused it ("must have at least 2 lines … not balanced"), and a person could
 * never approve the product's only posting button's drafts. The lines given
 * here are `buildInvoiceFromExtraction`'s, which reconcile to the bill or are
 * one line at its net (`unreconciledExtraction`) — never the raw lines read.
 */
import { sql } from '@/lib/neon';
import { log } from '@/lib/logger';
import { isDraftableLine, type PipelineInvoiceInput } from '@/modules/accounting/services/core/aiInvoicePipelineService';

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Insert the drafted lines of invoice `invoiceId`, which the caller has just created for its company. */
export async function insertDraftedItems(invoiceId: string, items: PipelineInvoiceInput['items']): Promise<void> {
  // unitPrice is VAT-exclusive (subtotal = sum of line totals; vatAmount =
  // subtotal * taxRate/100 per vlmInvoiceService validateAmounts).
  for (const item of items) {
    if (!isDraftableLine(item)) {
      log.warn('Capture draft: skipping invalid line item', { item, invoiceId }, 'capture-draft-items');
      continue;
    }
    const lineTotal = round2(item.lineTotal ?? item.quantity * item.unitPrice);
    const taxAmount = round2(lineTotal * item.taxRate / 100);
    // No `company_id`: the column has never existed on this table. Tenancy
    // rides on `supplier_invoice_id`, whose invoice is company-scoped — exactly
    // the column list `supplierInvoiceService` writes. While it was in the list
    // every insert raised 42703 and the route 500'd (see ai-invoice-pipeline).
    await sql`
      INSERT INTO supplier_invoice_items (
        supplier_invoice_id, description, quantity, unit_price,
        tax_rate, tax_amount, line_total
      ) VALUES (
        ${invoiceId}::uuid, ${item.description}, ${item.quantity},
        ${item.unitPrice}, ${item.taxRate}, ${taxAmount}, ${lineTotal}
      )
    `;
  }
}
