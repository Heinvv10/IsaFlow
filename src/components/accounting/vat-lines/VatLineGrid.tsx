/**
 * The line grid of a quote's and a sales order's modal: "Amounts are" above the lines, a VAT type per line, each line's
 * net and the totals under them (one VAT row per type). Per-line VAT is the invoice form's (customer-invoices: formVat,
 * InvoiceLineVatSelect, InvoiceSettingsRow without its currency, InvoiceTotals); the caller owns the lines, their types
 * (formVat.lineVatTypes) and the mode switch (useTaxModeSwitch), so what the grid shows is what its body sends.
 */
import { Plus, Trash2 } from 'lucide-react';
import { AmountInput } from '@/components/ui/AmountInput';
import { formatMoney as fmt } from '@/lib/money/formatMoney';
import { formLineNet, formTotals, formVatByType, lineVatWarning, type LineVatTypeOrNone } from '@/components/accounting/customer-invoices/formVat';
import { InvoiceSettingsRow } from '@/components/accounting/customer-invoices/InvoiceSettingsRow';
import { InvoiceTotals } from '@/components/accounting/customer-invoices/InvoiceTotals';
import { InvoiceLineVatSelect } from '@/components/accounting/customer-invoices/InvoiceLineVatSelect';
import type { TaxMode } from '@/components/accounting/customer-invoices/taxMode';
import type { useTaxModeSwitch } from '@/components/accounting/customer-invoices/useTaxModeSwitch';
import type { VatFormLine } from './vatLinesForm';

const inp = 'w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500 transition-colors';
const th = 'px-3 py-2 text-xs font-semibold text-ink-muted';
const ZAR = { currencyCode: 'ZAR', exchangeRate: 1 };

interface Props<L extends VatFormLine> {
  lines: L[];
  setLines: (update: (lines: L[]) => L[]) => void;
  /** A new empty line (Add line). */
  blank: () => L;
  types: readonly LineVatTypeOrNone[];
  /** The mode the grid prices in (modeSwitch.vatMode: 'none' for a company not registered for VAT). */
  mode: TaxMode;
  modeSwitch: ReturnType<typeof useTaxModeSwitch>;
  date: string;
  customerVat: string | null;
  /** The table's accessible name ("Quote line items"). */
  label: string;
  /**
   * Figures to show INSTEAD of the lines priced at `date`: a saved document an untouched save keeps as stored
   * (recurringFormVat.keptFigures). Each line's net is then not shown ('—'): priced at `date` it would not add up to them.
   */
  storedTotals?: { subtotal: number; tax: number; total: number; vatLabel: string };
  /** The lines as they are billed, where a saved line's price is not in cents (recurringLineKey.billedLine); default `lines`. */
  billed?: readonly L[];
  /** A sentence to show under a line, by the line's key. */
  lineNotes?: Readonly<Record<string, string>>;
}

/** 0.01, the column's least; none for a line billed as saved (`billed`): its saved quantity may be smaller and must not hold the form. */
const minQuantity = (l: VatFormLine, billed: VatFormLine): number | undefined => (l.quantity > 0 && billed.quantity !== l.quantity ? undefined : 0.01);

