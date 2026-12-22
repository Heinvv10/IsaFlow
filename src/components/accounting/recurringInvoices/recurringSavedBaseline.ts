/**
 * The template as a save from the edit page has just written it, for when the page cannot re-read it afterwards
 * (useRecurringTemplateLoad.reload is best-effort): the next save is then compared against what was saved, not against
 * the first load.
 *
 *   kept save (sent in its loaded shape): the stored template is unchanged but for the order and descriptions sent, so
 *     the loaded baseline with the lines as they are now;
 *   priced save: what the server prices those lines to (invoiceLineVatPricing.priceInvoiceVat, the pricing it uses): a
 *     typed template at the mode sent, or, in No VAT mode, an untyped no-VAT one.
 *
 * Pure: safe in a client bundle.
 */
import { priceInvoiceVat } from '@/modules/accounting/services/ar/invoiceLineVatPricing';
import type { DocumentLineVatType } from '@/modules/accounting/services/ar/invoiceLineVatTypes';
import type { LineVatTypeOrNone } from '@/components/accounting/customer-invoices/formVat';
import type { TaxMode } from '@/components/accounting/customer-invoices/taxMode';
import { described } from '@/components/accounting/vat-lines/vatLinesForm';
import type { LoadedTemplate, TemplateFormLine } from './recurringFormVat';

export function savedBaseline(a: {
  loaded: LoadedTemplate | undefined; kept: boolean; lines: readonly TemplateFormLine[]; types: readonly LineVatTypeOrNone[];
  mode: TaxMode; date: string;
}): LoadedTemplate {
  const shown = a.lines.map((l, i) => ({ l, type: a.types[i] ?? null })).filter(({ l }) => described(l));
  const lines = shown.map(({ l }) => ({ ...l, stored: true }));
  if (a.kept && a.loaded) return { ...a.loaded, lines };
  const none = a.mode === 'none';
  const amountsAre = a.mode === 'inclusive' ? 'inclusive' : 'exclusive';
  const typed = !none && shown.every(({ type }) => type !== null);
  const priced = priceInvoiceVat(shown.map(({ l }) => ({ quantity: l.quantity, unitPrice: l.unitPrice })),
    typed ? { typed: true, types: shown.map(({ type }) => type as DocumentLineVatType) } : { typed: false }, a.date, amountsAre);
  return {
    lines: lines.map((l, i) => {
      const p = priced.lines[i]!;
      const { legacyType: _legacy, ...rest } = l;
      return typed ? { ...rest, vatType: p.vatType, storedRate: p.taxRate, storedTaxAmount: p.taxAmount ?? 0 } : { ...rest, vatType: null };
    }),
    mode: none ? 'exclusive' : a.mode, amountsAre: priced.header.amountsAre, untyped: !typed, noVat: !typed,
    figures: { subtotal: priced.header.subtotal, tax: priced.header.tax, total: priced.header.total, rate: priced.header.taxRate },
  };
}
