/**
 * Cancel a once-off that a closed run may or may not have paid (payrollOnceOffMatch). The row's window is left as it
 * is, so runs up to the closed run read what they read before; no later run reads it (payrollCancelledOnceOff). It
 * takes Approve on pay runs, as approving the run does, and a confirmation of what follows.
 */
import { withTransaction, type DbRow } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { isUuidParam } from '@/lib/validation';
import { formatMoney } from '@/lib/money/formatMoney';
import { assertMayApprove } from '@/modules/accounting/services/core/approvePermission';
import { lockCompanyPayrollForComponentChange } from './payrollComponentPaidMonths';
import { auditComponentChange, type ComponentChangeActor } from './payrollComponentAudit';
import { holdsAsPaid, onceOffHolders } from './payrollOnceOffHold';
import { cancelConsequence } from './payrollOnceOffUnclearText';

export class UnclearCancelNeedsConfirm extends Error {
  constructor(readonly consequence: string) { super(consequence); this.name = 'UnclearCancelNeedsConfirm'; }
}

/** Null when the row is not such a once-off: the ordinary cancel (payrollComponentDateEdit) applies. */
export async function cancelUnclearOnceOff(
  companyId: string, assignmentId: string, confirmed: boolean, actor: ComponentChangeActor,
): Promise<{ componentName: string; amount: number } | null> {
  if (!isUuidParam(assignmentId)) return null;
  return withTransaction(async (tx) => {
    await lockCompanyPayrollForComponentChange(tx, companyId);
    const row = ((await tx`
      SELECT pec.employee_id, pec.amount, pec.effective_from, pec.effective_to, pc.name
        FROM payroll_employee_components pec
        JOIN payroll_employees e ON e.id = pec.employee_id AND e.company_id = ${companyId}::uuid
        JOIN payroll_components pc ON pc.id = pec.component_id
       WHERE pec.id = ${assignmentId}::uuid AND pec.is_recurring = FALSE AND pec.cancelled_after IS NULL
         FOR UPDATE OF pec
    `) as DbRow[])[0];
    if (!row) return null;
    const holders = (await onceOffHolders(companyId, String(row.employee_id), null, [assignmentId], tx)).get(assignmentId) ?? [];
    const open = holders.filter((h) => (h.final || h.posted) && h.unclear).sort((a, b) => a.end.localeCompare(b.end));
    const newest = open[open.length - 1];
    if (!newest || holders.some(holdsAsPaid)) return null;
    await assertMayApprove(companyId, actor.userId, 'payroll', 'pay runs');
    const { dates, paid } = newest.unclear!;
    if (!confirmed) throw new UnclearCancelNeedsConfirm(cancelConsequence(formatMoney(Number(row.amount)), dates.length - 1, paid));
    await tx`
      UPDATE payroll_employee_components
         SET cancelled_after = ${newest.end}::date, cancelled_by = ${actor.userId}::uuid, cancelled_at = clock_timestamp()
       WHERE id = ${assignmentId}::uuid
    `;
    const window = { from: fmtDate(row.effective_from), to: row.effective_to ? fmtDate(row.effective_to) : null, recurring: false };
    await auditComponentChange(tx, companyId, assignmentId, window, window, 'cancel', actor, { reason: 'unclear match' });
    return { componentName: String(row.name), amount: Number(row.amount) };
  });
}
