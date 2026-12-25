/**
 * PayRunReviewGrid — a draft or calculated run's lines with editable once-off columns
 * (master plan wave 3, R; M5). Each column is bound to one component picked above the
 * table. A cell commits on blur or Enter (MoneyField), one PUT per commit; the server
 * recalculates in that request and its lines replace what is on screen. The grid never
 * computes PAYE or net. With no deduction editable there is no deduction column at all.
 *
 * The earning column opens on overtime or commission, never on Basic Salary: a once-off
 * typed there pays on top of the salary. It has no default when neither exists. What
 * the run pays every month on the component shows under the cell, for the same reason.
 *
 * Up, Down and Enter move along the column to the next row that has a cell, Tab along the row.
 */
import { useEffect, useState, type KeyboardEvent } from 'react';
import Link from 'next/link';
import { AutosaveStatus } from '@/components/ui/AutosaveStatus';
import { MoneyField } from '@/components/ui/MoneyField';
import { RunHoursCell } from '@/components/payroll/RunHoursCell';
import { Select } from '@/components/ui/Select';
import { PayrollRunLinesTable, type OnExplain, type RunLineAmounts } from '@/components/payroll/PayrollRunLinesTable';
import { RunUnitCell } from '@/components/payroll/RunUnitCell';
import { RunHolidayPanel } from '@/components/payroll/RunHolidayPanel';
import { cellKey, hoursKey, unitsKey, type CellHold, type CellJudge, type RowSave, type RunInputComponent, type RunInputs } from '@/components/payroll/useRunInputs';
import { formatCurrency } from '@/utils/formatters';

interface Props {
  runId: string;
  lines: RunLineAmounts[];
  inputs: RunInputs;
  saves: Record<string, RowSave>;
  resets: Record<string, number>;
  /** Overtime and travel cells whose save was refused over someone else's change. */
  conflicts: Record<string, number>;
  commit: (employeeId: string, componentId: string, cents: number) => void;
  commitHours: (employeeId: string, hundredths: number | null) => void;
  commitUnits: (employeeId: string, kind: 'overtime' | 'travel', multiplier: number | null, hundredths: number | null, rateCents: number | null) => void;
  /** A salaried employee's work on a public holiday (RunHolidayPanel). */
  commitHoliday: (employeeId: string, date: string, hoursWorked: number | null, ordinaryDay: boolean) => void;
  refuse: (employeeId: string, componentId: string) => void;
  forgetRefused: (componentId: string) => void;
  hold: (key: string, why: CellHold | null) => void;
  /** The travel cells (by unitsKey) with km and no rate a km. */
  /** Cells that show something other than what is stored, and why. */
  holding: Record<string, CellHold>;
  /** Where a cell says how to ask it at the moment of approving, and that something was typed in the grid. */
  judge: (key: string, ask: CellJudge | null) => void;
  touched: () => void;
  resolve: (key: string) => void;
  onPayslip?: (line: RunLineAmounts) => void;
  /** "How was this calculated?" on each statutory cell (EX-core). */
  onExplain?: OnExplain;
}

type Column = 'earning' | 'deduction';
const COLUMN_LABEL: Record<Column, string> = { earning: 'Once-off earning', deduction: 'Once-off deduction' };
// The label stays for screen readers; the header names the column. So does the echo: the cell shows the amount.
const CELL = 'w-40 min-w-40 [&_label]:sr-only [&_p[aria-live]]:sr-only';

const cellId = (runId: string, column: Column, row: number) => `run-${runId}-${column}-${row}`;

/** A row with a conflict, or a severance-only line, has no cell: the next one down the column that does. */
function moveOnKey(e: KeyboardEvent, runId: string, column: Column, row: number, rows: number) {
  const step = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' || e.key === 'Enter' ? 1 : 0;
  if (step === 0) return;
  e.preventDefault();
  for (let next = row + step; next >= 0 && next < rows; next += step) {
    const cell = document.getElementById(cellId(runId, column, next));
    if (cell) { cell.focus(); return; }
  }
}

/** The row's one status line: a failure stands until that cell saves, whichever cell saved since. */
function rowSave(saves: Record<string, RowSave>, employeeId: string): RowSave | undefined {
  const mine = Object.entries(saves).filter(([key]) => key.startsWith(`${employeeId}:`)).map(([, save]) => save);
  return mine.find((s) => s.state === 'error') ?? mine.find((s) => s.state === 'saving')
    ?? mine.reduce<RowSave | undefined>((latest, s) => ((s.savedAt ?? 0) >= (latest?.savedAt ?? 0) ? s : latest), undefined);
}

