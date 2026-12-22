/**
 * An employee's pay frequency (wave 6 FQd; grill F16: its own field, route and mapper; migration 999a's
 * payroll_employees.pay_frequency). A run pays only the employees of its own frequency (FQa F3), so this decides
 * which runs pay the employee.
 *
 * `setEmployeePayFrequency` writes this company's employee only, under the company's payroll-approval lock (no run is
 * approved between the checks and the write) and the employee's row lock, and refuses BEFORE any write:
 *   - anyone but an owner or admin: it moves pay (EmployeePayFrequencyForbidden, 403);
 *   - what calculate would refuse for the new frequency (coordinator ruling on #1622: frequency change rules shared
 *     with calculate, FQc's payrollFrequencyGuard, one source of truth), as PayFrequencyRefusedError:
 *       - assertFrequencyChangeAllowed: a final line this tax year at another frequency (409, change at the start of a
 *         tax year), or a non-cancelled run of another frequency that already pays the employee this month (409
 *         PAY_PERIOD_OVERLAP);
 *       - weekly or fortnightly: unsupportedTerms, the terms calculate cannot cost (a 3801 loan benefit component, an
 *         active loan, a hand-entered 38xx outside NON_CASH_WHEN_ASSIGNED), in force from the first run's first day (firstPeriodAt; 400; Hein rulings
 *         §0a.11 and C). Other fringe benefits are costed per period since wave 7 FW1, regular-pay directives since FW2.
 * Each change writes one audit_log `update` row; the value already on file writes nothing.
 */
import { sql, withTransaction } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { logAuditOrThrow } from '@/modules/accounting/services/core/auditTrailService';
import { lockCompanyPayrollForComponentChange } from './payrollCompanyLock';
import { payFrequencyOf } from './payrollFrequency';
import { isPayFrequencyRefused, PayFrequencyRefusedError } from './payrollFrequencyGuard';
import { awaitingRows, awaitingWords, CASH_BENEFIT_NOT_SUPPORTED, LOANS_NOT_SUPPORTED, unsupportedTerms } from './payrollFrequencyTerms';
import { assertFrequencyChangeAllowed, firstPeriodAt } from './payrollFrequencyChange';
import { employeeName } from './payrollFrequencyStraddle';
import { formatDay } from './payrollPayWeek';
import { todaySast } from './payrollPayWeekSettings';
import type { PayFrequency, UnsupportedValue } from './payrollTypesRun';
import type { EmployeeEmailActor } from './payrollEmployeeEmail';

export class EmployeePayFrequencyForbidden extends Error {
  constructor() {
    super("Only an owner or admin can change an employee's pay frequency.");
    this.name = 'EmployeePayFrequencyForbidden';
  }
}

const has = (v: unknown) => Array.isArray(v) && v.length > 0;

/** unsupportedTerms' loan terms in plain words: 'a 3801 loan benefit', 'an active loan'. */
function termsWords(row: DbRow): string[] {
  return [has(row.loan_benefit) && 'a 3801 loan benefit', has(row.loans) && 'an active loan']
    .filter((x): x is string => typeof x === 'string');
}

/** This company's employee's frequency; undefined when the employee is not this company's. */
export async function readEmployeePayFrequency(companyId: string, employeeId: string): Promise<PayFrequency | UnsupportedValue | undefined> {
  const rows = (await sql`
    SELECT pay_frequency FROM payroll_employees WHERE id = ${employeeId}::uuid AND company_id = ${companyId}::uuid
  `) as DbRow[];
  return rows.length === 0 ? undefined : payFrequencyOf(rows[0]!.pay_frequency);
}

