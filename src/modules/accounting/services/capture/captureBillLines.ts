/**
 * The line items `capture/[id]/post` (R-131) and `ai-invoice-pipeline` (R-160)
 * write with the supplier invoice they create.
 *
 * That route inserted the invoice and no `supplier_invoice_items`. Every posting
 * path builds the journal's expense side from the items (`buildExpenseLines`), so
 * a bill with none books only DR VAT / CR AP — an entry the validator refuses. An
 * auto-approved capture therefore sat 'approved' with no journal: owing in the AP
 * subledger, absent from the GL.
 *
 * Extracted line items are used as they are; with none, ONE line carries the
 * extracted net (total − VAT) and VAT (Hein, 2026-09-29). Its account is the
 * capture event's own (`resolved_gl_account_id`), else the supplier coding
 * rule's default, else the company's `default_expense` system account — the one
 * approval already posts every uncoded line to. No total, or none of the three,
 * is a refusal — never a bill with no lines. Extracted lines carry the event's
 * or the rule's account when there is one, and otherwise stay uncoded as every
 * other bill's lines do. `planCaptureBillLines` only reads, so each route runs it
 * before its posting claim, where a 4xx still commits nothing. The pipeline
 * skipped a line it could not use and inserted the bill anyway — with no lines
 * when it skipped them all, and a R0 bill for a document with no total.
 * Dimensions (budgets P5-2b, breaker REPRO 2 and round 2): when the slip is
 * the evidence of a bank-first provisional (the one `attachEvidenceToProvisional`
 * will link, `findAttachableProvisional`), a line takes that provisional's
 * dimensions (`ap/supplierInvoiceProvisionalDims`); a line that inherits nothing
 * takes the supplier's default CC1 / CC2 / BU (migration 890) through
 * `resolveBillLineDimensions`, as `createSupplierInvoice` does. Both are written
 * with the lines, before an approval request can bind the draft's digest.
 */
import { sql } from '@/lib/neon';
import { billDueDateSourced } from '../ap/billDueDate';
import type { DueDateSource } from '../shared/dueDateSource';
import type { SupplierRule } from './supplierRulesService';
import type { PipelineInvoiceInput } from '../core/aiInvoicePipelineService';
import type { ScannedClass } from '../core/scannedBillLines';
import { billLineAccountRefusal } from '../ap/billLineAccountGuard';
import { getSystemAccountId } from '../gl/systemAccountResolver';
import { MissingSystemAccountError } from '../gl/systemAccountKeys';
import { resolveBillLineDimensions } from '../gl/dimensions/supplierDimensionDefaults';
import { DimensionRefusal } from '../gl/dimensions/dimensionTypes';
import { inheritSlipDimensions, provisionalDimLines } from '../ap/supplierInvoiceProvisionalDims';
import { storedLineOrder } from '../ap/supplierInvoiceLineOrder';
import { findAttachableProvisional } from './evidenceAttachmentService';
import type { CaptureSlipPlan } from './captureSlipReplan';
import {
  assertSupplierInvoiceLines,
  computeSupplierInvoiceTotals,
  defaultVatClassification,
} from '../ap/supplierInvoiceTotals';

export interface CaptureBillLine {
  /** Chosen at plan time and written as the row id, so the plan knows the stored lines' full posting order. */
  id?: string;
  description: string;
  quantity: number;
  unitPrice: number;
  taxRate: number;
  taxAmount: number;
  lineTotal: number;
  /** The scan's own class (scannedBillLines), null for a mix; left out, the rate's default is written. */
  vatClassification?: ScannedClass | null;
  glAccountId: string | null;
  cc1Id?: string;
  cc2Id?: string;
  buId?: string;
  /** The provisional journal this line's dimensions were inherited from (not stored; the attach re-checks it). */
  slipJeId?: string;
  /** The line carried no dimensions before the supplier's defaults (not stored): the attach may still inherit onto it. */
  slipBlank?: boolean;
}

export type CaptureBillLinesPlan = { lines: CaptureBillLine[] } | { refusal: string };

