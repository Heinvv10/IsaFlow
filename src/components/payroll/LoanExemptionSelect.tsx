/** Why a loan carries no fringe benefit (the user chooses it), with what the chosen reason covers. */
import { Select } from '@/components/ui/Select';
import {
  LOAN_EXEMPTIONS, LOAN_EXEMPTION_HELP, LOAN_EXEMPTION_LABELS, type LoanExemption,
} from '@/modules/accounting/services/payroll/payrollLoanExemptionText';

const OPTIONS = [
  { value: '', label: 'None: the loan carries the benefit' },
  ...LOAN_EXEMPTIONS.map((value) => ({ value, label: LOAN_EXEMPTION_LABELS[value] })),
];

export function LoanExemptionSelect({ value, onChange }: { value: LoanExemption | null; onChange: (value: LoanExemption | null) => void }) {
  return (
    <div>
      <Select label="No fringe benefit because" options={OPTIONS} value={value ?? ''} touchTarget
        onChange={(next) => onChange((next || null) as LoanExemption | null)} />
      {value && <p className="mt-1 text-xs text-[var(--ff-text-secondary)]">{LOAN_EXEMPTION_HELP[value]}</p>}
    </div>
  );
}