const HELD_ON_ROW: Record<Exclude<CellHold, 'typing'>, string> = {
  refused: 'Not saved: a figure could not be read',
  rate: 'Travel km not saved: enter the rate a km',
  km: 'Travel rate not saved: enter the km, or clear the rate',
  unsent: 'Not saved: press Enter in the box',
};

/**
 * A cell showing what is not stored means the row is not saved, whatever else was: a failed save says so first, and another
 * cell's reason is said under it; while a figure is being typed the row says nothing.
 */
function rowStatus(employeeId: string, saves: Record<string, RowSave>, holding: Record<string, CellHold>): RowSave[] {
  const last = rowSave(saves, employeeId);
  const mine = Object.entries(holding).filter(([key]) => key.startsWith(`${employeeId}:`));
  const said = (why: CellHold | undefined): RowSave[] => (why && why !== 'typing' ? [{ state: 'error', message: HELD_ON_ROW[why] }] : []);
  if (last?.state === 'error') return [last, ...said(mine.find(([key, why]) => why !== 'typing' && saves[key]?.state !== 'error')?.[1])];
  const held = said(mine.find(([, why]) => why !== 'typing')?.[1]);
  if (held.length > 0) return held;
  return last && (mine.length === 0 || last.state === 'saving') ? [last] : [];
}

const defaultEarning = (earnings: RunInputComponent[]) =>
  earnings.find((c) => c.sarsSourceCode === '3607') ?? earnings.find((c) => c.sarsSourceCode === '3606');

/** The kit Select (wave 4 PS): its accessible name is the visible label, "<column> component". */
function ComponentPicker({ column, options, value, onChange }: {
  column: Column; options: RunInputComponent[]; value: string; onChange: (id: string) => void;
}) {
  return (
    <div className="w-64">
      <Select label={`${COLUMN_LABEL[column]} component`} labelClassName="mb-1 text-xs font-normal text-[var(--ff-text-secondary)]"
        placeholder="Choose a component" value={value || null} onChange={(id) => { if (id) onChange(id); }}
        options={options.map((c) => ({ value: c.id, label: `${c.name} (${c.sarsSourceCode})` }))} />
    </div>
  );
}

const hasOvertimeOrCommission = (earnings: RunInputComponent[]) =>
  earnings.some((c) => c.sarsSourceCode === '3606' || c.sarsSourceCode === '3607');

