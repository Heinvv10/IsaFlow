/**
 * PRD-060: FibreFlow Accounting Module — Phase 2
 * Supplier Invoice Service — mutation side.
 *
 * The list / count / status-tab / export read-side queries live in
 * supplierInvoiceQueryService.ts. They're re-exported below so existing
 * consumers (`getSupplierInvoices`, etc.) keep working with their current
 * import paths. Adding all of them in one file pushed past the 300-line
 * project cap.
 */

import { sql, withTransaction } from '@/lib/neon';
import { UNKNOWN_SUPPLIER } from './apAgingInvoices';
import { hasEntityDocumentSql } from '../core/documentPresenceSql';
import type { DbRow } from '@/lib/neon';
import { log } from '@/lib/logger';
import { assertBillPoLinks } from './supplierInvoicePoLinks';
import { asBillGrnRefused, assertBillGrn, lockNotePo } from './billGoodsReceivedLink';
import { asBillSupplierDeleted, BillSupplierDeletedError } from './billSupplierLive';
import { lockSupplierIfLive } from '../core/supplierLiveLock';
import { recordBillLinks } from './billPurchaseOrderLinks';
import type {
  SupplierInvoice,
  SupplierInvoiceItem,
  SupplierInvoiceCreateInput,
  SupplierInvoiceImportInput,
} from '../../types/ap.types';
import type { VatType } from '../../types/gl.types';
import { computeFingerprint } from '../capture/captureDeduplicationService';
import { resolvePendingAlertForInvoice } from '../capture/alertResolutionService';
import { mapInvoiceRow } from './supplierInvoiceQueryService';
import type { PostingActorOpts } from '../gl/journalEntryMeta';
import { DEFAULT_SUPPLIER_TAX_RATE } from '../../constants/supplierInvoiceDefaults';
import { assertSupplierInCompany } from '../core/contactDirectoryService';
import { assertBillLineAccounts } from './billLineAccountGuard';
import { applyItemLineDefaults } from '../items/itemLineDefaults';
import { COMPANY_DEFAULT_TERMS_KEY, companyTermsFromSetting, dueDateWithDefault, ownTermsDueDate } from '../shared/paymentTerms';
import { dueDateSourceOf } from '../shared/dueDateSource';
import { resolveDocumentCurrency } from '../shared/documentCurrency';
import { resolveBillLineDimensions } from '../gl/dimensions/supplierDimensionDefaults';
import { SUPPLIER_INVOICE_LINE_ORDER_BY } from './supplierInvoiceLineOrder';
import { lineDimensionSql, mapLineDimensions } from '../shared/documentLineDimensions';
import {
  assertSupplierInvoiceLines,
  computeSupplierInvoiceTotals,
  defaultVatClassification,
} from './supplierInvoiceTotals';

type Row = DbRow;

export {
  getSupplierInvoices,
  getSupplierInvoiceStatusCounts,
  getSupplierInvoicesForExport,
  SUPPLIER_INVOICE_SORT_KEYS,
  SUPPLIER_INVOICE_EXPORT_CAP,
} from './supplierInvoiceQueryService';
export type { SupplierInvoiceSort } from './supplierInvoiceQueryService';

