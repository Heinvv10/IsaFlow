/**
 * AI Invoice Pipeline Service
 * Capture → Invoice → GL auto-pipeline.
 * Pure business logic — no database dependencies.
 */

import type { ExtractedDocument } from '@/modules/accounting/types/documentCapture.types';
import { CHECK_LINE_VAT_NOTE, VAT_PER_LINE_UNREAD_NOTE, readNote, scannedBillLines, type ScannedClass } from './scannedBillLines';
import { formatMoney } from '@/lib/money/formatMoney';
import { headerMiss } from '../ap/billHeaderAdds';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PipelineThresholds {
  autoApproveConfidence: number;
  routeApprovalConfidence: number;
  highValueAmount: number;
  lowValueAutoApproveAmount: number;
}

export interface PipelineSupplierMatch {
  supplierId: string;
  supplierName: string;
  confidence: number;
}

export interface PipelineInvoiceInput {
  supplierId: string;
  invoiceNumber: string;
  invoiceDate: string;
  dueDate?: string;
  paymentTerms?: string;
  reference?: string;
  totalAmount: number;
  taxAmount: number;
  taxRate: number;
  items: Array<{
    description: string; quantity: number; unitPrice: number; taxRate: number;
    /** Set where the scan's lines were made to add up to the header (scannedBillLines): stored as they are. */
    taxAmount?: number; lineTotal?: number; vatClassification?: ScannedClass | null;
  }>;
  /** What the person approving the draft is told: no VAT read, or lines or amounts to check. */
  notes?: string;
  /** The lines or the amounts read cannot be relied on: no route may approve this bill by itself. */
  needsVatReview?: boolean;
  /** The header's net and VAT do not make its total: the draft is created with no line, for a person to enter. */
  withoutLines?: boolean;
  /** The net read from the document, kept on such a draft so that it cannot be approved. Else the net is total less VAT. */
  subtotal?: number;
}

/** Why a header's own figures cannot be used: net and VAT, both read, that do not make the total. Else null. */
function headerDoesNotAdd(subtotal: number | null | undefined, vat: number | null | undefined, total: number | null | undefined): string | null {
  if (subtotal == null || vat == null || total == null) return null;
  if (headerMiss(subtotal, vat, total) === null) return null;
  return `The net and VAT read from the scan do not add up to the total (net ${formatMoney(subtotal)}, VAT ${formatMoney(vat)}, `
    + `total ${formatMoney(total)}). Enter the bill's lines.`;
}

/**
 * What a draft carries when the extraction read NO VAT (K-072 r30). The builder
 * used to invent 15/115 of the total as the invoice's tax, and the draft showed
 * that figure as if the document printed it — and an agent could approve it,
 * booking input VAT a non-VAT vendor never charged. Now the draft carries no
 * VAT at all and says why; the MCP approve tools refuse any VAT the captured
 * document does not show (`capturedVatEvidence`, r32), so an agent can approve
 * this draft only as it stands — claiming none.
 */
export const VAT_UNREAD_NOTE = 'VAT was not read from the captured document, so this draft carries NO VAT. '
  + 'If the document shows VAT, do not approve it as is: cancel it and enter the bill with its VAT.';

