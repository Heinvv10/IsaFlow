/**
 * MCP write tool: `update_supplier_invoice` — edit a DRAFT bill.
 *
 * Posts nothing (a draft has no journal), so it is `write` but not
 * `requiresPost`. Every refusal comes from `lockAndPlanSupplierInvoiceDraftUpdate`,
 * from reads on the locked row; the apply is called with NO catch, because a
 * catch cannot tell a refusal from a failure part-way through replacing lines.
 */
import type { McpTool } from '../types';
import {
  SupplierInvoiceDraftUpdateRefusal,
  applySupplierInvoiceDraftUpdate,
  lockAndPlanSupplierInvoiceDraftUpdate,
  type SupplierInvoiceDraftPatch,
  type SupplierInvoiceDraftUpdatePlan,
} from '@/modules/accounting/services/ap/supplierInvoiceDraftUpdate';
import { getSupplierInvoiceById } from '@/modules/accounting/services/ap/supplierInvoiceService';
import { SupplierInvoiceLockTimeoutError } from '@/modules/accounting/services/ap/supplierInvoiceLock';
import { BillSupplierDeletedError, DraftBillChangedError } from '@/modules/accounting/services/ap/billSupplierLive';
import { RowLockTimeoutError } from '@/modules/accounting/services/core/rowLockBudget';
import { MAX_LINES, SUPPLIER_INVOICE_TEXT_LIMITS as TEXT_LIMITS, parseSupplierLines } from './invoiceCreateArgs';
import { NOT_FOUND, castableArgError, ok, strArg, toolError } from './toolHelpers';
import { UUID_RE } from '@/lib/validation';
import { DIMENSION_LINE_PROPERTIES, dimensionWarningsOrRefusal, itemsWithDimensions } from './dimensionArgs';
import type { DimensionRefs } from '@/modules/accounting/services/gl/dimensions/dimensionTypes';

const HEADER_FIELDS = {
  supplier_id: 'supplierId',
  invoice_number: 'invoiceNumber',
  invoice_date: 'invoiceDate',
  due_date: 'dueDate',
  payment_terms: 'paymentTerms',
  reference: 'reference',
  notes: 'notes',
} as const;

