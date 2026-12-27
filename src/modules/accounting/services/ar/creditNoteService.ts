/**
 * PRD-060: FibreFlow Accounting Module — Phase 3
 * Credit Note Service (Customer & Supplier) — reads and draft creation.
 *
 * The write paths (approve / cancel / apply) live in creditNoteWriteService.ts
 * and are re-exported here, so `@/modules/accounting/services/ar/creditNoteService`
 * remains the single import surface every caller and test mock already uses.
 */

import { NEEDS_BILL_OR_ACCOUNT, assertBillCanBeCredited, assertWithinBill, holdSupplierBill } from '../ap/supplierCreditNoteRules';
import { sql } from '@/lib/neon';
import { log } from '@/lib/logger';
import type { CreditNote, CreditNoteCreateInput, CreditNoteStatus } from '../../types/ar.types';
import { validateCreditNoteLinks } from './creditNoteLinkService';
import { mapRow } from './creditNoteMapper';
import { creditNoteListWhere } from './creditNoteListQuery';
import type { PostingActorOpts } from '../gl/journalEntryMeta';
import { deriveLineDimensions } from '../gl/dimensions/dimensionDerivation';
import { assertDocumentDimensions } from '../gl/dimensions/dimensionPolicy';
import { CreditNoteDimensionRefusal, creditNoteHeaderTags } from './creditNoteHeaderTags';
import { readCodingId } from './invoiceLineCoding';
import { assertBillLineAccounts } from '../ap/billLineAccountGuard';
import { assertSupplierNoteHeaderTags } from '../ap/supplierCreditNoteExpenseLines';
import { creditNoteVatAndTotal, storedCreditNoteRate, typedCreditNoteVat } from './creditNoteTypedVat';
import { creditNoteTotalProblem } from './creditNoteRequestMoney';

export { approveCreditNote } from './creditNoteApproveService';
export { cancelCreditNote, applyCreditNoteToInvoice } from './creditNoteCancelService';

interface CreditNoteFilters {
  type?: 'customer' | 'supplier';
  status?: CreditNoteStatus;
  limit?: number;
  offset?: number;
}

export async function getCreditNotes(companyId: string, filters?: CreditNoteFilters): Promise<{
  creditNotes: CreditNote[];
  total: number;
}> {
  try {
    const limit = Math.min(filters?.limit || 50, 200);
    const offset = filters?.offset || 0;
    const where = creditNoteListWhere(companyId, { type: filters?.type, status: filters?.status });
    const rows = (await sql`
      SELECT cn.*, c.name AS client_name, COALESCE(s.company_name, s.name) AS supplier_name,
        COALESCE(ci.invoice_number, si.invoice_number) AS invoice_number
      FROM credit_notes cn
      LEFT JOIN customers c ON c.id = cn.client_id AND c.company_id = cn.company_id
      LEFT JOIN suppliers s ON s.id = cn.supplier_id AND s.company_id = cn.company_id
      LEFT JOIN customer_invoices ci ON ci.id = cn.customer_invoice_id AND ci.company_id = cn.company_id
      LEFT JOIN supplier_invoices si ON si.id = cn.supplier_invoice_id AND si.company_id = cn.company_id
      WHERE ${where}
      ORDER BY cn.credit_date DESC, cn.created_at DESC, cn.id LIMIT ${limit} OFFSET ${offset}
    `) as Record<string, unknown>[];
    const countRows = (await sql`SELECT COUNT(*) AS cnt FROM credit_notes cn WHERE ${where}`) as Record<string, unknown>[];

    return { creditNotes: rows.map(mapRow), total: Number(countRows[0]!.cnt) };
  } catch (err) {
    log.error('Failed to get credit notes', { error: err }, 'accounting');
    throw err;
  }
}

