/**
 * Recurring Invoice — Line Items section (shared between the new and edit pages): the quote and sales-order modals' grid
 * (vat-lines/VatLineGrid: "Amounts are" above the lines, a VAT type per line, each line's net and the totals with one VAT
 * row per type below them; labelled cards below md). The page owns the lines, their types and the mode switch
 * (useRecurringVatLines), so what the grid shows is what the body sends (recurringFormVat) and what the run mints.
 */
import { VatLineGrid } from '@/components/accounting/vat-lines/VatLineGrid';
import type { LineVatTypeOrNone } from '@/components/accounting/customer-invoices/formVat';
import type { TaxMode } from '@/components/accounting/customer-invoices/taxMode';
import type { useTaxModeSwitch } from '@/components/accounting/customer-invoices/useTaxModeSwitch';
import { blankTemplateLine, type keptFigures, type TemplateFormLine } from './recurringFormVat';

interface Props {
  lines: TemplateFormLine[];
  setLines: (update: (lines: TemplateFormLine[]) => TemplateFormLine[]) => void;
  types: readonly LineVatTypeOrNone[];
  mode: TaxMode;
  modeSwitch: ReturnType<typeof useTaxModeSwitch>;
  date: string;
  customerVat: string | null;
  defaultUnknown: boolean;
  /** recurringFormVat.keptFigures, on an edit: the stored figures shown instead, and the sentence saying so. */
  kept?: ReturnType<typeof keptFigures>;
  /** recurringFormVat.subCentNote, on an edit: the line it cannot save as it is, and why (shown at that line). */
  note?: { index: number; message: string } | null;
}

export function LineItemsSection({ lines, setLines, types, mode, modeSwitch, date, customerVat, defaultUnknown, kept, note }: Props) {
  const noted = note ? lines[note.index] : undefined;
  return (
    <div className="space-y-2 min-w-0">
      <VatLineGrid lines={lines} setLines={setLines} blank={blankTemplateLine} types={types} mode={mode} modeSwitch={modeSwitch}
        date={date} customerVat={customerVat} label="Recurring invoice line items" storedTotals={kept?.figures}
        lineNotes={noted && note ? { [noted.key]: note.message } : undefined} />
      {defaultUnknown && mode !== 'none' && (
        <p role="status" className="text-xs text-amber-700 dark:text-amber-300">The customer&apos;s VAT default could not be read: pick a VAT type for each new line before saving.</p>
      )}
      <p role="status" className="text-xs text-amber-700 dark:text-amber-300 empty:hidden">{kept?.notice}</p>
      <p className="text-xs text-ink-muted">Each invoice the template mints is priced at the VAT rate on its own date.</p>
    </div>
  );
}
