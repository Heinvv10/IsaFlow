/**
 * Payroll Employee Components card — assignment form + list of current assignments.
 * Used by /payroll/employees/[id].
 */
import { Select } from '@/components/ui/Select';
import { Fragment, useState } from 'react';
import { Loader2, Plus, X, Repeat, Calendar, CalendarRange } from 'lucide-react';
import { AssignmentDatesEditor } from './AssignmentDatesEditor';
import { DateField } from '@/components/ui/DateField';
import { formatCurrency } from '@/utils/formatters';
import { formatDisplayDate } from '@/utils/dateFormat';

export interface Component {
  id: string;
  name: string;
  sarsSourceCode: string;
  componentType: 'earning' | 'deduction' | 'employer_contribution';
}

export interface Assignment {
  id: string;
  componentId: string;
  componentName: string;
  componentType: string;
  componentActive: boolean;
  amount: number;
  /** RF: a share of retirement-funding income the run costs (amount is then 0); null or absent for a plain amount. */
  percentOfRfi?: number | null;
  /** DBF: a defined-benefit fund member category factor the run values per para 12D(3) (amount is then 0); null or absent otherwise. */
  dbMemberCategoryFactor?: number | null;
  effectiveFrom: string;
  effectiveTo: string | null;
  isRecurring: boolean;
  isTaxable: boolean;
  /** A cancelled once-off: nothing more is paid of it. */
  cancelled?: boolean;
}

interface Props {
  components: Component[];
  assignments: Assignment[];
  newComponentId: string;
  newAmount: string;
  newFrom: string;
  newIsRecurring: boolean;
  onNewComponentId: (v: string) => void;
  onNewAmount: (v: string) => void;
  onNewFrom: (v: string) => void;
  onNewIsRecurring: (v: boolean) => void;
  onAssign: () => void;
  /** `cancel`: a once-off is taken off altogether (refused once a run has paid it); a recurring row is ended today. */
  onEnd: (assignmentId: string, cancel?: boolean) => void;
  /** Edit an assignment's dates, open or ended (PATCH …/components?aid=). Without it the card offers no Edit dates. */
  onEditDates?: (assignmentId: string, effectiveFrom: string, effectiveTo: string | null) => Promise<void> | void;
  adding: boolean;
  /** What the last Cancel did. */
  notice?: string;
}

const field = 'w-full px-3 py-2 rounded-lg bg-[var(--ff-bg-tertiary)] border border-[var(--ff-border-primary)] text-[var(--ff-text-primary)] text-sm focus:outline-none focus:ring-1 focus:ring-teal-500';
const label = 'mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300'; // as FieldFrame's, beside the DateFields

/** A percent or defined-benefit row stores amount 0 (the run costs it): say how it is costed, never "R 0.00". */
function amountText(a: Assignment): string {
  if (a.dbMemberCategoryFactor != null) return `factor ${Number(a.dbMemberCategoryFactor.toFixed(4))} (para 12D), ${formatCurrency(a.amount)} paid`;
  if (a.percentOfRfi != null) return `${Number((a.percentOfRfi * 100).toFixed(2))}% of RFI`;
  return formatCurrency(a.amount);
}
function amountTitle(a: Assignment): string | undefined {
  if (a.dbMemberCategoryFactor != null) {
    return 'Defined-benefit fund: the employer pays the fund the amount shown; each pay run values the taxable benefit as the fund member '
      + 'category factor x retirement-funding income, less the employee\'s compulsory contributions to the fund (para 12D(3))';
  }
  return a.percentOfRfi != null ? 'Costed by each pay run on the earnings that count as retirement-funding income' : undefined;
}

