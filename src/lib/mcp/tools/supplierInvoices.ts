/**
 * MCP read tools: supplier invoices (AP).
 *
 * `list_invoices` / `get_invoice` were both sales-side. With 180 suppliers and
 * no AP documents, `aged_creditors` returned empty and an agent had no way to
 * see whether its own AP writes had landed — which makes the write tools in
 * writeSupplierInvoices.ts unverifiable from the connector.
 *
 * Free, like every other read.
 */
import type { McpTool } from '../types';
import {
  getSupplierInvoices,
  getSupplierInvoiceById,
} from '@/modules/accounting/services/ap/supplierInvoiceService';
import type { SupplierInvoice } from '@/modules/accounting/types/ap.types';
import { purchaseOrderIdsByBill } from '@/modules/accounting/services/ap/billPurchaseOrderLinks';
import { invoiceVatRefusals } from '@/modules/accounting/services/capture/capturedVatEvidence';
import { readThreeWayMatchState } from '@/modules/accounting/services/ap/threeWayMatchState';
import {
  SUPPLIER_INVOICE_GROUP_BY,
  summariseSupplierInvoices,
} from '@/modules/accounting/services/ap/supplierInvoiceSummaryService';
import { SUMMARY_DETAIL_SCHEMA, groupBySchema, parseSummaryRequest, summaryBody } from './summaryMode';
import {
  NOT_FOUND,
  clampLimit,
  guardCastableArgs,
  ok,
  strArg,
  toolError,
} from './toolHelpers';

const THREE_WAY_LINE_CAP = 30;

const STATUSES = [
  'draft', 'pending_approval', 'approved', 'partially_paid', 'paid',
  'disputed', 'cancelled',
] as const;

/**
 * Map DOWN to the fields an agent can act on. `balance` is the outstanding
 * amount and is a stored column here (unlike customer invoices, which have no
 * balance_due column and need total - amount_paid computed).
 */
function compact(inv: SupplierInvoice, purchaseOrderIds: readonly string[] = [], needsPerson: string | null = null): Record<string, unknown> {
  return {
    id: inv.id,
    invoice_number: inv.invoiceNumber,
    supplier_id: inv.supplierId,
    supplier_name: inv.supplierName ?? null,
    invoice_date: inv.invoiceDate,
    due_date: inv.dueDate ?? null,
    subtotal: inv.subtotal,
    tax_amount: inv.taxAmount,
    total_amount: inv.totalAmount,
    amount_paid: inv.amountPaid,
    balance: inv.balance,
    status: inv.status,
    reference: inv.reference ?? null,
    // The presence of a journal id is how an agent tells an approved invoice
    // from one that only looks approved — it is the only proof it reached the
    // ledger, and aged_creditors reads the subledger, not the GL.
    gl_journal_entry_id: inv.glJournalEntryId ?? null,
    // Computed from the document tables on every read (core/documentPresenceSql), the same test as
    // list_missing_documents: an uploaded or cross-linked document, or a stored source scan.
    has_document: inv.hasDocument === true,
    // The purchase orders the bill is linked to (link_bills_to_purchase_order; the app's bill create), oldest link first.
    purchase_order_ids: [...purchaseOrderIds],
    // The PO the bill's HEADER names (purchase_order_id), which may have no link row: unlink_bill_from_purchase_order clears it.
    purchase_order_id: inv.purchaseOrderId ?? null,
    approval_needs_a_person: needsPerson,
  };
}

/** The bills still waiting that the approve tools would refuse, with the reason they would give (the same read as theirs). */
function personChecks(companyId: string, invoices: readonly SupplierInvoice[]): Promise<Map<string, string>> {
  const waiting = invoices.filter((i) => i.status === 'draft' || i.status === 'pending_approval');
  return invoiceVatRefusals(companyId, waiting.map((i) => i.id));
}

const PERSON_CHECK_DOC = ' approval_needs_a_person: for a draft or pending bill raised from a captured document, why an assistant may not '
  + 'approve it (a person must), else null.';

