/**
 * What a quote's invoice carries (quoteConvertService.convertToInvoice), decided before the conversion claims the quote.
 *
 *   TYPED quote (every line has vat_type and tax_amount, migration 1024): each line keeps its VAT type, its unit price as
 *     stored and the quote's `amounts_are`, and is priced at the INVOICE date by the invoice's own pricing
 *     (invoiceLineVatPricing), held to the poster's check (assertPricedPostable). On the same rate that is the quote's
 *     stored figures exactly (the quote was priced by the same function); across a change of the statutory rate the
 *     invoice charges the rate on its own date (an exclusive line keeps its net, an inclusive one its gross), logged.
 *     A company no longer registered for VAT cannot invoice a standard line (INVOICE_VAT_NOT_REGISTERED); its
 *     zero-rated / exempt lines convert untyped, as its invoices are written.
 *   LEGACY quote (no line typed: written before 1024, or for a company not registered for VAT): the stored figures are
 *     copied as before (each line's own rate and amount, the header totals), never re-priced; the invoice is untyped.
 *   A quote with some lines typed and some not is refused: neither shape can carry it.
 * When the invoice's figures are not the quote's (the rate moved, or the stored figures do not foot), the conversion says so: `warnings` (QUOTE_TOTAL_CHANGED,
 * both totals and both standard rates), which the convert response carries to the caller.
 *
 * A sales order converts the same way (sourceInvoiceVat; salesOrderLineVat.salesOrderInvoiceVat words its warning).
 * assertOrderableVat: what a quote's sales order cannot carry (a partly typed quote), refused before its claim.
 */
import { isRatedDate, SA_STANDARD_VAT_RATE_PCT, standardVatRatePctOn } from '@/lib/vat/standardRate';
import { log } from '@/lib/logger';
import { assertPricedPostable, resolveInvoiceVat } from './invoiceLineVatDefaults';
import { priceInvoiceVat, type AmountsAre } from './invoiceLineVatPricing';
import { InvoiceLineVatRefusal, InvoiceVatNotRegisteredRefusal } from './invoiceLineVatTypes';
import { lineVatShape } from './invoiceVatLegs';
import type { Quote } from './quoteService';

/** Something the caller should see about a conversion that still went through. */
export interface QuoteConvertWarning {
  code: 'QUOTE_TOTAL_CHANGED';
  message: string;
  quoteTotal: number;
  invoiceTotal: number;
  /** The standard rate on the quote's date and on the invoice's (null where no rate can be read). */
  quoteRatePct: number | null;
  invoiceRatePct: number | null;
}

export interface QuoteInvoiceLine { qty: number; price: number; amount: number; taxRate: number; taxAmount: number | null; vatType: string | null }

export interface QuoteInvoiceVat {
  subtotal: number;
  tax: number;
  total: number;
  taxRate: number;
  /** null on a legacy invoice (reads exclusive), as before migration 1024. */
  amountsAre: AmountsAre | null;
  /** In the quote's line order. */
  lines: QuoteInvoiceLine[];
  warnings: QuoteConvertWarning[];
}

/**
 * What a quote's sales order cannot carry, refused (InvoiceLineVatRefusal, a 400) before its claim: a quote with some
 * lines typed and some not (neither shape of order line can carry it, and the order could never be invoiced). Since
 * migration 1064 an order line carries the quote line's VAT type, price and the quote's mode, so an inclusive quote and
 * an exempt line convert unchanged.
 */
export function assertOrderableVat(quote: Quote): void {
  if (lineVatShape((quote.lines ?? []).map((l) => ({ vatType: l.vatType, taxAmount: l.taxAmount }))) === 'partial') {
    throw new InvoiceLineVatRefusal(`Quote ${quote.quoteNumber}: some of its lines carry a VAT type and some do not. `
      + 'Save the quote again so every line is priced by its VAT type, then convert it.');
  }
}

const rateOn = (d: string): number | null => (isRatedDate(d) ? standardVatRatePctOn(d) : null);

/** The document an invoice is converted from, as sourceInvoiceVat reads it (a quote, or a sales order: salesOrderLineVat). */
export interface VatSource {
  kind: 'quote' | 'sales order';
  id: string;
  number: string;
  date: string;
  clientId: string | null;
  subtotal: number;
  tax: number;
  total: number;
  amountsAre: AmountsAre | null;
  lines: readonly { quantity: number; unitPrice: number; lineTotal: number; taxRate: number; vatType: string | null; taxAmount: number | null }[];
}

/** A conversion's figures and, when they are not the source's, what moved (in the source's words). */
export interface SourceInvoiceVat extends Omit<QuoteInvoiceVat, 'warnings'> {
  changed: { message: string; sourceTotal: number; invoiceTotal: number; sourceRatePct: number | null; invoiceRatePct: number | null } | null;
}

const WORDS = {
  quote: { The: 'Quote', the: 'the quote', own: 'the quote\'s', again: 'Save the quote again', anew: 'Quote the customer again without VAT.', did: 'quoted' },
  'sales order': {
    The: 'Sales order', the: 'the order', own: 'the order\'s', again: 'Save the order again', anew: 'Raise the order again without VAT.', did: 'ordered',
  },
} as const;

