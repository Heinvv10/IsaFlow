/**
 * RunUnitCell — one employee's overtime hours, or travel km and the rate a km, on the pay-run review grid (wave 6 RI).
 * Parsed once, on blur or Enter (useParsedField), as RunHoursCell: whole or to two decimals, "7,5" read as 7.5. The cell
 * sends the quantity (and, for travel, the rate a km); the server prices it and the echo under the cell is what it stored.
 * Hundredths in, hundredths out. A travel row commits only with both its km and its rate, and sends what the two boxes show:
 * a box the stored row does not differ from follows it, and a failed save puts both back. Emptying the km or entering 0
 * keeps the rate for the next km; km with no rate say so and hold approval.
 */
import { useEffect, useState } from 'react';
import { Input } from '@/components/ui/Input';
import { MoneyField } from '@/components/ui/MoneyField';
import { useParsedField, type FieldValidity, type ParseOutcome } from '@/components/ui/useParsedField';
import { formatCurrency } from '@/utils/formatters';
import { travelRateCents } from '@/modules/accounting/services/payroll/payrollTravelRate';
import type { CellHold } from '@/components/payroll/useRunInputs';

type Code = 'unreadable' | 'above-max';
type Kind = 'overtime' | 'travel';
/** What an input last gave: a figure, empty, or text the field refused (nothing is sent with that one). */
type Entry = number | null | 'refused';
interface Entered { km?: Entry; rate?: Entry }
const MAX: Record<Kind, number> = { overtime: 744, travel: 99_999.99 };
const NOUN: Record<Kind, string> = { overtime: 'hours', travel: 'km' };

function parseQuantity(text: string, kind: Kind): ParseOutcome<number, Code> {
  const t = text.trim();
  if (t === '') return { ok: true, value: null };
  if (!/^\d{1,6}([.,]\d{1,2})?$/.test(t)) return { ok: false, code: 'unreadable', reason: `Enter ${NOUN[kind]} as a number, like 7.5.` };
  const hundredths = Math.round(Number(t.replace(',', '.')) * 100);
  if (hundredths > Math.round(MAX[kind] * 100)) return { ok: false, code: 'above-max', reason: `At most ${MAX[kind]} ${NOUN[kind]}.` };
  return { ok: true, value: hundredths };
}

interface Props {
  id: string;
  kind: Kind;
  /** The accessible name, e.g. "Overtime hours at 1.5x, Thandi Mokoena". */
  label: string;
  /** The stored quantity and the amount the server priced it at. */
  quantity: number | null;
  amount: number | null;
  /** Overtime: the hourly rate it is priced at (null: it cannot be priced) and the multiplier. */
  hourlyRate?: number | null;
  multiplier?: number;
  resetKey: number;
  /** A save of this cell is running or queued: what was typed stays until it is answered. */
  saving: boolean;
  /** Travel: km recorded this tax year to this month (shown only; tax does not turn on distance). */
  kmThisTaxYear?: number | null;
  /** Hundredths of hours or km (null clears the row), and for travel the rate a km in cents. */
  onCommit: (hundredths: number | null, rateCents: number | null) => void;
  /** The hook's `hold`, and this cell's key there: what the boxes hold that is not sent. */
  holdKey: string;
  onHold: (key: string, why: CellHold | null) => void;
}

