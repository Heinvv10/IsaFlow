/**
 * The sales-order modal's per-line VAT and request body (migration 1063): the quote modal's model (vat-lines/
 * vatLinesForm, the invoice form's formVat), mapped to the order route's shape (salesOrderLineVat on the server).
 *
 *   Excluding VAT  the typed price, amounts_are 'exclusive', each line's vat_type, never a tax_rate;
 *   Including VAT  the typed (gross) price UNCHANGED, amounts_are 'inclusive', each line's vat_type;
 *   No VAT         (a company not registered for VAT) untyped lines, 'exclusive', tax_rate 0 on every line.
 * A line with no type of its own takes the customer's default chain (formVat.lineVatType), so a zero-rated / exempt
 * customer's lines are sent as that, never forced standard. The modal never sends tax_rate 15.
 *
 * EDIT (a draft order): each stored line keeps its `id` and is sent with its stored type, so an edit that changes
 * nothing keeps the stored figures (salesOrderLineVat.typedLinesUnchanged). A LEGACY line (no stored type) shows the
 * type its rate reads as (above 0 standard, else zero-rated) and is sent WITHOUT a type while it is left at that, so a
 * notes-only edit of a legacy order keeps its lines as stored (legacyLinesUnchanged); picking another type sends it.
 *
 * Pure: safe in a client bundle.
 */
import { heldVatLines, type VatFormLine } from '@/components/accounting/vat-lines/vatLinesForm';
import { asLineVatType, type LineVatType, type LineVatTypeOrNone } from '@/components/accounting/customer-invoices/formVat';
import { isRatedDate, standardVatRatePctOn } from '@/lib/vat/standardRate';
import type { TaxMode } from '@/components/accounting/customer-invoices/taxMode';
import type { AmountsAre } from '@/modules/accounting/services/ar/invoiceLineVatPricing';

export interface OrderFormLine extends VatFormLine {
  /** The stored line's id, on an edit. */
  id?: string;
  /** A stored LEGACY line: the type its rate reads as (sent as no type while the line keeps it). */
  legacyType?: LineVatType;
}

/** Every header field an edit writes, shown or not: a field left out of the form would be sent empty and cleared. */
export interface OrderFormHeader {
  customer_id: string; order_date: string; delivery_date: string; reference: string; notes: string;
  /** Not shown in the modal; carried so an edit sends the stored value back unchanged (review round 2, M1). */
  internal_notes: string;
}

export interface OrderItemPayload {
  id?: string; description: string; quantity: number; unit_price: number; lineNo: number; vat_type?: LineVatType; tax_rate?: 0;
}

export type OrderBody = OrderFormHeader & { amounts_are: AmountsAre; items: OrderItemPayload[] };

/** A stored order line as getSalesOrder returns it. */
export interface StoredOrderItem { id: string; description: string; quantity: number; unitPrice: number; taxRate: number; vatType: string | null }

let seq = 0;
export const blankOrderLine = (): OrderFormLine => ({ key: `so${++seq}`, description: '', quantity: 1, unitPrice: 0 });

/** A draft order's stored lines as the edit form starts them (see the header). */
export function orderFormLines(items: readonly StoredOrderItem[]): OrderFormLine[] {
  if (items.length === 0) return [blankOrderLine()];
  return items.map((i) => {
    const own = asLineVatType(i.vatType);
    const legacyType: LineVatType | undefined = i.vatType == null ? (Number(i.taxRate) > 0 ? 'standard' : 'zero_rated') : undefined;
    return { key: `so${++seq}`, id: i.id, description: i.description, quantity: i.quantity, unitPrice: i.unitPrice, vatType: own ?? legacyType, legacyType };
  });
}

/**
 * The body Create / Save sends, or the sentence saying why there is none yet (the modal shows it; nothing is sent).
 * `defaultUnknown`: the customer's VAT default could not be read, so a line that follows it (no type of its own, not a
 * stored line) is sent with NO type and the server applies the customer's default, never a guessed standard.
 */
export function orderBody(form: OrderFormHeader, lines: readonly OrderFormLine[], mode: TaxMode, types: readonly LineVatTypeOrNone[],
  opts: { defaultUnknown?: boolean } = {}): { body: OrderBody } | { problem: string } {
  if (!form.customer_id) return { problem: 'Select a customer' };
  const held = heldVatLines(lines, mode, types, form.order_date, 'order');
  if ('problem' in held) return held;
  return {
    body: {
      ...form, amounts_are: held.amountsAre,
      items: held.kept.map(({ l, type, lineNo }) => ({
        ...(l.id ? { id: l.id } : {}),
        description: l.description, quantity: l.quantity, unit_price: l.unitPrice, lineNo,
        ...(mode === 'none' ? { tax_rate: 0 as const } : type && !(l.legacyType && type === l.legacyType) && !(opts.defaultUnknown && l.vatType === undefined) ? { vat_type: type } : {}),
      })),
    },
  };
}

const rateOn = (date: string): number | null => (isRatedDate(date) ? standardVatRatePctOn(date) : null);
const sameLine = (a: OrderFormLine, b: OrderFormLine): boolean =>
  a.id === b.id && a.description === b.description && a.quantity === b.quantity && a.unitPrice === b.unitPrice && a.vatType === b.vatType;

/**
 * Said when an edit moves the order date across a change of the VAT rate but leaves every line and the mode as loaded:
 * the server keeps the stored figures (salesOrderLineVat: an unchanged edit is never re-priced), while the grid prices at
 * the new date's rate. Null otherwise.
 */
export function keptFiguresNotice(a: {
  storedDate: string; date: string; loaded: readonly OrderFormLine[]; lines: readonly OrderFormLine[]; loadedMode: TaxMode; mode: TaxMode;
}): string | null {
  const [was, now] = [rateOn(a.storedDate), rateOn(a.date)];
  if (was === null || now === null || was === now || a.mode !== a.loadedMode) return null;
  if (a.lines.length !== a.loaded.length || a.lines.some((l, i) => !sameLine(l, a.loaded[i]!))) return null;
  return `The lines are unchanged, so the order keeps its stored figures at ${was}% VAT when saved; the totals shown use `
    + `the ${now}% rate on ${a.date}. Edit a line to re-price the order at ${now}%.`;
}
