/**
 * The VAT on a sales order's lines (per-line VAT programme, migration 1064): written to the QUOTE's contract
 * (quoteLineTax.priceQuoteLines, its refusals worded for a sales order), so a quote, its order and the order's invoice
 * carry the same types and figures.
 *
 *   type     a line `vat_type` (standard, zero_rated, exempt); else the LEGACY per-line `tax_rate` (what the order page
 *            and API callers send today) read as a header rate, line by line: the standard rate on the order date ->
 *            standard, 0 -> zero_rated, anything else refused; never both on one order. Else, on an edit, the stored
 *            match's type (quoteEditLines: by `id`, else by place and content); else the default chain (the customer's
 *            zero-rated / exempt default, standard: an order line names no catalogue item).
 *   price    invoiceLineVatPricing.priceInvoiceVat in the order's `amounts_are` (exclusive | inclusive; an edit naming
 *            none keeps the stored mode): line_total = NET, tax_amount = the line's VAT, tax_rate = its type's rate on
 *            the order date; header = the sum of the lines, tax_rate = the highest line rate.
 *   no VAT   a company not registered for VAT writes UNTYPED lines (vat_type / tax_amount NULL, rate 0), exclusive.
 *   edit     an edit that leaves every line as stored keeps the stored lines and figures, never re-priced (unit_price is
 *            numeric(15,2), so a re-price is not guaranteed to land on the figures a quote converted with, and the rate
 *            on a moved date is not the one the customer accepted): a LEGACY order by quoteEditLines.legacyLinesUnchanged
 *            (priceQuoteLines), a TYPED one by typedLinesUnchanged below (same count, each identical to its match, no
 *            other type named, the mode unchanged). Any other edit prices the whole order (a legacy one is typed).
 *
 * Every refusal is raised before the first write: InvoiceLineVatRefusal / InvoiceVatNotRegisteredRefusal (a REST 400
 * with its code), LineValidationError for a line (W1), the mode and the total.
 */
import { assertValidLines, quoteAmountsAre } from './quoteLineChecks';
import { priceQuoteLines, type PricedQuote, type QuoteVatLineIn } from './quoteLineTax';
import { matchQuoteLines, type LineMatch, type StoredQuote } from './quoteEditLines';
import { normaliseVatType } from '../shared/vatTypes';
import { storedLineVatType } from './invoiceLineVatTypes';
import { sourceInvoiceVat, type QuoteInvoiceVat } from './quoteInvoiceVat';
import type { AmountsAre } from './invoiceLineVatPricing';
import type { SalesOrder, SalesOrderInput } from './salesOrderService';

export type PricedSalesOrder = Omit<PricedQuote, 'refs'>;

const given = (v: unknown): boolean => v !== undefined && v !== null;

/** W1 (P2.1): each line checked before any write, named by the number on the form (lineNo) as a quote's are. */
export async function assertValidOrderItems(companyId: string, items: SalesOrderInput['items']): Promise<void> {
  await assertValidLines(companyId, items.map((i) => ({
    description: i.description, quantity: i.quantity, unitPrice: i.unit_price, taxRate: i.tax_rate, lineNo: i.lineNo,
  })));
}

/** getSalesOrder's order as an edit reads it. */
function storedOrderOf(o: SalesOrder): StoredQuote {
  return {
    subtotal: o.subtotal, tax: o.taxAmount, total: o.totalAmount, taxRate: o.taxRate,
    lines: (o.items ?? []).map((i) => ({
      id: i.id, description: i.description, quantity: i.quantity, unitPrice: i.unitPrice, taxRate: i.taxRate, amount: i.lineTotal,
      itemId: null, accountId: null, taxAmount: i.taxAmount, vatType: i.vatType,
    })),
  };
}