/** What buildInvoiceFromExtraction calls the line it synthesises from the totals. */
const TOTALS_LINE_DESCRIPTION = 'As per invoice';

const classOf = (l: CaptureBillLine) => (l.vatClassification === undefined ? defaultVatClassification(l.taxRate) : l.vatClassification);

/** The company's default expense account, or null when that role is not configured. */
async function companyDefaultExpense(companyId: string): Promise<string | null> {
  try {
    return await getSystemAccountId('default_expense', companyId);
  } catch (err) {
    // Only a MISSING ROLE means "no account"; any other fault is a real error.
    if (err instanceof MissingSystemAccountError) return null;
    throw err;
  }
}

export async function planCaptureBillLines(
  companyId: string,
  invoice: PipelineInvoiceInput,
  extractedLineCount: number,
  captureAccountId: string | null,
  rule: SupplierRule | null,
): Promise<CaptureBillLinesPlan> {
  if (!(invoice.totalAmount > 0)) {
    return { refusal: 'The document has no total to bill. Correct the extracted total, then post it again.' };
  }
  // Amounts that do not add up make no line: the draft waits for a person to enter them.
  if (invoice.withoutLines) return { lines: [] };
  const accountId = captureAccountId ?? rule?.defaultGlAccountId ?? null;

  let lines: CaptureBillLine[];
  if (extractedLineCount > 0) {
    // A mixed bill's lines carry a null class; the bill rules take "no class" as undefined.
    const ruled = invoice.items.map((i) => ({ ...i, vatClassification: i.vatClassification ?? undefined }));
    try {
      assertSupplierInvoiceLines(ruled, false);
    } catch (err) {
      return { refusal: `Extracted line item refused — ${err instanceof Error ? err.message : String(err)}` };
    }
    // Lines made to add up to the header (scannedBillLines) are written as they are; others follow the rounding rules
    // every bill's lines follow. The header totals stay the document's own: posting books those, and buildExpenseLines
    // allocates them over these lines.
    const computed = computeSupplierInvoiceTotals(ruled, invoice.taxRate, false).items;
    lines = invoice.items.map((i, n) => ({
      description: i.description, quantity: i.quantity, unitPrice: i.unitPrice, taxRate: i.taxRate,
      taxAmount: i.taxAmount ?? computed[n]!.taxAmount, lineTotal: i.lineTotal ?? computed[n]!.lineTotal,
      ...(i.vatClassification === undefined ? {} : { vatClassification: i.vatClassification }),
      glAccountId: computed[n]!.glAccountId ?? accountId, // a line's own account wins
    }));
  } else {
    const lineAccountId = accountId ?? await companyDefaultExpense(companyId);
    if (!lineAccountId) {
      return {
        refusal: 'The document has no line items and there is no expense account to put its total on: '
          + 'set a default on the supplier\'s coding rule or the Default Expense account in Default Accounts, '
          + 'then post it again.',
      };
    }
    const net = Math.round((invoice.totalAmount - invoice.taxAmount) * 100) / 100;
    lines = [{
      description: TOTALS_LINE_DESCRIPTION, quantity: 1, unitPrice: net, lineTotal: net,
      taxRate: invoice.taxRate, taxAmount: invoice.taxAmount, glAccountId: lineAccountId,
    }];
  }

  const accountRefusal = await billLineAccountRefusal(companyId, lines.map((l) => l.glAccountId));
  if (accountRefusal) return { refusal: accountRefusal };
  lines = lines.map((l) => ({ ...l, id: crypto.randomUUID() }));
  try {
    // The supplier's defaults are resolved for EVERY line, the inheriting ones too, and kept only where nothing is
    // inherited: a default the dimension rules refuse is this plan's refusal (a 400 before any write), so the
    // attach's re-plan, which may fall back to those defaults, can never meet one (review round 5, MEDIUM).
    const blank = lines.map((l) => !l.cc1Id && !l.cc2Id && !l.buId);
    const defaulted = await resolveBillLineDimensions(companyId, invoice.supplierId, lines);
    const slip = await slipLines(companyId, invoice, lines);
    return { lines: slip.lines.map((l, i) => ({ ...(slip.inherited[i] ? l : defaulted[i]!), slipBlank: blank[i] })) };
  } catch (err) {
    if (err instanceof DimensionRefusal) return { refusal: err.message };
    throw err;
  }
}