export const listSupplierInvoicesTool: McpTool = {
  name: 'list_supplier_invoices',
  description:
    'List supplier invoices (accounts payable / bills). Filter by status, supplier_id, date range, or a free-text search over invoice number, supplier name and reference. ' +
    'Returns {invoices, total, offset} — total is the pre-limit match count, so a truncated page is visible rather than assumed complete. Page with offset. ' +
    'A page of 200 can pass 90 KB: to total a large book use detail="summary" (count, total_amount, amount_paid and balance over the WHOLE filter set, no rows) and group_by=supplier|status|month (groups sum to the totals; at most 200 groups, the rest summed in other). A summary takes no offset.' + PERSON_CHECK_DOC,
  scope: 'read:invoices',
  write: false,
  inputSchema: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: [...STATUSES] },
      supplier_id: { type: 'string', description: 'Supplier UUID (from list_suppliers)' },
      from_date: { type: 'string', format: 'date', description: 'Invoice date >= this day' },
      to_date: { type: 'string', format: 'date', description: 'Invoice date <= this day' },
      search: { type: 'string', description: 'Free text over invoice number, supplier name and reference' },
      limit: { type: 'number', description: 'Default 50, clamped to 200' },
      offset: { type: 'number' },
      detail: SUMMARY_DETAIL_SCHEMA,
      group_by: groupBySchema(SUPPLIER_INVOICE_GROUP_BY),
    },
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const status = strArg(args, 'status');
    if (status && !(STATUSES as readonly string[]).includes(status)) {
      return toolError(`status must be one of: ${STATUSES.join(', ')}`);
    }
    // supplier_id lands as ::UUID and the dates as ::DATE inside the WHERE
    // builder. A read tool has NO savepoint, so a 22P02/22008 from here would
    // abort the whole request transaction and the registry's own audit write
    // would then fail with 25P02 — a 500, not a usable error.
    const bad = guardCastableArgs(args, {
      uuid: ['supplier_id'],
      date: ['from_date', 'to_date'],
    });
    if (bad) return bad;

    const wanted = parseSummaryRequest(args, SUPPLIER_INVOICE_GROUP_BY);
    if (!wanted.ok) return wanted.error;
    if (wanted.summary) {
      const summary = await summariseSupplierInvoices(ctx.companyId, {
        status: status as (typeof STATUSES)[number] | undefined,
        supplierId: strArg(args, 'supplier_id'),
        fromDate: strArg(args, 'from_date'),
        toDate: strArg(args, 'to_date'),
        search: strArg(args, 'search'),
      }, wanted.groupBy);
      return ok(summaryBody(summary, wanted.groupBy));
    }

    const offsetRaw = Number(args.offset);
    const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.floor(offsetRaw) : 0;

    const { invoices, total } = await getSupplierInvoices(ctx.companyId, {
      status: status as (typeof STATUSES)[number] | undefined,
      supplierId: strArg(args, 'supplier_id'),
      fromDate: strArg(args, 'from_date'),
      toDate: strArg(args, 'to_date'),
      search: strArg(args, 'search'),
      limit: clampLimit(args, 50, 200),
      offset,
    });

    const poIds = await purchaseOrderIdsByBill(ctx.companyId, invoices.map((i) => i.id));
    const checks = await personChecks(ctx.companyId, invoices);
    return ok({ invoices: invoices.map((i) => compact(i, poIds.get(i.id.toLowerCase()), checks.get(i.id.toLowerCase()) ?? null)), total, offset });
  },
};

export const getSupplierInvoiceTool: McpTool = {
  name: 'get_supplier_invoice',
  description:
    'Fetch one supplier invoice by id, including its line items and the gl_account_id each line posts to (resolve codes with list_gl_accounts). '
    + 'purchase_order_ids lists the purchase orders it is linked to, each line\'s po_item_id its purchase order line, and three_way the match as the bill page shows it: '
    + 'status (fully_matched / po_matched / grn_matched / unmatched), a summary and per-line quantity and price variances against the PO and goods received note.'
    + PERSON_CHECK_DOC,
  scope: 'read:invoices',
  write: false,
  inputSchema: {
    type: 'object',
    properties: {
      invoice_id: { type: 'string' },
    },
    required: ['invoice_id'],
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const invoiceId = strArg(args, 'invoice_id');
    if (!invoiceId) return toolError('invoice_id is required');
    const bad = guardCastableArgs(args, { uuid: ['invoice_id'] });
    if (bad) return bad;

    const invoice = await getSupplierInvoiceById(ctx.companyId, invoiceId);
    if (!invoice) return toolError(NOT_FOUND);
    const poIds = await purchaseOrderIdsByBill(ctx.companyId, [invoice.id]);
    const match = await readThreeWayMatchState(ctx.companyId, invoice.id);
    const withPoLine = new Set((invoice.items ?? []).filter((i) => i.poItemId).map((i) => i.id));
    const linked = (match?.itemResults ?? []).filter((l) => withPoLine.has(l.invoiceItemId));

    return ok({
      ...compact(invoice, poIds.get(invoice.id.toLowerCase()),
        (await personChecks(ctx.companyId, [invoice])).get(invoice.id.toLowerCase()) ?? null),
      three_way: match && {
        status: match.matchStatus, has_purchase_order: match.hasPurchaseOrder, payment_matched: match.paymentMatched, summary: match.summary,
        tolerances: { quantity_percent: match.tolerancesApplied.qtyTolerancePct, price_percent: match.tolerancesApplied.priceTolerancePct },
        // Only lines that name a PO line (the rest are unmatched by definition: lines_without_po_line); capped so a 200-line bill still fits.
        lines_total: linked.length,
        lines_without_po_line: match.itemResults.length - linked.length,
        lines: linked.slice(0, THREE_WAY_LINE_CAP).map((l) => ({
          invoice_item_id: l.invoiceItemId, status: l.lineMatchStatus,
          quantity: { po: l.poQuantity, grn: l.grnQuantityReceived, invoice: l.invoiceQuantity, variance_percent: l.qtyVariancePct },
          unit_price: { po: l.poUnitPrice, invoice: l.invoiceUnitPrice, variance_percent: l.priceVariancePct },
          mismatches: l.mismatches,
        })),
      },
      notes: invoice.notes ?? null,
      payment_terms: invoice.paymentTerms ?? null,
      items: (invoice.items ?? []).map((item) => ({
        id: item.id,
        po_item_id: item.poItemId ?? null,
        description: item.description,
        quantity: item.quantity,
        unit_price: item.unitPrice,
        line_total: item.lineTotal,
        tax_rate: item.taxRate,
        tax_amount: item.taxAmount,
        // Code and name are deliberately not echoed: mapItemRow drops the
        // joined columns, and re-querying them here would be a second read
        // path over gl_accounts. Resolve with list_gl_accounts.
        gl_account_id: item.glAccountId ?? null,
      })),
    });
  },
};
