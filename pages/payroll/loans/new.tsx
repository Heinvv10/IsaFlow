/**
 * New Employee Loan — form with live schedule preview.
 * Route: /payroll/loans/new
 */
import { useEffect, useState, useMemo } from 'react';
import { useRouter } from 'next/router';
import { AppLayout } from '@/components/layout/AppLayout';
import { apiFetch, apiErrorMessage, assertOk } from '@/lib/apiFetch';
import { log } from '@/lib/logger';
import { formatCurrency } from '@/utils/formatters';
import { Banknote, Save, Loader2 } from 'lucide-react';
import { localISODate } from '@/lib/dateUtils';
import { GatedDateField, useDateGate } from '@/components/forms/GatedDateField';
import { fractionAsPercent, parseLoanRatePercent } from '@/modules/accounting/services/payroll/loanRateInput';
import { LoanExemptionSelect } from '@/components/payroll/LoanExemptionSelect';
import type { LoanExemption } from '@/modules/accounting/services/payroll/payrollLoanExemptionText';
import { buildSchedule, type LoanMethod } from '@/modules/accounting/services/payroll/payrollLoanSchedule';

interface Employee {
  id: string;
  employeeNumber: string;
  firstName: string;
  lastName: string;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export default function NewLoanPage() {
  const router = useRouter(); const dateGate = useDateGate();
  const now = new Date();
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [employeeId, setEmployeeId] = useState('');
  const [loanNumber, setLoanNumber] = useState('');
  const [description, setDescription] = useState('');
  const [principal, setPrincipal] = useState<number>(0);
  const [rateText, setRateText] = useState('');
  const [termMonths, setTermMonths] = useState<number>(12);
  const [method, setMethod] = useState<LoanMethod>('declining_balance');
  const interestFree = method === 'interest_free';
  const rate = parseLoanRatePercent(interestFree ? '' : rateText);
  const annualInterestRate = rate.ok ? rate.rate : null;
  const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1); // December rolls into next year
  const [firstPeriodYear, setFirstPeriodYear] = useState<number>(nextMonth.getFullYear());
  const [firstPeriodMonth, setFirstPeriodMonth] = useState<number>(nextMonth.getMonth() + 1);
  const [startDate, setStartDate] = useState<string>(localISODate(now));
  const [fringeExemption, setFringeExemption] = useState<LoanExemption | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    (async () => {
      const res = await apiFetch('/api/payroll/employees');
      await assertOk(res, 'Could not load employees - try again');
      const json = await res.json();
      setEmployees((json.data ?? json) as Employee[]);
    })().catch((err) => {
      setEmployees([]);
      setError(apiErrorMessage(err, 'Could not load employees - try again'));
    });
  }, []);

  const schedule = useMemo(() => {
    if (!principal || !termMonths || annualInterestRate === null) return [];
    return buildSchedule({
      principal,
      annualInterestRate,
      termMonths,
      method,
      firstPeriodYear,
      firstPeriodMonth,
    });
  }, [principal, annualInterestRate, termMonths, method, firstPeriodYear, firstPeriodMonth]);

  async function submit(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    setError('');
    if (!employeeId || !loanNumber.trim() || !description.trim() || principal <= 0 || termMonths < 1) {
      setError('Fill all required fields');
      return;
    }
    if (annualInterestRate === null) return; // the field shows why
    setSaving(true);
    let id = '';
    try {
      const res = await apiFetch('/api/payroll/loans', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          employeeId, loanNumber: loanNumber.trim(), description: description.trim(),
          principal, annualInterestRate, termMonths, method,
          startDate, firstPeriodYear, firstPeriodMonth, fringeExemption,
        }),
      });
      await assertOk(res, 'Could not create the loan - try again');
      id = (await res.json().then((j) => j.data ?? j)).id as string;
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not create the loan - try again'));
    } finally { if (!id) setSaving(false); }
    if (!id) return;
    try { await router.push(`/payroll/loans/${id}`); } catch (e) { log.warn('navigation failed', { error: e }, 'NewLoanPage'); }
    setSaving(false);
  }

  return (
    <AppLayout>
      <div className="min-h-screen bg-[var(--ff-bg-primary)]">
        <div className="border-b border-[var(--ff-border-primary)] bg-[var(--ff-bg-secondary)] px-6 py-4 flex items-center gap-3">
          <div className="p-2 rounded-lg bg-emerald-500/10"><Banknote className="h-6 w-6 text-emerald-500" /></div>
          <div>
            <h1 className="text-xl font-semibold text-[var(--ff-text-primary)]">New Loan</h1>
            <p className="text-sm text-[var(--ff-text-secondary)]">Employee loan agreement with auto-generated amortisation</p>
          </div>
        </div>

        <div className="p-6 grid grid-cols-1 lg:grid-cols-2 gap-6">
          <form onSubmit={submit} className="space-y-4 rounded-lg border border-[var(--ff-border-primary)] bg-[var(--ff-surface-primary)] p-5">
            <div>
              <label className="block text-sm text-[var(--ff-text-secondary)] mb-1">Employee</label>
              <select value={employeeId} onChange={e => setEmployeeId(e.target.value)}
                className="w-full rounded-md bg-[var(--ff-surface-secondary)] border border-[var(--ff-border-primary)] text-sm px-3 py-2 text-[var(--ff-text-primary)] max-lg:min-h-11">
                <option value="">Select employee</option>
                {employees.map(emp => (
                  <option key={emp.id} value={emp.id}>{emp.employeeNumber} — {emp.firstName} {emp.lastName}</option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-2 gap-3 max-lg:grid-cols-1">
              <div>
                <label className="block text-sm text-[var(--ff-text-secondary)] mb-1">Loan #</label>
                <input value={loanNumber} onChange={e => setLoanNumber(e.target.value)}
                  placeholder="L-0001"
                  className="w-full rounded-md bg-[var(--ff-surface-secondary)] border border-[var(--ff-border-primary)] text-sm px-3 py-2 text-[var(--ff-text-primary)] max-lg:min-h-11" />
              </div>
              <div>
                <GatedDateField gate={dateGate} gateKey="start-date" label="Start date" value={startDate || null} onValue={iso => setStartDate(iso)} />
              </div>
            </div>

            <div>
              <label className="block text-sm text-[var(--ff-text-secondary)] mb-1">Description</label>
              <input value={description} onChange={e => setDescription(e.target.value)}
                placeholder="Bridging loan"
                className="w-full rounded-md bg-[var(--ff-surface-secondary)] border border-[var(--ff-border-primary)] text-sm px-3 py-2 text-[var(--ff-text-primary)] max-lg:min-h-11" />
            </div>

            <div className="grid grid-cols-3 gap-3 max-lg:grid-cols-1">
              <div>
                <label htmlFor="loan-principal" className="block text-sm text-[var(--ff-text-secondary)] mb-1">Principal</label>
                <input id="loan-principal" type="number" step="0.01" value={principal || ''} onChange={e => setPrincipal(Number(e.target.value))}
                  className="w-full rounded-md bg-[var(--ff-surface-secondary)] border border-[var(--ff-border-primary)] text-sm px-3 py-2 text-[var(--ff-text-primary)] tabular-nums max-lg:min-h-11" />
              </div>
              <div>
                <label htmlFor="loan-rate" className="block text-sm text-[var(--ff-text-secondary)] mb-1">Annual rate (%)</label>
                <input id="loan-rate" type="text" inputMode="decimal" value={interestFree ? '' : rateText} onChange={e => setRateText(e.target.value)}
                  placeholder="e.g. 15" disabled={interestFree} aria-invalid={!rate.ok}
                  className="w-full rounded-md bg-[var(--ff-surface-secondary)] border border-[var(--ff-border-primary)] text-sm px-3 py-2 text-[var(--ff-text-primary)] tabular-nums max-lg:min-h-11" />
                {!rate.ok && <p role="alert" className="mt-1 text-xs text-red-400">{rate.error}</p>}
                {rate.ok && rate.rate > 0 && rate.rate < 0.01 && (
                  <p className="mt-1 text-xs text-amber-500">This is {fractionAsPercent(rate.rate)}% a year. For 15%, enter 15.</p>
                )}
              </div>
              <div>
                <label className="block text-sm text-[var(--ff-text-secondary)] mb-1">Term (months)</label>
                <input type="number" value={termMonths || ''} onChange={e => setTermMonths(Number(e.target.value))}
                  className="w-full rounded-md bg-[var(--ff-surface-secondary)] border border-[var(--ff-border-primary)] text-sm px-3 py-2 text-[var(--ff-text-primary)] tabular-nums max-lg:min-h-11" />
              </div>
            </div>

            <div>
              <label className="block text-sm text-[var(--ff-text-secondary)] mb-1">Method</label>
              <select value={method} onChange={e => setMethod(e.target.value as LoanMethod)}
                className="w-full rounded-md bg-[var(--ff-surface-secondary)] border border-[var(--ff-border-primary)] text-sm px-3 py-2 text-[var(--ff-text-primary)] max-lg:min-h-11">
                <option value="declining_balance">Declining balance (equal installment)</option>
                <option value="straight_line">Straight line (equal principal)</option>
                <option value="interest_free">Interest free (principal only)</option>
              </select>
            </div>

            <div className="grid grid-cols-2 gap-3 max-lg:grid-cols-1">
              <div>
                <label className="block text-sm text-[var(--ff-text-secondary)] mb-1">First deduction month</label>
                <select value={firstPeriodMonth} onChange={e => setFirstPeriodMonth(Number(e.target.value))}
                  className="w-full rounded-md bg-[var(--ff-surface-secondary)] border border-[var(--ff-border-primary)] text-sm px-3 py-2 text-[var(--ff-text-primary)] max-lg:min-h-11">
                  {MONTHS.map((mn, i) => <option key={mn} value={i + 1}>{mn}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-sm text-[var(--ff-text-secondary)] mb-1">First deduction year</label>
                <input type="number" value={firstPeriodYear} onChange={e => setFirstPeriodYear(Number(e.target.value))}
                  className="w-full rounded-md bg-[var(--ff-surface-secondary)] border border-[var(--ff-border-primary)] text-sm px-3 py-2 text-[var(--ff-text-primary)] tabular-nums max-lg:min-h-11" />
              </div>
            </div>

            <LoanExemptionSelect value={fringeExemption} onChange={setFringeExemption} />

            {error && <div className="text-sm text-red-400">{error}</div>}

            <div className="flex justify-end gap-3 pt-2">
              <button type="button" onClick={() => router.back()}
                className="px-4 py-2 rounded-lg text-sm font-medium text-[var(--ff-text-secondary)] hover:bg-[var(--ff-bg-tertiary)] max-lg:min-h-11">Cancel</button>
              <button type="submit" disabled={saving || dateGate.blocked}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-success-700 hover:bg-success-800 text-white text-sm font-medium disabled:opacity-50 max-lg:min-h-11">
                {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Create
              </button>
            </div>
          </form>

          <div className="rounded-lg border border-[var(--ff-border-primary)] bg-[var(--ff-surface-primary)] overflow-hidden">
            <div className="px-4 py-3 border-b border-[var(--ff-border-primary)] text-sm font-medium text-[var(--ff-text-primary)]">
              Schedule preview {schedule.length > 0 && <span className="text-[var(--ff-text-secondary)] font-normal">({schedule.length} periods, total {formatCurrency(schedule.reduce<number>((s: number, r) => s + r.installment, 0))})</span>}
            </div>
            {schedule.length === 0 ? (
              <div data-testid="preview-empty" className="p-6 text-center text-sm text-[var(--ff-text-secondary)]">{rate.ok ? 'Fill principal + term to preview.' : rate.error}</div>
            ) : (
              <div className="max-h-[28rem] overflow-auto max-lg:max-h-none">
                <table className="w-full text-sm table-cards">
                  <thead>
                    <tr className="border-b border-[var(--ff-border-primary)] bg-[var(--ff-bg-secondary)] text-left sticky top-0">
                      <th className="py-2 px-3 font-medium text-[var(--ff-text-secondary)]">#</th>
                      <th className="py-2 px-3 font-medium text-[var(--ff-text-secondary)]">Period</th>
                      <th className="py-2 px-3 font-medium text-[var(--ff-text-secondary)] text-right">Interest</th>
                      <th className="py-2 px-3 font-medium text-[var(--ff-text-secondary)] text-right">Principal</th>
                      <th className="py-2 px-3 font-medium text-[var(--ff-text-secondary)] text-right">Installment</th>
                      <th className="py-2 px-3 font-medium text-[var(--ff-text-secondary)] text-right">Closing</th>
                    </tr>
                  </thead>
                  <tbody>
                    {schedule.map(r => (
                      <tr key={r.sequence} className="border-b border-[var(--ff-border-primary)] last:border-0">
                        <td data-label="#" className="py-1.5 px-3 tabular-nums text-[var(--ff-text-secondary)]">{r.sequence}</td>
                        <td data-label="Period" className="py-1.5 px-3 text-[var(--ff-text-secondary)]">{MONTHS[r.duePeriodMonth - 1]} {r.duePeriodYear}</td>
                        <td data-label="Interest" className="py-1.5 px-3 text-right tabular-nums">{formatCurrency(r.interest)}</td>
                        <td data-label="Principal" className="py-1.5 px-3 text-right tabular-nums">{formatCurrency(r.principal)}</td>
                        <td data-label="Installment" className="py-1.5 px-3 text-right tabular-nums font-medium">{formatCurrency(r.installment)}</td>
                        <td data-label="Closing" className="py-1.5 px-3 text-right tabular-nums text-[var(--ff-text-secondary)]">{formatCurrency(r.closingBalance)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </div>
    </AppLayout>
  );
}
