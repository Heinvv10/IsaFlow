/**
 * RunOvertimeSplitCell — overtime hours of an employee whose basic salary starts, ends or changes in the pay period, or whose
 * row also pays a day of an earlier one: one field for each part, with its dates and basic, and the total beside them. Nothing is saved until every part has a
 * figure (0 for none): a blank is never read as nil. Until then the cell is held, so the run is not approved without it.
 * Emptying every field removes the row. The server prices each part at its own rate.
 */
import { useState } from 'react';
import { Input } from '@/components/ui/Input';
import { useParsedField, type FieldValidity } from '@/components/ui/useParsedField';
import { parseQuantity } from '@/components/payroll/RunUnitCell';
import type { RunInputs, SplitEntry } from '@/components/payroll/useRunInputs';
import { formatDisplayDate } from '@/utils/dateFormat';
import { formatCurrency } from '@/utils/formatters';

type Stretch = NonNullable<RunInputs['units']['rates'][number]['stretches']>[number];

interface Props {
  id: string;
  employeeName: string;
  multiplier: number;
  stretches: Stretch[];
  /** The stored split, while it still fits today's salary; null: nothing stored, or it has to be entered again. */
  stored: ReadonlyArray<{ from: string; hours: number }> | null;
  quantity: number | null;
  amount: number | null;
  resetKey: number;
  /** Total hundredths of hours (null clears the row) and each priced part. */
  onCommit: (hundredths: number | null, split?: SplitEntry[]) => void;
  onRefuse: () => void;
}

function PartField({ id, label, stored, resetKey, onValue, onRefuse }: {
  id: string; label: string; stored: number | null; resetKey: number; onValue: (hundredths: number | null) => void; onRefuse: () => void;
}) {
  const field = useParsedField<number, 'unreadable' | 'above-max'>({
    value: stored, format: (h) => String(h / 100), parse: (text) => parseQuantity(text, 'overtime'), resetKey,
    onChange: (hundredths: number | null, validity: FieldValidity<'unreadable' | 'above-max'>) => {
      if (validity.valid) onValue(hundredths); else onRefuse();
    },
  });
  return (
    <Input id={id} label={label} type="text" inputMode="decimal" autoComplete="off" spellCheck={false} value={field.text} placeholder="Hours"
      error={field.error ?? undefined} className="text-right tabular-nums" onChange={(e) => field.onTextChange(e.target.value)}
      onBlur={() => field.commit()} onKeyDown={(e) => { if (e.key === 'Enter') field.commit(); }} />
  );
}

export function RunOvertimeSplitCell({ id, employeeName, multiplier, stretches, stored, quantity, amount, resetKey, onCommit, onRefuse }: Props) {
  const storedOf = (from: string) => {
    const hours = stored?.find((s) => s.from === from)?.hours;
    return hours == null ? null : Math.round(hours * 100);
  };
  // What was typed since the row was last read; a part not in it shows, and counts as, what is stored.
  const [typed, setTyped] = useState<Record<string, number | null>>({});
  const priced = stretches.flatMap((s) => (s.basic == null ? [] : [{ from: s.from, to: s.to, basic: s.basic }]));

  const enter = (from: string, hundredths: number | null) => {
    const next = { ...typed, [from]: hundredths };
    setTyped(next);
    const values = priced.map((s) => (s.from in next ? next[s.from]! : storedOf(s.from)));
    if (values.every((v) => v == null)) { onCommit(null); return; }
    if (values.some((v) => v == null)) { onRefuse(); return; }
    const parts = priced.map((s, i) => ({ ...s, hours: values[i]! / 100 }));
    onCommit((values as number[]).reduce((t, v) => t + v, 0), parts);
  };

  return (
    <fieldset className="w-48 min-w-48 space-y-2 [&_label]:sr-only">
      <legend className="sr-only">{`Overtime hours at ${multiplier}x by part of the pay period, ${employeeName}`}</legend>
      {stretches.map((s, i) => {
        const dates = s.earlier ? `${formatDisplayDate(s.from)} (earlier period)` : `${formatDisplayDate(s.from)} to ${formatDisplayDate(s.to)}`;
        return (
          <div key={s.from} className="space-y-1">
            <p className="text-xs text-[var(--ff-text-secondary)] tabular-nums">
              {dates}: {s.basic == null ? 'no basic salary, nothing can be priced' : `basic ${formatCurrency(s.basic)}`}
            </p>
            {s.basic != null && (
              <PartField id={`${id}-${i}`} label={`Overtime hours at ${multiplier}x, ${employeeName}, ${dates}`} stored={storedOf(s.from)}
                resetKey={resetKey} onValue={(h) => enter(s.from, h)} onRefuse={onRefuse} />
            )}
          </div>
        );
      })}
      <p className="text-xs font-medium text-[var(--ff-text-primary)] tabular-nums">
        {quantity == null || amount == null ? 'Enter hours for each part (0 for none)'
          : stored ? `Total ${quantity} h, ${formatCurrency(amount)} paid`
            : `${quantity} h, ${formatCurrency(amount)} stored as one total: enter the hours for each part`}
      </p>
    </fieldset>
  );
}
