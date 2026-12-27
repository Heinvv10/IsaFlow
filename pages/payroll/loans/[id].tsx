/**
 * Loan detail — schedule grid + payment history + close actions.
 * Route: /payroll/loans/[id]
 */
import { useEffect, useState, useCallback } from 'react';
import { useRouter } from 'next/router';
import Link from 'next/link';
import { AppLayout } from '@/components/layout/AppLayout';
import { apiFetch, assertOk, apiErrorMessage, ApiEnvelopeError } from '@/lib/apiFetch';
import { formatCurrency } from '@/utils/formatters';
import { LoanExemptionCard } from '@/components/payroll/LoanExemptionCard';
import type { LoanExemption } from '@/modules/accounting/services/payroll/payrollLoanExemptionText';
import { fractionAsPercent } from '@/modules/accounting/services/payroll/loanRateInput';
import { chargedLoanRate } from '@/modules/accounting/services/payroll/payrollLoanSchedule';
import { Banknote, Loader2, AlertCircle, ArrowLeft, CheckCircle2, XCircle } from 'lucide-react';
import { payrollLoadMessage } from '@/lib/payrollDetailAccess';

interface ScheduleRow {
  id: string;
  sequence: number;
  duePeriodYear: number;
  duePeriodMonth: number;
  openingBalance: number;
  interest: number;
  principal: number;
  installment: number;
  closingBalance: number;
  paidFlag: boolean;
}

interface PaymentRow {
  id: string;
  periodYear: number;
  periodMonth: number;
  openingBalance: number;
  interestCharged: number;
  principalPaid: number;
  fringeBenefit: number;
  closingBalance: number;
}

