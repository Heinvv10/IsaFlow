/**
 * AI Invoice Pipeline Service
 * Capture → Invoice → GL auto-pipeline.
 * Pure business logic — no database dependencies.
 */

import type { ExtractedDocument, ExtractedLineItem } from '@/modules/accounting/types/documentCapture.types';
import { printedFigures } from './ocrPrintedFigures';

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
  items: Array<{ description: string; quantity: number; unitPrice: number; taxRate: number }>;
  /** Set when the extraction read no VAT: the draft says so to the person approving it. */
  notes?: string;
  /** Set when the extraction's figures do not reconcile (R-092): the draft goes to a person, never approved unattended. */
  reviewReason?: string;
}

/** What a draft carries when its extraction's figures do not reconcile (R-092); the reason follows it. */
export const UNRECONCILED_NOTE = 'The figures read from the captured document do not reconcile, so this draft needs a person '
  + 'and carries one line at its net instead of the lines read: ';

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

/** A line as a draft carries it: no quantity read is one, no unit price read is the line's total. */
function draftedLine(li: Pick<ExtractedLineItem, 'quantity' | 'unitPrice' | 'total'>): { quantity: number; unitPrice: number } {
  return { quantity: li.quantity ?? 1, unitPrice: li.unitPrice ?? li.total ?? 0 };
}

/** The lines `ai-invoice-pipeline` inserts; it skips any other. */
export function isDraftableLine(item: { quantity: number; unitPrice: number }): boolean {
  return item.quantity > 0 && item.unitPrice >= 0;
}

const cents = (n: number) => Math.round(n * 100);
const money = (n: number) => n.toFixed(2);

type Reconcilable = Partial<Pick<ExtractedDocument, 'totalAmount' | 'vatAmount' | 'subtotal' | 'lineItems' | 'rawText'>>;

/**
 * Why the figures read off a captured supplier invoice do not settle into one
 * bill (R-092), or null. The receipt rule of K-072 applied to supplier
 * invoices: a figure the extraction's own arithmetic contradicts is not one to
 * approve with nobody looking. Measured: a column layout (`Item Qty Excl VAT
 * Incl`) read `Cement 50kg 10 1000.00 150.00 1150.00` as qty 1000 x 150, and
 * the pipeline APPROVED a 2 875 bill carrying 487 500 of lines, which then
 * threw on posting; a page read at its subtotal (2 226.14 of 2 487.00) was
 * approved short by the VAT. Refuses when
 *   - the subtotal read and the VAT read do not add up to the total read;
 *   - the lines as drafted add up to neither the net nor (VAT-inclusive lines)
 *     the total, beyond a unit price's half-cent rounding per unit;
 *   - the page prints the total read plus its VAT: the total read is pre-tax.
 * A consistent misread with no text to re-read (a photo) is not visible here.
 */
export function unreconciledExtraction(extracted: Reconcilable | null | undefined): string | null {
  const total = extracted?.totalAmount ?? 0;
  const vatRead = typeof extracted?.vatAmount === 'number';
  const tax = vatRead ? extracted!.vatAmount! : 0;
  const net = total - tax;
  const subtotal = extracted?.subtotal;
  if (typeof subtotal === 'number' && Math.abs(cents(subtotal) - cents(net)) > 1) {
    return vatRead
      ? `the subtotal read (${money(subtotal)}) plus the VAT read (${money(tax)}) is not the total read (${money(total)})`
      : `the subtotal read (${money(subtotal)}) is not the total read (${money(total)}), and no VAT was read to explain it`;
  }
  const lines = (extracted?.lineItems ?? []).map(draftedLine).filter(isDraftableLine);
  if ((extracted?.lineItems ?? []).length > 0) {
    const sum = lines.reduce((s, l) => s + cents(l.quantity * l.unitPrice), 0);
    const slack = 1 + Math.ceil(lines.reduce((s, l) => s + l.quantity * 0.5, 0));
    const reconciles = Math.abs(sum - cents(net)) <= slack || (tax > 0 && Math.abs(sum - cents(total)) <= slack);
    if (!reconciles) {
      return `the line items read add up to ${money(sum / 100)}, which is neither the net (${money(net)}) nor the total (${money(total)})`;
    }
  }
  if (tax > 0 && typeof extracted?.rawText === 'string') {
    const withVat = cents(total) + cents(tax);
    if (printedFigures(extracted.rawText).some((f) => Math.abs(cents(f.value) - withVat) <= 1)) {
      return `the document prints ${money(withVat / 100)}, the total read plus its VAT, so the total read excludes the VAT`;
    }
  }
  return null;
}

export function buildInvoiceFromExtraction(
  extracted: ExtractedDocument,
  supplierId: string,
): PipelineInvoiceInput {
  // A VAT the document never showed is never invented (K-072 r30): no VAT read
  // is no VAT on the draft, at a 0% rate, flagged for the person approving it.
  const vatRead = extracted.vatAmount !== null && extracted.vatAmount !== undefined;
  const taxRate = vatRead ? (extracted.vatRate ?? 15) : 0;
  // Figures that do not reconcile draft one line at the net, never lines that contradict the bill (R-092).
  const reviewReason = unreconciledExtraction(extracted) ?? undefined;
  const net = (extracted.totalAmount ?? 0) - (vatRead ? extracted.vatAmount! : 0);
  const notes = [vatRead ? null : VAT_UNREAD_NOTE, reviewReason ? `${UNRECONCILED_NOTE}${reviewReason}.` : null]
    .filter((n): n is string => n !== null).join(' ') || undefined;
  const readLines = reviewReason ? [] : extracted.lineItems;
  const fallbackPrice = reviewReason ? Math.round(net * 100) / 100 : (vatRead ? extracted.subtotal : null) ?? extracted.totalAmount ?? 0;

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
    notes,
    reviewReason,
    items: readLines.length > 0
      ? readLines.map(li => ({ description: li.description, ...draftedLine(li), taxRate }))
      : [{ description: 'As per invoice', quantity: 1, unitPrice: fallbackPrice, taxRate }],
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
