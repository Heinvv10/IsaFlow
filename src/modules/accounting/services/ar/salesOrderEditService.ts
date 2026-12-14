/**
 * The draft edit of a customer sales order — split from salesOrderService.ts
 * (which re-exports it) for the 300-line cap when R-035 PR4 round 2 made it
 * record its editor: an edit that changes what the order bills makes the
 * editor an author of the order, and so of the invoice converted from it
 * (sourceContentEditor; derived by approval_document_authors, migration 865).
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { log } from '@/lib/logger';
import { assertCustomerInCompany } from '../core/contactDirectoryService';
import { getSalesOrder, insertOrderItems, type SalesOrder, type SalesOrderInput } from './salesOrderService';
import { priceSalesOrderItems } from './salesOrderLineVat';
import { withSourceEditorStamp } from './sourceContentEditor';

type Row = DbRow;

export async function updateSalesOrder(
  companyId: string,
  id: string,
  input: SalesOrderInput,
  /** R-035 PR4 round 2: recorded as an author of the order (and its invoice) when the edit changes what it bills. */
  editedBy: string,
): Promise<SalesOrder | null> {
  const existing = await getSalesOrder(companyId, id);
  if (!existing || existing.status !== 'draft') return null;
  await assertCustomerInCompany(companyId, input.customer_id);
  // Migration 1064 (salesOrderLineVat): every line priced at the order's date, a line sent without a type keeping its
  // stored match's; an edit that leaves the lines as stored keeps them and their figures. Refused before any write.
  const orderDate = input.order_date || existing.orderDate;
  const priced = await priceSalesOrderItems(companyId, {
    customerId: input.customer_id || existing.customerId, orderDate, items: input.items,
    amountsAre: input.amounts_are ?? existing.amountsAre, stored: existing,
  });
  const { subtotal, tax, total, taxRate, amountsAre } = priced.header;
  // An optional header field the body leaves out (undefined) keeps its stored value, so a form that does not show it
  // cannot wipe it; an explicit null or '' clears it (review round 2, M1).
  const kept = (sent: string | null | undefined, stored: string | null): string | null => (sent === undefined ? stored : sent || null);

  // The row count decides whether the lines may be rewritten. The header UPDATE
  // has always been predicated on 'draft', but its count was discarded and the
  // DELETE + re-INSERT of the items below ran regardless: a request that read
  // 'draft' and was then beaten by a confirm or an invoice-conversion left the
  // header untouched and replaced the lines of an order that had already been
  // billed. Zero rows now means the order moved, and this returns null.
  return withSourceEditorStamp(companyId, { kind: 'sales_order', id }, editedBy, async () => {
  const claimed = (await sql`
    UPDATE customer_sales_orders SET
      customer_id = ${input.customer_id || existing.customerId},
      order_date = ${orderDate},
      delivery_date = ${kept(input.delivery_date, existing.deliveryDate)},
      reference = ${kept(input.reference, existing.reference)},
      subtotal = ${subtotal}, tax_amount = ${tax}, total_amount = ${total}, tax_rate = ${taxRate}, amounts_are = ${amountsAre},
      notes = ${kept(input.notes, existing.notes)}, internal_notes = ${kept(input.internal_notes, existing.internalNotes)},
      updated_at = NOW()
    WHERE id = ${id}::UUID AND company_id = ${companyId}::UUID AND status = 'draft'
    RETURNING id
  `) as Row[];
  if (claimed.length === 0) return null;

  // Parent-verified: getSalesOrder(companyId, id) at the top of this function early-returns null for cross-tenant ids, so this sales_order_id is tenant-owned.
  await sql`DELETE FROM customer_sales_order_items WHERE sales_order_id = ${id}::UUID`;
  await insertOrderItems(id, input.items, priced);
  log.info('Sales order updated', { id });
  return getSalesOrder(companyId, id);
  });
}
