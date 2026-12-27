/**
 * RunHolidayPanel — a salaried employee's work on a public holiday, one entry a holiday date (payrollHolidayPay; BCEA
 * s18(2)(b), s18(3)). The salary already pays an ordinary day, so the panel shows, BEFORE saving, only what will be added
 * and what it is made of; the server works the figure out again and stores it. "Ordinary working day" starts as yes on
 * Monday to Friday and can be changed.
 */
import { useEffect, useState } from 'react';
import { AutosaveStatus } from '@/components/ui/AutosaveStatus';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { holidayKey, type RowSave, type RunInputs } from '@/components/payroll/useRunInputs';
import type { RunDetail } from '@/components/payroll/useRunDetail';
import {
  describeHolidayPay, isSunday, isWeekday, publicHolidaysBetween, salariedHolidayPay, sundayPayNote,
} from '@/modules/accounting/services/payroll/payrollHolidayPay';
import { formatDisplayDate } from '@/utils/dateFormat';
import { formatCurrency } from '@/utils/formatters';

interface Props {
  holiday: RunInputs['holiday'];
  /** Employee id to the name on the run's lines; a row of someone not on them carries its own. */
  names: ReadonlyMap<string, string>;
  saves: Record<string, RowSave>;
  resets: Record<string, number>;
  /** `hoursWorked` null removes the entry. */
  onCommit: (employeeId: string, date: string, hoursWorked: number | null, ordinaryDay: boolean) => void;
}

const LABEL = 'mb-1 text-xs font-normal text-[var(--ff-text-secondary)]';
const NOTE = 'text-xs text-[var(--ff-text-secondary)]';

/** Hours as typed ("7,5" is 7.5): above 0 and at most 24, to two decimals; null otherwise. */
function parseHours(text: string): number | null {
  const t = text.trim().replace(',', '.');
  const hours = /^\d{1,2}(\.\d{1,2})?$/.test(t) ? Number(t) : NaN;
  return hours > 0 && hours <= 24 ? hours : null;
}

/** A final run takes no more entries: holiday work found after it goes on a correction. Monthly regular runs with a holiday only. */
export function RunHolidayFinalNote({ run }: { run: Pick<RunDetail, 'status' | 'payFrequency' | 'runKind' | 'periodMonth' | 'periodYear'> }) {
  const month = `${run.periodYear}-${String(run.periodMonth).padStart(2, '0')}`;
  const final = run.status === 'approved' || run.status === 'paid';
  if (!final || (run.payFrequency ?? 'monthly') !== 'monthly' || run.runKind === 'off_cycle') return null;
  if (publicHolidaysBetween(`${month}-01`, `${month}-31`).length === 0) return null;
  return <p className={`${NOTE} rounded-lg border border-[var(--ff-border-primary)] px-4 py-2`}>This run is final. Public holiday work found now goes on a correction, not on this run.</p>;
}

