/**
 * The recurring invoice pages' per-line VAT and the lines part of their request body (migration 1068): the quote and
 * sales-order modals' model (vat-lines/vatLinesForm, the invoice form's formVat), mapped to the template route's shape
 * (recurringInvoiceLineVat on the server). Prices are in cents, as an invoice's. A line SAVED with a quantity or price of
 * more than 2 decimals is shown and billed as saved (billedTemplateLine) until it is changed; a changed line that still
 * holds more, or comes to under a cent, is named under it and holds Save (templateLineNotes, ar/recurringLineKey).
 *
 *   Excluding VAT  the typed price, amountsAre 'exclusive', each line's vatType, never a taxRate;
 *   Including VAT  the typed (gross) price UNCHANGED, amountsAre 'inclusive', each line's vatType;
 *   No VAT         (a company not registered for VAT) untyped lines, 'exclusive', `noVat: true` (a company registered since
 *                  the page loaded is refused by the server, never typed from a stale read) and the header `taxRate: 0`
 *                  (what a build from before per-line VAT reads: without it, that build would price the lines at 15%).
 * A line with no type of its own takes the customer's default chain (formVat.lineVatType), never forced standard.
 *
 * EDIT. The rule: a save that changes no amount (the quantities, prices and types, and, while registered, the mode, are as
 * loaded; a description or the order may change) never re-prices the template.
 * It is sent in its loaded shape: an UNTYPED template (legacy: one header rate; or no-VAT: written while the company was
 * not registered) with no types and no taxRate, a TYPED one with its stored types and mode, whatever the company's VAT
 * registration is now; the server keeps the stored figures (ar/recurringTemplateUnchanged, the ONE rule `untouched` asks
 * too, so page and save agree; a no-VAT template stays untyped). Until then the page shows those stored figures and says
 * so (keptFigures). Any other change sends every line's type (not registered: none, with noVat) and the template is
 * priced at the next run date. A legacy line shows the type its rate reads as (above 0 standard, else zero-rated); a
 * no-VAT line shows none until one is picked. A SAVED line with no description is refused by name, never dropped (a
 * dropped line would re-price the template, and the run refuses it anyway).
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
import { billedLine, isWide, lineProblem } from '@/modules/accounting/services/ar/recurringLineKey';
import { oldLinesLeft, templateLinesUnchanged } from '@/modules/accounting/services/ar/recurringTemplateUnchanged';

export interface TemplateFormLine extends VatFormLine {
  /** Carried as the template stored it (no field on the page). */
  glAccountId?: string;
  /** A line loaded from the template (not added on the page). */
  stored?: boolean;
  /** An UNTYPED template's line: the type its rate reads as. */
  legacyType?: LineVatType;
  /** A loaded TYPED line: the rate it was priced at, and its VAT. */
  storedRate?: number;
  storedTaxAmount?: number;
}

export interface TemplateLinePayload { description: string; quantity: number; unitPrice: number; lineNo: number; vatType?: LineVatType; glAccountId?: string }
export interface TemplateLinesBody { amountsAre: AmountsAre; lineItems: TemplateLinePayload[]; noVat?: true; taxRate?: 0 }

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