export async function getSupplierInvoiceById(
  companyId: string,
  id: string,
): Promise<(SupplierInvoice & { items: SupplierInvoiceItem[] }) | null> {
  try {
    const rows = (await sql`
      SELECT si.*, COALESCE(s.name, ${UNKNOWN_SUPPLIER}) AS supplier_name, po.po_number,
             ${sql.unsafe(hasEntityDocumentSql('supplier_invoice', 'si'))} AS has_document
      FROM supplier_invoices si
      LEFT JOIN suppliers s ON s.id = si.supplier_id AND s.company_id = si.company_id
      LEFT JOIN purchase_orders po ON po.id = si.purchase_order_id AND po.company_id = si.company_id
      WHERE si.id = ${id} AND si.company_id = ${companyId}::UUID
    `) as Row[];
    if (rows.length === 0) return null;

    const dims = lineDimensionSql('sii', 'si');
    const itemRows = (await sql`
      SELECT sii.*, a.account_code, a.account_name, ${sql.unsafe(dims.columns)}
      FROM supplier_invoice_items sii
      JOIN supplier_invoices si ON si.id = sii.supplier_invoice_id AND si.company_id = ${companyId}::UUID
      LEFT JOIN gl_accounts a ON a.id = sii.gl_account_id
      ${sql.unsafe(dims.joins)}
      WHERE sii.supplier_invoice_id = ${id}
      ${sql.unsafe(SUPPLIER_INVOICE_LINE_ORDER_BY)}
    `) as Row[];

    return { ...mapInvoiceRow(rows[0]!), items: itemRows.map(mapItemRow) };
  } catch (err) {
    log.error('Failed to get supplier invoice', { id, error: err }, 'accounting');
    throw err;
  }
}