export const updateSupplierInvoiceTool: McpTool = {
  name: 'update_supplier_invoice',
  description:
    'Edit a DRAFT supplier invoice (bill). Posts nothing. Send only the fields to change; `lines`, when sent, '
    + 'REPLACES every line and the subtotal, VAT and total are recomputed exactly as create_supplier_invoice '
    + 'computes them (amounts NET of VAT; tax_rate defaults the lines\' rate and is accepted only with lines). '
    + 'By default the lines must add up to the bill\'s present total and VAT (get_supplier_invoice shows both); when the total or '
    + 'VAT is meant to change, send change_total: true in the same call, or the call is refused and nothing changes. '
    + 'Refused, with the reason, when: the bill is not a draft (a posted bill is corrected beside it; '
    + 'the refusal says how); a posted journal (e.g. DRC VAT) is sourced from it; the total, supplier or number would '
    + 'change while a payment, credit note, approval request or matched statement line names the bill, or '
    + 'the supplier already has a live bill with that number; or the '
    + 'stored lines carry a purchase-order link, project, cost centre or VAT classification that replacing '
    + 'them would drop. A line that leaves out cc1 / cc2 / bu keeps the value every stored line shares; when '
    + 'the stored lines differ on one, name it on every line. A line of a bill raised from a bank-first slip that '
    + 'still names no cc1 / cc2 / bu takes the slip\'s provisional journal\'s dimensions when they match it; the '
    + 'result lists those as inherited_dimensions. due_date: when invoice_date or supplier_id changes and the bill\'s '
    + 'due date came from payment terms (not set by hand or taken from the document), it is re-dated by the terms a '
    + 'new bill gets (the payment_terms sent here, else the supplier\'s, else the company default) unless you send a '
    + 'different due_date, which is kept as set by hand; a due date set by hand or from the document never moves, '
    + 'and payment_terms alone does not re-date. The result lists it in changed when it was re-dated. '
    + 'grn_id: the bill\'s goods received note; null takes it off, an id names another one. A bill\'s note must be this company\'s, live, '
    + 'on a purchase order of the bill\'s supplier, and one of the purchase orders the bill names (when it names any); a supplier_id change '
    + 'that the note would no longer agree with is refused unless the same call sends grn_id (null, or a note that agrees).',
  scope: 'write:invoices',
  write: true,
  inputSchema: {
    type: 'object',
    properties: {
      invoice_id: { type: 'string', description: 'The draft bill, from list_supplier_invoices.' },
      supplier_id: { type: 'string', description: 'Supplier UUID (from list_suppliers)' },
      invoice_number: { type: 'string', maxLength: TEXT_LIMITS.invoice_number },
      invoice_date: { type: 'string', format: 'date', description: 'YYYY-MM-DD' },
      due_date: { type: 'string', format: 'date', description: 'YYYY-MM-DD' },
      payment_terms: { type: 'string', maxLength: TEXT_LIMITS.payment_terms },
      reference: { type: 'string', maxLength: TEXT_LIMITS.reference },
      notes: { type: 'string' },
      grn_id: { type: ['string', 'null'], description: 'Goods received note UUID (list_goods_received), or null to take the bill\'s note off' },
      tax_rate: { type: 'number', description: 'Default VAT % for the lines sent. Only with lines.' },
      lines: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_LINES,
        description: 'Replaces ALL lines.',
        items: {
          type: 'object',
          properties: {
            description: { type: 'string' },
            quantity: { type: 'number', exclusiveMinimum: 0 },
            unit_price: { type: 'number', minimum: 0, description: 'NET of VAT' },
            tax_rate: { type: 'number', minimum: 0, maximum: 100 },
            gl_account_id: { type: 'string', description: 'Expense GL account UUID; defaults to the company default expense account' },
            item_id: { type: 'string', description: 'Catalogue item (list_items). With no gl_account_id the line posts to the item\'s purchases account; an inactive or foreign item is refused. A line sent without item_id keeps the item of an identical stored line; null clears it.' },
            ...DIMENSION_LINE_PROPERTIES,
          },
          required: ['description', 'quantity', 'unit_price'],
          additionalProperties: false,
        },
      },
      change_total: {
        type: 'boolean',
        description: 'Send true together with lines when the bill\'s total or VAT is meant to change. Without it, lines that do not add up '
          + 'to the present total and VAT are refused.',
      },
      idempotency_key: { type: 'string' },
    },
    required: ['invoice_id', 'idempotency_key'],
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const invoiceId = strArg(args, 'invoice_id');
    if (!invoiceId) return toolError('invoice_id is required');
    const parsedPatch = parsePatch(args);
    if (typeof parsedPatch === 'string') return toolError(parsedPatch);
    const { patch, dimensionRefs } = parsedPatch;
    // cc1/cc2/bu per line: resolved, CC1 derived from CC2, conflicts refused — before the lock and any write.
    let warnings: string[] = [];
    if (patch.items) {
      const items = await itemsWithDimensions(ctx.companyId, patch.items, dimensionRefs, (i) => `lines[${i}]`);
      if (typeof items === 'string') return toolError(items);
      const cos = await dimensionWarningsOrRefusal(ctx.companyId, items, (i) => `lines[${i}]`);
      if (typeof cos === 'string') return toolError(cos);
      patch.items = items;
      warnings = cos.warnings;
    }

    // Planned on the LOCKED row, so no concurrent approve or allocation can
    // move what the plan decided before the apply writes.
    let plan: SupplierInvoiceDraftUpdatePlan;
    try {
      plan = await lockAndPlanSupplierInvoiceDraftUpdate(ctx.companyId, invoiceId, patch);
    } catch (err) {
      // Reads only: nothing has been written, so a refusal is safe to return.
      if (err instanceof SupplierInvoiceDraftUpdateRefusal) {
        return toolError(err.message === 'Not found' ? NOT_FOUND : err.message);
      }
      // The row lock is the plan's first statement, so a timeout on it is
      // write-free too — and its message says "retry", which GENERIC_FAILURE would not.
      if (err instanceof SupplierInvoiceLockTimeoutError) return toolError(err.message);
      // The supplier locks taken before the bill (draftBillSupplierLocks, #1882): a supplier merged away, the bill moved meanwhile,
      // or a supplier held past its budget. All before the first write, each with its own wording.
      if (err instanceof BillSupplierDeletedError || err instanceof DraftBillChangedError || err instanceof RowLockTimeoutError) {
        return toolError(err.message);
      }
      throw err;
    }

    // No catch — see the header.
    await applySupplierInvoiceDraftUpdate(ctx.companyId, plan, ctx.userId);
    const bill = await getSupplierInvoiceById(ctx.companyId, invoiceId);
    if (!bill) return toolError(NOT_FOUND);
    return ok({
      id: bill.id,
      invoice_number: bill.invoiceNumber,
      supplier_id: bill.supplierId,
      grn_id: bill.grnId ?? null,
      invoice_date: bill.invoiceDate,
      due_date: bill.dueDate ?? null,
      subtotal: bill.subtotal,
      tax_amount: bill.taxAmount,
      total_amount: bill.totalAmount,
      status: bill.status,
      changed: plan.changed,
      lines: bill.items.map((l) => ({
        description: l.description,
        quantity: l.quantity,
        unit_price: l.unitPrice,
        tax_rate: l.taxRate,
        tax_amount: l.taxAmount,
        line_total: l.lineTotal,
        gl_account_id: l.glAccountId ?? null,
        ...(l.itemId ? { item_id: l.itemId } : {}),
        ...(l.cc1Id || l.cc2Id || l.buId
          ? { cc1_id: l.cc1Id ?? null, cc2_id: l.cc2Id ?? null, bu_id: l.buId ?? null } : {}),
      })),
      ...(warnings.length > 0 ? { dimension_warnings: warnings } : {}),
      // Budgets P5-2b: blank lines of a slip bill that took the bank-first provisional's dimensions at this write.
      ...(plan.lines?.inheritedDimensions.length ? {
        inherited_dimensions: plan.lines.inheritedDimensions.map((d) => ({
          line: d.line, cc1_id: d.cc1Id, cc2_id: d.cc2Id, bu_id: d.buId, provisional_id: d.provisionalId,
        })),
      } : {}),
    });
  },
};