interface StoredLine {
  description?: unknown; quantity?: unknown; unitPrice?: unknown; unit_price?: unknown; glAccountId?: unknown; gl_account_id?: unknown; vatType?: unknown; taxRate?: unknown;
  taxAmount?: unknown;
}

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
  // A no-VAT template (written while not registered) shows NO type: what was saved is "no VAT", not zero-rated, so a
  // company registered since must pick each line's type (zero-rated included) for the save to type the template.
  const noVat = untyped && loadedAmountsAre(found) !== null;
  const legacyType: LineVatType = Number(found.taxRate ?? found.tax_rate ?? 0) > 0 ? 'standard' : 'zero_rated';
  return storedLines(found).map((l) => {
    const own = untyped ? null : asLineVatType(l.vatType);
    const account = l.glAccountId ?? l.gl_account_id;
    return {
      key: `rt${++seq}`, description: String(l.description ?? ''), quantity: Number(l.quantity ?? 1),
      unitPrice: Number(l.unitPrice ?? l.unit_price ?? 0), stored: true,
      ...(own ? { vatType: own, storedRate: Number(l.taxRate), storedTaxAmount: Number(l.taxAmount) }
        : noVat ? { vatType: null } : untyped ? { vatType: legacyType, legacyType } : {}),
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

/** A loaded template as the save's own rules read it (ar/recurringTemplateUnchanged): its stored lines and basis. */
const storedBasis = (loaded: LoadedTemplate) => ({
  stored: loaded.lines.map((l) => ({
    description: l.description, quantity: l.quantity, unitPrice: l.unitPrice,
    taxAmount: loaded.untyped ? null : l.storedTaxAmount ?? null, vatType: loaded.untyped ? null : asLineVatType(l.vatType),
  })),
  // A legacy template (loaded with no amounts mode) has no stored mode: legacy whatever its line JSON holds.
  opts: { storedMode: loaded.untyped && !loaded.noVat ? null : loaded.amountsAre, storedTaxRate: loaded.figures.rate },
});

/**
 * Whether the server will KEEP the template as stored for the lines the page would send in its loaded shape: the save's
 * own rule (ar/recurringTemplateUnchanged: the figures by value, no rounding), so the page and the save agree on
 * "unchanged" (a line described differently, a reorder). An untyped line whose type was picked, or (while registered)
 * another mode, is a change.
 */
export function untouched(lines: readonly TemplateFormLine[], mode: TaxMode, loaded: LoadedTemplate | undefined,
  types: readonly LineVatTypeOrNone[]): loaded is LoadedTemplate {
  if (!loaded || loaded.lines.length === 0 || (mode !== 'none' && mode !== loaded.mode)) return false;
  // Each line with the type the grid SHOWS (a new line: the customer's default), as the body sends it.
  const shown = lines.map((l, i) => ({ l, type: types[i] ?? null })).filter(({ l }) => described(l));
  const sent = shown.map(({ l }) => l);
  const { stored, opts } = storedBasis(loaded);
  const plain = sent.map((l) => ({ description: l.description, quantity: l.quantity, unitPrice: l.unitPrice }));
  // The body this page would send in the loaded shape: untyped lines with no type, typed ones with theirs, the loaded mode.
  // An untyped line keeps the type it loaded with (a legacy line its rate's, a no-VAT line none); any other is a pick.
  if (loaded.untyped && sent.some((l) => l.vatType !== (l.legacyType ?? null))) return false;
  const body = loaded.untyped ? plain : shown.map(({ type }, i) => ({ ...plain[i]!, vatType: type }));
  return templateLinesUnchanged(body, stored, { ...opts, amountsAre: loaded.amountsAre }) !== null;
}

/** The line as it is billed (ar/recurringLineKey.billedLine: a wide one at its saved amount). */
export const billedTemplateLine = (l: TemplateFormLine): TemplateFormLine => ({ ...l, ...billedLine(l) });

/** Why each line cannot be saved, or null: the save's own rule (`left`: a line it would refuse, left as saved). */
function lineChecks(lines: readonly TemplateFormLine[], mode: TaxMode, types: readonly LineVatTypeOrNone[], loaded: LoadedTemplate | undefined): { left: boolean; problem: string | null }[] {
  const { stored, opts } = loaded ? storedBasis(loaded) : { stored: [], opts: { storedMode: null, storedTaxRate: 0 } };
  const left = oldLinesLeft(lines.map((l, i) => ({ description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, vatType: mode === 'none' ? null : types[i] })),
    stored, { ...opts, amountsAre: mode === 'inclusive' ? 'inclusive' : 'exclusive' });
  return lines.map((l, i) => {
    const problem = left[i] ? null : lineProblem(l);
    return { left: left[i]!, problem: problem && `Line ${i + 1}: ${problem}` };
  });
}

/** The sentence under a line, by its key: why it cannot be saved, or that it is billed as saved. */
export function templateLineNotes(lines: readonly TemplateFormLine[], mode: TaxMode, types: readonly LineVatTypeOrNone[], loaded?: LoadedTemplate): Record<string, string> {
  return Object.fromEntries(lineChecks(lines, mode, types, loaded).flatMap(({ left, problem }, i) => {
    const l = lines[i]!;
    const [what, needs] = isWide({ quantity: 1, unitPrice: l.unitPrice }) ? ['price', 'a price in cents'] : ['quantity', 'a quantity with 2 decimals'];
    const note = left && isWide(l) ? `This line has a ${what} with more than 2 decimals and is billed as saved. Changing it needs ${needs}.` : problem;
    return note ? [[l.key, note]] : [];
  }));
}

/**
 * The lines part of the body Create / Save sends (`kept`: in the loaded shape, an untouched save), or the sentence saying
 * why there is none yet (nothing is sent).
 * `loaded`: on an edit, the template as loaded. `defaultUnknown`: the customer's VAT default could not be read.
 */
export function templateLinesBody(lines: readonly TemplateFormLine[], mode: TaxMode, types: readonly LineVatTypeOrNone[], date: string,
  opts: { loaded?: LoadedTemplate; defaultUnknown?: boolean } = {}): { body: TemplateLinesBody; kept: boolean } | { problem: string } {
  const blankSaved = lines.findIndex((l) => l.stored && !described(l));
  if (blankSaved >= 0) return { problem: `Line ${blankSaved + 1} was saved without a description: give it one, or remove the line.` };
  if (mode !== 'none' && opts.defaultUnknown) {
    const held = lines.findIndex((l) => l.description.trim() !== '' && followsUnknownDefault(l, true));
    if (held >= 0) return { problem: `Pick a VAT type for line ${held + 1}: the customer's VAT default could not be read.` };
  }
  const keep = untouched(lines, mode, opts.loaded, types);
  // Kept as stored: its lines are sent in their loaded shape, so the VAT-type holds do not apply (a no-VAT line has none).
  // The date holds still do: a registered company's next run date must have a VAT rate, kept or not.
  if (keep && mode !== 'none' && date && !isRatedDate(date)) return { problem: 'The next run date is before VAT began: enter a later date' };
  const refused = keep ? null : lineChecks(lines, mode, types, opts.loaded).find((c) => c.problem !== null)?.problem;
  if (refused) return { problem: refused };
  const held = heldVatLines(lines.map(billedTemplateLine), keep ? 'none' : mode, types, date, 'next run');
  if ('problem' in held) return held;
  const entered = new Map(lines.map((l) => [l.key, l]));
  const line = ({ key }: TemplateFormLine, lineNo: number) => {
    const l = entered.get(key)!;
    return { description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, lineNo, ...(l.glAccountId ? { glAccountId: l.glAccountId } : {}) };
  };
  if (keep) {
    const { untyped, amountsAre } = opts.loaded!;
    return { kept: true, body: { amountsAre, lineItems: held.kept.map(({ l, type, lineNo }) => ({ ...line(l, lineNo), ...(!untyped && type ? { vatType: type } : {}) })) } };
  }
  return {
    kept: false,
    body: {
      amountsAre: held.amountsAre,
      // Not registered (as the page read it): `noVat` says the form priced no VAT, so a company that registered since the
      // page loaded is refused by the server, never typed from a stale read; `taxRate: 0` is the same statement in the
      // shape a build from before per-line VAT reads (during a switch-over or after a rollback it would otherwise price
      // the lines at its default 15%).
      ...(mode === 'none' ? { noVat: true as const, taxRate: 0 as const } : {}),
      lineItems: held.kept.map(({ l, type, lineNo }) => ({ ...line(l, lineNo), ...(mode !== 'none' && type ? { vatType: type } : {}) })),
    },
  };
}

/** A new line with no type of its own while the customer's VAT default is unknown: shown and held with no type. */
export const followsUnknownDefault = (l: TemplateFormLine, defaultUnknown: boolean | undefined): boolean =>
  Boolean(defaultUnknown) && l.vatType === undefined && !l.stored;

/** Two amounts already in whole cents, compared as such. */
const cents = (n: number): number => Math.round(n * 100);

interface ShownTemplate { loaded: LoadedTemplate | undefined; lines: readonly TemplateFormLine[]; mode: TaxMode; types: readonly LineVatTypeOrNone[]; date: string }

/** A changed template's saved total beside what its lines come to now, or null where they are the same. */
export function changedTotal(a: ShownTemplate): { notice: string } | null {
  const saved = a.loaded?.figures.total;
  if (saved === undefined || untouched(a.lines, a.mode, a.loaded, a.types)) return null;
  const { total } = formTotals(a.lines.map(billedTemplateLine), a.types, a.mode, a.date);
  return cents(total) === cents(saved) ? null
    : { notice: `Saved total ${formatMoney(saved)}; these lines come to ${formatMoney(total)}. Save Changes stores the new total.` };
}

/**
 * While an edit leaves the template untouched (see the header) and the grid would price it to other figures than stored
 * (a legacy 14% template at a 15% date, a template of a company whose VAT registration changed), the figures to SHOW
 * (the stored ones, which the save keeps) and the sentence saying so. Null when there is nothing to say.
 */
export function keptFigures(a: ShownTemplate):
  { figures: { subtotal: number; tax: number; total: number; vatLabel: string }; notice: string } | null {
  if (!untouched(a.lines, a.mode, a.loaded, a.types)) return null;
  const { figures: f, noVat, untyped } = a.loaded;
  const shown = formTotals(a.lines.map(billedTemplateLine), a.types, a.mode, a.date);
  const blocked = noVat && a.mode !== 'none';
  // A typed template charging VAT, of a company no longer registered: the run refuses it (recurringInvoiceRunVat).
  const deregistered = !untyped && a.mode === 'none' && a.loaded.lines.some((l) => l.vatType === 'standard');
  if (!blocked && !deregistered && cents(shown.subtotal) === cents(f.subtotal) && cents(shown.tax) === cents(f.tax) && cents(shown.total) === cents(f.total)) return null;
  const rate = isRatedDate(a.date) ? ` (${standardVatRatePctOn(a.date)}% on ${a.date})` : '';
  const notice = `No amount has changed, so the template keeps its stored figures (total ${formatMoney(f.total)}) when saved, not the `
    + `figures the lines would price to now${rate}. Change a quantity, price or VAT type to re-price the template.`
    + (blocked ? ' It was saved without VAT, before this company registered for VAT, so it will not run until you pick each line\'s VAT type (zero-rated included) and save.' : '')
    + (deregistered ? ' It charges VAT, but this company is no longer registered for VAT, so it will not run: edit the template and save it without VAT.' : '');
  return { figures: { subtotal: f.subtotal, tax: f.tax, total: f.total, vatLabel: vatTotalLabel({ subtotal: f.subtotal, ratePct: f.rate, vat: f.tax }) }, notice };
}