export function PayRunReviewGrid({ runId, lines, inputs, saves, resets, conflicts, commit, commitHours, commitUnits, commitHoliday, refuse, forgetRefused, hold, holding, judge, resolve, touched, onPayslip, onExplain }: Props) {
  const earnings = inputs.components.filter((c) => c.componentType === 'earning');
  const deductions = inputs.components.filter((c) => c.componentType === 'deduction');
  const [pickedEarning, setEarningId] = useState('');
  const [pickedDeduction, setDeductionId] = useState('');
  // RI: overtime at 1.5x (BCEA s10(2)) or 2x (Sunday s16(1), public holiday s18(2)); each multiplier is its own row.
  const [multiplier, setMultiplier] = useState(1.5);
  // The default until another is picked, and again if the picked one leaves the catalogue.
  const earningId = earnings.find((c) => c.id === pickedEarning)?.id ?? defaultEarning(earnings)?.id ?? '';
  const deductionId = deductions.find((c) => c.id === pickedDeduction)?.id ?? deductions[0]?.id ?? '';
  // A column rebinding unmounts its cells (their key is the component): refused text in them is gone.
  useEffect(() => () => forgetRefused(earningId), [earningId, forgetRefused]);
  useEffect(() => () => forgetRefused(deductionId), [deductionId, forgetRefused]);

  const cell = (column: Column, componentId: string) => function RunInputCell(l: RunLineAmounts, row: number) {
    if (!componentId || !inputs.employeeIds.includes(l.employeeId)) {
      return <span className="text-[var(--ff-text-tertiary)]">—</span>;
    }
    const captured = inputs.amounts.find((a) => a.employeeId === l.employeeId && a.componentId === componentId);
    if (inputs.hours.employees.some((e) => e.employeeId === l.employeeId && e.componentId === componentId)) {
      return <span className="text-xs text-[var(--ff-text-secondary)]">Paid by hours or days</span>;
    }
    if (captured?.conflict) {
      return <Link href={`/payroll/employees/${l.employeeId}`} className="text-xs text-teal-700 dark:text-teal-300 underline">Edit on the employee page</Link>;
    }
    const recurring = inputs.recurring.find((r) => r.employeeId === l.employeeId && r.componentId === componentId);
    return (
      <div className={CELL} onKeyDown={(e) => moveOnKey(e, runId, column, row, lines.length)}>
        <MoneyField key={componentId} id={cellId(runId, column, row)} label={`${COLUMN_LABEL[column]}, ${l.employeeName}`}
          value={captured?.amount == null ? null : Math.round(captured.amount * 100)} resetKey={resets[cellKey(l.employeeId, componentId)] ?? 0}
          helperText={recurring ? `Plus ${formatCurrency(recurring.amount)} recurring` : undefined}
          onChange={(cents, validity) => {
            if (validity.valid) commit(l.employeeId, componentId, cents ?? 0);
            else refuse(l.employeeId, componentId);
          }} />
      </div>
    );
  };

  // HD: a cell per hourly or daily employee on the company's Basic Salary component; a monthly employee has none.
  const byUnit = inputs.hours.employees;
  const units = new Set(byUnit.map((e) => e.unit));
  const hoursHead = units.size > 1 ? 'Hours or days' : units.has('day') ? 'Days' : 'Hours';
  const hoursCell = (l: RunLineAmounts, row: number) => {
    const e = byUnit.find((x) => x.employeeId === l.employeeId);
    if (inputs.hours.duplicates.includes(l.employeeId)) return <Link href={`/payroll/employees/${l.employeeId}`} className="text-xs text-teal-700 dark:text-teal-300 underline">Edit on the employee page</Link>;
    if (!e || !e.componentId) return <span className="text-[var(--ff-text-tertiary)]">—</span>;
    const captured = inputs.amounts.find((a) => a.employeeId === l.employeeId && a.componentId === e.componentId);
    if (captured?.conflict) {
      return <Link href={`/payroll/employees/${l.employeeId}`} className="text-xs text-teal-700 dark:text-teal-300 underline">Edit on the employee page</Link>;
    }
    // A plain basic-pay amount from before hours existed: entering hours replaces it.
    const replaces = captured && captured.quantity == null ? captured.amount : null;
    return (
      <RunHoursCell id={`run-${runId}-hours-${row}`} employeeId={l.employeeId} employeeName={l.employeeName} unit={e.unit} rate={e.rate}
        quantity={captured?.quantity ?? null} amount={captured?.amount ?? null} replaces={replaces} resetKey={resets[hoursKey(l.employeeId)] ?? 0}
        onCommit={(h) => commitHours(l.employeeId, h)} holdKey={hoursKey(l.employeeId)} onHold={hold} />
    );
  };

  const runUnits = inputs.units;
  // Everyone not paid by the hour or day is on a fixed salary, whose 2x is Sunday work only where holiday work has its own
  // entry: on monthly runs.
  const salaried = new Set(inputs.employeeIds.filter((id) => !byUnit.some((e) => e.employeeId === id)));
  const doubleTime = salaried.size === 0 || inputs.holiday?.offered === false ? '2x: Sunday or public holiday (s16, s18)'
    : salaried.size === inputs.employeeIds.length ? '2x: Sunday (s16)' : '2x: Sunday (salaried); Sunday or public holiday (hourly, daily)';
  const unitCell = (kind: 'overtime' | 'travel') => function UnitCell(l: RunLineAmounts, row: number) {
    const m = kind === 'overtime' ? multiplier : null;
    if (!inputs.employeeIds.includes(l.employeeId)) return <span className="text-[var(--ff-text-tertiary)]">—</span>;
    if (runUnits.conflicts.some((c) => c.employeeId === l.employeeId && c.kind === kind && c.multiplier === m)) {
      return <Link href={`/payroll/employees/${l.employeeId}`} className="text-xs text-teal-700 dark:text-teal-300 underline">Edit on the employee page</Link>;
    }
    const held = runUnits.rows.find((r) => r.employeeId === l.employeeId && r.kind === kind && r.multiplier === m);
    const hourlyRate = runUnits.rates.find((r) => r.employeeId === l.employeeId)?.hourlyRate ?? null;
    // No rate and nothing stored: one line, as the hours cell's "Set the hourly rate first". A disabled input and its
    // wrapped helper made every salaried row taller and pushed the last rows' Saved status below the fold (z6).
    if (kind === 'overtime' && hourlyRate == null && !held) {
      // One line (whitespace-nowrap), named per employee: every such row has one (post-merge review of #1580, L2/L3).
      return (
        <Link href={`/payroll/employees/${l.employeeId}`} aria-label={`No hourly rate: set it on the employee page, ${l.employeeName}`}
          className="whitespace-nowrap text-xs text-teal-700 dark:text-teal-300 underline">No hourly rate: set it on the employee page</Link>
      );
    }
    const label = kind === 'overtime' ? `Overtime hours at ${multiplier}x, ${l.employeeName}` : `Travel km, ${l.employeeName}`;
    return (
      <RunUnitCell key={`${kind}${m ?? ''}`} id={`run-${runId}-${kind}-${row}`} kind={kind} label={label} quantity={held?.quantity ?? null} amount={held?.amount ?? null}
        hourlyRate={hourlyRate} multiplier={multiplier} note={multiplier === 2 && salaried.has(l.employeeId) ? 'Sunday only' : undefined}
        resetKey={resets[unitsKey(l.employeeId, kind, m)] ?? 0} conflict={conflicts[unitsKey(l.employeeId, kind, m)] ?? 0} saving={saves[unitsKey(l.employeeId, kind, m)]?.state === 'saving'}
        kmThisTaxYear={kind === 'travel' ? runUnits.kmToDate.find((k) => k.employeeId === l.employeeId)?.km ?? null : null}
        onCommit={(h, rate) => commitUnits(l.employeeId, kind, m, h, rate)} holdKey={unitsKey(l.employeeId, kind, m)} onHold={hold} onJudge={judge} onSettled={resolve}
        rowIn={(i) => i.units.rows.find((r) => r.employeeId === l.employeeId && r.kind === kind && r.multiplier === m)} />
    );
  };
  const unitColumns = [
    ...(runUnits.overtimeComponentId ? [{ head: `Overtime hours (${multiplier}x)`, cell: unitCell('overtime') }] : []),
    ...(runUnits.travelComponentId ? [{ head: 'Travel km', cell: unitCell('travel') }] : []),
  ];

  const save = (l: RunLineAmounts) => {
    // A cell showing what is not stored means the row is not saved, whatever else was; a save that failed says so first.
    const said = rowStatus(l.employeeId, saves, holding);
    return said.length === 0 ? null : <>{said.map((s, i) => <AutosaveStatus key={i} state={s.state} savedAt={s.savedAt} errorMessage={s.message} className="flex max-w-44" />)}</>;
  };

  return (
    <div className="contents" onChangeCapture={touched}>
      <div className="px-4 py-3 border-b border-[var(--ff-border-primary)] flex flex-wrap items-end gap-x-6 gap-y-2">
        {earnings.length > 0 ? <ComponentPicker column="earning" options={earnings} value={earningId} onChange={setEarningId} /> : (
          <p className="text-xs text-[var(--ff-text-secondary)]">No earning can be edited on a pay run. SARS-coded earnings are captured on the employee page.</p>
        )}
        {deductions.length > 0 && <ComponentPicker column="deduction" options={deductions} value={deductionId} onChange={setDeductionId} />}
        {runUnits.overtimeComponentId && (
          <div className="w-64">
            <Select label="Overtime rate" labelClassName="mb-1 text-xs font-normal text-[var(--ff-text-secondary)]" value={String(multiplier)}
              onChange={(v) => { if (v) setMultiplier(Number(v)); }}
              options={[{ value: '1.5', label: '1.5x: overtime (BCEA s10)' }, { value: '2', label: doubleTime }]} />
          </div>
        )}
        {byUnit.some((e) => !e.componentId) && (
          <p className="pb-2 text-xs text-[var(--ff-text-secondary)]">
            {inputs.hours.problem ?? 'Hourly and daily staff need an active taxable Basic Salary (3601) component to record hours on.'}{' '}
            <Link href="/payroll/components" className="text-teal-700 underline dark:text-teal-300">Payroll components</Link>
          </p>
        )}
        {earnings.length > 0 && !hasOvertimeOrCommission(earnings) && (
          <p className="pb-2 text-xs text-[var(--ff-text-secondary)]">
            No overtime or commission component yet.{' '}
            <Link href="/payroll/components" className="text-teal-700 underline dark:text-teal-300">Add one</Link>
          </p>
        )}
      </div>
      {(inputs.holiday?.employees.length > 0 || inputs.holiday?.rows.length > 0) && (
        <RunHolidayPanel holiday={inputs.holiday} names={new Map(lines.map((l) => [l.employeeId, l.employeeName]))} saves={saves} resets={resets} onCommit={commitHoliday} />
      )}
      <div className="overflow-x-auto" role="region" aria-label="Pay run lines, scrolls sideways" tabIndex={0}>
        <PayrollRunLinesTable lines={lines} edit={{
          hours: byUnit.some((e) => e.componentId) || inputs.hours.duplicates.length > 0 ? { head: hoursHead, cell: hoursCell } : undefined,
          units: unitColumns,
          earning: { head: COLUMN_LABEL.earning, cell: cell('earning', earningId) },
          deduction: deductions.length > 0 ? { head: COLUMN_LABEL.deduction, cell: cell('deduction', deductionId) } : undefined,
          statusCell: save,
        }} onPayslip={onPayslip} onExplain={onExplain} />
      </div>
    </div>
  );
}