/** Parse the patch before any read. Returns the refusal MESSAGE on failure. */
function parsePatch(
  args: Record<string, unknown>,
): { patch: SupplierInvoiceDraftPatch; dimensionRefs: (DimensionRefs | undefined)[] } | string {
  const bad = castableArgError(args, {
    uuid: ['invoice_id', 'supplier_id'],
    date: ['invoice_date', 'due_date'],
  });
  if (bad) return bad;

  const patch: SupplierInvoiceDraftPatch = {};
  let dimensionRefs: (DimensionRefs | undefined)[] = [];
  for (const [arg, key] of Object.entries(HEADER_FIELDS)) {
    const value = strArg(args, arg);
    if (value === undefined) continue;
    const max = (TEXT_LIMITS as Record<string, number>)[arg];
    if (max !== undefined && value.length > max) {
      return `${arg} is ${value.length} characters; the maximum is ${max}`;
    }
    patch[key] = value;
  }

  if (args.grn_id !== undefined) {
    if (args.grn_id !== null && (typeof args.grn_id !== 'string' || !UUID_RE.test(args.grn_id))) {
      return 'grn_id must be a goods received note UUID (list_goods_received) or null';
    }
    patch.grnId = args.grn_id;
  }
  if (args.tax_rate !== undefined && args.tax_rate !== null) {
    const taxRate = Number(args.tax_rate);
    if (!Number.isFinite(taxRate) || taxRate < 0 || taxRate > 100) {
      return 'tax_rate must be between 0 and 100';
    }
    patch.taxRate = taxRate;
  }
  if (args.lines !== undefined) {
    const parsed = parseSupplierLines(args.lines);
    if (typeof parsed === 'string') return parsed;
    patch.items = parsed.items;
    dimensionRefs = parsed.dimensionRefs;
    if (args.change_total === true) patch.changeTotal = true;
  }

  if (Object.keys(patch).length === 0) {
    return 'Nothing to update: send at least one of supplier_id, invoice_number, invoice_date, '
      + 'due_date, payment_terms, reference, notes, grn_id or lines.';
  }
  return { patch, dimensionRefs };
}
