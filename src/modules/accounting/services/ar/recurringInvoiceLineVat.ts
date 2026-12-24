/**
 * The VAT on a recurring invoice TEMPLATE's lines (per-line VAT programme, migration 1068): written to the QUOTE's
 * contract (quoteLineTax.priceQuoteLines, its refusals worded for a recurring invoice), as a sales order's are, so the
 * invoice each run mints (recurringInvoiceRunVat) carries the template's types, prices and mode.
 *
 *   type     a line `vatType` (standard, zero_rated, exempt); else the LEGACY header `taxRate` (what the old page and API
 *            callers send) read line by line: the standard rate on the template's date -> standard, 0 -> zero_rated,
 *            anything else refused; never both. Else, on an edit (recurringTemplateUnchanged.compareTemplate, `types`):
 *            on a TYPED template the type of the one stored line it is, unchanged (description, quantity and price, no
 *            other stored or sent line alike); any other line is refused by its number: a new or changed line names its
 *            type. A LEGACY template's line takes its one rate (above 0 standard, else zero_rated). Else (create) the
 *            default chain (the customer's zero-rated / exempt default, standard).
 *   price    invoiceLineVatPricing.priceInvoiceVat in `amountsAre` (exclusive | inclusive; an edit naming none keeps the
 *            stored mode), as an ordinary invoice: a new or changed line's quantity and unit price hold at most 2
 *            decimals and come to at least a cent, else refused by its number (recurringLineKey.lineProblem). A line
 *            saved with more decimals that the edit leaves as it is (compareTemplate's `left`) keeps its figures and its
 *            amount (billedLine), in the saved mode only. A typed line stores { vatType, amount = NET, taxAmount, taxRate = its
 *            type's rate }; header = the sum of the lines, tax_rate = the highest line rate.
 *   no VAT   a company not registered for VAT writes UNTYPED lines ({ description, quantity, unitPrice }), rate 0,
 *            amounts_are 'exclusive' (set: that is what tells it from a legacy template, recurringInvoiceRunVat).
 *   date     the template's next run date: the date of the invoice it mints next.
 *   edit     an edit that changes no AMOUNT (recurringTemplateUnchanged, the edit page's rule too: the quantities, unit
 *            prices, types and mode as stored, compared by value) keeps the stored figures, never re-priced; only the
 *            order and the descriptions sent are taken from it: an UNTYPED template (legacy or no-VAT) stays as it is
 *            whatever the company's registration now, a TYPED one keeps its figures across a VAT-rate change (the run
 *            prices each invoice at its own date). Any other edit prices the whole template (an untyped one is typed), and
 *            writes a line whose quantity and price are as stored as its STORED JSON with only what changed set on it: VAT
 *            is then rounded on each line, as on any invoice, where a legacy template's was rounded on their sum, so a
 *            real change can also move it by a few cents.
 *            `noVat: true` (the page re-priced the lines with no VAT) is never a keep: priced with no VAT, or refused
 *            when the company is registered now.
 *
 * Every refusal is raised before the first write: InvoiceLineVatRefusal / InvoiceVatNotRegisteredRefusal (a REST 400 with
 * its code), LineValidationError for a line (W1, named by its number), the mode and the total, RecurringInvoiceEditError
 * for a header taxRate that is not a rate.
 */
import { fmtDate } from '@/lib/fmtDate';
import { sql, type DbRow } from '@/lib/neon';
import { assertValidLines, LineValidationError, quoteAmountsAre } from './quoteLineChecks';
import { priceQuoteLines, type QuoteVatLineIn } from './quoteLineTax';
import { compareTemplate } from './recurringTemplateUnchanged';
import { billedLine, isPlainDecimal, lineProblem, templateLineKey } from './recurringLineKey';
import { shownPosition } from '@/lib/lineNumbers';
import { parseTaxRate, RecurringInvoiceEditError } from './recurringInvoiceEdit';
import { InvoiceLineVatRefusal, type DocumentLineVatType } from './invoiceLineVatTypes';
import { invoiceVatParties } from './invoiceLineVatDefaults';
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

/** How the edit writes a line: its stored element (`index`; null: a new or changed line) with the description and `fields` set. */
export interface LineWrite { index: number | null; description: string; fields?: Record<string, unknown> }

