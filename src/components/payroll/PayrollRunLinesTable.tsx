/**
 * PayrollRunLinesTable — a run's lines, laid out so Net reconciles on screen
 * (PAY-06): Gross − PAYE − UIF (employee) − Other deductions = Net, with the
 * employer's own contributions in a separate group and a totals footer.
 *
 * "Other deductions" is the residual gross − PAYE − employee UIF − net, the
 * same residual the payroll journal credits to 2175, so the column is the
 * voluntary deductions (medical aid, pension, RA, loans) the calculator took.
 *
 * A non-cash benefit (the 3801 loan benefit) is taxed and SDL-levied but not paid, so it is not
 * in Gross or Net: it is shown under the Gross figure, so PAYE and SDL on more than Gross read right.
 *
 * `edit` adds the review grid's columns (PayRunReviewGrid); the figures stay these.
 * `onExplain` adds "How was this calculated?" to each statutory cell (PAYE, UIF, SDL, ETI; wave 5 EX-core).
 */
import type { ReactNode } from 'react';
import type { RunRowMarks } from '@/components/payroll/ExternalHoursBanner';
import { Badge } from '@/components/ui/Badge';
import { formatCurrency } from '@/utils/formatters';
import { splitRunTotals } from '@/modules/accounting/services/payroll/payrollRunTotalsSplit';
import type { ExplainedFigure } from '@/modules/accounting/services/payroll/payrollExplainTypes';
import { ExplainButton } from './LineExplain';