/** The lines with the dimensions of the provisional the slip will evidence, if any (read only). */
async function slipLines(companyId: string, invoice: PipelineInvoiceInput, lines: readonly CaptureBillLine[]) {
  const prov = await findAttachableProvisional(companyId, invoice.supplierId || null, invoice.totalAmount, invoice.invoiceDate);
  if (!prov) return { lines: [...lines], inherited: lines.map(() => false) };
  const header = { subtotal: Math.round((invoice.totalAmount - invoice.taxAmount) * 100) / 100, totalAmount: invoice.totalAmount, taxRate: invoice.taxRate };
  // Matched in the order the lines will be read back for posting (breaker R6-1), not extraction order.
  const order = await storedLineOrder(lines.map((l) => ({ ...l, vatClassification: classOf(l) })));
  const out = await inheritSlipDimensions(companyId, lines, header, await provisionalDimLines(companyId, prov.jeId, prov.bankAccountId),
    await companyDefaultExpense(companyId), undefined, order);
  return { inherited: out.inherited, lines: out.lines.map((l, i) => (out.inherited[i] ? { ...l, slipJeId: prov.jeId } : l)) };
}

/**
 * On the request transaction, straight after the invoice INSERT — the column list createSupplierInvoice writes.
 * Returns which written lines inherited a provisional's dimensions, and from which journal, and which were blank before
 * the supplier's defaults: the attach compares it with the provisional it actually links and re-plans those lines when
 * they differ (`captureSlipReplan`).
 */
export async function insertCaptureBillLines(invoiceId: string, lines: readonly CaptureBillLine[]): Promise<CaptureSlipPlan> {
  const slip: CaptureSlipPlan = { plannedJeId: null, inheritedItemIds: [], blankItemIds: [] };
  // storedLineOrder assumes these lines are inserted in ONE transaction (they tie on created_at) with the planned ids.
  for (const line of lines) {
    const [row] = (await sql`
      INSERT INTO supplier_invoice_items (
        id, supplier_invoice_id, description, quantity, unit_price,
        tax_rate, tax_amount, line_total, gl_account_id, vat_classification, cc1_id, cc2_id, bu_id
      ) VALUES (
        COALESCE(${line.id ?? null}::UUID, gen_random_uuid()), ${invoiceId}::UUID, ${line.description}, ${line.quantity}, ${line.unitPrice},
        ${line.taxRate}, ${line.taxAmount}, ${line.lineTotal}, ${line.glAccountId}::UUID,
        ${classOf(line)}, ${line.cc1Id ?? null}::UUID, ${line.cc2Id ?? null}::UUID, ${line.buId ?? null}::UUID
      )
      RETURNING id::TEXT AS id
    `) as Array<{ id: string }>;
    if (line.slipJeId && row) {
      slip.plannedJeId = line.slipJeId;
      slip.inheritedItemIds.push(row.id);
    }
    if (line.slipBlank && row) slip.blankItemIds.push(row.id);
  }
  return slip;
}

/**
 * A bill built from a scanned / extracted document (capture post, the AI pipeline): the document's printed due date, else
 * the supplier's confirmed terms, else the terms text the scan read, else the company default. The scan's terms text ranks
 * BELOW a confirmed supplier and never counts as terms the user picked. The printed date and the scan's terms are
 * recorded as the document's (migration 962).
 */
export function extractedBillDueDate(
  companyId: string, supplierId: string,
  extracted: { invoiceDate: string; dueDate?: string | null; paymentTerms?: string | null },
): Promise<{ dueDate: string | null; source: DueDateSource }> {
  return billDueDateSourced(
    companyId, supplierId, extracted.invoiceDate, { dueDate: extracted.dueDate, scannedTerms: extracted.paymentTerms }, 'document',
  );
}