/**
 * What create / the edit write. `kept`: the edit changed no amount (recurringTemplateUnchanged), so the stored figures stay
 * put. `plan`: each line in the order sent (LineWrite), written in SQL over the stored JSON (rearrangeTemplateLines), so
 * what the edit does not change keeps its stored text; null when nothing at all changed (nothing is written). `reworded`: a
 * kept edit that describes a line differently (beyond case and spaces): what the invoices say changes, so its editor is an
 * author of them. A line's glAccountId is not edited on a kept edit (no page field edits it; the run does not read it).
 */
export interface PricedTemplate {
  kept: boolean;
  plan: LineWrite[] | null;
  reworded?: boolean;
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

/**
 * A template line's quantity and unit price must each be a plain decimal (recurringLineKey.isPlainDecimal: a number, or a
 * numeric string from an API body): a missing, blank or null one is refused as required, any other (true, '0x10', '1e3',
 * '12abc') as not a valid number, never read as Number(null) = 0 or as hex. The description is checked first, as
 * assertValidLines words it.
 */
function assertTemplateFigures(sent: readonly Record<string, unknown>[]): void {
  sent.forEach((l, i) => {
    const n = shownPosition(l.lineNo, i + 1);
    if (typeof l.description !== 'string' || l.description.trim() === '') throw new LineValidationError(`Line ${n}: description is required`);
    for (const [field, v] of [['quantity', l.quantity], ['unit price', l.unitPrice]] as const) {
      if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) throw new LineValidationError(`Line ${n}: ${field} is required and must be a number`);
      if (!isPlainDecimal(v)) throw new LineValidationError(`Line ${n}: ${field} is not a valid number`);
    }
  });
}

const keepAccount = (l: Record<string, unknown>): { glAccountId?: string } =>
  (typeof l.glAccountId === 'string' && l.glAccountId !== '' ? { glAccountId: l.glAccountId } : {});

/**
 * The template's lines and header as stored (see the header). `stored` = the template row on an edit; `date` = its next
 * run date. Throws before any write.
 */