export async function setEmployeePayFrequency(
  companyId: string, employeeId: string, frequency: PayFrequency, actor: EmployeeEmailActor, mayChange: boolean,
  today = todaySast(),
): Promise<{ payFrequency: PayFrequency | UnsupportedValue } | null> {
  return withTransaction(async (tx) => {
    await lockCompanyPayrollForComponentChange(tx, companyId);
    const rows = (await tx`
      SELECT pay_frequency, first_name, last_name FROM payroll_employees WHERE id = ${employeeId}::uuid AND company_id = ${companyId}::uuid FOR UPDATE
    `) as DbRow[];
    if (rows.length === 0) return null;
    const old = String(rows[0]!.pay_frequency);
    if (old === frequency) return { payFrequency: frequency };
    if (!mayChange) throw new EmployeePayFrequencyForbidden();
    const name = employeeName(rows[0]!);
    try {
      await assertFrequencyChangeAllowed(companyId, employeeId, frequency, today);
    } catch (err) {
      // The mid-year rule, in the writer's words (review #1622 UI M2); its overlap refusal is already the user's sentence.
      if (isPayFrequencyRefused(err) && err.reasons.some((r) => r.clause === 'frequency_change')) {
        throw new PayFrequencyRefusedError(409, [{ clause: 'frequency_change', detail: `${name} was paid at another frequency earlier in `
          + `this tax year. A pay frequency can change only at the start of a tax year, on 1 March.` }], 'PAY_FREQUENCY_REFUSED', true);
      }
      throw err;
    }
    if (frequency !== 'monthly') {
      // The terms calculate cannot cost (FQc's unsupportedTerms, the same check, from the first run's own first day), said for this employee.
      const { from, lastDay, unpaid } = await firstPeriodAt(companyId, employeeId, frequency, today);
      const terms = await unsupportedTerms(companyId, [employeeId], { from, to: frequency });
      const loans = termsWords(terms);
      const why = [
        ...(loans.length > 0 ? [`${name} has ${loans.join(' and ')}, and ${LOANS_NOT_SUPPORTED}.`] : []),
        ...(has(terms.cash_benefit) ? [`${name} has a hand-entered fringe benefit (a 38xx code) that ${CASH_BENEFIT_NOT_SUPPORTED}.`] : []),
      ];
      // Due only because a run that paid it is reopened: ending the row is not the way.
      const again = awaitingRows(terms).map((a) => `${name}'s ${awaitingWords(a)}. Approve ${a.runs.length > 1 ? 'them' : 'it'} again first, or keep ${name} ${old}.`);
      if (why.length > 0 || again.length > 0) {
        const many = loans.length + (has(terms.cash_benefit) ? 1 : 0) > 1;
        // A component row still in force in that run is read, so "end it" says by when; a loan is settled, not dated.
        const by = has(terms.cash_benefit) || has(terms.loan_benefit) ? ` (${many ? 'their' : 'its'} last day no later than ${formatDay(lastDay)})` : '';
        throw new PayFrequencyRefusedError(400, [{ clause: 'frequency_terms',
          detail: [...(why.length === 0 ? [] : [`${why.join(' ')} End ${many ? 'them' : 'it'} first${by}, or keep ${name} ${old}.`
            + (by && unpaid ? ` No approved ${old} run pays ${formatDay(unpaid)} yet: a benefit that runs past it stays due for that day.` : '')]), ...again].join(' ') }], 'PAY_FREQUENCY_REFUSED', true);
      }
    }
    await tx`
      UPDATE payroll_employees SET pay_frequency = ${frequency}, updated_at = now()
       WHERE id = ${employeeId}::uuid AND company_id = ${companyId}::uuid
    `;
    await logAuditOrThrow({
      companyId, userId: actor.userId, userEmail: actor.userEmail, action: 'update', entityType: 'payroll_employee',
      entityId: employeeId, changes: { fields: [{ field: 'pay_frequency', old, new: frequency, label: 'Pay frequency' }] },
      ip: actor.ip, userAgent: actor.userAgent, sessionId: actor.sessionId ?? undefined,
    });
    return { payFrequency: frequency };
  });
}