export interface RunLineAmounts {
  employeeId: string;
  employeeNumber: string;
  employeeName: string;
  grossPay: number;
  /** Taxed and levied, not paid: not in grossPay. */
  nonCashBenefits?: number;
  /** RF: of nonCashBenefits, the employer's retirement fund contributions (3817 / 3825 / 3828), also counted as the employee's. */
  employerRetirement?: number;
  paye: number;
  uifEmployee: number;
  uifEmployer: number;
  sdl: number;
  eti: number;
  netPay: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

const otherDeductions = (l: RunLineAmounts) => round2(l.grossPay - l.paye - l.uifEmployee - l.netPay);

function sumRunLines(lines: RunLineAmounts[]) {
  const sum = (f: (l: RunLineAmounts) => number) => round2(lines.reduce((s, l) => s + f(l), 0));
  return {
    grossPay: sum((l) => l.grossPay),
    paye: sum((l) => l.paye),
    uifEmployee: sum((l) => l.uifEmployee),
    other: sum(otherDeductions),
    netPay: sum((l) => l.netPay),
    uifEmployer: sum((l) => l.uifEmployer),
    sdl: sum((l) => l.sdl),
    eti: sum((l) => l.eti),
  };
}

interface RunHeaderTotals {
  employeeCount: number;
  totalGross: number;
  totalPaye: number;
  totalUif: number;
  totalSdl: number;
  totalNet: number;
  lines: ReadonlyArray<{ uifEmployee: number }>;
}

/**
 * The run's stat cards — the header's totals, split by the same
 * splitRunTotals the payroll journal books them with, so "Other deductions"
 * is the 2175 credit and the UIF sides are the journal's (the employee side is the lines' own).
 */
export function PayrollRunTotals({ run }: { run: RunHeaderTotals }) {
  const split = splitRunTotals({ gross: run.totalGross, paye: run.totalPaye, uif: run.totalUif, net: run.totalNet,
    // No line (a header-only run): undefined, so the split halves the total as the journal does.
    uifEmployee: run.lines.length > 0 ? run.lines.reduce((s, l) => s + l.uifEmployee, 0) : undefined });
  const stats = [
    { label: 'Employees', value: String(run.employeeCount), mono: false, accent: false },
    { label: 'Total Gross', value: formatCurrency(run.totalGross), mono: true, accent: false },
    { label: 'Total PAYE', value: formatCurrency(run.totalPaye), mono: true, accent: false },
    { label: 'UIF (employee)', value: formatCurrency(split.employeeUif), mono: true, accent: false },
    { label: 'Other deductions', value: formatCurrency(split.otherDeductions), mono: true, accent: false },
    { label: 'Total Net', value: formatCurrency(run.totalNet), mono: true, accent: true },
    { label: 'UIF (employer)', value: formatCurrency(split.employerUif), mono: true, accent: false },
    { label: 'Total SDL', value: formatCurrency(run.totalSdl), mono: true, accent: false },
  ];
  return (
    <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-3">
      {stats.map((stat) => (
        <div key={stat.label} className="rounded-lg border border-[var(--ff-border-primary)] bg-[var(--ff-surface-primary)] p-3">
          <p className="text-xs uppercase tracking-wide text-[var(--ff-text-tertiary)]">{stat.label}</p>
          <p className={`mt-1 ${stat.mono ? 'tabular-nums' : ''} ${stat.accent ? 'text-teal-400' : 'text-[var(--ff-text-primary)]'} text-sm font-semibold`}>
            {stat.value}
          </p>
        </div>
      ))}
    </div>
  );
}

const th = 'py-2 px-4 text-[var(--ff-text-secondary)] font-medium';
const num = 'py-2 px-4 text-right tabular-nums';

/** The grid's extra columns: a cell per line and its row index; the save status sits under the name, always on screen. */
export interface RunLinesEdit {
  /** HD: hours or days for the hourly and daily, before the once-off earning. */
  hours?: RunLinesColumn;
  /** RI: overtime hours and travel km, after the hours. */
  units?: RunLinesColumn[];
  earning: RunLinesColumn;
  deduction?: RunLinesColumn;
  statusCell: (line: RunLineAmounts) => ReactNode;
}

interface RunLinesColumn {
  head: string;
  cell: (line: RunLineAmounts, row: number) => ReactNode;
}

/** Gross (cash); a non-cash benefit beneath it, which PAYE and SDL are on but Net does not pay. */
function GrossCell({ line: l }: { line: RunLineAmounts }) {
  const benefit = l.nonCashBenefits ?? 0;
  if (benefit <= 0) return <td className={`${num} text-[var(--ff-text-primary)]`}>{formatCurrency(l.grossPay)}</td>;
  const fund = l.employerRetirement ?? 0;
  // RF: the employer's fund contribution is also deemed paid by the employee (s11F, G21 (2027) p. 10): said, so the deduction is not a mystery.
  const deemed = fund > 0 ? `, of which ${formatCurrency(fund)} is the employer's retirement fund contribution, also counted as the employee's retirement contribution` : '';
  return (
    <td className={`${num} text-[var(--ff-text-primary)]`}
      title={`${formatCurrency(l.grossPay)} paid in cash, plus a ${formatCurrency(benefit)} non-cash benefit that is taxed (PAYE), with UIF and SDL on it where they apply, but not paid${deemed}`}>
      {formatCurrency(l.grossPay)}
      <span className="block text-xs text-[var(--ff-text-tertiary)]">+ {formatCurrency(benefit)} non-cash</span>
    </td>
  );
}

export type OnExplain = (line: RunLineAmounts, figure: ExplainedFigure) => void;

/** A statutory figure, with its "How was this calculated?" button when the table has one. */
function StatutoryCell({ line, figure, amount, onExplain, className = '' }: {
  line: RunLineAmounts; figure: ExplainedFigure; amount: number; onExplain?: OnExplain; className?: string;
}) {
  return (
    <td data-explain-scope className={`${num} text-[var(--ff-text-secondary)] ${className}`}>
      <span className="inline-flex items-center justify-end whitespace-nowrap">
        {formatCurrency(amount)}
        {onExplain && <ExplainButton figure={figure} who={line.employeeName} onClick={() => onExplain(line, figure)} />}
      </span>
    </td>
  );
}

const FULL_TIME_WHY = 'Treated as full-time: no weekly hours';

/** `onPayslip` adds a last column with a "Payslip" action per row (wave 4 PS). `marks` flags rows for checking (#1662). */
export function PayrollRunLinesTable({ lines, edit, onPayslip, onExplain, marks }: {
  lines: RunLineAmounts[]; edit?: RunLinesEdit; onPayslip?: (line: RunLineAmounts) => void; onExplain?: OnExplain;
  marks?: RunRowMarks;
}) {
  const t = sumRunLines(lines);
  const extra = (edit?.hours ? 1 : 0) + (edit?.units?.length ?? 0);
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="bg-[var(--ff-bg-secondary)] text-xs">
          <th colSpan={(edit ? 4 : 3) + extra} />
          <th colSpan={edit?.deduction ? 4 : 3} className={`${th} text-center border-l border-[var(--ff-border-primary)]`}>Employee deductions</th>
          <th className="border-l border-[var(--ff-border-primary)]" />
          <th colSpan={3} className={`${th} text-center border-l border-[var(--ff-border-primary)]`}>Employer contributions</th>
          {onPayslip && <th className="border-l border-[var(--ff-border-primary)]" />}
        </tr>
        <tr className="bg-[var(--ff-bg-secondary)] text-left">
          <th className={th}>Emp #</th>
          <th className={th}>Name</th>
          {edit?.hours && <th className={`${th} text-right`}>{edit.hours.head}</th>}
          {edit?.units?.map((u) => <th key={u.head} className={`${th} text-right`}>{u.head}</th>)}
          {edit && <th className={`${th} text-right`}>{edit.earning.head}</th>}
          <th className={`${th} text-right`}>Gross</th>
          <th className={`${th} text-right border-l border-[var(--ff-border-primary)]`}>PAYE</th>
          <th className={`${th} text-right`}>UIF</th>
          {edit?.deduction && <th className={`${th} text-right`}>{edit.deduction.head}</th>}
          <th className={`${th} text-right`}>Other</th>
          <th className={`${th} text-right border-l border-[var(--ff-border-primary)]`}>Net</th>
          <th className={`${th} text-right border-l border-[var(--ff-border-primary)]`}>UIF</th>
          <th className={`${th} text-right`}>SDL</th>
          <th className={`${th} text-right`}>ETI</th>
          {onPayslip && <th className={`${th} border-l border-[var(--ff-border-primary)]`}><span className="sr-only">Payslip</span></th>}
        </tr>
      </thead>
      <tbody>
        {lines.map((l, row) => (
          // By employee, not line id: a recalculation re-inserts every line, and the grid's cells must survive it.
          <tr key={l.employeeId} className="border-t border-[var(--ff-border-primary)]">
            <td className="py-2 px-4 font-id text-xs text-[var(--ff-text-secondary)]">{l.employeeNumber}</td>
            <td className="py-2 px-4 text-[var(--ff-text-primary)]">
              {l.employeeName}
              {marks?.idNotChecked.has(l.employeeId) && (
                <span className="block"><Badge variant="warning" size="sm" className="whitespace-nowrap">ID not checked</Badge></span>
              )}
              {marks?.fullTime.has(l.employeeId) && (
                <span className="block"><Badge variant="warning" size="sm" className="whitespace-nowrap" title={FULL_TIME_WHY}>Full-time assumed<span className="sr-only">: no weekly hours</span></Badge></span>
              )}
              {edit?.statusCell(l)}
            </td>
            {edit?.hours && <td className={num}>{edit.hours.cell(l, row)}</td>}
            {edit?.units?.map((u) => <td key={u.head} className={num}>{u.cell(l, row)}</td>)}
            {edit && <td className={num}>{edit.earning.cell(l, row)}</td>}
            <GrossCell line={l} />
            <StatutoryCell line={l} figure="paye" amount={l.paye} onExplain={onExplain} className="border-l border-[var(--ff-border-primary)]" />
            <StatutoryCell line={l} figure="uif" amount={l.uifEmployee} onExplain={onExplain} />
            {edit?.deduction && <td className={num}>{edit.deduction.cell(l, row)}</td>}
            <td className={`${num} text-[var(--ff-text-secondary)]`}>{formatCurrency(otherDeductions(l))}</td>
            <td className={`${num} text-teal-400 font-medium border-l border-[var(--ff-border-primary)]`}
              title={`${formatCurrency(l.grossPay)} gross − ${formatCurrency(l.paye)} PAYE − ${formatCurrency(l.uifEmployee)} UIF − ${formatCurrency(otherDeductions(l))} other = ${formatCurrency(l.netPay)} net`}>
              {formatCurrency(l.netPay)}
            </td>
            <StatutoryCell line={l} figure="uif" amount={l.uifEmployer} onExplain={onExplain} className="border-l border-[var(--ff-border-primary)]" />
            <StatutoryCell line={l} figure="sdl" amount={l.sdl} onExplain={onExplain} />
            <StatutoryCell line={l} figure="eti" amount={l.eti} onExplain={onExplain} />
            {onPayslip && (
              <td className="py-2 px-4 border-l border-[var(--ff-border-primary)]">
                <button type="button" onClick={() => onPayslip(l)} aria-label={`Payslip for ${l.employeeName}`}
                  className="text-sm text-teal-700 underline hover:no-underline dark:text-teal-300">Payslip</button>
              </td>
            )}
          </tr>
        ))}
      </tbody>
      <tfoot>
        <tr className="border-t-2 border-[var(--ff-border-primary)] font-semibold text-[var(--ff-text-primary)]">
          <td className="py-2 px-4" colSpan={(edit ? 3 : 2) + extra}>Totals</td>
          <td className={num}>{formatCurrency(t.grossPay)}</td>
          <td className={`${num} border-l border-[var(--ff-border-primary)]`}>{formatCurrency(t.paye)}</td>
          <td className={num}>{formatCurrency(t.uifEmployee)}</td>
          {edit?.deduction && <td />}
          <td className={num}>{formatCurrency(t.other)}</td>
          <td className={`${num} text-teal-400 border-l border-[var(--ff-border-primary)]`}>{formatCurrency(t.netPay)}</td>
          <td className={`${num} border-l border-[var(--ff-border-primary)]`}>{formatCurrency(t.uifEmployer)}</td>
          <td className={num}>{formatCurrency(t.sdl)}</td>
          <td className={num}>{formatCurrency(t.eti)}</td>
          {onPayslip && <td className="border-l border-[var(--ff-border-primary)]" />}
        </tr>
      </tfoot>
    </table>
  );
}
