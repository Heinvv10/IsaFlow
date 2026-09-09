/**
 * Invoice generation for recurring transaction templates.
 *
 * Split out of recurringTransactionService.ts to keep that file under the
 * 300-line limit. The header INSERTs are moved verbatim; what changed is that
 * the template's `lines` are now written as invoice items (they were ignored
 * entirely, leaving a receivable or a payable with nothing behind it) and that
 * auto-post goes through the canonical approval services instead of a bare
 * `UPDATE ... SET status = 'posted'`, which no status CHECK admits.
 */

import { sql } from '@/lib/neon';
import type { DbRow } from '@/types/db';
import { computeFingerprint } from '../capture/captureDeduplicationService';

/** A template as the service maps it — only the fields generation needs. */
export interface RecurringInvoiceTemplate {
  name: string;
  templateData: Record<string, unknown>;
  autoPost: boolean;
}

export interface RecurringInvoiceResult {
  entityId: string;
  posted: boolean;
}

export interface RecurringLine {
  description: string;
  quantity: number;
  unitPrice: number;
  /** Net (VAT-exclusive) line amount. */
  amount: number;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Read `templateData.lines` as the invoice's net detail.
 *
 * A template with no lines still gets one, derived from its own subtotal —
 * an invoice without a single item posts no expense leg on the AP side and
 * fails the journal balance guard.
 *
 * Lines that do not foot to the stored subtotal are REFUSED rather than
 * silently re-priced: the AR journal is posted from the header while the AP
 * journal's last expense line absorbs the residual up to the subtotal, so a
 * disagreeing detail would contradict the ledger either way.
 */
export function parseRecurringLines(
  templateName: string,
  data: Record<string, unknown>,
  subtotal: number,
  fallbackDescription: string,
): RecurringLine[] {
  const raw = Array.isArray(data.lines) ? (data.lines as Record<string, unknown>[]) : [];
  if (raw.length === 0) {
    return [{ description: fallbackDescription, quantity: 1, unitPrice: subtotal, amount: subtotal }];
  }

  const lines = raw.map((l, i) => {
    const quantity = Number(l.quantity ?? 1);
    const unitPrice = Number(l.unitPrice ?? l.unit_price ?? 0);
    const amount = round2(l.amount !== undefined ? Number(l.amount) : quantity * unitPrice);
    if (!Number.isFinite(amount) || !Number.isFinite(quantity) || !Number.isFinite(unitPrice)) {
      throw new Error(`Recurring template "${templateName}" line ${i + 1} has a non-numeric amount`);
    }
    return {
      description: String(l.description ?? `${templateName} line ${i + 1}`),
      quantity,
      unitPrice,
      amount,
    };
  });

  const sum = round2(lines.reduce((s, l) => s + l.amount, 0));
  if (Math.abs(sum - subtotal) > 0.01) {
    throw new Error(
      `Recurring template "${templateName}" lines total ${sum} but its subtotal is ${subtotal} — `
      + 'the invoice detail would contradict the journal posted from its header.',
    );
  }
  return lines;
}

/** VAT rate implied by the template's own subtotal and VAT amount. */
export function impliedTaxRate(subtotal: number, vatAmount: number): number {
  return subtotal > 0 ? round2((vatAmount / subtotal) * 100) : 0;
}

export async function insertCustomerInvoiceLines(
  invoiceId: string,
  lines: RecurringLine[],
  taxRate: number,
): Promise<void> {
  for (const li of lines) {
    await sql`
      INSERT INTO customer_invoice_items (
        invoice_id, description, unit_price, quantity, amount, tax_rate
      ) VALUES (
        ${invoiceId}::UUID, ${li.description}, ${li.unitPrice},
        ${li.quantity}, ${li.amount}, ${taxRate}
      )
    `;
  }
}

export async function insertSupplierInvoiceLines(
  invoiceId: string,
  lines: RecurringLine[],
  taxRate: number,
): Promise<void> {
  for (const li of lines) {
    await sql`
      INSERT INTO supplier_invoice_items (
        supplier_invoice_id, description, unit_price, quantity, line_total, tax_rate
      ) VALUES (
        ${invoiceId}::UUID, ${li.description}, ${li.unitPrice},
        ${li.quantity}, ${li.amount}, ${taxRate}
      )
    `;
  }
}

/** RINV-<template-slug>-<YYYYMM> / RSINV-… — deterministic per template + month. */
function recurringInvoiceNumber(prefix: string, templateName: string): string {
  const slug = templateName.replace(/[^A-Za-z0-9]/g, '-').toUpperCase().slice(0, 20);
  const period = new Date().toISOString().slice(0, 7).replace('-', '');
  return `${prefix}-${slug}-${period}`;
}

export async function createRecurringCustomerInvoice(
  companyId: string,
  template: RecurringInvoiceTemplate,
  userId: string,
): Promise<RecurringInvoiceResult> {
  // BL-56: populate invoice_number, customer_id, created_by (all NOT-NULL)
  const data = template.templateData;
  const invoiceNumber = recurringInvoiceNumber('RINV', template.name);
  const clientId = data.clientId ? String(data.clientId) : null;
  const subtotal = Number(data.subtotal || 0);
  const rows = (await sql`
    INSERT INTO customer_invoices (
      company_id, invoice_number, client_id, customer_id, invoice_date, due_date,
      notes, subtotal, tax_amount, total_amount, status, created_by
    ) VALUES (
      ${companyId}::UUID,
      ${invoiceNumber},
      ${clientId},
      ${clientId},
      CURRENT_DATE,
      CURRENT_DATE::DATE + INTERVAL '30 days',
      ${String(data.notes || template.name)},
      ${subtotal},
      ${Number(data.vatAmount || 0)},
      ${Number(data.totalAmount || 0)},
      'draft',
      ${userId}::UUID
    ) RETURNING id
  `) as DbRow[];
  const entityId = String(rows[0]?.id);

  const lines = parseRecurringLines(template.name, data, subtotal, String(data.notes || template.name));
  await insertCustomerInvoiceLines(entityId, lines, impliedTaxRate(subtotal, Number(data.vatAmount || 0)));

  if (!template.autoPost) return { entityId, posted: false };

  // 'posted' IS NOT A LEGAL INVOICE STATUS. The bare UPDATE this replaces
  // raised 23514 on customer_invoices_status_check every single time, and the
  // aborted transaction took the header with it — auto-post never produced
  // anything at all. approveCustomerInvoice is the canonical path: it runs the
  // guarded draft → approved transition and posts DR AR / CR Revenue / CR VAT
  // Output, which the bare UPDATE never did either.
  const { approveCustomerInvoice } = await import('../ar/customerInvoiceApprovalService');
  await approveCustomerInvoice(companyId, entityId, userId);
  return { entityId, posted: true };
}

export async function createRecurringSupplierInvoice(
  companyId: string,
  template: RecurringInvoiceTemplate,
  userId: string,
): Promise<RecurringInvoiceResult> {
  // BL-57: populate invoice_number, created_by (NOT-NULL)
  const data = template.templateData;
  const invoiceNumber = recurringInvoiceNumber('RSINV', template.name);
  const supplierId = String(data.supplierId || '');
  const total = Number(data.totalAmount || 0);
  const subtotal = Number(data.subtotal || 0);

  // Fetch supplier vat_number for fingerprint
  let vatNumber: string | null = null;
  if (supplierId) {
    const [supRow] = (await sql`
      SELECT vat_number FROM suppliers
      WHERE id = ${supplierId}::UUID AND company_id = ${companyId}::UUID
    `) as DbRow[];
    vatNumber = supRow?.vat_number ?? null;
  }
  const fingerprint = computeFingerprint(vatNumber, invoiceNumber, total);

  const rows = (await sql`
    INSERT INTO supplier_invoices (
      company_id, invoice_number, supplier_id, invoice_date, due_date,
      reference, notes, subtotal, tax_amount, total_amount, status, created_by,
      duplicate_fingerprint
    ) VALUES (
      ${companyId}::UUID,
      ${invoiceNumber},
      ${supplierId},
      CURRENT_DATE,
      CURRENT_DATE::DATE + INTERVAL '30 days',
      ${String(data.reference || 'AUTO-REC')},
      ${String(data.notes || data.description || template.name)},
      ${subtotal},
      ${Number(data.vatAmount || 0)},
      ${total},
      'draft',
      ${userId}::UUID,
      ${fingerprint}
    ) RETURNING id
  `) as DbRow[];
  const entityId = String(rows[0]?.id);

  const lines = parseRecurringLines(
    template.name, data, subtotal, String(data.notes || data.description || template.name),
  );
  await insertSupplierInvoiceLines(entityId, lines, impliedTaxRate(subtotal, Number(data.vatAmount || 0)));

  if (!template.autoPost) return { entityId, posted: false };

  // Same forbidden status on supplier_invoices_status_check. The canonical
  // approval posts DR Expense / DR VAT Input / CR AP, and it builds the expense
  // legs from the items written just above.
  const { approveSupplierInvoice } = await import('../ap/supplierInvoiceWorkflowService');
  await approveSupplierInvoice(companyId, entityId, userId);
  return { entityId, posted: true };
}
