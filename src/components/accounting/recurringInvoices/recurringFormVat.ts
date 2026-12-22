/**
 * The recurring invoice pages' per-line VAT and the lines part of their request body (migration 1068): the quote and
 * sales-order modals' model (vat-lines/vatLinesForm, the invoice form's formVat), mapped to the template route's shape
 * (recurringInvoiceLineVat on the server), so the totals a page shows are what the run mints.
 *
 *   Excluding VAT  the typed price, amountsAre 'exclusive', each line's vatType, never a taxRate;
 *   Including VAT  the typed (gross) price UNCHANGED, amountsAre 'inclusive', each line's vatType;
 *   No VAT         (a company not registered for VAT) untyped lines, 'exclusive', taxRate 0.
 * A line with no type of its own takes the customer's default chain (formVat.lineVatType), never forced standard.
 *
 * EDIT. The rule: a save that leaves the lines (and, while registered, the mode) as loaded never re-prices the template.
 * It is sent in its loaded shape: an UNTYPED template (legacy: one header rate; or no-VAT: written while the company was
 * not registered) with no types and no taxRate, a TYPED one with its stored types and mode, whatever the company's VAT
 * registration is now; the server keeps the stored figures (quoteEditLines.legacyLinesUnchanged / salesOrderLineVat.
 * typedLinesUnchanged). While it is untouched the page shows those stored figures and says so (keptFigures). Any change
 * sends every line's type (not registered: taxRate 0) and the template is priced at the next run date. An untyped line
 * shows the type its rate reads as (above 0 standard, else zero-rated). A SAVED line with no description is refused by
 * name, never dropped (a dropped line would re-price the template, and the run refuses it anyway).
 *
 * Pure: safe in a client bundle.
 */
import { described, heldVatLines, type VatFormLine } from '@/components/accounting/vat-lines/vatLinesForm';
import { asLineVatType, formTotals, type LineVatType, type LineVatTypeOrNone } from '@/components/accounting/customer-invoices/formVat';
import { formatMoney } from '@/lib/money/formatMoney';
import { isRatedDate, standardVatRatePctOn } from '@/lib/vat/standardRate';
import { vatTotalLabel } from '@/modules/accounting/services/shared/vatLineAmounts';
import type { TaxMode } from '@/components/accounting/customer-invoices/taxMode';
import type { AmountsAre } from '@/modules/accounting/services/ar/invoiceLineVatPricing';

export interface TemplateFormLine extends VatFormLine {
  /** Carried as the template stored it (no field on the page). */
  glAccountId?: string;
  /** A line loaded from the template (not added on the page). */
  stored?: boolean;
  /** An UNTYPED template's line: the type its rate reads as. */
  legacyType?: LineVatType;
  /** A loaded TYPED line: the rate it was priced at. */
  storedRate?: number;
}

export interface TemplateLinePayload { description: string; quantity: number; unitPrice: number; lineNo: number; vatType?: LineVatType; glAccountId?: string }
export interface TemplateLinesBody { amountsAre: AmountsAre; lineItems: TemplateLinePayload[]; taxRate?: 0 }

/** A template as the edit page loaded it: its lines, mode and stored figures. */
export interface LoadedTemplate {
  lines: TemplateFormLine[];
  mode: TaxMode;
  amountsAre: AmountsAre;
  /** No line carries a type: legacy (amountsAre null) or no-VAT. */
  untyped: boolean;
  /** Written while the company was not registered for VAT (amountsAre set, no line typed). */
  noVat: boolean;
  figures: { subtotal: number; tax: number; total: number; rate: number };
}

interface StoredLine { description?: unknown; quantity?: unknown; unitPrice?: unknown; unit_price?: unknown; glAccountId?: unknown; gl_account_id?: unknown; vatType?: unknown; taxRate?: unknown }

let seq = 0;
export const blankTemplateLine = (): TemplateFormLine => ({ key: `rt${++seq}`, description: '', quantity: 1, unitPrice: 0 });

function storedLines(found: Record<string, unknown>): StoredLine[] {
  const raw = Array.isArray(found.lineItems) ? found.lineItems : found.line_items;
  return Array.isArray(raw) ? raw.filter((l): l is StoredLine => typeof l === 'object' && l !== null) : [];
}

/** How a loaded template's prices were entered: null = a legacy template (one header rate). */
export function loadedAmountsAre(found: Record<string, unknown>): AmountsAre | null {
  const v = found.amountsAre ?? found.amounts_are;
  return v === 'inclusive' || v === 'exclusive' ? v : null;
}

const isUntyped = (found: Record<string, unknown>): boolean =>
  loadedAmountsAre(found) === null || !storedLines(found).some((l) => asLineVatType(l.vatType) !== null);

/** A template's stored lines as the edit page starts them (see the header). */
export function templateFormLines(found: Record<string, unknown>): TemplateFormLine[] {
  const untyped = isUntyped(found);
  const legacyType: LineVatType = Number(found.taxRate ?? found.tax_rate ?? 0) > 0 ? 'standard' : 'zero_rated';
  return storedLines(found).map((l) => {
    const own = untyped ? null : asLineVatType(l.vatType);
    const account = l.glAccountId ?? l.gl_account_id;
    return {
      key: `rt${++seq}`, description: String(l.description ?? ''), quantity: Number(l.quantity ?? 1),
      unitPrice: Number(l.unitPrice ?? l.unit_price ?? 0), stored: true,
      ...(own ? { vatType: own, storedRate: Number(l.taxRate) } : untyped ? { vatType: legacyType, legacyType } : {}),
      ...(typeof account === 'string' && account !== '' ? { glAccountId: account } : {}),
    };
  });
}

