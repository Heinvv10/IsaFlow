/**
 * The VAT on a recurring invoice TEMPLATE's lines (per-line VAT programme, migration 1068): written to the QUOTE's
 * contract (quoteLineTax.priceQuoteLines, its refusals worded for a recurring invoice), as a sales order's are, so the
 * invoice each run mints (recurringInvoiceRunVat) carries the template's types, prices and mode.
 *
 *   type     a line `vatType` (standard, zero_rated, exempt); else the LEGACY header `taxRate` (what the old page and API
 *            callers send) read line by line: the standard rate on the template's date -> standard, 0 -> zero_rated,
 *            anything else refused; never both. Else, on an edit, the stored match's type (quoteEditLines: by place and
 *            content; a template line has no id); else the default chain (the customer's zero-rated / exempt default,
 *            standard).
 *   price    invoiceLineVatPricing.priceInvoiceVat in `amountsAre` (exclusive | inclusive; an edit naming none keeps the
 *            stored mode): a typed line stores { vatType, amount = NET, taxAmount, taxRate = its type's rate }; header =
 *            the sum of the lines, tax_rate = the highest line rate.
 *   no VAT   a company not registered for VAT writes UNTYPED lines ({ description, quantity, unitPrice }), rate 0,
 *            amounts_are 'exclusive' (set: that is what tells it from a legacy template, recurringInvoiceRunVat).
 *   date     the template's next run date: the date of the invoice it mints next.
 *   edit     an edit that leaves every line as stored keeps the stored figures, never re-priced (the lines are written in
 *            the order and with the descriptions sent: "as stored" is trimmed and case-blind): a LEGACY
 *            template (amounts_are NULL) by quoteEditLines.legacyLinesUnchanged (it stays legacy, at its own rate), a
 *            TYPED one by salesOrderLineVat.typedLinesUnchanged (so a VAT-rate change does not move a saved template;
 *            the run prices each invoice at its own date). Any other edit prices the whole template (a legacy one is
 *            typed).
 *
 * Every refusal is raised before the first write: InvoiceLineVatRefusal / InvoiceVatNotRegisteredRefusal (a REST 400 with
 * its code), LineValidationError for a line (W1, named by its number), the mode and the total, RecurringInvoiceEditError
 * for a header taxRate that is not a rate.
 */
import { fmtDate } from '@/lib/fmtDate';
import type { DbRow } from '@/lib/neon';
import { assertValidLines, LineValidationError, quoteAmountsAre } from './quoteLineChecks';
import { priceQuoteLines, type QuoteVatLineIn } from './quoteLineTax';
import { legacyLinesUnchanged, matchQuoteLines, type StoredQuote } from './quoteEditLines';
import { typedLinesUnchanged } from './salesOrderLineVat';
import { parseTaxRate } from './recurringInvoiceEdit';
import type { DocumentLineVatType } from './invoiceLineVatTypes';
import type { AmountsAre } from './invoiceLineVatPricing';

/** A template line as recurring_invoices.line_items stores it; the VAT fields are set together or not at all (1068). */
export interface StoredTemplateLine {
  description: string;
  quantity: number;
  unitPrice: number;
  glAccountId?: string;
  vatType?: DocumentLineVatType;
  /** The line's NET. */
  amount?: number;
  taxAmount?: number;
  taxRate?: number;
}

/**
 * What create / the edit write. `kept`: the edit left the lines as stored (quoteEditLines' "identical"), so the stored
 * figures stay put; the lines are still written in the order and with the descriptions sent.
 */
export interface PricedTemplate {
  kept: boolean;
  lineItems: StoredTemplateLine[];
  subtotal: number;
  tax: number;
  total: number;
  taxRate: number;
  /** null only for a legacy template kept as stored. */
  amountsAre: AmountsAre | null;
}

const rec = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null ? v as Record<string, unknown> : {});
const given = (v: unknown): boolean => v !== undefined && v !== null;

/** The stored line_items array (a JSON string or the parsed array); anything else reads as no lines. */
export function storedLineItems(raw: unknown): Record<string, unknown>[] {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch { return []; } // unreadable JSON: no stored line to keep (the run refuses it)
  }
  return Array.isArray(parsed) ? parsed.map(rec) : [];
}