export async function createSupplierInvoice(
  companyId: string,
  input: SupplierInvoiceCreateInput | SupplierInvoiceImportInput,
  userId: string,
  /** Migration 530 actor. Omitted by the REST route; the MCP tool supplies it. */
  actor?: PostingActorOpts,
): Promise<SupplierInvoice> {
  try {
    // Only an importer's own input object can turn this on; every REST route
    // builds its input field by field and never copies it from a body.
    const trustSourceTax = 'trustSourceTax' in input && input.trustSourceTax === true;
    // R-068: supplier_invoices.supplier_id's FK is tenant-agnostic and the one
    // supplier read below (the VAT number) yields NULL on a miss. Before any write.
    await assertSupplierInCompany(companyId, input.supplierId);
    // Migration 1005: a line naming a catalogue item (this company's, active) and no account takes the item's purchases account.
    const lineInputs = await applyItemLineDefaults(companyId, input.items || [], 'purchase', (i) => `items[${i}]`, { deriveTax: input.taxRate === undefined });
    // P5-3 security review: a line's po_item_id must be this company's PO line (of the bill's PO when named).
    await assertBillPoLinks(companyId, input.purchaseOrderId, input.supplierId, lineInputs);

    assertSupplierInvoiceLines(lineInputs, trustSourceTax);
    await assertBillLineAccounts(companyId, lineInputs.map((i) => i.glAccountId));
    const invoiceTaxRate = input.taxRate ?? DEFAULT_SUPPLIER_TAX_RATE;
    const { items: totalledItems, subtotal, totalTax, totalAmount } =
      computeSupplierInvoiceTotals(lineInputs, invoiceTaxRate, trustSourceTax);
    // The supplier's default CC1/CC2/BU (migration 890) fill what a line leaves open (the line's own win); CC1 is
    // derived from each CC2, a conflicting CC1 refused — before any write (no dimension query when none is named).
    const computedItems = await resolveBillLineDimensions(companyId, input.supplierId, totalledItems, input.costCenterId);

    // The company's own currency at exactly 1 (R-035), a foreign one only once enabled (FX PR0).
    const { currencyCode, exchangeRate } = await resolveDocumentCurrency(companyId, input.currencyCode, input.exchangeRate, 'bill');

    // The supplier's VAT number (duplicate fingerprint), payment terms and the company default (due date): one company-scoped read.
    const [supplierRow] = (await sql`
      SELECT s.vat_number, s.payment_terms, s.payment_terms_type, d.value AS company_default_terms
      FROM suppliers s
      LEFT JOIN accounting_settings d ON d.company_id = s.company_id AND d.key = ${COMPANY_DEFAULT_TERMS_KEY}
      WHERE s.id = ${input.supplierId}::UUID AND s.company_id = ${companyId}::UUID
    `) as Row[];
    const supplierVatNumber: string | null = supplierRow?.vat_number ?? null;
    // Precedence: a due date the caller gave; the bill's own terms when the user or API caller chose them ("net30",
    // "immediate"; never a silent default); the supplier's terms; the company default (migration 960).
    const termsDate = dueDateWithDefault(
      input.invoiceDate, supplierRow?.payment_terms == null ? null : Number(supplierRow.payment_terms),
      supplierRow?.payment_terms_type, companyTermsFromSetting(supplierRow?.company_default_terms, companyId),
    );
    const ownDate = ownTermsDueDate(input.invoiceDate, input.paymentTerms);
    const dueDate = input.dueDate || ownDate || termsDate;
    // Where it came from (migration 962). A bill's own chosen terms are a choice, so a date they give is manual; a
    // document's date stays `document` even where the terms agree (it is what the document says).
    const givenAs = input.dueDateGivenAs ?? 'manual';
    const dueDateSource = input.dueDate && input.dueDate !== ownDate
      ? dueDateSourceOf(input.dueDate, givenAs === 'document' ? null : termsDate, givenAs)
      : ownDate ? 'manual' : 'terms';
    const fingerprint = computeFingerprint(supplierVatNumber, input.invoiceNumber, totalAmount);

    const invoiceRow = await withTransaction(async (tx) => {
      // The supplier row FIRST, FOR KEY SHARE and live (supplierLiveLock): a merge takes it FOR UPDATE and then the source's POs, so
      // taking the POs below first and the supplier only at the INSERT's FK was a 40P01 cycle (breaker of aad49a02, M1). A supplier
      // merged away meanwhile is the typed refusal, as the supplier-live trigger would answer at the INSERT.
      if (!(await lockSupplierIfLive(companyId, input.supplierId))) throw new BillSupplierDeletedError();
      // The named PO lines again, UNDER a KEY SHARE lock on their POs, before the bill or any line is written: a PO edit that
      // replaces the lines cannot slip in between the check above and the insert (design mcp-po-maintenance.md, review M1).
      await assertBillPoLinks(companyId, input.purchaseOrderId, input.supplierId, lineInputs, { db: tx, lock: true });
      // The bill's goods received note: this company's, live, on a PO of this supplier the bill names (no lock yet: the INSERT's
      // grn-live trigger takes it, after every PO lock this create takes, the note's own PO included).
      const grnBill = { supplierId: input.supplierId, purchaseOrderId: input.purchaseOrderId, items: lineInputs };
      const grnId = await assertBillGrn(companyId, input.grnId, grnBill, { db: tx });
      // Its PO before the INSERT, whose grn-live trigger (1021) takes the note: PO -> bill -> note (lockNotePo).
      if (grnId) await lockNotePo(companyId, grnId, tx);
      const rows = (await tx`
        INSERT INTO supplier_invoices (
          company_id, invoice_number, supplier_id, purchase_order_id, grn_id,
          invoice_date, due_date, due_date_source, subtotal, tax_rate, tax_amount,
          total_amount, payment_terms, reference, project_id,
          cost_center_id, notes, created_by,
          currency_code, exchange_rate, functional_total,
          duplicate_fingerprint, actor_type, actor_token_jti,
          external_system, external_ref, external_document_number
        ) VALUES (
          ${companyId}::UUID, ${input.invoiceNumber}, ${input.supplierId},
          ${input.purchaseOrderId || null}, ${grnId},
          ${input.invoiceDate}, ${dueDate || null}, ${dueDateSource},
          ${subtotal}, ${invoiceTaxRate}, ${totalTax}, ${totalAmount},
          ${input.paymentTerms || null}, ${input.reference || null},
          ${input.projectId || null}, ${input.costCenterId || null},
          ${input.notes || null}, ${userId},
          ${currencyCode}, ${exchangeRate}, public.fx_functional(${totalAmount}::NUMERIC(15,2), ${exchangeRate}::NUMERIC(18,6)),
          ${fingerprint},
          ${actor?.actorType ?? null}, ${actor?.actorTokenJti ?? null},
          ${input.externalRef?.system ?? null}, ${input.externalRef?.ref ?? null}, ${input.externalRef?.documentNumber ?? null}
        ) RETURNING *
      `) as Row[];

      const invoiceId = String(rows[0]!.id);

      for (const item of computedItems) {
        await tx`
          INSERT INTO supplier_invoice_items (
            supplier_invoice_id, po_item_id, description, quantity,
            unit_price, tax_rate, tax_amount, line_total,
            gl_account_id, project_id, cost_center_id, vat_classification,
            cc1_id, cc2_id, bu_id, item_id
          ) VALUES (
            ${invoiceId}::UUID, ${item.poItemId || null}, ${item.description},
            ${item.quantity}, ${item.unitPrice}, ${item.taxRate},
            ${item.taxAmount}, ${item.lineTotal},
            ${item.glAccountId || null}, ${item.projectId || null},
            ${item.costCenterId || null},
            ${item.vatClassification || defaultVatClassification(item.taxRate)},
            ${item.cc1Id || null}::UUID, ${item.cc2Id || null}::UUID, ${item.buId || null}::UUID,
            ${item.itemId || null}::UUID
          )
        `;
      }

      // Migration 1006: the table is the one list of bill <-> PO links. The header PO and every PO the lines name (of this
      // supplier, in a linkable status) get an `app` link, in the bill's own transaction.
      await recordBillLinks(companyId, invoiceId, userId, tx);
      // The note, judged under its FOR SHARE (taken by the trigger already; held until this commits; PO rows -> note, as the cancel's
      // PO -> note): a cancel of it waits for this bill and then refuses it as on a bill, or this waits for the cancel and refuses it.
      await assertBillGrn(companyId, grnId, grnBill, { db: tx, lock: true });

      return rows[0] as Row;
    });

    log.info('Created supplier invoice', { invoiceId: String(invoiceRow.id), invoiceNumber: input.invoiceNumber }, 'accounting');

    // Best-effort alert resolution — non-blocking
    resolvePendingAlertForInvoice(
      companyId,
      input.supplierId,
      String(invoiceRow.id),
      input.invoiceDate,
    ).catch((err: unknown) => {
      log.warn('resolvePendingAlertForInvoice failed (non-blocking)', { error: err }, 'accounting');
    });

    return mapInvoiceRow(invoiceRow);
  } catch (err) {
    // A soft-deleted supplier (merged into another, or deleted; e.g. by a merge this create waited on): 1021's supplier-live trigger
    // refused the INSERT; or a note cancelled meanwhile (the grn-live trigger, which waited on the cancel): typed refusals, nothing written.
    const gone = err instanceof BillSupplierDeletedError ? err : asBillSupplierDeleted(err) ?? asBillGrnRefused(err);
    if (gone) throw gone;
    log.error('Failed to create supplier invoice', { error: err }, 'accounting');
    throw err;
  }
}