export function loadedTemplate(found: Record<string, unknown>): LoadedTemplate {
  const amountsAre = loadedAmountsAre(found);
  const untyped = isUntyped(found);
  const n = (...v: unknown[]) => Number(v.find((x) => x !== undefined && x !== null) ?? 0);
  return {
    lines: templateFormLines(found), mode: amountsAre === 'inclusive' ? 'inclusive' : 'exclusive', amountsAre: amountsAre ?? 'exclusive',
    untyped, noVat: untyped && amountsAre !== null,
    figures: {
      subtotal: n(found.subtotal), tax: n(found.taxAmount, found.tax_amount), total: n(found.totalAmount, found.total_amount),
      rate: n(found.taxRate, found.tax_rate),
    },
  };
}

const sameLines = (a: readonly TemplateFormLine[], b: readonly TemplateFormLine[]): boolean => a.length === b.length && a.every((l, i) => {
  const o = b[i]!;
  return l.key === o.key && l.description === o.description && l.quantity === o.quantity && l.unitPrice === o.unitPrice && l.vatType === o.vatType;
});

/** The edit leaves the lines as loaded and, while the company is registered, the mode too (see the header). */
export const untouched = (lines: readonly TemplateFormLine[], mode: TaxMode, loaded: LoadedTemplate | undefined): loaded is LoadedTemplate =>
  !!loaded && sameLines(lines, loaded.lines) && (mode === 'none' || mode === loaded.mode);

/**
 * The lines part of the body Create / Save sends, or the sentence saying why there is none yet (nothing is sent).
 * `loaded`: on an edit, the template as loaded. `defaultUnknown`: the customer's VAT default could not be read.
 */
export function templateLinesBody(lines: readonly TemplateFormLine[], mode: TaxMode, types: readonly LineVatTypeOrNone[], date: string,
  opts: { loaded?: LoadedTemplate; defaultUnknown?: boolean } = {}): { body: TemplateLinesBody } | { problem: string } {
  const blankSaved = lines.findIndex((l) => l.stored && !described(l));
  if (blankSaved >= 0) return { problem: `Line ${blankSaved + 1} was saved without a description: give it one, or remove the line.` };
  if (mode !== 'none' && opts.defaultUnknown) {
    const held = lines.findIndex((l) => l.description.trim() !== '' && followsUnknownDefault(l, true));
    if (held >= 0) return { problem: `Pick a VAT type for line ${held + 1}: the customer's VAT default could not be read.` };
  }
  const held = heldVatLines(lines, mode, types, date, 'next run');
  if ('problem' in held) return held;
  const line = (l: TemplateFormLine, lineNo: number) => ({
    description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, lineNo, ...(l.glAccountId ? { glAccountId: l.glAccountId } : {}),
  });
  if (untouched(lines, mode, opts.loaded)) {
    const { untyped, amountsAre } = opts.loaded;
    const type = (l: TemplateFormLine) => asLineVatType(l.vatType);
    return { body: { amountsAre, lineItems: lines.map((l, i) => ({ ...line(l, i + 1), ...(!untyped && type(l) ? { vatType: type(l)! } : {}) })) } };
  }
  return {
    body: {
      amountsAre: held.amountsAre,
      ...(mode === 'none' ? { taxRate: 0 as const } : {}),
      lineItems: held.kept.map(({ l, type, lineNo }) => ({ ...line(l, lineNo), ...(mode !== 'none' && type ? { vatType: type } : {}) })),
    },
  };
}

/** A new line with no type of its own while the customer's VAT default is unknown: shown and held with no type. */
export const followsUnknownDefault = (l: TemplateFormLine, defaultUnknown: boolean | undefined): boolean =>
  Boolean(defaultUnknown) && l.vatType === undefined && !l.stored;

const cents = (n: number): number => Math.round(n * 100);

/**
 * While an edit leaves the template untouched (see the header) and the grid would price it to other figures than stored
 * (a legacy 14% template at a 15% date, a template of a company whose VAT registration changed), the figures to SHOW
 * (the stored ones, which the save keeps) and the sentence saying so. Null when there is nothing to say.
 */
export function keptFigures(a: { loaded: LoadedTemplate | undefined; lines: readonly TemplateFormLine[]; mode: TaxMode; types: readonly LineVatTypeOrNone[]; date: string }):
  { figures: { subtotal: number; tax: number; total: number; vatLabel: string }; notice: string } | null {
  if (!untouched(a.lines, a.mode, a.loaded)) return null;
  const { figures: f, noVat } = a.loaded;
  const shown = formTotals(a.lines, a.types, a.mode, a.date);
  const blocked = noVat && a.mode !== 'none';
  if (!blocked && cents(shown.subtotal) === cents(f.subtotal) && cents(shown.tax) === cents(f.tax) && cents(shown.total) === cents(f.total)) return null;
  const rate = isRatedDate(a.date) ? ` (${standardVatRatePctOn(a.date)}% on ${a.date})` : '';
  const notice = `The lines are unchanged, so the template keeps its stored figures (total ${formatMoney(f.total)}) when saved, not the `
    + `figures the lines would price to now${rate}. Edit a line to re-price the template.`
    + (blocked ? ' It was saved without VAT, before this company registered for VAT, so it will not run until each line has a VAT type.' : '');
  return { figures: { subtotal: f.subtotal, tax: f.tax, total: f.total, vatLabel: vatTotalLabel({ subtotal: f.subtotal, ratePct: f.rate, vat: f.tax }) }, notice };
}