/** See the header: a TYPED order's edit that leaves every line, and the mode, as stored. */
export function typedLinesUnchanged(
  sent: readonly QuoteVatLineIn[], stored: StoredQuote['lines'], matches: readonly (LineMatch | null)[], amountsAre: AmountsAre, storedMode: AmountsAre | null,
): boolean {
  if (stored.length === 0 || stored.some((s) => s.vatType == null || s.taxAmount == null)) return false;
  if (sent.length !== stored.length || amountsAre !== (storedMode ?? 'exclusive')) return false;
  return sent.every((l, i) => {
    const m = matches[i];
    // `identical` includes a compatible rate (matchQuoteLines.take): a tax_rate other than the type's is a change.
    return !!m && m.identical && (!given(l.vatType) || normaliseVatType(l.vatType) === storedLineVatType(m.stored.vatType, m.stored.taxRate));
  });
}

/** The order's lines and header as stored (see the header). `stored` = the order being edited. Throws before any write. */
export async function priceSalesOrderItems(companyId: string, args: {
  customerId: string | null; orderDate: string; items: SalesOrderInput['items']; amountsAre: unknown; stored?: SalesOrder;
}): Promise<PricedSalesOrder> {
  await assertValidOrderItems(companyId, args.items);
  const amountsAre = quoteAmountsAre(args.amountsAre);
  const lines: QuoteVatLineIn[] = args.items.map((i) => ({
    id: i.id, description: i.description, quantity: Number(i.quantity), unitPrice: Number(i.unit_price), taxRate: i.tax_rate, vatType: i.vat_type,
  }));
  const stored = args.stored ? storedOrderOf(args.stored) : undefined;
  if (stored && args.stored) {
    const { matches } = matchQuoteLines(lines, stored.lines, args.orderDate);
    if (typedLinesUnchanged(lines, stored.lines, matches, amountsAre, args.stored.amountsAre)) {
      return {
        lines: matches.map((m) => ({
          qty: m!.stored.quantity, price: m!.stored.unitPrice, amount: m!.stored.amount, taxAmount: m!.stored.taxAmount,
          vatType: storedLineVatType(m!.stored.vatType, m!.stored.taxRate), taxRate: m!.stored.taxRate,
        })),
        header: { subtotal: stored.subtotal, tax: stored.tax, total: stored.total, taxRate: stored.taxRate, amountsAre: args.stored.amountsAre },
      };
    }
  }
  const { refs: _refs, ...priced } = await priceQuoteLines(companyId, {
    clientId: args.customerId, quoteDate: args.orderDate, lines, amountsAre, stored, document: 'sales order',
  });
  return priced;
}

/** What an order's invoice carries (quoteInvoiceVat.sourceInvoiceVat), its warning named for the order. */
export interface SalesOrderConvertWarning {
  code: 'SALES_ORDER_TOTAL_CHANGED';
  message: string;
  orderTotal: number;
  invoiceTotal: number;
  /** The standard rate on the order's date and on the invoice's (null where no rate can be read). */
  orderRatePct: number | null;
  invoiceRatePct: number | null;
}

export async function salesOrderInvoiceVat(companyId: string, order: SalesOrder, invoiceDate: string):
  Promise<Omit<QuoteInvoiceVat, 'warnings'> & { warnings: SalesOrderConvertWarning[] }> {
  const { changed, ...vat } = await sourceInvoiceVat(companyId, {
    kind: 'sales order', id: order.id, number: order.orderNumber, date: order.orderDate, clientId: order.customerId,
    subtotal: order.subtotal, tax: order.taxAmount, total: order.totalAmount, amountsAre: order.amountsAre, lines: order.items ?? [],
  }, invoiceDate);
  const warnings: SalesOrderConvertWarning[] = changed ? [{
    code: 'SALES_ORDER_TOTAL_CHANGED', message: changed.message, orderTotal: changed.sourceTotal, invoiceTotal: changed.invoiceTotal,
    orderRatePct: changed.sourceRatePct, invoiceRatePct: changed.invoiceRatePct,
  }] : [];
  return { ...vat, warnings };
}
