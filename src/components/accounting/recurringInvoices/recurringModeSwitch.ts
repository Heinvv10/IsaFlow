/**
 * What a recurring template's page does when "Amounts are" changes. The template keeps its unit price as entered, so the
 * switch may give a price more than 2 decimals where the line needs them: 1 000 x R1.004 excluding VAT is R1 154.60,
 * which is 1 000 x R1.1546 including it (R1.15 would bill R1 150.00). Each line's AMOUNT is switched by the shared rule
 * (customer-invoices/taxModeSwitch on the line as it is priced, recurringFormVat.pricedTemplateLine, which also words
 * the refusals), then the price is the one with the fewest decimals (2 or more) that comes to it. A price switched and
 * switched back is the price it was, every decimal; a zero-rated or exempt line's price does not change.
 *
 * Pure: safe in a client bundle.
 */
import { lineVatRate } from '@/components/accounting/customer-invoices/formVat';
import { switchTaxMode, type ModeSwitch } from '@/components/accounting/customer-invoices/taxModeSwitch';
import type { TaxMode } from '@/components/accounting/customer-invoices/taxMode';
import { lineAmount } from '@/modules/accounting/services/shared/vatLineAmounts';
import { pricedTemplateLine, TEMPLATE_DECIMALS, type TemplateFormLine } from './recurringFormVat';

/** The unit price at which `quantity` comes to `amount`: `near` (the price converted) or, failing that, the amount's own. */
function priceFor(quantity: number, amount: number, near: number): number | null {
  for (const exact of [near, amount / quantity]) {
    for (let places = 2; Number.isFinite(exact) && places <= TEMPLATE_DECIMALS.unitPrice; places += 1) {
      const price = Number(exact.toFixed(places));
      if (lineAmount(quantity, price) === amount) return price;
    }
  }
  return null;
}

export function switchTemplateMode(lines: readonly TemplateFormLine[], s: ModeSwitch): { mode: TaxMode; lines: TemplateFormLine[] } | { problem: string } {
  const out = switchTaxMode(lines.map(pricedTemplateLine), s);
  if ('problem' in out) return out;
  if (!s.registered || (s.from === 'inclusive') === (s.to === 'inclusive')) return { mode: out.mode, lines: [...lines] };
  const switched = lines.map((l, i): TemplateFormLine | null => {
    const rate = lineVatRate(s.types[i] ?? null, s.date);
    if (rate === 0 || !Number.isFinite(l.unitPrice) || l.unitPrice === 0) return l;
    const amount = out.lines[i]!.unitPrice;
    const back = l.switched?.to === l.unitPrice && lineAmount(l.quantity, l.switched.from) === amount ? l.switched.from : null;
    const near = s.to === 'inclusive' ? (l.unitPrice * (100 + rate)) / 100 : (l.unitPrice * 100) / (100 + rate);
    // A quantity not entered yet has no amount to hold to: the price alone converts.
    const price = back ?? (l.quantity > 0 ? priceFor(l.quantity, amount, near) : Number(near.toFixed(2)));
    return price === null ? null : { ...l, unitPrice: price, switched: { from: l.unitPrice, to: price } };
  });
  const lost = switched.findIndex((l) => l === null);
  if (lost >= 0) return { problem: `Line ${lost + 1}: no unit price comes to the same amount at that quantity. Change its quantity or price first.` };
  return { mode: out.mode, lines: switched as TemplateFormLine[] };
}
