/**
 * The VAT on a recurring invoice TEMPLATE's lines (per-line VAT programme, migration 1068): written to the QUOTE's
 * contract (quoteLineTax.priceQuoteLines, its refusals worded for a recurring invoice), as a sales order's are, so the
 * invoice each run mints (recurringInvoiceRunVat) carries the template's types, prices and mode.
 *
 *   type     a line `vatType` (standard, zero_rated, exempt); else the LEGACY header `taxRate` (what the old page and API
 *            callers send) read line by line: the standard rate on the template's date -> standard, 0 -> zero_rated,
 *            anything else refused; never both. Else, on an edit of a TYPED template, the stored match's type
 *            (quoteEditLines: by place and content; a template line has no id); on an edit of a LEGACY template, the
 *            type of its one rate (above 0 standard, else zero_rated); else the default chain (the customer's
 *            zero-rated / exempt default, standard).
 *   price    invoiceLineVatPricing.priceInvoiceVat in `amountsAre` (exclusive | inclusive; an edit naming none keeps the
 *            stored mode), as an ordinary invoice: a new or changed line's quantity and unit price hold at most 2
 *            decimals and come to at least a cent, else refused by its number (recurringLineKey.lineProblem). A line
 *            saved with more decimals that the edit leaves as it is (oldLinesLeft) keeps its figures and its amount
 *            (billedLine), in the saved mode only. A typed line stores { vatType, amount = NET, taxAmount, taxRate = its
 *            type's rate }; header = the sum of the lines, tax_rate = the highest line rate.
 *   no VAT   a company not registered for VAT writes UNTYPED lines ({ description, quantity, unitPrice }), rate 0,
 *            amounts_are 'exclusive' (set: that is what tells it from a legacy template, recurringInvoiceRunVat).
 *   date     the template's next run date: the date of the invoice it mints next.
 *   edit     an edit that changes no AMOUNT (recurringTemplateUnchanged, the edit page's rule too: the quantities, unit
 *            prices, types and mode as stored, compared by value) keeps the stored figures, never re-priced; only the
 *            order and the descriptions sent are taken from it: an UNTYPED template (legacy or no-VAT) stays as it is
 *            whatever the company's registration now, a TYPED one keeps its figures across a VAT-rate change (the run
 *            prices each invoice at its own date). Any other edit prices the whole template (an untyped one is typed): VAT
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
import type { StoredQuote } from './quoteEditLines';
import { oldLinesLeft, templateLinesUnchanged } from './recurringTemplateUnchanged';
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

/**
 * What create / the edit write. `kept`: the edit changed no amount (recurringTemplateUnchanged), so the stored figures stay
 * put. `keptPlan`: then, null when nothing at all changed (nothing is written: the stored JSON stays byte for byte), else
 * each line in the order sent as the index of its stored line and the description sent; every other stored field of the
 * line is kept (recurring-invoices PUT rewrites only the description and the order, in SQL, so numbers keep their stored
 * text). `reworded`: a kept edit that describes a line differently (beyond case and spaces): what the invoices say
 * changes, so its editor is an author of them. A line's glAccountId is not edited on a kept edit (no page field edits it;
 * the run does not read it).
 */