export async function getCreditNoteById(companyId: string, id: string): Promise<CreditNote | null> {
  const rows = (await sql`
    SELECT cn.*, c.name AS client_name, COALESCE(s.company_name, s.name) AS supplier_name,
      COALESCE(ci.invoice_number, si.invoice_number) AS invoice_number
    FROM credit_notes cn
    LEFT JOIN customers c ON c.id = cn.client_id AND c.company_id = cn.company_id
    LEFT JOIN suppliers s ON s.id = cn.supplier_id AND s.company_id = cn.company_id
    LEFT JOIN customer_invoices ci ON ci.id = cn.customer_invoice_id AND ci.company_id = cn.company_id
    LEFT JOIN supplier_invoices si ON si.id = cn.supplier_invoice_id AND si.company_id = cn.company_id
    WHERE cn.id = ${id}::UUID AND cn.company_id = ${companyId}
  `) as Record<string, unknown>[];
  return rows.length > 0 ? mapRow(rows[0]!) : null;
}

/** A link the note may not carry, raised before any write; the REST route answers it 400. */
export class CreditNoteLinkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CreditNoteLinkError';
  }
}

/**
 * @param actor Who raised it (migration 531). Omitted by the REST route, which
 *   leaves both columns NULL — resolved from the approval journal's
 *   posting_agent at read time and reported as DERIVED, never as recorded.
 *   The MCP tool passes an actor, so an agent-raised note is provable for the
 *   whole draft period, before any journal exists to carry the stamp.
 */