interface Loan {
  id: string;
  loanNumber: string;
  description: string;
  employeeId: string;
  principal: number;
  annualInterestRate: number;
  termMonths: number;
  method: 'declining_balance' | 'straight_line' | 'interest_free';
  status: 'active' | 'settled' | 'written_off' | 'cancelled';
  outstandingBalance: number;
  totalInterestCharged: number;
  totalPrincipalPaid: number;
  startDate: string;
  firstPeriodYear: number;
  firstPeriodMonth: number;
  fringeExemption: LoanExemption | null;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export default function LoanDetailPage() {
  const router = useRouter();
  const id = typeof router.query.id === 'string' ? router.query.id : '';
  const [loan, setLoan] = useState<Loan | null>(null);
  const [schedule, setSchedule] = useState<ScheduleRow[]>([]);
  const [payments, setPayments] = useState<PaymentRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    setError('');
    try {
      const res = await apiFetch(`/api/payroll/loans/${id}`);
      if (res.status === 403) throw new ApiEnvelopeError(payrollLoadMessage(403, 'Could not load the loan - try again'));
      await assertOk(res, 'Could not load the loan - try again');
      const json = await res.json();
      const payload = (json.data ?? json) as { loan: Loan; schedule: ScheduleRow[]; payments: PaymentRow[] };
      setLoan(payload.loan);
      setSchedule(payload.schedule);
      setPayments(payload.payments);
    } catch (err) {
      setLoan(null); setSchedule([]); setPayments([]);
      setError(apiErrorMessage(err, 'Could not load the loan - try again'));
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => { void load(); }, [load]);

  async function close(status: 'settled' | 'written_off' | 'cancelled'): Promise<void> {
    const label = status === 'settled' ? 'settle' : status === 'written_off' ? 'write off' : 'cancel';
    if (!confirm(`${label.charAt(0).toUpperCase() + label.slice(1)} this loan? Cannot be reopened.`)) return;
    setBusy(true);
    try {
      const res = await apiFetch(`/api/payroll/loans/${id}/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      await assertOk(res, `Could not ${label} the loan - try again`);
      await load();
    } catch (err) {
      setError(apiErrorMessage(err, `Could not ${label} the loan - try again`));
    } finally {
      setBusy(false);
    }
  }

  if (loading) {
    return <AppLayout><div className="flex items-center justify-center py-16"><Loader2 className="h-8 w-8 animate-spin text-emerald-500" /></div></AppLayout>;
  }
  if (!loan) {
    return <AppLayout><div className="flex items-center justify-center gap-2 text-red-400 py-12"><AlertCircle className="h-5 w-5" /><span>{error || 'Loan not found'}</span></div></AppLayout>;
  }

  return (
    <AppLayout>
      <div className="min-h-screen bg-[var(--ff-bg-primary)]">
        <div className="border-b border-[var(--ff-border-primary)] bg-[var(--ff-bg-secondary)] px-6 py-4 flex items-center justify-between max-lg:flex-wrap max-lg:gap-3">
          <div className="flex items-center gap-3">
            <Link href="/payroll/loans" className="p-2 rounded-lg hover:bg-[var(--ff-bg-tertiary)] max-lg:min-h-11 max-lg:min-w-11 max-lg:inline-flex max-lg:items-center max-lg:justify-center">
              <ArrowLeft className="h-5 w-5 text-[var(--ff-text-secondary)]" />
            </Link>
            <div className="p-2 rounded-lg bg-emerald-500/10"><Banknote className="h-6 w-6 text-emerald-500" /></div>
            <div>
              <h1 className="text-xl font-semibold text-[var(--ff-text-primary)]">{loan.loanNumber} — {loan.description}</h1>
              <p className="text-sm text-[var(--ff-text-secondary)]">
                {loan.method.replace('_', ' ')} · {fractionAsPercent(chargedLoanRate(loan.method, loan.annualInterestRate)).toFixed(2)}% · {loan.termMonths} months · {loan.status}
              </p>
            </div>
          </div>
          {loan.status === 'active' && (
            <div className="flex gap-2 max-lg:flex-wrap">
              <button onClick={() => close('settled')} disabled={busy}
                className="inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-success-700 hover:bg-success-800 text-white text-sm font-medium disabled:opacity-50 max-lg:min-h-11">
                <CheckCircle2 className="h-4 w-4" /> Settle
              </button>
              <button onClick={() => close('written_off')} disabled={busy}
                className="inline-flex items-center gap-2 px-3 py-2 rounded-lg border border-red-500/40 text-red-400 text-sm font-medium hover:bg-red-500/10 disabled:opacity-50 max-lg:min-h-11">
                <XCircle className="h-4 w-4" /> Write off
              </button>
            </div>
          )}
        </div>

        <div className="p-6 space-y-6">
          {error && <div className="flex items-center gap-2 text-sm text-red-400 bg-red-500/10 rounded-lg p-3"><AlertCircle className="h-4 w-4" />{error}</div>}

          <div className="grid grid-cols-4 gap-4 max-lg:grid-cols-2">
            <Stat label="Principal" value={formatCurrency(loan.principal)} />
            <Stat label="Outstanding" value={formatCurrency(loan.outstandingBalance)} highlight />
            <Stat label="Interest paid" value={formatCurrency(loan.totalInterestCharged)} />
            <Stat label="Principal paid" value={formatCurrency(loan.totalPrincipalPaid)} />
          </div>

          {(loan.status === 'active' || loan.status === 'settled') && (
            <LoanExemptionCard key={loan.fringeExemption ?? 'none'} loanId={loan.id} current={loan.fringeExemption} onSaved={load} />
          )}

          <div className="rounded-lg border border-[var(--ff-border-primary)] bg-[var(--ff-surface-primary)] overflow-hidden">
            <div className="px-4 py-3 border-b border-[var(--ff-border-primary)] text-sm font-medium text-[var(--ff-text-primary)]">
              Amortisation schedule
            </div>
            <div className="max-h-[28rem] overflow-auto max-lg:max-h-none">
              <table className="w-full text-sm table-cards">
                <thead>
                  <tr className="border-b border-[var(--ff-border-primary)] bg-[var(--ff-bg-secondary)] text-left sticky top-0">
                    <th className="py-2 px-3 font-medium text-[var(--ff-text-secondary)]">#</th>
                    <th className="py-2 px-3 font-medium text-[var(--ff-text-secondary)]">Period</th>
                    <th className="py-2 px-3 font-medium text-[var(--ff-text-secondary)] text-right">Opening</th>
                    <th className="py-2 px-3 font-medium text-[var(--ff-text-secondary)] text-right">Interest</th>
                    <th className="py-2 px-3 font-medium text-[var(--ff-text-secondary)] text-right">Principal</th>
                    <th className="py-2 px-3 font-medium text-[var(--ff-text-secondary)] text-right">Installment</th>
                    <th className="py-2 px-3 font-medium text-[var(--ff-text-secondary)] text-right">Closing</th>
                    <th className="py-2 px-3"></th>
                  </tr>
                </thead>
                <tbody>
                  {schedule.map(r => (
                    <tr key={r.id} className={`border-b border-[var(--ff-border-primary)] last:border-0 ${r.paidFlag ? 'opacity-50' : ''}`}>
                      <td data-label="#" className="py-1.5 px-3 tabular-nums text-[var(--ff-text-secondary)]">{r.sequence}</td>
                      <td data-label="Period" className="py-1.5 px-3 text-[var(--ff-text-secondary)]">{MONTHS[r.duePeriodMonth - 1]} {r.duePeriodYear}</td>
                      <td data-label="Opening" className="py-1.5 px-3 text-right tabular-nums">{formatCurrency(r.openingBalance)}</td>
                      <td data-label="Interest" className="py-1.5 px-3 text-right tabular-nums">{formatCurrency(r.interest)}</td>
                      <td data-label="Principal" className="py-1.5 px-3 text-right tabular-nums">{formatCurrency(r.principal)}</td>
                      <td data-label="Installment" className="py-1.5 px-3 text-right tabular-nums font-medium">{formatCurrency(r.installment)}</td>
                      <td data-label="Closing" className="py-1.5 px-3 text-right tabular-nums text-[var(--ff-text-secondary)]">{formatCurrency(r.closingBalance)}</td>
                      <td data-label="Paid" className={`py-1.5 px-3${r.paidFlag ? '' : ' max-lg:!hidden'}`}>{r.paidFlag && <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {payments.length > 0 && (
            <div className="rounded-lg border border-[var(--ff-border-primary)] bg-[var(--ff-surface-primary)] overflow-hidden">
              <div className="px-4 py-3 border-b border-[var(--ff-border-primary)] text-sm font-medium text-[var(--ff-text-primary)]">
                Payments made
              </div>
              <table className="w-full text-sm table-cards">
                <thead>
                  <tr className="border-b border-[var(--ff-border-primary)] bg-[var(--ff-bg-secondary)] text-left">
                    <th className="py-2 px-3 font-medium text-[var(--ff-text-secondary)]">Period</th>
                    <th className="py-2 px-3 font-medium text-[var(--ff-text-secondary)] text-right">Interest</th>
                    <th className="py-2 px-3 font-medium text-[var(--ff-text-secondary)] text-right">Principal</th>
                    <th className="py-2 px-3 font-medium text-[var(--ff-text-secondary)] text-right">Fringe (3801)</th>
                    <th className="py-2 px-3 font-medium text-[var(--ff-text-secondary)] text-right">Closing</th>
                  </tr>
                </thead>
                <tbody>
                  {payments.map(p => (
                    <tr key={p.id} className="border-b border-[var(--ff-border-primary)] last:border-0">
                      <td data-label="Period" className="py-1.5 px-3">{MONTHS[p.periodMonth - 1]} {p.periodYear}</td>
                      <td data-label="Interest" className="py-1.5 px-3 text-right tabular-nums">{formatCurrency(p.interestCharged)}</td>
                      <td data-label="Principal" className="py-1.5 px-3 text-right tabular-nums">{formatCurrency(p.principalPaid)}</td>
                      <td data-label="Fringe (3801)" className="py-1.5 px-3 text-right tabular-nums">{formatCurrency(p.fringeBenefit)}</td>
                      <td data-label="Closing" className="py-1.5 px-3 text-right tabular-nums text-[var(--ff-text-secondary)]">{formatCurrency(p.closingBalance)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </AppLayout>
  );
}

function Stat({ label, value, highlight }: { label: string; value: string; highlight?: boolean }) {
  return (
    <div className="rounded-lg border border-[var(--ff-border-primary)] bg-[var(--ff-surface-primary)] p-4">
      <div className="text-xs text-[var(--ff-text-secondary)]">{label}</div>
      <div className={`mt-1 text-lg font-semibold tabular-nums ${highlight ? 'text-emerald-400' : 'text-[var(--ff-text-primary)]'}`}>{value}</div>
    </div>
  );
}