export interface PricedTemplate {
  kept: boolean;
  keptPlan?: { index: number; description: string }[] | null;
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
  const stored = args.stored ? storedTemplateOf(args.stored) : undefined;
  const raw = args.stored ? storedLineItems(args.stored.line_items) : [];
  const storedMode: AmountsAre | null = args.stored?.amounts_are === 'inclusive' || args.stored?.amounts_are === 'exclusive' ? args.stored.amounts_are : null;
  const basis = { amountsAre, storedMode, taxRate: headerRate, storedTaxRate: stored?.taxRate ?? 0 };
  // A line left as it was saved is not judged again; any other is held to the invoice line's rules (see the header).
  const left = oldLinesLeft(sent, raw, { ...basis, taxRate: args.noVat === true ? undefined : headerRate });
  const judged = lines.flatMap((l, i) => (left[i] ? [] : [{ description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, lineNo: shownPosition(sent[i]!.lineNo, i + 1) }]));
  await assertValidLines(companyId, judged);
  for (const l of judged) {
    const problem = lineProblem(l);
    if (problem) throw new LineValidationError(`Line ${l.lineNo}: ${problem}`);
  }
  // noVat: the page re-priced the lines with no VAT, so it is never a keep (an untouched save sends no noVat).
  if (stored && args.noVat !== true) {
    const matches = templateLinesUnchanged(sent, raw, basis);
    if (matches) {
      // The stored FIGURES are kept, never re-priced; the lines are written as SENT: their order and their descriptions.
      const plan = matches.map((index, i) => ({ index, description: lines[i]!.description }));
      const same = plan.every((p, i) => p.index === i && p.description === raw[i]!.description);
      return {
        kept: true, keptPlan: same ? null : plan, reworded: plan.some((p, i) => templateLineKey(sent[i]!) !== templateLineKey(raw[p.index]!)),
        lineItems: plan.map((p) => ({ ...raw[p.index]!, description: p.description }) as unknown as StoredTemplateLine),
        subtotal: stored.subtotal, tax: stored.tax, total: stored.total, taxRate: stored.taxRate, amountsAre: storedMode,
      };
    }
  }
  // A NO-VAT template (saved untyped while the company was not registered) of a company registered since: what it was
  // saved as is "no VAT", not a type, so a changed edit must name each line's vatType. Filling one in, from the stored 0%
  // line or from a header taxRate (0 from a page that read the company as not registered), would bill VAT-free what the
  // run refuses to (recurringInvoiceRunVat). A legacy template's header taxRate still types its lines, as documented.
  if (args.stored?.amounts_are != null && stored?.lines.every((l) => l.vatType == null)
    && lines.some((l) => !given(l.vatType)) && (await invoiceVatParties(companyId, args.clientId)).registered) {
    throw new InvoiceLineVatRefusal('This template was saved without VAT, before this company registered for VAT: '
      + 'pick each line\'s VAT type (vatType: standard, zero_rated or exempt) and save it again.');
  }
  // A form that priced the template with NO VAT read the company as not registered; if it is registered now (it
  // registered after the page loaded), the untyped lines it sends are not a choice of type: refused, not typed.
  if (args.noVat === true && (await invoiceVatParties(companyId, args.clientId)).registered) {
    throw new InvoiceLineVatRefusal('This company is now registered for VAT: reload the page and pick each line\'s VAT type.');
  }
  // A changed edit. Only a TYPED template's lines are matched for the type a line sent without one keeps (quoteLineTax,
  // the quote's rule); a legacy or no-VAT template is never handed over as stored, so the shared "unchanged" keep can
  // never override this module's decision above. A LEGACY template's line sent with no type and no header rate takes the
  // type of the template's one rate (above 0 standard, else zero-rated), as it was priced before.
  const typedStored = stored?.lines.some((l) => l.vatType != null) ? stored : undefined;
  const legacyType = args.stored && args.stored.amounts_are == null && headerRate === undefined && args.noVat !== true
    && (await invoiceVatParties(companyId, args.clientId)).registered ? (stored!.taxRate > 0 ? 'standard' : 'zero_rated') : undefined;
  const pricedLines = legacyType ? lines.map((l) => (given(l.vatType) ? l : { ...l, vatType: legacyType })) : lines;
  // `sent` = the lines as entered, which is what a typed template's stored lines are matched against.
  const priced = await priceQuoteLines(companyId, {
    clientId: args.clientId, quoteDate: args.date, lines: pricedLines.map((l) => ({ ...l, ...billedLine(l) })), sent: pricedLines, amountsAre,
    stored: headerRate === undefined && args.noVat !== true ? typedStored : undefined, document: 'recurring invoice',
  });
  return {
    kept: false,
    lineItems: priced.lines.map((p, i): StoredTemplateLine => ({
      description: lines[i]!.description, quantity: lines[i]!.quantity, unitPrice: lines[i]!.unitPrice,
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

/**
 * A kept edit that re-orders lines or describes them differently (PricedTemplate.keptPlan): the STORED
 * JSON elements rewritten in SQL, each entry's stored element `i` with only its `description` replaced by `d`, in the
 * order of each entry's place `o` (ORDER BY p.o: the order the plan is serialised in is never relied on), so every other
 * field keeps its stored text. A double-encoded legacy row (line_items a JSON string) has no elements to keep: it is
 * written as `fallback`, the parsed lines. Bumps the version and answers it. Company-scoped; the caller holds the row lock.
 */
export async function rearrangeTemplateLines(
  companyId: string, id: string, plan: readonly { o: number; i: number; d: string }[], fallback: string | null,
): Promise<number | null> {
  // The edit's one version bump is made here, with the lines (the PUT's own UPDATE leaves it for a rearrange): migration
  // 1068's trigger judges a line write that does not bump the version.
  const rows = (await sql`
    UPDATE recurring_invoices SET line_items = CASE
      WHEN jsonb_typeof(line_items) <> 'array' THEN COALESCE(${fallback}::JSONB, line_items)
      ELSE (SELECT jsonb_agg(jsonb_set(line_items -> p.i, '{description}', to_jsonb(p.d)) ORDER BY p.o)
            FROM jsonb_to_recordset(${JSON.stringify(plan)}::JSONB) AS p(o INT, i INT, d TEXT))
    END, version = version + 1
    WHERE id = ${id}::UUID AND company_id = ${companyId}::UUID
    RETURNING version
  `) as DbRow[];
  return rows[0] ? Number(rows[0].version) : null;
}