export function EmployeeComponentsCard({
  components,
  assignments,
  newComponentId,
  newAmount,
  newFrom,
  newIsRecurring,
  onNewComponentId,
  onNewAmount,
  onNewFrom,
  onNewIsRecurring,
  onAssign,
  onEnd,
  onEditDates,
  adding,
  notice,
}: Props) {
  const [editingId, setEditingId] = useState<string | null>(null);
  // A refused date is reported as null: hold Assign until it is fixed rather than post an empty effective date.
  const [fromRefused, setFromRefused] = useState(false);
  return (
    <section id="pay-components" className="rounded-lg border border-[var(--ff-border-primary)] bg-[var(--ff-surface-primary)] p-4">
      <h2 className="text-sm font-semibold text-[var(--ff-text-primary)] mb-4">Pay Components</h2>
      <p role="status" className={notice ? 'mb-3 text-sm text-[var(--ff-text-primary)]' : 'sr-only'}>{notice}</p>

      <div className="mb-4 pb-4 border-b border-[var(--ff-border-primary)] space-y-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:flex lg:items-end">
          <div className="min-w-0 lg:flex-1">
            <Select id="assign-component" label="Component" labelClassName={label} placeholder="Select a component…" searchable clearable
              value={newComponentId || null} onChange={v => onNewComponentId(v ?? '')}
              options={components.map(c => ({ value: c.id, label: `${c.name} (${c.componentType})` }))} />
          </div>
          <div className="lg:w-40">
            <label htmlFor="assign-amount" className={label}>Amount (R)</label>
            <input id="assign-amount" type="number" step="0.01" className={field}
              value={newAmount} onChange={e => onNewAmount(e.target.value)} />
          </div>
          <div className="lg:w-48">
            <DateField label="Effective from" required value={newFrom || null}
              onChange={(iso, v) => { setFromRefused(!v.valid); if (v.valid) onNewFrom(iso ?? ''); }} />
          </div>
          <button
            onClick={onAssign}
            disabled={!newComponentId || !newAmount || adding || fromRefused}
            className="flex shrink-0 items-center justify-center gap-2 self-end px-3 py-2 rounded-lg bg-brand-600 hover:bg-brand-700 disabled:opacity-50 text-white text-sm font-medium"
          >
            {adding ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
            Assign
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className={label} style={{ marginBottom: 0 }}>Frequency:</span>
          <div className="flex w-full flex-col rounded-lg border border-[var(--ff-border-primary)] overflow-hidden sm:inline-flex sm:w-auto sm:flex-row">
            <button
              type="button"
              onClick={() => onNewIsRecurring(true)}
              className={`flex items-center gap-1 px-3 py-1.5 text-xs ${newIsRecurring ? 'bg-teal-500/10 text-teal-400' : 'text-[var(--ff-text-secondary)] hover:bg-[var(--ff-bg-tertiary)]'}`}
            >
              <Repeat className="h-3 w-3" /> Recurring (every period)
            </button>
            <button
              type="button"
              onClick={() => onNewIsRecurring(false)}
              className={`flex items-center gap-1 px-3 py-1.5 text-xs border-t border-[var(--ff-border-primary)] sm:border-l sm:border-t-0 ${!newIsRecurring ? 'bg-amber-500/10 text-amber-400' : 'text-[var(--ff-text-secondary)] hover:bg-[var(--ff-bg-tertiary)]'}`}
            >
              <Calendar className="h-3 w-3" /> Once-off (this period only)
            </button>
          </div>
          <span className="text-xs text-[var(--ff-text-tertiary)]">
            {newIsRecurring
              ? 'Auto-applies to every payroll run from the effective date.'
              : 'Auto-ends at month-end of the effective date — won\'t carry into next period.'}
          </span>
        </div>
      </div>

      {assignments.length === 0 ? (
        <p className="text-sm text-[var(--ff-text-tertiary)]">No components assigned yet. Assign at least a basic-salary component to produce non-zero payroll.</p>
      ) : (
        <div role="region" aria-label="Assigned pay components" tabIndex={0} className="ff-focus-ring overflow-x-auto">
        <table className="w-full whitespace-nowrap text-sm">
          <thead>
            <tr className="border-b border-[var(--ff-border-primary)] text-left">
              <th className="py-2 pr-4 text-[var(--ff-text-secondary)] font-medium">Component</th>
              <th className="py-2 pr-4 text-[var(--ff-text-secondary)] font-medium">Type</th>
              <th className="py-2 pr-4 text-[var(--ff-text-secondary)] font-medium">Frequency</th>
              <th className="py-2 text-[var(--ff-text-secondary)] font-medium text-right">Amount</th>
              <th className="py-2 pl-6 text-[var(--ff-text-secondary)] font-medium">From</th>
              <th className="py-2 pl-4 text-[var(--ff-text-secondary)] font-medium">To</th>
              <th className="py-2"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {assignments.map(a => (
              <Fragment key={a.id}>
              <tr className="border-b border-[var(--ff-border-primary)] last:border-0">
                <td className="py-2 pr-4 text-[var(--ff-text-primary)]">
                  {a.componentName}
                  {!a.componentActive && (
                    <span className="ml-2 text-xs text-amber-800 dark:text-amber-300">Inactive, not paid</span>
                  )}
                  {a.cancelled && <span className="ml-2 text-xs text-amber-800 dark:text-amber-300">Cancelled</span>}
                </td>
                <td className="py-2 pr-4 text-[var(--ff-text-secondary)] capitalize">{a.componentType}</td>
                <td className="py-2 pr-4">
                  {a.isRecurring ? (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-teal-500/10 text-teal-400">
                      <Repeat className="h-3 w-3" /> Recurring
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-amber-500/10 text-amber-400">
                      <Calendar className="h-3 w-3" /> Once-off
                    </span>
                  )}
                </td>
                <td className="py-2 text-right tabular-nums text-[var(--ff-text-primary)]" title={amountTitle(a)}>{amountText(a)}</td>
                <td className="py-2 pl-6 text-[var(--ff-text-secondary)]">{formatDisplayDate(a.effectiveFrom)}</td>
                <td className="py-2 pl-4 text-[var(--ff-text-secondary)]">{formatDisplayDate(a.effectiveTo)}</td>
                <td className="py-2 text-right">
                  {onEditDates && !a.cancelled && (
                    <button onClick={() => setEditingId(editingId === a.id ? null : a.id)} aria-label={`Edit dates for ${a.componentName}`}
                      title="Edit dates"
                      className="p-1 rounded hover:bg-[var(--ff-bg-tertiary)] text-[var(--ff-text-tertiary)] hover:text-teal-400">
                      <CalendarRange className="h-4 w-4" />
                    </button>
                  )}
                  {/* A once-off has an end date from the day it is entered; one ending before it starts is cancelled already. */}
                  {!a.cancelled && (!a.effectiveTo || (!a.isRecurring && a.effectiveTo >= a.effectiveFrom)) && (
                    <button onClick={() => onEnd(a.id, !a.isRecurring)}
                      aria-label={a.isRecurring ? `End ${a.componentName}` : `Cancel once-off ${a.componentName}`}
                      title={a.isRecurring ? 'End' : 'Cancel once-off'}
                      className="p-1 rounded hover:bg-[var(--ff-bg-tertiary)] text-[var(--ff-text-tertiary)] hover:text-red-400">
                      <X className="h-4 w-4" />
                    </button>
                  )}
                </td>
              </tr>
              {onEditDates && editingId === a.id && (
                <tr>
                  <td colSpan={7} className="py-2">
                    <AssignmentDatesEditor componentName={a.componentName} effectiveFrom={a.effectiveFrom} effectiveTo={a.effectiveTo}
                      onCancel={() => setEditingId(null)}
                      onSave={async (from, to) => { await onEditDates(a.id, from, to); setEditingId(null); }} />
                  </td>
                </tr>
              )}
              </Fragment>
            ))}
          </tbody>
        </table>
        </div>
      )}
    </section>
  );
}