/** The invoice a quote or a sales order converts to (see the header), decided before the conversion claims the source. */
export async function sourceInvoiceVat(companyId: string, src: VatSource, invoiceDate: string): Promise<SourceInvoiceVat> {
  const w = WORDS[src.kind];
  const lines = src.lines;
  const shape = lineVatShape(lines.map((l) => ({ vatType: l.vatType, taxAmount: l.taxAmount })));
  if (shape === 'partial') {
    throw new InvoiceLineVatRefusal(`${w.The} ${src.number}: some of its lines carry a VAT type and some do not. `
      + `${w.again} so every line is priced by its VAT type, then convert it.`);
  }
  if (shape === 'legacy') {
    // The invoice's one rate, when every line shares it: the draft edit re-taxes at the header rate, so a 0% source must
    // not come back at the column default of 15%. A mixed-rate source gets 15% as before (its lines keep their own rates).
    const rates = new Set(lines.map((l) => Number(l.taxRate)));
    return {
      subtotal: src.subtotal, tax: src.tax, total: src.total,
      taxRate: rates.size === 1 ? [...rates][0]! : SA_STANDARD_VAT_RATE_PCT, amountsAre: null,
      lines: lines.map((l) => ({ qty: l.quantity, price: l.unitPrice, amount: l.lineTotal, taxRate: l.taxRate, taxAmount: null, vatType: null })),
      changed: null,
    };
  }
  const amountsAre: AmountsAre = src.amountsAre === 'inclusive' ? 'inclusive' : 'exclusive';
  const vat = await resolveInvoiceVat(companyId, src.clientId, {
    invoiceDate, headerTaxRate: undefined, lines: lines.map((l) => ({ vatType: l.vatType })), label: (i) => `${src.kind} line ${i + 1}`,
  }).catch((err: unknown) => {
    if (!(err instanceof InvoiceVatNotRegisteredRefusal)) throw err;
    throw new InvoiceVatNotRegisteredRefusal(`${w.The} ${src.number} charges VAT, but this company is no longer registered for VAT, so its `
      + `invoices carry none: ${w.the} cannot be invoiced as priced. ${w.anew}`);
  });
  const priced = priceInvoiceVat(lines.map((l) => ({ quantity: l.quantity, unitPrice: l.unitPrice })), vat, invoiceDate, amountsAre);
  assertPricedPostable(priced, invoiceDate);
  const { subtotal, tax, total, taxRate } = priced.header;
  let changed: SourceInvoiceVat['changed'] = null;
  if (subtotal !== src.subtotal || tax !== src.tax || total !== src.total) {
    const sourceRatePct = rateOn(src.date);
    const invoiceRatePct = rateOn(invoiceDate);
    log.warn(`${w.The} invoiced at the VAT on the invoice date, not its own`, {
      kind: src.kind, sourceId: src.id, sourceDate: src.date, invoiceDate, sourceTotal: src.total, invoiced: total,
    }, 'quoteInvoiceVat');
    changed = {
      sourceTotal: src.total, invoiceTotal: total, sourceRatePct, invoiceRatePct,
      // Said by what moved: the standard rate between the two dates, else the figures themselves (the rate is the same).
      message: sourceRatePct !== invoiceRatePct
        ? `The invoice totals ${total.toFixed(2)}, not ${w.own} ${src.total.toFixed(2)}: VAT is charged at the rate on the `
          + `invoice date ${invoiceDate} (${invoiceRatePct ?? '?'}%), not ${w.own} ${src.date} (${sourceRatePct ?? '?'}%). Check the draft before sending it.`
        : `The invoice totals ${total.toFixed(2)}, not ${w.own} ${src.total.toFixed(2)}: its lines priced to other figures than `
          + `${w.the} stored (subtotal ${subtotal.toFixed(2)} and VAT ${tax.toFixed(2)}, ${w.did} ${src.subtotal.toFixed(2)} and ${src.tax.toFixed(2)}), `
          + 'at the same VAT rate. Check the draft before sending it.',
    };
  }
  return {
    subtotal, tax, total, taxRate, amountsAre: priced.header.amountsAre, changed,
    lines: priced.lines.map((l) => ({ qty: l.qty, price: l.price, amount: l.amount, taxRate: l.taxRate, taxAmount: l.taxAmount, vatType: l.vatType })),
  };
}

export async function quoteInvoiceVat(companyId: string, quote: Quote, invoiceDate: string): Promise<QuoteInvoiceVat> {
  const { changed, ...vat } = await sourceInvoiceVat(companyId, {
    kind: 'quote', id: quote.id, number: quote.quoteNumber, date: quote.quoteDate, clientId: quote.clientId,
    subtotal: quote.subtotal, tax: quote.taxAmount, total: quote.total, amountsAre: quote.amountsAre, lines: quote.lines ?? [],
  }, invoiceDate);
  const warnings: QuoteConvertWarning[] = changed ? [{
    code: 'QUOTE_TOTAL_CHANGED', message: changed.message, quoteTotal: changed.sourceTotal, invoiceTotal: changed.invoiceTotal,
    quoteRatePct: changed.sourceRatePct, invoiceRatePct: changed.invoiceRatePct,
  }] : [];
  return { ...vat, warnings };
}