/** The template row as an edit matches against it: a legacy line at the header rate, a typed one at its own. */
function storedTemplateOf(ri: DbRow): StoredQuote {
  const headerRate = Number(ri.tax_rate ?? 0);
  const typed = ri.amounts_are != null;
  return {
    subtotal: Number(ri.subtotal), tax: Number(ri.tax_amount), total: Number(ri.total_amount), taxRate: headerRate,
    lines: storedLineItems(ri.line_items).map((l) => {
      const own = typed && given(l.vatType);
      const quantity = Number(l.quantity);
      const unitPrice = Number(l.unitPrice);
      return {
        id: '', description: typeof l.description === 'string' ? l.description : '', quantity, unitPrice,
        taxRate: own ? Number(l.taxRate) : headerRate,
        amount: own ? Number(l.amount) : Math.round(quantity * unitPrice * 100) / 100,
        taxAmount: own ? Number(l.taxAmount) : null, vatType: own ? String(l.vatType) : null,
      };
    }),
  };
}

const keepAccount = (l: Record<string, unknown>): { glAccountId?: string } =>
  (typeof l.glAccountId === 'string' && l.glAccountId !== '' ? { glAccountId: l.glAccountId } : {});

/**
 * The template's lines and header as stored (see the header). `stored` = the template row on an edit; `date` = its next
 * run date. Throws before any write.
 */
export async function priceRecurringLines(companyId: string, args: {
  clientId: string | null; date: string; lines: unknown; taxRate?: unknown; amountsAre: unknown; stored?: DbRow;
}): Promise<PricedTemplate> {
  if (!Array.isArray(args.lines) || args.lines.length === 0) throw new LineValidationError('Add at least one line item');
  const sent = args.lines.map(rec);
  const headerRate = given(args.taxRate) ? parseTaxRate(args.taxRate) : undefined;
  await assertValidLines(companyId, sent.map((l) => ({
    description: l.description, quantity: Number(l.quantity), unitPrice: Number(l.unitPrice), lineNo: l.lineNo,
  })));
  const amountsAre = quoteAmountsAre(args.amountsAre);
  const lines: QuoteVatLineIn[] = sent.map((l) => ({
    description: String(l.description), quantity: Number(l.quantity), unitPrice: Number(l.unitPrice), vatType: l.vatType, taxRate: headerRate,
  }));
  const stored = args.stored ? storedTemplateOf(args.stored) : undefined;
  if (stored && args.stored) {
    const storedMode: AmountsAre | null = args.stored.amounts_are === 'inclusive' || args.stored.amounts_are === 'exclusive' ? args.stored.amounts_are : null;
    const { matches } = matchQuoteLines(lines, stored.lines, args.date);
    const typedKept = storedMode !== null && typedLinesUnchanged(lines, stored.lines, matches, amountsAre, storedMode);
    if (typedKept || (storedMode === null && legacyLinesUnchanged(lines, stored.lines, matches, args.amountsAre))) {
      // The stored FIGURES are kept, never re-priced; the lines are written as SENT: their order and their descriptions
      // (an "unchanged" line matches by trimmed, case-blind description, so a retyped case or spacing is still an edit).
      const raw = storedLineItems(args.stored.line_items);
      const rawOf = new Map(stored.lines.map((l, j) => [l, raw[j]!]));
      return {
        kept: true,
        lineItems: matches.map((m, i) => ({ ...rawOf.get(m!.stored)!, description: lines[i]!.description }) as unknown as StoredTemplateLine),
        subtotal: stored.subtotal, tax: stored.tax, total: stored.total, taxRate: stored.taxRate, amountsAre: storedMode,
      };
    }
  }
  const priced = await priceQuoteLines(companyId, {
    clientId: args.clientId, quoteDate: args.date, lines, amountsAre, stored, document: 'recurring invoice',
  });
  return {
    kept: false,
    lineItems: priced.lines.map((p, i): StoredTemplateLine => ({
      description: lines[i]!.description, quantity: p.qty, unitPrice: p.price,
      ...(p.vatType ? { vatType: p.vatType, amount: p.amount, taxAmount: p.taxAmount ?? 0, taxRate: p.taxRate } : {}),
      ...keepAccount(sent[i]!),
    })),
    subtotal: priced.header.subtotal, tax: priced.header.tax, total: priced.header.total, taxRate: priced.header.taxRate,
    // An untyped template (not registered) is priced exclusive; amounts_are set is what marks it as written by this code.
    amountsAre: priced.header.amountsAre ?? 'exclusive',
  };
}

/** The date an edit prices at: the next run date it leaves (the body's, else the stored one). */
export const editPricingDate = (nextRun: { value: string | null }, stored: DbRow): string =>
  nextRun.value ?? fmtDate(stored.next_run_date as Date | string);