export interface PipelineValidation {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export type ApprovalRoute = 'auto_approve' | 'route_approval' | 'manual_review';

// ---------------------------------------------------------------------------
// Supplier suffix stripping (SA business names)
// ---------------------------------------------------------------------------

const STRIP_SUFFIXES = /\s*\(?(pty|ltd|limited|inc|cc|soc|npc|holdings|group|proprietary)\)?\s*/gi;

function normalize(name: string): string {
  return name.toLowerCase().replace(STRIP_SUFFIXES, '').replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
}

function diceCoefficient(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const bigA = new Set<string>();
  const bigB = new Set<string>();
  for (let i = 0; i < a.length - 1; i++) bigA.add(a.substring(i, i + 2));
  for (let i = 0; i < b.length - 1; i++) bigB.add(b.substring(i, i + 2));
  let inter = 0;
  for (const bg of bigA) if (bigB.has(bg)) inter++;
  return (2 * inter) / (bigA.size + bigB.size);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function validatePipelineInput(extracted: ExtractedDocument): PipelineValidation {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (extracted.totalAmount === null || extracted.totalAmount === undefined) errors.push('totalAmount is required');
  // R-119: the extractor reads whatever the document says, and a credit note
  // fed through this pipeline reads as a negative total. It is not a bill.
  else if (!Number.isFinite(extracted.totalAmount as number)) {
    errors.push('totalAmount is not a number — check the extracted figure');
  } else if ((extracted.totalAmount as number) < 0) {
    errors.push('totalAmount is negative — a credit is a credit note, not a supplier invoice');
  }

  // The VAT LEG, separately: `buildInvoiceFromExtraction` writes
  // `subtotal = totalAmount - vatAmount` and `tax_amount = vatAmount`, so a
  // VAT figure above the total makes the subtotal negative and a negative one
  // makes the tax leg negative — while the TOTAL stays clean, which is
  // exactly the shape migration 692's leg arms refuse. Caught here, the
  // operator gets a 400 naming the figure; uncaught, a bad scan is a 500 and
  // a paged engineer, on the highest-volume automated path in this module.
  const vat = extracted.vatAmount;
  if (vat !== null && vat !== undefined) {
    if (!Number.isFinite(vat)) {
      errors.push('vatAmount is not a number — check the extracted figure');
    } else if (vat < 0) {
      errors.push('vatAmount is negative — a credit is a credit note, not a supplier invoice');
    } else if (Number.isFinite(extracted.totalAmount as number) && vat > (extracted.totalAmount as number)) {
      errors.push(
        `vatAmount (${vat}) is greater than totalAmount (${extracted.totalAmount}) — `
        + 'the VAT-inclusive and exclusive figures look swapped',
      );
    }
  }
  if (!extracted.vendorName) errors.push('vendorName is required');
  if (!extracted.date) errors.push('date is required');
  if (!extracted.referenceNumber) warnings.push('No reference/invoice number extracted');
  if (!extracted.lineItems || extracted.lineItems.length === 0) warnings.push('No line items extracted');

  return { valid: errors.length === 0, errors, warnings };
}

export function matchSupplierFromExtraction(
  extracted: ExtractedDocument,
  suppliers: Array<{ id: string; name: string }>,
): PipelineSupplierMatch | null {
  if (!extracted.vendorName) return null;
  if (suppliers.length === 0) return null;

  const normExtracted = normalize(extracted.vendorName);
  if (!normExtracted) return null;

  let best: PipelineSupplierMatch | null = null;

  for (const sup of suppliers) {
    const normSup = normalize(sup.name);
    if (!normSup) continue;

    // Exact match
    if (normExtracted === normSup) {
      return { supplierId: sup.id, supplierName: sup.name, confidence: 1.0 };
    }

    // Containment
    if (normExtracted.includes(normSup) || normSup.includes(normExtracted)) {
      const score = 0.7 + (Math.min(normExtracted.length, normSup.length) / Math.max(normExtracted.length, normSup.length)) * 0.3;
      if (!best || score > best.confidence) {
        best = { supplierId: sup.id, supplierName: sup.name, confidence: Math.round(score * 100) / 100 };
      }
      continue;
    }

    // Dice coefficient
    const score = diceCoefficient(normExtracted, normSup);
    if (score >= 0.6 && (!best || score > best.confidence)) {
      best = { supplierId: sup.id, supplierName: sup.name, confidence: Math.round(score * 100) / 100 };
    }
  }

  return best;
}

export function buildInvoiceFromExtraction(
  extracted: ExtractedDocument,
  supplierId: string,
): PipelineInvoiceInput {
  // A VAT the document never showed is never invented (K-072 r30): no VAT read
  // is no VAT on the draft, at a 0% rate, flagged for the person approving it.
  const vatRead = extracted.vatAmount !== null && extracted.vatAmount !== undefined;
  const taxRate = vatRead ? (extracted.vatRate ?? 15) : 0;
  const header = headerDoesNotAdd(extracted.subtotal, extracted.vatAmount, extracted.totalAmount);
  const scanned = header === null && extracted.lineItems.length > 0
    ? scannedBillLines(extracted.lineItems, { total: extracted.totalAmount ?? 0, vat: vatRead ? extracted.vatAmount! : 0, rate: taxRate })
    : null;
  // Lines that were read and could not be reconciled at all are checked too, not only those replaced by one line.
  const checkLines = header === null && extracted.lineItems.length > 0 && (scanned === null || scanned.checkVat);
  const needsVatReview = header !== null || checkLines;
  const vatUnread = scanned?.vatUnread === true;
  const perLine = vatUnread ? VAT_PER_LINE_UNREAD_NOTE : CHECK_LINE_VAT_NOTE;
  const said = [vatRead ? null : VAT_UNREAD_NOTE, header, checkLines ? perLine : null].filter(Boolean).join(' ');
  const notes = [said, needsVatReview && extracted.lineItems.length > 0 ? readNote(extracted.lineItems, vatUnread) : ''].filter(Boolean).join('\n');

  return {
    supplierId,
    invoiceNumber: extracted.referenceNumber || `VLM-${Date.now()}`,
    invoiceDate: extracted.date || new Date().toISOString().split('T')[0]!,
    dueDate: extracted.dueDate || undefined,
    paymentTerms: extracted.paymentTerms || undefined,
    reference: extracted.purchaseOrderRef || undefined,
    totalAmount: extracted.totalAmount ?? 0,
    taxAmount: vatRead ? extracted.vatAmount! : 0,
    taxRate,
    notes: notes || undefined,
    needsVatReview,
    withoutLines: header !== null,
    ...(header !== null ? { subtotal: extracted.subtotal! } : {}),
    items: header !== null ? [] : scanned?.lines ?? (extracted.lineItems.length > 0
      ? extracted.lineItems.map(li => ({
          description: li.description,
          quantity: li.quantity ?? 1,
          unitPrice: li.unitPrice ?? li.total ?? 0,
          taxRate,
        }))
      : [{ description: 'As per invoice', quantity: 1, unitPrice: (vatRead ? extracted.subtotal : null) ?? extracted.totalAmount ?? 0, taxRate }]),
  };
}

export function determineApprovalRoute(
  confidence: number,
  totalAmount: number,
  thresholds: PipelineThresholds,
): ApprovalRoute {
  // High-value items always need manual review
  if (totalAmount > thresholds.highValueAmount) return 'manual_review';

  // Low-value items can be auto-approved with lower confidence
  if (totalAmount <= thresholds.lowValueAutoApproveAmount && confidence >= thresholds.routeApprovalConfidence) {
    return 'auto_approve';
  }

  if (confidence >= thresholds.autoApproveConfidence) return 'auto_approve';
  if (confidence >= thresholds.routeApprovalConfidence) return 'route_approval';
  return 'manual_review';
}

export function computePipelineConfidence(
  extracted: ExtractedDocument,
  supplierMatch: PipelineSupplierMatch | null,
): number {
  if (!supplierMatch) return 0;

  const extractionConfidence = extracted.confidence;
  const matchConfidence = supplierMatch.confidence;
  const warningPenalty = extracted.warnings.length * 0.02;

  const combined = (extractionConfidence * 0.6 + matchConfidence * 0.4) - warningPenalty;
  return Math.max(0, Math.min(1, Math.round(combined * 100) / 100));
}
