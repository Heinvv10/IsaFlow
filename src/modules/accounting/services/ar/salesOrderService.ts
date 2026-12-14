/**
 * Customer Sales Order Service — CRUD with items
 * Workflow functions (confirm, convert-to-invoice) live in salesOrderWorkflowService.ts
 */

import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { log } from '@/lib/logger';
import { fmtDate } from '@/lib/fmtDate';
import { assertCustomerInCompany } from '../core/contactDirectoryService';
import { priceSalesOrderItems, type PricedSalesOrder } from './salesOrderLineVat';

// Re-export workflow functions for backward compatibility
export { confirmSalesOrder, convertSalesOrderToInvoice } from './salesOrderWorkflowService';
// The draft edit lives in salesOrderEditService.ts (300-line cap, R-035 PR4 round 2).
export { updateSalesOrder } from './salesOrderEditService';

type Row = DbRow;

export interface SalesOrderItem {
  id: string;
  salesOrderId: string;
  lineNumber: number;
  description: string;
  quantity: number;
  unitPrice: number;
  taxRate: number;
  /** The line's NET. */
  lineTotal: number;
  /** Migration 1064: the line's VAT type and the VAT it charges; both null on a legacy (or no-VAT) line. */
  vatType: string | null;
  taxAmount: number | null;
}

export interface SalesOrder {
  id: string;
  orderNumber: string;
  customerId: string | null;
  customerName: string;
  orderDate: string;
  deliveryDate: string | null;
  reference: string | null;
  status: string;
  subtotal: number;
  taxAmount: number;
  totalAmount: number;
  /** The highest line rate (a legacy order: the column default 15). */
  taxRate: number;
  /** Migration 1064: how the unit prices were entered; null on a legacy order (reads exclusive). */
  amountsAre: 'exclusive' | 'inclusive' | null;
  notes: string | null;
  internalNotes: string | null;
  createdAt: string;
  updatedAt: string;
  items?: SalesOrderItem[];
}