export function VatLineGrid<L extends VatFormLine>({ lines, setLines, blank, types, mode, modeSwitch, date, customerVat, label, storedTotals, billed = lines, lineNotes }: Props<L>) {
  const { subtotal, tax, total } = storedTotals ?? formTotals(billed, types, mode, date);
  const update = (key: string, patch: Partial<L>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const showVat = mode !== 'none';
  return (
    <div className="rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden">
      <div className="flex items-center justify-between px-3 py-2 border-b border-slate-100 dark:border-slate-800">
        <span className="text-sm font-medium text-slate-700 dark:text-slate-300">Line items</span>
        <button type="button" onClick={() => setLines(l => [...l, blank()])} className="text-xs text-amber-700 hover:text-amber-800 dark:text-amber-300 dark:hover:text-amber-200 flex items-center gap-1 font-semibold transition-colors"><Plus className="w-3 h-3" />Add line</button>
      </div>
      <InvoiceSettingsRow form={ZAR} currencies={[]} onChange={() => undefined} currency={false} registered={modeSwitch.registered}
        taxMode={mode} taxModes={modeSwitch.modes} taxModeProblem={modeSwitch.problem} onTaxModeChange={modeSwitch.pick} />
      {showVat && (
        <div role="status" className="px-3 empty:hidden">
          {lineVatWarning(customerVat, types) && <p className="pt-2 text-xs text-amber-700 dark:text-amber-300">{lineVatWarning(customerVat, types)}</p>}
        </div>
      )}
      <div className="overflow-x-auto">
      <table className="block md:table w-full text-sm" aria-label={label}>
        <thead className="hidden md:table-header-group bg-slate-50 dark:bg-slate-800/60"><tr>
          <th className={`${th} text-left`}>Description</th>
          <th className={`${th} text-right w-20`}>Qty</th>
          <th className={`${th} text-right w-28`}>Unit Price{mode === 'inclusive' && <span className="font-normal"> (incl. VAT)</span>}</th>
          {showVat && <th className={`${th} text-left w-40`}>VAT</th>}
          <th className={`${th} text-right w-24`}>Total{mode === 'inclusive' && <span className="font-normal"> (excl. VAT)</span>}</th>
          <th className="w-8"><span className="sr-only">Remove line</span></th>
        </tr></thead>
        <tbody className="block md:table-row-group divide-y divide-slate-100 dark:divide-slate-800">
          {lines.map((l, i) => (
            <tr key={l.key} className="group grid grid-cols-3 gap-2 p-3 md:table-row md:p-0">
              <td className="col-span-3 md:table-cell px-0 md:px-2 py-0 md:py-2"><input aria-label={`Description, line ${i + 1}`} value={l.description} onChange={e => update(l.key, { description: e.target.value } as Partial<L>)} placeholder="Item description" className={inp} aria-describedby={lineNotes?.[l.key] ? `line-note-${l.key}` : undefined} />
                {lineNotes?.[l.key] && <p id={`line-note-${l.key}`} className="mt-1 text-xs text-amber-700 dark:text-amber-300 break-words">{lineNotes[l.key]}</p>}</td>
              <td className="md:table-cell px-0 md:px-2 py-0 md:py-2"><span className="md:hidden block text-xs text-slate-600 dark:text-slate-400 mb-1">Qty</span><AmountInput aria-label={`Quantity, line ${i + 1}`} value={l.quantity} min={minQuantity(l, billed[i]!)} decimals={2} onValueChange={v => update(l.key, { quantity: v } as Partial<L>)} className={`${inp} text-right`} /></td>
              <td className="md:table-cell px-0 md:px-2 py-0 md:py-2"><span className="md:hidden block text-xs text-slate-600 dark:text-slate-400 mb-1">Unit price</span><AmountInput aria-label={`Unit price, line ${i + 1}`} value={l.unitPrice} min={0} onValueChange={v => update(l.key, { unitPrice: v } as Partial<L>)} className={`${inp} text-right`} /></td>
              {/* Below md the row is a grid: description; qty, unit price, total; then the VAT type on its own row (order-1). */}
              {showVat && <td className="col-span-3 order-1 md:order-none md:table-cell px-0 md:px-2 py-0 md:py-2"><span className="md:hidden block text-xs text-slate-600 dark:text-slate-400 mb-1">VAT type</span><InvoiceLineVatSelect label={`VAT type, line ${i + 1}`} value={types[i] ?? null} date={date} onChange={t => update(l.key, { vatType: t } as Partial<L>)} /></td>}
              <td className="md:table-cell px-0 md:px-3 py-0 md:py-2 text-right tabular-nums text-xs font-semibold text-slate-700 dark:text-slate-300"><span className="md:hidden block text-xs font-normal text-slate-600 dark:text-slate-400 mb-1">Total</span>{storedTotals ? '—' : fmt(formLineNet(billed[i]!, types[i] ?? null, mode, date))}</td>
              <td className="col-span-3 order-2 md:order-none flex justify-end md:table-cell px-0 md:px-2 py-0 md:py-2"><button type="button" aria-label={`Remove line ${i + 1}`} onClick={() => setLines(ls => (ls.length > 1 ? ls.filter((_, j) => j !== i) : ls))} className="p-1 min-h-11 min-w-11 md:min-h-0 md:min-w-0 inline-flex items-center justify-center rounded text-slate-700 dark:text-slate-300 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors"><Trash2 className="w-3.5 h-3.5" /></button></td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      <InvoiceTotals subtotal={subtotal} tax={tax} total={total} currencyCode="ZAR" date={date}
        byType={storedTotals ? [{ type: 'standard', net: subtotal, vat: tax }] : formVatByType(billed, types, mode, date)} vatLabel={storedTotals?.vatLabel} />
    </div>
  );
}