// ── Workflow functions (re-exported from supplierInvoiceWorkflowService) ──────

export {
  approveSupplierInvoice,
  cancelSupplierInvoice,
  performThreeWayMatch,
} from './supplierInvoiceWorkflowService';

function mapItemRow(row: Row): SupplierInvoiceItem {
  return {
    id: String(row.id),
    supplierInvoiceId: String(row.supplier_invoice_id),
    poItemId: row.po_item_id ? String(row.po_item_id) : undefined,
    description: String(row.description),
    quantity: Number(row.quantity),
    unitPrice: Number(row.unit_price),
    taxRate: Number(row.tax_rate),
    taxAmount: Number(row.tax_amount),
    lineTotal: Number(row.line_total),
    glAccountId: row.gl_account_id ? String(row.gl_account_id) : undefined,
    itemId: row.item_id ? String(row.item_id) : undefined,
    projectId: row.project_id ? String(row.project_id) : undefined,
    costCenterId: row.cost_center_id ? String(row.cost_center_id) : undefined,
    cc1Id: row.cc1_id ? String(row.cc1_id) : undefined,
    cc2Id: row.cc2_id ? String(row.cc2_id) : undefined,
    buId: row.bu_id ? String(row.bu_id) : undefined,
    vatClassification: row.vat_classification ? String(row.vat_classification) as VatType : undefined,
    dimensions: mapLineDimensions(row),
    createdAt: String(row.created_at),
  };
}

