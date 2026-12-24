/**
 * Employee Loans list. Route: /payroll/loans
 */
import { useEffect, useState, useCallback } from 'react';
import Link from 'next/link';
import { AppLayout } from '@/components/layout/AppLayout';
import { apiFetch, apiErrorMessage, assertOk, ApiEnvelopeError } from '@/lib/apiFetch';
import { formatCurrency } from '@/utils/formatters';
import { fractionAsPercent } from '@/modules/accounting/services/payroll/loanRateInput';
import { chargedLoanRate } from '@/modules/accounting/services/payroll/payrollLoanSchedule';
import { Banknote, Loader2, AlertCircle, Plus } from 'lucide-react';
import { payrollLoadMessage } from '@/lib/payrollDetailAccess';
import { WriteOnly } from '@/components/payroll/WriteOnly';

interface LoanRow {
  id: string;
  employeeId: string;
  loanNumber: string;
  description: string;
  principal: number;
  outstandingBalance: number;
  annualInterestRate: number;
  termMonths: number;
  method: 'declining_balance' | 'straight_line' | 'interest_free';
  status: 'active' | 'settled' | 'written_off' | 'cancelled';
  startDate: string;
}

function StatusBadge({ status }: { status: LoanRow['status'] }) {
  const c: Record<LoanRow['status'], string> = {
    active: 'bg-blue-500/10 text-blue-400',
    settled: 'bg-emerald-500/10 text-emerald-400',
    written_off: 'bg-red-500/10 text-red-400',
    cancelled: 'bg-gray-500/10 text-gray-400',
  };
  return <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${c[status]}`}>{status.replace('_', ' ')}</span>;
}

export default function LoansListPage() {
  const [loans, setLoans] = useState<LoanRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [statusFilter, setStatusFilter] = useState<'' | LoanRow['status']>('');

  const [componentsMissing, setComponentsMissing] = useState(false);
  const [componentsError, setComponentsError] = useState('');
  const [seeding, setSeeding] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    setComponentsError('');
    try {
      const qs = statusFilter ? `?status=${statusFilter}` : '';
      const [loansRes, compRes] = await Promise.all([
        apiFetch(`/api/payroll/loans${qs}`),
        apiFetch('/api/payroll/components'),
      ]);
      if (loansRes.status === 403) throw new ApiEnvelopeError(payrollLoadMessage(403, 'Could not load the loans - try again'));
      await assertOk(loansRes, 'Could not load the loans - try again');
      const json = await loansRes.json();
      setLoans((json.data ?? json) as LoanRow[]);
      try {
        await assertOk(compRes, 'Could not check the loan payslip components - try again');
        const compJson = await compRes.json();
        const components = (compJson.data ?? compJson) as Array<{ sarsSourceCode: string }>;
        const codes = new Set(components.map(c => c.sarsSourceCode));
        setComponentsMissing(!codes.has('LOAN') || !codes.has('3801'));
      } catch (compErr) {
        setComponentsMissing(false);
        setComponentsError(apiErrorMessage(compErr, 'Could not check the loan payslip components - try again'));
      }
    } catch (err) {
      setLoans([]);
      setError(apiErrorMessage(err, 'Could not load the loans - try again'));
    } finally {
      setLoading(false);
    }
  }, [statusFilter]);

  async function seedComponents(): Promise<void> {
    setSeeding(true);
    setComponentsError('');
    try {
      const res = await apiFetch('/api/payroll/loans/setup-components', { method: 'POST' });
      await assertOk(res, 'Could not set up the loan components - try again');
      await load();
    } catch (err) {
      setComponentsError(apiErrorMessage(err, 'Could not set up the loan components - try again'));
    } finally {
      setSeeding(false);
    }
  }

  useEffect(() => { void load(); }, [load]);

  return (
    <AppLayout>
      <div className="min-h-screen bg-[var(--ff-bg-primary)]">
        <div className="border-b border-[var(--ff-border-primary)] bg-[var(--ff-bg-secondary)] px-6 py-4 flex items-center justify-between max-lg:flex-wrap max-lg:gap-3">
          <div className="flex items-center gap-3">
            <div className="p-2 rounded-lg bg-emerald-500/10">
              <Banknote className="h-6 w-6 text-emerald-500" />
            </div>
            <div>
              <h1 className="text-xl font-semibold text-[var(--ff-text-primary)]">Employee Loans</h1>
              <p className="text-sm text-[var(--ff-text-secondary)]">Loan agreements, amortisation, and in-period deductions</p>
            </div>
          </div>
          <WriteOnly>
            <Link href="/payroll/loans/new" className="flex items-center gap-2 px-4 py-2 rounded-lg bg-success-700 hover:bg-success-800 text-white text-sm font-medium max-lg:min-h-11">
              <Plus className="h-4 w-4" /> New Loan
            </Link>
          </WriteOnly>
        </div>

        <div className="p-6 space-y-4">
          {componentsMissing && !loading && (
            <div className="flex items-center justify-between gap-4 max-lg:flex-wrap rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm">
              <div className="text-amber-300">
                Loan payslip components not configured. Without these, loan payments record but don&apos;t appear on payslips.
              </div>
              <WriteOnly>
                <button onClick={seedComponents} disabled={seeding}
                  className="px-3 py-1.5 rounded-md bg-amber-600 hover:bg-amber-700 text-white text-xs font-medium disabled:opacity-50 max-lg:min-h-11">
                  {seeding ? 'Creating...' : 'Create loan components'}
                </button>
              </WriteOnly>
            </div>
          )}

          {componentsError && !loading && (
            <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-300">
              <AlertCircle className="h-4 w-4 shrink-0" /><span>{componentsError}</span>
            </div>
          )}

          <div className="flex items-center gap-3">
            <label className="text-sm text-[var(--ff-text-secondary)]">Status</label>
            <select value={statusFilter} onChange={e => setStatusFilter(e.target.value as LoanRow['status'] | '')}
              className="rounded-md bg-[var(--ff-surface-primary)] border border-[var(--ff-border-primary)] text-sm px-2 py-1 text-[var(--ff-text-primary)] max-lg:min-h-11">
              <option value="">All</option>
              <option value="active">Active</option>
              <option value="settled">Settled</option>
              <option value="written_off">Written off</option>
              <option value="cancelled">Cancelled</option>
            </select>
          </div>

          {loading ? (
            <div className="flex items-center justify-center py-16"><Loader2 className="h-8 w-8 animate-spin text-emerald-500" /></div>
          ) : error ? (
            <div className="flex items-center justify-center gap-2 text-red-400 py-12"><AlertCircle className="h-5 w-5" /><span>{error}</span></div>
          ) : loans.length === 0 ? (
            <div className="text-center py-16">
              <Banknote className="h-12 w-12 text-[var(--ff-text-tertiary)] mx-auto mb-3" />
              <p className="text-[var(--ff-text-secondary)] font-medium">No loans yet</p>
              <WriteOnly>
                <Link href="/payroll/loans/new" className="inline-flex items-center gap-2 mt-4 px-4 py-2 rounded-lg bg-success-700 hover:bg-success-800 text-white text-sm font-medium max-lg:min-h-11">
                  <Plus className="h-4 w-4" /> Create first loan
                </Link>
              </WriteOnly>
            </div>
          ) : (
            <div className="rounded-lg border border-[var(--ff-border-primary)] overflow-hidden bg-[var(--ff-surface-primary)]">
              <table className="table-cards w-full text-sm">
                <thead>
                  <tr className="border-b border-[var(--ff-border-primary)] bg-[var(--ff-bg-secondary)] text-left">
                    <th className="py-3 px-4 font-medium text-[var(--ff-text-secondary)]">Loan #</th>
                    <th className="py-3 px-4 font-medium text-[var(--ff-text-secondary)]">Description</th>
                    <th className="py-3 px-4 font-medium text-[var(--ff-text-secondary)]">Method</th>
                    <th className="py-3 px-4 font-medium text-[var(--ff-text-secondary)]">Status</th>
                    <th className="py-3 px-4 font-medium text-[var(--ff-text-secondary)] text-right">Rate</th>
                    <th className="py-3 px-4 font-medium text-[var(--ff-text-secondary)] text-right">Principal</th>
                    <th className="py-3 px-4 font-medium text-[var(--ff-text-secondary)] text-right">Outstanding</th>
                    <th className="py-3 px-4"></th>
                  </tr>
                </thead>
                <tbody>
                  {loans.map(l => (
                    <tr key={l.id} className="border-b border-[var(--ff-border-primary)] last:border-0 hover:bg-[var(--ff-bg-tertiary)]">
                      <td data-label="Loan #" className="py-3 px-4 font-id text-[var(--ff-text-primary)]">{l.loanNumber}</td>
                      <td data-label="Description" className="py-3 px-4 text-[var(--ff-text-primary)]">{l.description}</td>
                      <td data-label="Method" className="py-3 px-4 text-[var(--ff-text-secondary)]">{l.method.replace('_', ' ')}</td>
                      <td data-label="Status" className="py-3 px-4"><StatusBadge status={l.status} /></td>
                      <td data-label="Rate" className="py-3 px-4 text-right tabular-nums text-[var(--ff-text-secondary)]">{fractionAsPercent(chargedLoanRate(l.method, l.annualInterestRate)).toFixed(2)}%</td>
                      <td data-label="Principal" className="py-3 px-4 text-right tabular-nums text-[var(--ff-text-primary)]">{formatCurrency(l.principal)}</td>
                      <td data-label="Outstanding" className="py-3 px-4 text-right tabular-nums text-[var(--ff-text-primary)] font-medium">{formatCurrency(l.outstandingBalance)}</td>
                      <td className="py-3 px-4 text-right">
                        <Link href={`/payroll/loans/${l.id}`} className="text-emerald-400 hover:text-emerald-300 text-xs font-medium max-lg:inline-flex max-lg:items-center max-lg:min-h-11">Open</Link>
                      </td>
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