export function RunUnitCell({ id, kind, label, quantity, amount, hourlyRate, multiplier, resetKey, saving, kmThisTaxYear, onCommit, holdKey, onHold }: Props) {
  const stored = quantity == null ? null : Math.round(quantity * 100);
  const storedRate = quantity != null && amount != null ? travelRateCents(quantity, amount) : null;
  // What was typed and the stored row does not carry yet: km waiting for its rate, or a save not yet answered.
  const [entered, setEntered] = useState<Entered>({});
  const [seen, setSeen] = useState({ stored, storedRate, resetKey, saving });
  if (seen.stored !== stored || seen.storedRate !== storedRate || seen.resetKey !== resetKey || seen.saving !== saving) {
    setSeen({ stored, storedRate, resetKey, saving });
    if (seen.resetKey !== resetKey) setEntered({});
    else if (!saving) {
      setEntered((e) => {
        const next = { ...e };
        // The km box is rewritten when the stored figure changes, so what was typed there is no longer on screen.
        if (seen.stored !== stored) delete next.km;
        // As the km: a stored rate that changes takes the box. With no stored rate (row cleared, 0 km) the box keeps it.
        if (next.rate === storedRate || (storedRate != null && seen.storedRate !== storedRate)) delete next.rate;
        return next;
      });
    }
  }
  const km = entered.km !== undefined ? entered.km : stored;
  const rate = entered.rate !== undefined ? entered.rate : storedRate;
  const field = useParsedField<number, Code>({
    value: stored, format: (h) => String(h / 100), parse: (text) => parseQuantity(text, kind), resetKey,
    onChange: (hundredths: number | null, validity: FieldValidity<Code>) => {
      if (!validity.valid) { setEntered((e) => ({ ...e, km: 'refused' })); return; }
      // Emptied or 0 km: the stored row loses its rate, so the box's own is kept.
      setEntered((e) => ({ ...e, km: hundredths, ...(!hundredths && typeof rate === 'number' ? { rate } : {}) }));
      if (kind === 'overtime') onCommit(hundredths, null);
      else if (hundredths == null) onCommit(null, rate === 'refused' ? null : rate);
      else if (rate != null && rate !== 'refused') onCommit(hundredths, rate);
    },
  });
  const noRate = kind === 'travel' && typeof km === 'number' && rate === null && (entered.km !== undefined || entered.rate !== undefined);
  const held: CellHold | null = entered.km === 'refused' || entered.rate === 'refused' ? 'refused' : noRate ? 'rate' : null;
  useEffect(() => {
    if (!held) return undefined;
    onHold(holdKey, held);
    return () => onHold(holdKey, null);
  }, [held, holdKey, onHold]);
  // A stored overtime row whose employee has since lost the hourly rate stays editable, so it can be cleared (empty the cell);
  // a new figure is refused by the server until the rate is set (post-merge review of #1580, L1).
  const helper = amount != null && quantity != null
    ? (kind === 'overtime' && hourlyRate == null ? `${formatCurrency(amount)} paid; no hourly rate: empty to remove, or set the rate to change it` : `${formatCurrency(amount)} paid`)
    : kind === 'overtime' ? (hourlyRate == null ? 'No hourly rate: set it on the employee page' : `${formatCurrency(hourlyRate)} an hour x ${multiplier}`)
      : 'Enter km and the rate a km';
  return (
    <div className="w-40 min-w-40 space-y-1 [&_label]:sr-only">
      <Input id={id} label={label} type="text" inputMode="decimal" autoComplete="off" spellCheck={false}
        value={field.text} placeholder="0" error={field.error ?? undefined} helperText={helper} className="text-right tabular-nums"
        onChange={(e) => field.onTextChange(e.target.value)} onBlur={() => field.commit()}
        onKeyDown={(e) => { if (e.key === 'Enter') field.commit(); }} />
      {kind === 'travel' && (
        <MoneyField id={`${id}-rate`} label={`Rate a km, ${label}`} value={rate === 'refused' ? null : rate} resetKey={resetKey} placeholder="Rate a km" echoSuffix=" a km"
          error={noRate ? 'Enter the rate a km' : undefined}
          onChange={(cents, validity) => {
            if (!validity.valid) { setEntered((e) => ({ ...e, rate: 'refused' })); return; }
            setEntered((e) => ({ ...e, rate: cents }));
            if (cents != null && km != null && km !== 'refused') onCommit(km, cents);
          }} />
      )}
      {kind === 'travel' && kmThisTaxYear != null && (
        <p className="text-xs text-[var(--ff-text-secondary)] tabular-nums">{kmThisTaxYear.toLocaleString('en-ZA')} km this tax year</p>
      )}
    </div>
  );
}
