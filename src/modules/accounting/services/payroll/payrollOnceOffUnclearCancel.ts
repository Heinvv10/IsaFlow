/**
 * A once-off that a closed run may or may not have paid (payrollOnceOffMatch) changes in ONE way: this cancel. The row's
 * window is left as it is, so runs up to the closed run read what they read before; no later run reads it
 * (payrollCancelledOnceOff). It takes Approve on pay runs, as approving the run does, and a confirmation of what
 * follows. Every other writer that would end, move, re-price or cut an assignment calls refuseUnclearChange
 * (the writer census enforces it): moving or re-pricing one of the pair would decide, unseen, which one was paid.
 */
import { withTransaction, type DbRow, type TxSql } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { isUuidParam } from '@/lib/validation';
import { formatMoney } from '@/lib/money/formatMoney';
import { assertMayApprove } from '@/modules/accounting/services/core/approvePermission';
import { lockCompanyPayrollForComponentChange } from './payrollComponentPaidMonths';
import { auditComponentChange, type ComponentChangeActor } from './payrollComponentAudit';
import { EmployeeComponentRefused } from './payrollEmployeeComponentRefused';
import { holdsAsPaid, onceOffHolders, type OnceOffHolder } from './payrollOnceOffHold';
import { cancelConsequence } from './payrollOnceOffUnclearText';

export class UnclearCancelNeedsConfirm extends Error {
  constructor(readonly consequence: string) { super(consequence); this.name = 'UnclearCancelNeedsConfirm'; }
}

/** The latest closed run that may have paid this once-off and did not say; undefined when it is not such a once-off. */
async function unclearHolder(tx: TxSql, companyId: string, employeeId: string, assignmentId: string): Promise<OnceOffHolder | undefined> {
  const holders = (await onceOffHolders(companyId, employeeId, null, [assignmentId], tx)).get(assignmentId) ?? [];
  if (holders.some(holdsAsPaid)) return undefined;
  return holders.filter((h) => (h.final || h.posted) && h.unclear).sort((a, b) => a.end.localeCompare(b.end)).at(-1);
}

/**
 * Refuses (nothing written) a change to any of these assignments that a closed run may have paid. Call it under the
 * company's payroll lock, before the write. A recurring or cancelled row is never one.
 */
export async function refuseUnclearChange(tx: TxSql, companyId: string, employeeId: string, assignmentIds: string[]): Promise<void> {
  if (assignmentIds.length === 0) return;
  const rows = (await tx`
    SELECT pec.id, pc.name FROM payroll_employee_components pec
      JOIN payroll_employees e ON e.id = pec.employee_id AND e.company_id = ${companyId}::uuid
      JOIN payroll_components pc ON pc.id = pec.component_id
     WHERE pec.id = ANY(${assignmentIds}::uuid[]) AND pec.is_recurring = FALSE AND pec.cancelled_after IS NULL
  `) as DbRow[];
  for (const row of rows) {
    if (await unclearHolder(tx, companyId, employeeId, String(row.id))) {
      throw new EmployeeComponentRefused(`${String(row.name)}: a pay run may already have paid this once-off and did not record which of `
        + 'the equal ones it paid, so it cannot be changed. Cancel it on the employee profile; if it is still owed, enter it again with a new date.');
    }
  }
}

/** Null when the row is not such a once-off: the ordinary End (payrollComponentDateEdit) applies. */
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
    const newest = await unclearHolder(tx, companyId, String(row.employee_id), assignmentId);
    if (!newest) return null;
    await assertMayApprove(companyId, actor.userId, 'payroll', 'pay runs');
    const { dates, paid } = newest.unclear!;
    if (!confirmed) throw new UnclearCancelNeedsConfirm(cancelConsequence(formatMoney(Number(row.amount)), dates.length - 1, paid));
    await tx`
      UPDATE payroll_employee_components
         SET cancelled_after = ${newest.end}::date, cancelled_by = ${actor.userId}::text, cancelled_at = clock_timestamp()
       WHERE id = ${assignmentId}::uuid
    `;
    const window = { from: fmtDate(row.effective_from), to: row.effective_to ? fmtDate(row.effective_to) : null, recurring: false };
    await auditComponentChange(tx, companyId, assignmentId, window, window, 'cancel', actor, { reason: 'unclear match' });
    return { componentName: String(row.name), amount: Number(row.amount) };
  });
}
