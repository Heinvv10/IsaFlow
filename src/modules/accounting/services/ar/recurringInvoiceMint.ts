/**
 * The run's writes shared by both of recurringInvoiceRun's arms, and the TYPED arm's invoice (migration 1068). Split
 * from recurringInvoiceRun.ts for the 300-line cap.
 *
 *   mintTyped   a per-line-VAT invoice, due by the customer's terms, else the company default (migration 960), from the
 *               invoice date the run writes, as the legacy arm dates its own, from what recurringInvoiceRunVat priced: header subtotal / tax / total / tax_rate
 *               (the highest line rate) and amounts_are; each item its type, VAT, NET amount and rate, in the template's
 *               line order (line_position, migration 956), as a typed sales order's invoice is written. The quantity
 *               and unit price are the template's as entered: the item's columns hold them to 2 decimals (1 000 x
 *               R1.005 shows R1.01), its amount is the template line's (R1 005.00), as the legacy arm's always was.
 *   finishRun   approve through the canonical path (the GL journal), unless an enforced approval rule holds it as a
 *               draft (R-035 PR4), then advance the schedule. Unchanged from the legacy run.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { log } from '@/lib/logger';
import { approveCustomerInvoice } from './customerInvoiceApprovalService';
import { insertWithReservedNumber } from '../core/documentNumberRetry';
import { evaluateApprovalGate } from '../gl/approvalGate';
import { raiseUnattendedApproval } from '../gl/approvalUnattended';
import { stampUpstreamAuthors } from './customerInvoiceUpstreamAuthors';
import { revenueLineDefaults } from '../gl/dimensions/dimensionDerivation';
import { companyTermsFromSetting, dueDateWithDefault } from '../shared/paymentTerms';
import type { RecurringRunVat } from './recurringInvoiceRunVat';

export interface RunSchedule { nextDate: string; newStatus: string }

/** The typed arm (see the header): the invoice, its items, then finishRun. */
export async function mintTyped(
  companyId: string, id: string, ri: DbRow, userId: string, invoiceDate: string,
  vat: Extract<RecurringRunVat, { kind: 'priced' }>, schedule: RunSchedule,
): Promise<{ invoiceId: string; heldForApproval: boolean }> {
  const { subtotal, tax, total, taxRate, amountsAre } = vat.header;
  // The template row carries the customer's terms and the company default (recurringInvoiceLock joins them).
  const dueDate = dueDateWithDefault(
    invoiceDate, ri.contact_payment_terms == null ? null : Number(ri.contact_payment_terms),
    ri.contact_payment_terms_type, companyTermsFromSetting(ri.company_default_terms, companyId),
  );
  const invoiceId = await insertWithReservedNumber(
    companyId, 'customer_invoice', 'rec_inv_', 'uq_customer_invoices_company_number', async (invoiceNumber) => {
      const inv = (await sql`
        INSERT INTO customer_invoices (
          company_id, invoice_number, client_id, customer_id, project_id,
          invoice_date, due_date, due_date_source, subtotal, tax_rate, tax_amount, total_amount, amounts_are,
          status, notes, created_by
        ) VALUES (
          ${companyId}::UUID, ${invoiceNumber}, ${ri.client_id}::UUID, ${ri.client_id}::UUID,
          ${ri.project_id || null},
          ${invoiceDate}::DATE, ${dueDate}::DATE, 'terms',
          ${subtotal}, ${taxRate}, ${tax}, ${total}, ${amountsAre},
          'draft', ${ri.description || ri.template_name}, ${userId}
        ) RETURNING id
      `) as DbRow[];
      return String(inv[0]!.id);
    });
  // The customer's FNO is stored on each line, so it is what posts and what an approval covers (dimensionStoredPosting).
  const dims = await revenueLineDefaults(companyId, ri.client_id ? String(ri.client_id) : null);
  for (const [i, l] of vat.lines.entries()) {
    await sql`
      INSERT INTO customer_invoice_items (
        invoice_id, description, unit_price, quantity, amount, tax_rate, tax_amount, vat_type, cc1_id, line_position
      ) VALUES (
        ${invoiceId}::UUID, ${l.description}, ${l.price}, ${l.qty}, ${l.amount}, ${l.taxRate}, ${l.taxAmount}, ${l.vatType},
        ${dims.cc1Id ?? null}::UUID, ${i}
      )
    `;
  }
  return finishRun(companyId, id, invoiceId, userId, schedule);
}

export async function finishRun(
  companyId: string, id: string, invoiceId: string, userId: string, { nextDate, newStatus }: RunSchedule,
): Promise<{ invoiceId: string; heldForApproval: boolean }> {
  // Approve through the canonical path so the GL journal (DR AR / CR Revenue /
  // CR VAT Output) is posted. Inserting 'approved' directly left the invoice in
  // AR with gl_journal_entry_id NULL — AR and the GL out of agreement by the
  // invoice total. A failure here propagates and rolls the header back with it,
  // and the schedule below is advanced only once the invoice really exists.
  // R-035 PR4: unless an enforced rule governs it — then it stays a draft, the
  // request is raised as the runner (nothing is raised under Login-as; the
  // invoice page then still offers Submit), and the schedule advances below.
  // The template's authors become the invoice's first, so none of them may
  // approve what their template billed (review F1).
  await stampUpstreamAuthors(companyId, invoiceId, { kind: 'recurring_invoice', id });
  const heldForApproval = (await evaluateApprovalGate(companyId, 'customer_invoice', invoiceId)) !== null;
  if (heldForApproval) {
    await raiseUnattendedApproval(companyId, 'customer_invoice', invoiceId, userId);
  } else {
    await approveCustomerInvoice(companyId, invoiceId, userId);
  }

  await sql`
    UPDATE recurring_invoices
    SET last_run_date = CURRENT_DATE, next_run_date = ${nextDate}::DATE,
        run_count = run_count + 1, status = ${newStatus}
    WHERE id = ${id} AND company_id = ${companyId}
  `;

  log.info('Generated invoice from recurring', { recurringId: id, invoiceId, heldForApproval }, 'accounting');
  return { invoiceId, heldForApproval };
}
