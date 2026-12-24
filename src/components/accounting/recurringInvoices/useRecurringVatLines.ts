/**
 * The per-line VAT state both recurring invoice pages (new, edit) share: the lines, the "Amounts are" mode, each line's
 * resolved VAT type (the customer's default chain, read from the customer's OWN record: useCustomerLookup) and the mode
 * switch (useTaxModeSwitch: No VAT for a company not registered for VAT; refused while a line's saved quantity or price
 * holds more than 2 decimals, which the switch would have to change). A new line that would follow a customer default
 * that could not be read shows no type ("Choose…") and holds Save (recurringFormVat.followsUnknownDefault); while the
 * default is being read, Save waits only if such a line exists.
 */
import { useState } from 'react';
import { useCustomerLookup } from '@/components/accounting/customer-invoices/useCustomerLookup';
import { lineVatTypes } from '@/components/accounting/customer-invoices/formVat';
import { useTaxModeSwitch } from '@/components/accounting/customer-invoices/useTaxModeSwitch';
import type { TaxMode } from '@/components/accounting/customer-invoices/taxMode';
import { followsUnknownDefault, type TemplateFormLine } from './recurringFormVat';
import { isWide } from '@/modules/accounting/services/ar/recurringLineKey';

export function useRecurringVatLines(a: { clientId: string; date: string; lines: TemplateFormLine[]; setLines: (update: TemplateFormLine[] | ((l: TemplateFormLine[]) => TemplateFormLine[])) => void;
  taxMode: TaxMode; setTaxMode: (mode: TaxMode) => void }) {
  const lookup = useCustomerLookup(a.clientId, 'Could not read the customer\'s VAT default');
  const defaultUnknown = Boolean(a.clientId) && !lookup.pending && lookup.defaults?.known !== true;
  const customerVat = lookup.defaults?.known ? lookup.defaults.vatType : null;
  const types = lineVatTypes(a.lines, customerVat).map((t, i) => (followsUnknownDefault(a.lines[i]!, defaultUnknown) ? null : t));
  const shared = useTaxModeSwitch({ lines: a.lines, setLines: a.setLines, taxMode: a.taxMode, setTaxMode: a.setTaxMode, types, date: a.date });
  const [asked, setAsked] = useState(false);
  const wide = a.lines.findIndex(isWide);
  const modeSwitch = {
    ...shared,
    pick: (mode: TaxMode) => { const holds = wide >= 0 && mode !== shared.vatMode; setAsked(holds); if (!holds) shared.pick(mode); },
    problem: asked && wide >= 0 ? `Line ${wide + 1} has a quantity or price with more than 2 decimals. Enter it again with 2 decimals before you change this.` : shared.problem,
  };
  // Save waits for the customer's default only when a line would follow it: a NEW line with no type of its own (a saved
  // line always carries one), so a save that adds no line is never held up by the lookup.
  const pending = lookup.pending && a.lines.some((l) => l.vatType === undefined && !l.stored);
  return { types, modeSwitch, mode: modeSwitch.vatMode, customerVat, defaultUnknown, pending };
}