interface SalesOrderFilters {
  status?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

export interface SalesOrderInput {
  customer_id?: string;
  order_date?: string;
  /** On an edit: left out = kept as stored; null or '' = cleared (salesOrderEditService). */
  delivery_date?: string | null;
  reference?: string | null;
  notes?: string | null;
  internal_notes?: string | null;
  /** 'exclusive' (default; an edit: the stored mode) | 'inclusive' (salesOrderLineVat). */
  amounts_are?: unknown;
  /**
   * lineNo: the line's number on the form, when it drops blank lines before sending (see lib/lineNumbers). Per line
   * `vat_type` (standard | zero_rated | exempt) or the LEGACY `tax_rate` (the standard rate or 0), never both; on an edit
   * `id` = the stored line's (salesOrderLineVat).
   */
  items: { id?: unknown; description: string; quantity: number; unit_price: number; tax_rate?: number | null; vat_type?: unknown; lineNo?: number }[];
}

function mapOrder(r: Row): SalesOrder {
  return {
    id: String(r.id),
    orderNumber: String(r.order_number),
    customerId: r.customer_id != null ? String(r.customer_id) : null,
    customerName: r.customer_name ? String(r.customer_name) : '',
    // pg returns DATE as a Date: fmtDate -> YYYY-MM-DD, which an edit and a conversion price by.
    orderDate: fmtDate(r.order_date),
    deliveryDate: r.delivery_date != null ? fmtDate(r.delivery_date) : null,
    reference: r.reference != null ? String(r.reference) : null,
    status: String(r.status),
    subtotal: Number(r.subtotal),
    taxAmount: Number(r.tax_amount),
    totalAmount: Number(r.total_amount),
    taxRate: Number(r.tax_rate ?? 15),
    amountsAre: r.amounts_are === 'inclusive' || r.amounts_are === 'exclusive' ? r.amounts_are : null,
    notes: r.notes != null ? String(r.notes) : null,
    internalNotes: r.internal_notes != null ? String(r.internal_notes) : null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function mapItem(r: Row): SalesOrderItem {
  return {
    id: String(r.id),
    salesOrderId: String(r.sales_order_id),
    lineNumber: Number(r.line_number),
    description: String(r.description),
    quantity: Number(r.quantity),
    unitPrice: Number(r.unit_price),
    taxRate: Number(r.tax_rate),
    lineTotal: Number(r.line_total),
    vatType: r.vat_type != null ? String(r.vat_type) : null,
    taxAmount: r.tax_amount != null ? Number(r.tax_amount) : null,
  };
}

async function nextOrderNumber(companyId: string): Promise<string> {
  const rows = (await sql`
    INSERT INTO company_document_numbers (company_id, document_type, prefix, next_number)
    VALUES (${companyId}::UUID, 'sales_order', 'SO-', 1)
    ON CONFLICT (company_id, document_type)
    DO UPDATE SET next_number = company_document_numbers.next_number + 1
    RETURNING next_number - 1 AS current_number, prefix
  `) as Row[];

  if (rows.length === 0) return 'SO-00001';
  const num = Number(rows[0]!.current_number);
  const prefix = String(rows[0]!.prefix || 'SO-');
  return `${prefix}${String(num).padStart(5, '0')}`;
}

/**
 * The priced lines, in order (migration 1064: vat_type and tax_amount both, or neither on an untyped line). The caller
 * has verified `orderId` is this company's order (create: just inserted; edit: getSalesOrder + the draft claim).
 */
export async function insertOrderItems(orderId: string, items: SalesOrderInput['items'], priced: PricedSalesOrder): Promise<void> {
  for (const [i, item] of items.entries()) {
    const p = priced.lines[i]!;
    await sql`
      INSERT INTO customer_sales_order_items (
        sales_order_id, line_number, description, quantity, unit_price, tax_rate, line_total, tax_amount, vat_type
      ) VALUES (
        ${orderId}::UUID, ${i + 1}, ${item.description}, ${p.qty}, ${p.price}, ${p.taxRate}, ${p.amount}, ${p.taxAmount}, ${p.vatType}
      )
    `;
  }
}

export async function getSalesOrders(companyId: string, filters?: SalesOrderFilters): Promise<{ orders: SalesOrder[]; total: number }> {
  const limit = filters?.limit || 100;
  const offset = filters?.offset || 0;
  let rows: Row[];
  let countRows: Row[];

  if (filters?.search && filters?.status) {
    const pattern = `%${filters.search}%`;
    rows = (await sql`
      SELECT so.*, c.name AS customer_name
      FROM customer_sales_orders so
      LEFT JOIN customers c ON c.id = so.customer_id AND c.company_id = so.company_id
      WHERE so.company_id = ${companyId}::UUID
        AND so.status = ${filters.status}
        AND (so.order_number ILIKE ${pattern} OR c.name ILIKE ${pattern} OR so.reference ILIKE ${pattern})
      ORDER BY so.created_at DESC LIMIT ${limit} OFFSET ${offset}
    `) as Row[];
    countRows = (await sql`
      SELECT COUNT(*) AS cnt
      FROM customer_sales_orders so
      LEFT JOIN customers c ON c.id = so.customer_id AND c.company_id = so.company_id
      WHERE so.company_id = ${companyId}::UUID
        AND so.status = ${filters.status}
        AND (so.order_number ILIKE ${pattern} OR c.name ILIKE ${pattern} OR so.reference ILIKE ${pattern})
    `) as Row[];
  } else if (filters?.search) {
    const pattern = `%${filters.search}%`;
    rows = (await sql`
      SELECT so.*, c.name AS customer_name
      FROM customer_sales_orders so
      LEFT JOIN customers c ON c.id = so.customer_id AND c.company_id = so.company_id
      WHERE so.company_id = ${companyId}::UUID
        AND (so.order_number ILIKE ${pattern} OR c.name ILIKE ${pattern} OR so.reference ILIKE ${pattern})
      ORDER BY so.created_at DESC LIMIT ${limit} OFFSET ${offset}
    `) as Row[];
    countRows = (await sql`
      SELECT COUNT(*) AS cnt
      FROM customer_sales_orders so
      LEFT JOIN customers c ON c.id = so.customer_id AND c.company_id = so.company_id
      WHERE so.company_id = ${companyId}::UUID
        AND (so.order_number ILIKE ${pattern} OR c.name ILIKE ${pattern} OR so.reference ILIKE ${pattern})
    `) as Row[];
  } else if (filters?.status) {
    rows = (await sql`
      SELECT so.*, c.name AS customer_name
      FROM customer_sales_orders so
      LEFT JOIN customers c ON c.id = so.customer_id AND c.company_id = so.company_id
      WHERE so.company_id = ${companyId}::UUID AND so.status = ${filters.status}
      ORDER BY so.created_at DESC LIMIT ${limit} OFFSET ${offset}
    `) as Row[];
    countRows = (await sql`
      SELECT COUNT(*) AS cnt FROM customer_sales_orders so
      WHERE so.company_id = ${companyId}::UUID AND so.status = ${filters.status}
    `) as Row[];
  } else {
    rows = (await sql`
      SELECT so.*, c.name AS customer_name
      FROM customer_sales_orders so
      LEFT JOIN customers c ON c.id = so.customer_id AND c.company_id = so.company_id
      WHERE so.company_id = ${companyId}::UUID
      ORDER BY so.created_at DESC LIMIT ${limit} OFFSET ${offset}
    `) as Row[];
    countRows = (await sql`
      SELECT COUNT(*) AS cnt FROM customer_sales_orders so
      WHERE so.company_id = ${companyId}::UUID
    `) as Row[];
  }

  return { orders: rows.map(mapOrder), total: Number(countRows[0]?.cnt || 0) };
}

export async function getSalesOrder(companyId: string, id: string): Promise<SalesOrder | null> {
  const rows = (await sql`
    SELECT so.*, c.name AS customer_name
    FROM customer_sales_orders so
    LEFT JOIN customers c ON c.id = so.customer_id AND c.company_id = so.company_id
    WHERE so.id = ${id}::UUID AND so.company_id = ${companyId}::UUID
  `) as Row[];
  if (rows.length === 0) return null;
  const order = mapOrder(rows[0]!);
  const itemRows = (await sql`
    SELECT * FROM customer_sales_order_items
    WHERE sales_order_id = ${id}::UUID ORDER BY line_number
  `) as Row[];
  order.items = itemRows.map(mapItem);
  return order;
}

export async function createSalesOrder(companyId: string, input: SalesOrderInput, userId?: string): Promise<SalesOrder> {
  // R-067: before nextOrderNumber(), which writes the company's counter.
  // convertSalesOrderToInvoice copies this customer_id onto the invoice.
  await assertCustomerInCompany(companyId, input.customer_id);
  const orderDate = input.order_date || fmtDate(new Date()); // local date: toISOString rolls back a day before 02:00 SAST
  // Every line refusal (W1, VAT type, mode) before the counter is touched.
  const priced = await priceSalesOrderItems(companyId, {
    customerId: input.customer_id || null, orderDate, items: input.items, amountsAre: input.amounts_are,
  });
  const { subtotal, tax, total, taxRate, amountsAre } = priced.header;
  const orderNumber = await nextOrderNumber(companyId);

  const rows = (await sql`
    INSERT INTO customer_sales_orders (
      company_id, order_number, customer_id, order_date, delivery_date,
      reference, subtotal, tax_amount, total_amount, tax_rate, amounts_are, notes, internal_notes, created_by
    ) VALUES (
      ${companyId}::UUID, ${orderNumber}, ${input.customer_id || null},
      ${orderDate}, ${input.delivery_date || null}, ${input.reference || null},
      ${subtotal}, ${tax}, ${total}, ${taxRate}, ${amountsAre},
      ${input.notes || null}, ${input.internal_notes || null}, ${userId || null}
    ) RETURNING id
  `) as Row[];
  const orderId = String(rows[0]!.id);
  await insertOrderItems(orderId, input.items, priced);
  log.info('Sales order created', { orderNumber, totalAmount: total });
  return (await getSalesOrder(companyId, orderId))!;
}

export async function deleteSalesOrder(companyId: string, id: string): Promise<boolean> {
  const rows = (await sql`
    DELETE FROM customer_sales_orders
    WHERE id = ${id}::UUID AND company_id = ${companyId}::UUID AND status = 'draft'
    RETURNING id
  `) as Row[];
  return rows.length > 0;
}
