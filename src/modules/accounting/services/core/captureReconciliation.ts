/**
 * May a supplier invoice raised from a captured document be approved with
 * nobody looking, and do the figures read off it settle into one bill (R-092)?
 * Pure — the capture routes' auto-approve and the MCP approve tools
 * (`capturedVatEvidence.invoiceVatRefusals`) both ask `captureApprovalRefusal`.
 */
import type { ExtractedDocument, ExtractedLineItem } from '@/modules/accounting/types/documentCapture.types';
import { printedFigures } from './ocrPrintedFigures';
import { vatExceedsInclusiveTotal } from './ocrPreTaxTotal';
import { isCreditNote, isFallbackExtraction, refusesUnattendedApproval } from './unattendedPostingGate';

const cents = (n: number) => Math.round(n * 100);
const money = (n: number) => n.toFixed(2);

type LineRead = Pick<ExtractedLineItem, 'quantity' | 'unitPrice' | 'total'>;

/**
 * A line as a draft carries it: no quantity read is one, no unit price read is
 * the line's total, and its total is qty x price — except that a unit price
 * printed to the cent carries up to half a cent per unit of rounding, so where
 * the PRINTED line total is that close, the line carries the printed total
 * (`M8 Bolts 1000 0.36 355.00`: 360.00 would exceed the net, and approving it
 * drove the last line negative).
 */
export function draftedLine(li: LineRead): { quantity: number; unitPrice: number; lineTotal: number } {
  const quantity = li.quantity ?? 1;
  const unitPrice = li.unitPrice ?? li.total ?? 0;
  const printedClose = li.total != null && li.unitPrice != null && quantity > 0 && li.total >= 0
    && Math.abs(quantity * li.unitPrice - li.total) <= quantity * 0.005 + 0.005;
  return { quantity, unitPrice, lineTotal: printedClose ? li.total! : quantity * unitPrice };
}

/** The lines a draft can carry: a supplier invoice line is a positive quantity at a price of zero or more. */
export function isDraftableLine(item: { quantity: number; unitPrice: number }): boolean {
  return item.quantity > 0 && item.unitPrice >= 0;
}

/** Does a line read carry an amount the draft cannot (a discount or return, read negative)? */
export function hasUndraftableAmount(lineItems: readonly LineRead[] | null | undefined): boolean {
  return (lineItems ?? []).map(draftedLine).some((l) => !isDraftableLine(l) && cents(l.lineTotal) !== 0);
}

type Reconcilable = Partial<Pick<ExtractedDocument, 'totalAmount' | 'vatAmount' | 'subtotal' | 'lineItems' | 'rawText'>>;

/**
 * Why the figures read off a captured supplier invoice do not settle into one
 * bill, or null — K-072's receipt rule (an unattended post needs an extraction
 * that reconciles end to end) applied to supplier invoices. Refuses when
 *   - the VAT read is more than an inclusive total of the total read can carry
 *     (the total read is pre-tax: `Sub Total 1250 / VAT 187.50` read as 1250);
 *   - the subtotal read and the VAT read do not add up to the total read;
 *   - the lines, signed (a discount read negative counts), add up to neither
 *     the net nor — VAT-inclusive lines — the total. Below the net, a unit
 *     price's rounding (half a cent per unit, on lines with no total printed)
 *     is allowed; ABOVE it, at most a cent and never more than the last line,
 *     which approval reduces by the excess (it must not go negative);
 *   - the page prints the total read plus its VAT: the total read is pre-tax.
 * A consistent misread with no text to re-read (a photo) is not visible here.
 */
export function unreconciledExtraction(extracted: Reconcilable | null | undefined): string | null {
  const total = extracted?.totalAmount ?? 0;
  const vatRead = typeof extracted?.vatAmount === 'number';
  const tax = vatRead ? extracted!.vatAmount! : 0;
  const net = total - tax;
  if (vatRead && vatExceedsInclusiveTotal(tax, total)) {
    return `the VAT read (${money(tax)}) is more than a VAT-inclusive total of ${money(total)} can carry, so the total read is pre-tax`;
  }
  const subtotal = extracted?.subtotal;
  if (typeof subtotal === 'number' && Math.abs(cents(subtotal) - cents(net)) > 1) {
    return vatRead
      ? `the subtotal read (${money(subtotal)}) plus the VAT read (${money(tax)}) is not the total read (${money(total)})`
      : `the subtotal read (${money(subtotal)}) is not the total read (${money(total)}), and no VAT was read to explain it`;
  }
  const read = extracted?.lineItems ?? [];
  if (read.length > 0) {
    const lines = read.map(draftedLine);
    const sum = lines.reduce((s, l) => s + cents(l.lineTotal), 0);
    const slack = read.reduce((s, li, i) => s + (li.total == null ? Math.ceil(Math.abs(lines[i]!.quantity) * 0.5) : 0), 1);
    const draftable = lines.filter(isDraftableLine);
    const last = draftable.length > 0 ? cents(draftable[draftable.length - 1]!.lineTotal) : 0;
    const short = cents(net) - sum;
    const netOk = short <= slack && -short <= Math.min(1, last);
    const grossOk = tax > 0 && Math.abs(sum - cents(total)) <= 1;
    if (!netOk && !grossOk) {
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

export type CaptureApprovalInput = Reconcilable & Partial<Pick<ExtractedDocument,
  'documentType' | 'rawText' | 'warnings' | 'extractionMethod' | 'vendorName' | 'vendorAddress'>>;

/**
 * Why a bill raised from this captured document may not be approved with
 * nobody looking, or null. ONE rule for every unattended approval: the capture
 * routes' auto-approve and both MCP approve tools, which recompute it from the
 * STORED extraction (a draft's own flags are not trusted). It is
 * `refusesUnattendedApproval` — a credit note, a fallback read, no VAT read, a
 * VAT the page does not print or a total cannot carry, a document that does
 * not name itself a purchase, an ambiguous total — plus figures that do not
 * reconcile (`unreconciledExtraction`).
 */
export function captureApprovalRefusal(doc: CaptureApprovalInput | null | undefined): string | null {
  const d = (doc ?? {}) as Parameters<typeof refusesUnattendedApproval>[0];
  if (isCreditNote(d)) return 'the document is a credit note, refund or return';
  if (isFallbackExtraction(d)) return 'its figures were read by the text fallback, which never approves unattended';
  if (d.vatAmount == null) return 'no VAT was read from it';
  const unsettled = unreconciledExtraction(doc);
  if (unsettled) return `its figures do not reconcile: ${unsettled}`;
  return refusesUnattendedApproval(d) ? 'its total or VAT is not one the document states unambiguously' : null;
}