export async function createCreditNote(companyId: string, 
  input: CreditNoteCreateInput,
  userId: string,
  actor?: PostingActorOpts,
  /** How many rounded lines the VAT is made of, counted by the caller that priced them; never from a request body. */
  vatLines = 1,
): Promise<CreditNote> {
  try {
    // The tenant + counterparty fence lives HERE, not in a caller. None of
    // client_id / supplier_id / customer_invoice_id / supplier_invoice_id
    // carries an (id, company_id) constraint and nothing below re-reads them,
    // so a caller-supplied UUID from another company would otherwise become a
    // cross-tenant document — and approve auto-applies a linked note, paying
    // down the wrong counterparty's invoice. The REST route passes its request
    // body straight through, so a check in the MCP tool alone left that route
    // open. (The tool still pre-checks, to answer with a specific message
    // before any write rather than a generic failure.)
    const linkError = await validateCreditNoteLinks(companyId, input);
    if (linkError) throw new CreditNoteLinkError(linkError);
    // CC1 from CC2 (conflict refused), then tenant/slot/active — no query when none is named.
    const [dims] = await deriveLineDimensions(companyId, [{ cc1Id: input.cc1Id, cc2Id: input.cc2Id, buId: input.buId }]);
    await assertDocumentDimensions(companyId, [dims!]);
    // A customer note's header job / CC1 / CC2 / BU: refused on a linked note, a job checked on an unlinked one.
    const projectId = readCodingId(input.projectId);
    if (projectId === undefined) throw new CreditNoteDimensionRefusal('projectId must be a UUID');
    const glAccountId = readCodingId(input.glAccountId);
    if (glAccountId === undefined) throw new CreditNoteLinkError('glAccountId must be a UUID');
    if (glAccountId && input.type !== 'supplier') {
      throw new CreditNoteLinkError('glAccountId can only be set on a supplier credit note');
    }
    const vatBasis = input.vatBasis ?? 'rate';
    if (vatBasis !== 'rate' && ((vatBasis !== 'mirror_bill' && vatBasis !== 'mirror_bill_ack')
      || input.type !== 'supplier' || !input.supplierInvoiceId)) {
      throw new CreditNoteLinkError('vatBasis mirror_bill needs a supplier credit note linked to a bill');
    }
    if (input.vatAckMatches && vatBasis !== 'mirror_bill_ack') {
      throw new CreditNoteLinkError('vatAckMatches only goes with vatBasis mirror_bill_ack');
    }
    const ackMatches = vatBasis === 'mirror_bill_ack' ? JSON.stringify(input.vatAckMatches ?? []) : null;
    if (input.type === 'supplier') {
      if (!input.supplierInvoiceId && !glAccountId) throw new CreditNoteLinkError(NEEDS_BILL_OR_ACCOUNT);
      if (input.supplierInvoiceId) {
        await assertBillCanBeCredited(companyId, input.supplierInvoiceId, { glAccountId,
          vatGiven: input.taxRate !== undefined || input.taxAmount !== undefined, mirror: vatBasis !== 'rate' });
      }
      // 892: the note's own account follows the bill-line rule; header tags are refused on a linked note.
      if (glAccountId) await assertBillLineAccounts(companyId, [glAccountId]);
      assertSupplierNoteHeaderTags({ supplierInvoiceId: input.supplierInvoiceId || null,
        cc1Id: dims?.cc1Id || null, cc2Id: dims?.cc2Id || null, buId: dims?.buId || null });
    }
    if (input.type === 'customer') {
      await creditNoteHeaderTags(companyId, {
        customerInvoiceId: input.customerInvoiceId || null, projectId,
        cc1Id: dims?.cc1Id || null, cc2Id: dims?.cc2Id || null, buId: dims?.buId || null,
      });
    }

    // A customer note LINKED to a TYPED invoice and given no VAT figure: the invoice's remaining VAT in proportion, the
    // only figure approve accepts (creditNoteTypedVat; a taxRate missing it is refused here). Otherwise as before.
    const typed = await typedCreditNoteVat(companyId, input);
    // No rate named: one rule (storedCreditNoteRate), so the stored rate never contradicts the stored VAT.
    const taxRate = typed?.taxRate ?? await storedCreditNoteRate(companyId, input, input.taxAmount ?? null);
    // Exact cents (creditNoteVatAndTotal): the float product stored 4.99 on 33.30 at 15% (#1701 round 3).
    let { taxAmount, totalAmount } = creditNoteVatAndTotal(input.subtotal, taxRate, typed ? typed.taxAmount : input.taxAmount);
    const totalProblem = creditNoteTotalProblem(totalAmount);
    if (totalProblem) throw new CreditNoteLinkError(totalProblem);
    if (input.type === 'supplier' && input.supplierInvoiceId) {
      await holdSupplierBill(companyId, input.supplierInvoiceId);
      // A cent of rounding on the lines' VAT: the note takes exactly what the bill has left (a mirrored VAT stays as it is).
      taxAmount = await assertWithinBill(companyId, input.supplierInvoiceId,
        { net: input.subtotal, vat: taxAmount, creditDate: input.creditDate }, null, vatBasis === 'rate' ? vatLines : 0);
      totalAmount = Math.round((input.subtotal + taxAmount) * 100) / 100;
    }

    // supplier_id is a UUID column (migration 202) referencing suppliers(id),
    // NOT an integer. The previous `Number(input.supplierId)` turned every real
    // supplier UUID into NaN, which Postgres rejects with `invalid input syntax
    // for type uuid: "NaN"` — so creating a supplier credit note against an
    // actual supplier threw, and the only supplier notes that ever reached the
    // table were seed rows carrying supplier_id NULL. Pass the UUID through.
    const rows = (await sql`
      INSERT INTO credit_notes (
        company_id,
        type, client_id, customer_invoice_id, supplier_id, supplier_invoice_id,
        credit_date, reason, subtotal, tax_rate, tax_amount, total_amount,
        project_id, created_by, actor_type, actor_token_jti, cc1_id, cc2_id, bu_id, gl_account_id, vat_basis, vat_ack_matches
      ) VALUES (
        ${companyId}::UUID,
        ${input.type}, ${input.clientId || null}, ${input.customerInvoiceId || null},
        ${input.supplierId || null},
        ${input.supplierInvoiceId || null},
        ${input.creditDate}, ${input.reason || null},
        ${input.subtotal}, ${taxRate}, ${taxAmount}, ${totalAmount},
        ${projectId}, ${userId},
        ${actor?.actorType ?? null}, ${actor?.actorTokenJti ?? null},
        ${dims?.cc1Id || null}::UUID, ${dims?.cc2Id || null}::UUID, ${dims?.buId || null}::UUID,
        ${glAccountId}::UUID, ${vatBasis}, ${ackMatches}::JSONB
      ) RETURNING *
    `) as Record<string, unknown>[];

    log.info('Created credit note', { id: String(rows[0]!.id), type: input.type }, 'accounting');
    return mapRow(rows[0]!);
  } catch (err) {
    log.error('Failed to create credit note', { error: err }, 'accounting');
    throw err;
  }
}