export async function priceRecurringLines(companyId: string, args: {
  clientId: string | null; date: string; lines: unknown; taxRate?: unknown; amountsAre: unknown; stored?: DbRow;
  /** The form priced the template with no VAT (it read the company as not registered for VAT): see below. */
  noVat?: unknown;
}): Promise<PricedTemplate> {
  if (!Array.isArray(args.lines) || args.lines.length === 0) throw new LineValidationError('Add at least one line item');
  const sent = args.lines.map(rec);
  // noVat is a flag: true, false or absent. With it the form priced no VAT, so it sends no type and no rate but 0 (the
  // page sends taxRate 0 beside it, the shape a build from before per-line VAT reads as "no VAT").
  if (given(args.noVat) && typeof args.noVat !== 'boolean') throw new RecurringInvoiceEditError('noVat must be true or false');
  if (args.noVat === true && ((given(args.taxRate) && Number(args.taxRate) !== 0) || sent.some((l) => given(l.vatType)))) {
    throw new RecurringInvoiceEditError('noVat (priced with no VAT) cannot be sent with a taxRate other than 0 or a line\'s vatType');
  }
  const headerRate = given(args.taxRate) ? parseTaxRate(args.taxRate) : undefined;
  assertTemplateFigures(sent);
  const amountsAre = quoteAmountsAre(args.amountsAre);
  const lines: QuoteVatLineIn[] = sent.map((l) => ({
    description: String(l.description), quantity: Number(l.quantity), unitPrice: Number(l.unitPrice), vatType: l.vatType, taxRate: headerRate,
  }));
  const { stored } = args;
  const raw = stored ? storedLineItems(stored.line_items) : [];
  const storedMode: AmountsAre | null = stored?.amounts_are === 'inclusive' || stored?.amounts_are === 'exclusive' ? stored.amounts_are : null;
  const storedRate = Number(stored?.tax_rate ?? 0);
  const edit = stored ? compareTemplate(sent, raw, { amountsAre, storedMode, taxRate: args.noVat === true ? undefined : headerRate, storedTaxRate: storedRate }) : null;
  // A line sent with no type that is not exactly one stored line of a typed template is asked for its type, before a keep
  // too. (Not registered for VAT: no type is needed. noVat has its own refusal below.)
  const untyped = args.noVat === true ? -1 : (edit?.types.indexOf(null) ?? -1);
  // The company's VAT registration is read ONCE per save: the check below, the refusals after it and the pricing all use
  // this read, so a registration that changes in between cannot let an untyped line through the check and then price it.
  const parties = await invoiceVatParties(companyId, args.clientId);
  if (untyped >= 0 && parties.registered) {
    throw new InvoiceLineVatRefusal(`Line ${shownPosition(sent[untyped]!.lineNo, untyped + 1)}: pick the VAT type (vatType: standard, zero_rated or exempt).`);
  }
  // A line left as it was saved is not judged again; any other is held to the invoice line's rules (see the header).
  const judged = lines.flatMap((l, i) => (edit?.left[i] ? [] : [{ description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, lineNo: shownPosition(sent[i]!.lineNo, i + 1) }]));
  await assertValidLines(companyId, judged);
  for (const l of judged) {
    const problem = lineProblem(l);
    if (problem) throw new LineValidationError(`Line ${l.lineNo}: ${problem}`);
  }
  // noVat: the page re-priced the lines with no VAT, so it is never a keep (an untouched save sends no noVat).
  if (stored && edit?.unchanged && args.noVat !== true) {
    // The stored FIGURES are kept, never re-priced; the lines are written as SENT: their order and their descriptions.
    const plan = edit.matches.map((index, i) => ({ index: index!, description: lines[i]!.description }));
    const same = plan.every((p, i) => p.index === i && p.description === raw[i]!.description);
    return {
      kept: true, plan: same ? null : plan, reworded: plan.some((p, i) => templateLineKey(sent[i]!) !== templateLineKey(raw[p.index]!)),
      lineItems: plan.map((p) => ({ ...raw[p.index]!, description: p.description }) as unknown as StoredTemplateLine),
      subtotal: Number(stored.subtotal), tax: Number(stored.tax_amount), total: Number(stored.total_amount), taxRate: storedRate, amountsAre: storedMode,
    };
  }
  const { registered } = parties;
  // A NO-VAT template (saved untyped while the company was not registered) of a company registered since: what it was
  // saved as is "no VAT", not a type, so a changed edit must name each line's vatType. Filling one in, from the stored 0%
  // line or from a header taxRate (0 from a page that read the company as not registered), would bill VAT-free what the
  // run refuses to (recurringInvoiceRunVat). A legacy template's header taxRate still types its lines, as documented.
  if (registered && storedMode !== null && raw.every((l) => !given(l.vatType)) && lines.some((l) => !given(l.vatType))) {
    throw new InvoiceLineVatRefusal('This template was saved without VAT, before this company registered for VAT: '
      + 'pick each line\'s VAT type (vatType: standard, zero_rated or exempt) and save it again.');
  }
  // A form that priced the template with NO VAT read the company as not registered; if it is registered now (it
  // registered after the page loaded), the untyped lines it sends are not a choice of type: refused, not typed.
  if (registered && args.noVat === true) {
    throw new InvoiceLineVatRefusal('This company is now registered for VAT: reload the page and pick each line\'s VAT type.');
  }
  // A line sent with no type (and no header rate) takes the one compareTemplate gives it. The stored lines are not handed
  // to the shared pricing, whose own match rounds a price to cents.
  const pricedLines = registered && headerRate === undefined
    ? lines.map((l, i) => ({ ...l, vatType: l.vatType ?? edit?.types[i] })) : lines;
  const priced = await priceQuoteLines(companyId, {
    clientId: args.clientId, quoteDate: args.date, lines: pricedLines.map((l) => ({ ...l, ...billedLine(l) })), amountsAre, document: 'recurring invoice', parties,
  });
  const written = priced.lines.map((p, i) => {
    const vat = p.vatType ? { vatType: p.vatType, amount: p.amount, taxAmount: p.taxAmount ?? 0, taxRate: p.taxRate } : {};
    const { description, quantity, unitPrice } = lines[i]!;
    const index = edit?.matches[i] ?? null;
    return writtenLine(index, index === null ? { quantity, unitPrice } : raw[index]!, { description, ...vat, ...keepAccount(sent[i]!) });
  });
  return {
    kept: false, plan: written.map((w) => w.write), lineItems: written.map((w) => w.line as unknown as StoredTemplateLine),
    subtotal: priced.header.subtotal, tax: priced.header.tax, total: priced.header.total, taxRate: priced.header.taxRate,
    // An untyped template (not registered) is priced exclusive; amounts_are set is what marks it as written by this code.
    amountsAre: priced.header.amountsAre ?? 'exclusive',
  };
}

