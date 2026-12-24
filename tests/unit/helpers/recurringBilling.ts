/**
 * A recurring invoice template from the edit page to the invoice its next run bills, with the real page model
 * (recurringFormVat), the real save pricing (recurringInvoiceLineVat) and the real run pricing (recurringInvoiceRunVat,
 * and the legacy arm's recurringInvoiceTemplate); only the database read is the test's (mock '@/lib/neon').
 * `previousRelease` is the oracle: what the release before per-line VAT billed, written out here, never imported.
 */
import { lineVatTypes } from '@/components/accounting/customer-invoices/formVat';
import type { TaxMode } from '@/components/accounting/customer-invoices/taxMode';
import { loadedTemplate, templateLinesBody, type TemplateFormLine } from '@/components/accounting/recurringInvoices/recurringFormVat';
import { priceRecurringLines } from '@/modules/accounting/services/ar/recurringInvoiceLineVat';
import { recurringRunVat } from '@/modules/accounting/services/ar/recurringInvoiceRunVat';
import { assertAggregateAgrees, deriveTotals, parseLineItems } from '@/modules/accounting/services/ar/recurringInvoiceTemplate';

export const DATE = '2026-12-01';
export interface Row { line_items: Record<string, unknown>[]; subtotal: number; tax_amount: number; total_amount: number; tax_rate: number; amounts_are: 'exclusive' | 'inclusive' | null; client_id: string }
export interface Billed { subtotal: number; tax: number; total: number }

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** The previous release's run: each line's quantity x price rounded once, then VAT on their sum at the header's rate. */
export function previousRelease(lines: readonly Record<string, unknown>[], rate: number): Billed {
  const subtotal = round2(lines.reduce((s, l) => s + round2(Number(l.quantity) * Number(l.unitPrice)), 0));
  const tax = round2(subtotal * (rate / 100));
  return { subtotal, tax, total: round2(subtotal + tax) };
}

/** A legacy template as the previous release stored it: the lines as sent, no amounts mode. */
export function legacyRow(lines: Record<string, unknown>[], rate = 15): Row {
  const b = previousRelease(lines, rate);
  return { line_items: lines, subtotal: b.subtotal, tax_amount: b.tax, total_amount: b.total, tax_rate: rate, amounts_are: null, client_id: 'c1' };
}

type Priced = Awaited<ReturnType<typeof priceRecurringLines>>;
const rowOf = (p: Priced): Row => ({
  line_items: JSON.parse(JSON.stringify(p.lineItems)) as Record<string, unknown>[], subtotal: p.subtotal, tax_amount: p.tax, total_amount: p.total,
  tax_rate: p.taxRate, amounts_are: p.amountsAre, client_id: 'c1',
});

/** A template created through the API, or (`stored`) edited through it. */
export const createRow = async (lines: Record<string, unknown>[], extra: { amountsAre?: string; taxRate?: number; stored?: Row } = {}): Promise<Row> =>
  rowOf(await priceRecurringLines('co', { clientId: 'c1', date: DATE, lines, amountsAre: extra.amountsAre, taxRate: extra.taxRate, stored: extra.stored && { ...extra.stored } }));

export interface PageState { lines: TemplateFormLine[]; mode: TaxMode }

/** Opens the template on the edit page, applies `change` and saves: the row as then stored. */
export async function editRow(row: Row, change: (s: PageState) => PageState = (s) => s, opts: { registered?: boolean; date?: string } = {}): Promise<Row> {
  const loaded = loadedTemplate({ lineItems: row.line_items, amountsAre: row.amounts_are, taxRate: row.tax_rate, subtotal: row.subtotal, taxAmount: row.tax_amount, totalAmount: row.total_amount });
  const { lines, mode } = change({ lines: loaded.lines, mode: opts.registered === false ? 'none' : loaded.mode });
  const date = opts.date ?? DATE;
  const built = templateLinesBody(lines, mode, lineVatTypes(lines, null), date, { loaded });
  if ('problem' in built) throw new Error(`held: ${built.problem}`);
  const body = JSON.parse(JSON.stringify(built.body)) as typeof built.body;
  const p = await priceRecurringLines('co', { clientId: 'c1', date, lines: body.lineItems, taxRate: body.taxRate, amountsAre: body.amountsAre, noVat: body.noVat, stored: { ...row } });
  return rowOf(p);
}

/** What the template's next run bills. */
export async function bill(row: Row): Promise<Billed> {
  const vat = await recurringRunVat('co', 'ri-1', { ...row }, DATE);
  if (vat.kind === 'priced') return { subtotal: vat.header.subtotal, tax: vat.header.tax, total: vat.header.total };
  const lines = parseLineItems('ri-1', row.line_items);
  const t = deriveTotals(lines, row.tax_rate);
  assertAggregateAgrees('ri-1', t, { ...row }, lines.length);
  return { subtotal: t.subtotal, tax: t.taxAmount, total: t.totalAmount };
}
