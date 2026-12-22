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
 * EDIT. A template line has no id, so the page sends every line's type, with one exception: a LEGACY template (one header
 * rate, amountsAre null) whose lines and mode are left exactly as loaded is sent with no types, so the server keeps it as
 * stored (quoteEditLines.legacyLinesUnchanged: a 14% template stays 14%). A legacy line shows the type its rate reads as
 * (above 0 standard, else zero-rated). A typed template resent unchanged keeps its stored figures on the server
 * (salesOrderLineVat.typedLinesUnchanged) even when the shown totals use another rate (keptFiguresNotice says so).
 *
 * Pure: safe in a client bundle.
 */
import { heldVatLines, type VatFormLine } from '@/components/accounting/vat-lines/vatLinesForm';
import { asLineVatType, type LineVatType, type LineVatTypeOrNone } from '@/components/accounting/customer-invoices/formVat';
import { isRatedDate, standardVatRatePctOn } from '@/lib/vat/standardRate';
import type { TaxMode } from '@/components/accounting/customer-invoices/taxMode';
import type { AmountsAre } from '@/modules/accounting/services/ar/invoiceLineVatPricing';

export interface TemplateFormLine extends VatFormLine {
  /** Carried as the template stored it (no field on the page). */
  glAccountId?: string;
  /** A line loaded from the template (not added on the page). */
  stored?: boolean;
  /** A LEGACY template's line: the type its rate reads as. */
  legacyType?: LineVatType;
  /** A loaded TYPED line: the rate it was priced at (keptFiguresNotice). */
  storedRate?: number;
}

export interface TemplateLinePayload { description: string; quantity: number; unitPrice: number; lineNo: number; vatType?: LineVatType; glAccountId?: string }
export interface TemplateLinesBody { amountsAre: AmountsAre; lineItems: TemplateLinePayload[]; taxRate?: 0 }

/** A stored template line as the list GET returns it (camelCase, or the raw row's line_items). */
interface StoredLine { description?: unknown; quantity?: unknown; unitPrice?: unknown; unit_price?: unknown; glAccountId?: unknown; gl_account_id?: unknown; vatType?: unknown; taxRate?: unknown }

let seq = 0;
export const blankTemplateLine = (): TemplateFormLine => ({ key: `rt${++seq}`, description: '', quantity: 1, unitPrice: 0 });

/** The template's stored lines, whichever casing the row carries. */
function storedLines(found: Record<string, unknown>): StoredLine[] {
  const raw = Array.isArray(found.lineItems) ? found.lineItems : found.line_items;
  return Array.isArray(raw) ? raw.filter((l): l is StoredLine => typeof l === 'object' && l !== null) : [];
}

/** How a loaded template's prices were entered: null = a legacy template (one header rate). */
export function loadedAmountsAre(found: Record<string, unknown>): AmountsAre | null {
  const v = found.amountsAre ?? found.amounts_are;
  return v === 'inclusive' || v === 'exclusive' ? v : null;
}

/** A template's stored lines as the edit page starts them (see the header). */
export function templateFormLines(found: Record<string, unknown>): TemplateFormLine[] {
  const legacy = loadedAmountsAre(found) === null;
  const headerRate = Number(found.taxRate ?? found.tax_rate ?? 0);
  return storedLines(found).map((l) => {
    const own = legacy ? null : asLineVatType(l.vatType);
    const legacyType: LineVatType | undefined = legacy ? (headerRate > 0 ? 'standard' : 'zero_rated') : undefined;
    const account = l.glAccountId ?? l.gl_account_id;
    return {
      key: `rt${++seq}`, description: String(l.description ?? ''), quantity: Number(l.quantity ?? 1),
      unitPrice: Number(l.unitPrice ?? l.unit_price ?? 0), stored: true,
      ...(own ? { vatType: own, storedRate: Number(l.taxRate) } : legacyType ? { vatType: legacyType, legacyType } : {}),
      ...(typeof account === 'string' && account !== '' ? { glAccountId: account } : {}),
    };
  });
}

const sameLines = (a: readonly TemplateFormLine[], b: readonly TemplateFormLine[]): boolean => a.length === b.length && a.every((l, i) => {
  const o = b[i]!;
  return l.key === o.key && l.description === o.description && l.quantity === o.quantity && l.unitPrice === o.unitPrice && l.vatType === o.vatType;
});

/**
 * The lines part of the body Create / Save sends, or the sentence saying why there is none yet (nothing is sent).
 * `loaded`: on an edit, the lines and mode as loaded (a legacy template left unchanged is sent with no types).
 * `defaultUnknown`: the customer's VAT default could not be read, so a new line with no type of its own is held.
 */
export function templateLinesBody(lines: readonly TemplateFormLine[], mode: TaxMode, types: readonly LineVatTypeOrNone[], date: string,
  opts: { loaded?: { lines: readonly TemplateFormLine[]; mode: TaxMode; legacy: boolean }; defaultUnknown?: boolean } = {}):
  { body: TemplateLinesBody } | { problem: string } {
  if (mode !== 'none' && opts.defaultUnknown) {
    const held = lines.findIndex((l) => l.description.trim() !== '' && followsUnknownDefault(l, true));
    if (held >= 0) return { problem: `Pick a VAT type for line ${held + 1}: the customer's VAT default could not be read.` };
  }
  const held = heldVatLines(lines, mode, types, date, 'next run');
  if ('problem' in held) return held;
  const keepLegacy = mode !== 'none' && !!opts.loaded?.legacy && mode === opts.loaded.mode && sameLines(lines, opts.loaded.lines)
    && lines.every((l) => l.legacyType !== undefined && l.vatType === l.legacyType);
  return {
    body: {
      amountsAre: held.amountsAre,
      ...(mode === 'none' ? { taxRate: 0 as const } : {}),
      lineItems: held.kept.map(({ l, type, lineNo }) => ({
        description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, lineNo,
        ...(mode !== 'none' && !keepLegacy && type ? { vatType: type } : {}),
        ...(l.glAccountId ? { glAccountId: l.glAccountId } : {}),
      })),
    },
  };
}

/** A new line with no type of its own while the customer's VAT default is unknown: shown and held with no type. */
export const followsUnknownDefault = (l: TemplateFormLine, defaultUnknown: boolean | undefined): boolean =>
  Boolean(defaultUnknown) && l.vatType === undefined && !l.stored;

const rateOn = (date: string): number | null => (isRatedDate(date) ? standardVatRatePctOn(date) : null);

/**
 * Said when an edit leaves a TYPED template's lines and mode as loaded while a standard line's stored rate is not the
 * rate on the next run date: the server keeps the stored figures (an unchanged edit is never re-priced), and the run
 * charges the rate on each invoice's own date. Null otherwise (a legacy template keeps its own rate as stored).
 */
export function keptFiguresNotice(a: { date: string; loaded: readonly TemplateFormLine[]; lines: readonly TemplateFormLine[]; loadedMode: TaxMode; mode: TaxMode }): string | null {
  const now = rateOn(a.date);
  if (now === null || a.mode !== a.loadedMode || a.mode === 'none' || !sameLines(a.lines, a.loaded)) return null;
  const moved = a.loaded.find((l) => l.vatType === 'standard' && l.storedRate !== undefined && l.storedRate > 0 && l.storedRate !== now);
  if (!moved) return null;
  return `The lines are unchanged, so the template keeps its stored figures at ${moved.storedRate}% VAT when saved; each invoice it `
    + `mints is charged the VAT rate on its own date (${now}% on ${a.date}). Edit a line to re-price the template.`;
}