/**
 * A priced line and how it is written: its stored object (a new or changed line: its figures) with `set` on it, naming only
 * the fields that differ. A stored line now priced with no VAT is written whole: the rewrite sets fields, it removes none.
 */
function writtenLine(index: number | null, base: Record<string, unknown>, set: Record<string, unknown> & { description: string }): { line: Record<string, unknown>; write: LineWrite } {
  const dropsVat = !('vatType' in set) && ('vatType' in base || 'taxAmount' in base);
  const kept = Object.entries(base).filter(([k]) => !dropsVat || !['vatType', 'amount', 'taxAmount', 'taxRate'].includes(k));
  const line: Record<string, unknown> = { ...Object.fromEntries(kept), ...set };
  const over = dropsVat ? null : index;
  const fields = Object.fromEntries(Object.entries(line).filter(([k, v]) => k !== 'description' && (over === null || base[k] !== v)));
  return { line, write: { index: over, description: set.description, fields } };
}

/** The date an edit prices at: the next run date it leaves (the body's, else the stored one). */
export const editPricingDate = (nextRun: { value: string | null }, stored: DbRow): string =>
  nextRun.value ?? fmtDate(stored.next_run_date as Date | string);

/** The header figures a priced edit writes with its lines. */
type HeaderFigures = Pick<PricedTemplate, 'subtotal' | 'tax' | 'total' | 'taxRate' | 'amountsAre'>;

/**
 * An edit's lines (PricedTemplate.plan) written over the STORED JSON in SQL: each entry's stored element `i` (none: a new
 * or changed line) with its description `d` and fields `v` set, in the order of each entry's place `o` (ORDER BY p.o: the
 * order the plan is serialised in is never relied on), so everything else keeps its stored text. A double-encoded legacy
 * row (line_items a JSON string) has no elements to keep: it is written as `fallback`, the parsed lines. `figures`: the
 * header of a PRICED edit (a kept one leaves the header alone). Bumps the version and answers it. Company-scoped; the
 * caller holds the row lock.
 */
export async function rearrangeTemplateLines(
  companyId: string, id: string, plan: readonly { o: number; i: number | null; d: string; v?: Record<string, unknown> }[], fallback: string | null, figures?: HeaderFigures,
): Promise<number | null> {
  // The edit's one version bump is made here, with the lines (the PUT's own UPDATE leaves it): migration 1068's
  // trigger judges a write of the lines or the figures that does not bump the version.
  const rows = (await sql`
    UPDATE recurring_invoices SET line_items = CASE
      WHEN jsonb_typeof(line_items) <> 'array' THEN COALESCE(${fallback}::JSONB, line_items)
      ELSE (SELECT jsonb_agg(COALESCE(line_items -> p.i, '{}') || jsonb_build_object('description', p.d) || COALESCE(p.v, '{}') ORDER BY p.o)
            FROM jsonb_to_recordset(${JSON.stringify(plan)}::JSONB) AS p(o INT, i INT, d TEXT, v JSONB))
    END,
      subtotal = COALESCE(${figures?.subtotal ?? null}::NUMERIC, subtotal),
      tax_amount = COALESCE(${figures?.tax ?? null}::NUMERIC, tax_amount),
      total_amount = COALESCE(${figures?.total ?? null}::NUMERIC, total_amount),
      tax_rate = COALESCE(${figures?.taxRate ?? null}::NUMERIC, tax_rate),
      amounts_are = COALESCE(${figures?.amountsAre ?? null}::TEXT, amounts_are),
      version = version + 1
    WHERE id = ${id}::UUID AND company_id = ${companyId}::UUID
    RETURNING version
  `) as DbRow[];
  return rows[0] ? Number(rows[0].version) : null;
}