export function RunHolidayPanel({ holiday, names, saves, resets, onCommit }: Props) {
  const [employeeId, setEmployeeId] = useState('');
  const [date, setDate] = useState('');
  const [typed, setTyped] = useState<string | null>(null);
  const [picked, setPicked] = useState<boolean | null>(null);
  const nameOf = (id: string) => names.get(id) ?? holiday.rows.find((r) => r.employeeId === id)?.employeeName ?? 'Unnamed employee';

  const employee = holiday.employees.find((e) => e.employeeId === employeeId);
  const rowOf = (id: string, day: string) => holiday.rows.find((r) => r.employeeId === id && r.date === day);
  const row = rowOf(employeeId, date);
  const key = holidayKey(employeeId, date);
  const reset = resets[key];
  const held = row ? `${row.hoursWorked}|${row.ordinaryDay}` : null;
  // What was typed gives way to what is stored once that changes: after a save, or when a failed one is re-read.
  useEffect(() => { setTyped(null); setPicked(null); }, [employeeId, date, held, reset]);

  const dates = holiday.dates.filter((d) => !employee || rowOf(employeeId, d) || (d >= employee.startDate && (!employee.endDate || d <= employee.endDate)));
  const text = typed ?? (row ? String(row.hoursWorked) : '');
  const hours = parseHours(text);
  const ordinaryDay = picked ?? row?.ordinaryDay ?? (date ? isWeekday(date) : true);

  // The rate is the chosen day's: the basic salary in force on it.
  const rate = employee && date ? employee.hourlyRates[date] ?? null : null;

  const blocked = !employee ? null
    : holiday.componentId == null && !row ? 'Add one active overtime earning (code 3607) to record public holiday work on.'
      : employee.dayHours == null ? 'Set their hours a day on the employee page: it is the length of the day their salary already pays.'
        : date && rate == null ? 'No hourly rate can be worked out for that day: set their hours a week and a Basic Salary in force on it on the employee page.'
          : null;
  const work = !blocked && employee?.dayHours != null && rate != null && hours != null ? { hoursWorked: hours, dayHours: employee.dayHours, ordinaryDay } : null;
  const pay = work && rate != null ? salariedHolidayPay(work, rate) : null;
  const ready = pay != null && date !== '' && saves[key]?.state !== 'saving';

  return (
    <section aria-label="Public holiday work" className="border-b border-[var(--ff-border-primary)] px-4 py-3 space-y-3">
      <div>
        <h3 className="text-sm font-semibold text-[var(--ff-text-primary)]">Public holiday work (salaried staff)</h3>
        <p className={NOTE}>
          Their salary already pays an ordinary day on a public holiday. Enter the hours they worked: only what is owed on top is added.
          Do not also enter those hours at 2x.
        </p>
      </div>
      {holiday.employees.length > 0 && (<>
        <div className="flex flex-wrap items-end gap-x-6 gap-y-2">
          <div className="w-64">
            <Select label="Employee who worked" labelClassName={LABEL} placeholder="Choose an employee" value={employeeId || null}
              onChange={(v) => { if (v) setEmployeeId(v); }} options={holiday.employees.map((e) => ({ value: e.employeeId, label: nameOf(e.employeeId) }))} />
          </div>
          <div className="w-48">
            <Select label="Public holiday" labelClassName={LABEL} placeholder="Choose a date" value={date || null}
              onChange={(v) => { if (v) setDate(v); }} options={dates.map((d) => ({ value: d, label: formatDisplayDate(d) }))} />
          </div>
          <div className="w-32">
            <Input label="Hours worked" type="text" inputMode="decimal" autoComplete="off" value={text}
              error={text.trim() !== '' && hours == null ? 'Above 0, at most 24.' : undefined} onChange={(e) => setTyped(e.target.value)} />
          </div>
          <div className="w-56">
            <Select label="A day they ordinarily work?" labelClassName={LABEL} value={ordinaryDay ? 'yes' : 'no'}
              onChange={(v) => { if (v) setPicked(v === 'yes'); }} options={[{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }]} />
          </div>
          <Button type="button" size="sm" disabled={!ready} onClick={() => { if (work) onCommit(employeeId, date, work.hoursWorked, work.ordinaryDay); }}>
            {row ? 'Update holiday work' : 'Add holiday work'}
          </Button>
        </div>
        <div aria-live="polite" className="space-y-1">
          {blocked && <p className="text-sm text-amber-700 dark:text-amber-400">{blocked}</p>}
          {work && pay && rate != null && (
            <p className="text-sm text-[var(--ff-text-primary)] tabular-nums">
              Adds {formatCurrency(pay.amountCents / 100)}. {describeHolidayPay(work)}, at {formatCurrency(rate)} an hour.
            </p>
          )}
          {employee && date && !ordinaryDay && isSunday(date) && <p className="text-sm text-amber-700 dark:text-amber-400">{sundayPayNote(date)}</p>}
          {work && employee?.aboveThreshold && !work.ordinaryDay && (
            <p className="text-sm text-amber-700 dark:text-amber-400">
              They earn above the BCEA earnings threshold, so s18(3) does not apply to a day they do not ordinarily work. Add this only if the contract or policy says so.
            </p>
          )}
        </div>
      </>)}
      {saves[key] && <AutosaveStatus state={saves[key].state} savedAt={saves[key].savedAt} errorMessage={saves[key].message} />}
      {/* A removal's own outcome: its row is not the one chosen above. */}
      {holiday.rows.map((r) => {
        const k = holidayKey(r.employeeId, r.date);
        const save = k !== key ? saves[k] : undefined;
        return save ? <AutosaveStatus key={k} state={save.state} savedAt={save.savedAt} errorMessage={save.message} /> : null;
      })}
      {holiday.rows.length > 0 && (
        <ul aria-label="Public holiday work on this run" className="divide-y divide-[var(--ff-border-primary)]">
          {holiday.rows.map((r) => (
            <li key={`${r.employeeId}|${r.date}`} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
              <span className="text-[var(--ff-text-secondary)] tabular-nums">
                <span className="font-medium text-[var(--ff-text-primary)]">{nameOf(r.employeeId)}</span>
                {' '}{formatDisplayDate(r.date)}: {r.hoursWorked.toFixed(2)} h worked, {formatCurrency(r.amount)} added
                {' '}({r.hoursOnTop.toFixed(2)} h; {r.ordinaryDay ? 'an ordinary working day' : 'not a day they ordinarily work'})
              </span>
              <Button type="button" variant="ghost" size="sm" aria-label={`Remove public holiday work, ${nameOf(r.employeeId)}, ${formatDisplayDate(r.date)}`}
                onClick={() => onCommit(r.employeeId, r.date, null, r.ordinaryDay)}>
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
