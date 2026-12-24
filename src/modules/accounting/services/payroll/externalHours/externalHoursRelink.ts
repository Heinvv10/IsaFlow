/**
 * "Link again" (#1662): a FibreFlow worker whose stored link to an IsaFlow employee is gone is held on every push (the match
 * never guesses again by payroll code). A person with payroll rights names the employee. The ID or passport number of the
 * latest push that sent one (externalHoursIdentity) must agree where both sides have one; where either has none, or the
 * employee's numbers changed after that push compared them, the person confirms who it is and gives a reason, and the worker
 * stays flagged until a later push's number agrees. It writes the link
 * and an audit row only: the hours go on the run when FibreFlow locks the week again. Refusals come before the first write.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { assertNotImpersonating } from '@/lib/auth/impersonationGuard';
import { log } from '@/lib/logger';
import { logAuditOrThrow } from '@/modules/accounting/services/core/auditTrailService';
import { payrollIdentityChangedSince } from '@/modules/accounting/services/core/entityChanges/entityChangeQuery';
import type { ComponentChangeActor } from '../payrollComponentAudit';
import { lockCompanyPayrollApprovals } from '../payrollRunLock';
import { BELONGS_TO_ANOTHER, identitiesOf, identityVerdict, normaliseIdentity, type IdentityKind } from './externalHoursIdentity';
import { matchedBefore } from './externalHoursMatch';
import { EXTERNAL_HOURS_SOURCE } from './externalHoursTypes';

export class ExternalLinkRefused extends Error {
  constructor(readonly status: 400 | 409, message: string) {
    super(message);
    this.name = 'ExternalLinkRefused';
  }
}

export interface LinkAgainRequest { workerRef: string; employeeNumber: string; confirmed: boolean; reason: string }

export interface LinkedAgain {
  /** False: nothing could be compared and the confirmation or its reason is missing. Nothing was written. */
  linked: boolean;
  employeeNumber: string;
  employeeName: string;
  idNumberChecked: boolean;
}

/** A reason is free text in the audit log: an ID or passport number must not get in through it. */
function refuseNumberIn(reason: string, numbers: readonly string[]): void {
  // Spaces only for the digit run: a date written with hyphens is not an ID number.
  if (/\d{6,}/.test(reason.replace(/\s+/g, '')) || numbers.some((n) => (normaliseIdentity(reason) ?? '').includes(n))) {
    throw new ExternalLinkRefused(400, 'Leave ID and passport numbers out of the reason.');
  }
}

export async function linkAgain(companyId: string, args: LinkAgainRequest, actor: ComponentChangeActor): Promise<LinkedAgain> {
  await assertNotImpersonating();
  await lockCompanyPayrollApprovals(null, companyId); // the lock every push takes: no push matches while the link is written
  const { workerRef, employeeNumber } = args;
  const linked = (await sql`
    SELECT 1 FROM payroll_external_employee_links
     WHERE company_id = ${companyId}::uuid AND source = ${EXTERNAL_HOURS_SOURCE} AND external_ref = ${workerRef}
  `) as DbRow[];
  if (linked.length > 0 || !(await matchedBefore(companyId, [workerRef])).has(workerRef)) {
    throw new ExternalLinkRefused(409, 'This worker has no missing link: there is nothing to link again.');
  }
  const found = (await sql`
    SELECT e.id::text AS id, e.employee_number, e.first_name, e.last_name, e.id_number, e.passport_number,
           EXISTS (SELECT 1 FROM payroll_external_employee_links l
                    WHERE l.company_id = e.company_id AND l.source = ${EXTERNAL_HOURS_SOURCE} AND l.employee_id = e.id) AS taken
      FROM payroll_employees e
     WHERE e.company_id = ${companyId}::uuid AND e.employee_number = ${employeeNumber}
  `) as DbRow[];
  const employee = found[0];
  if (!employee) throw new ExternalLinkRefused(400, `No IsaFlow employee has the number ${employeeNumber}.`);
  if (employee.taken) throw new ExternalLinkRefused(409, `Employee ${employeeNumber} is already linked to another FibreFlow worker.`);
  const id = String(employee.id);

  // The newest push that SENT a number: a later one without it never takes the comparison away.
  const sent = (await sql`
    SELECT w.id_kind, w.id_matches::text[] AS id_matches, p.created_at::text AS at FROM payroll_external_hours_workers w
      JOIN payroll_external_hours_pushes p ON p.id = w.push_id AND p.company_id = w.company_id
     WHERE w.company_id = ${companyId}::uuid AND p.source = ${EXTERNAL_HOURS_SOURCE} AND w.worker_ref = ${workerRef} AND w.id_kind IS NOT NULL
     ORDER BY p.created_at DESC LIMIT 1
  `) as DbRow[];
  const matches = (sent[0]?.id_matches ?? []) as string[];
  const verdict = identityVerdict((sent[0]?.id_kind ?? null) as IdentityKind | null, matches, id, employee);
  if (verdict === 'differs') {
    throw new ExternalLinkRefused(409, `The ID or passport number FibreFlow sent for this worker is not the one on employee ${employeeNumber}. `
      + 'If it was just corrected, lock the week in FibreFlow again first.');
  }
  if (verdict === 'another') throw new ExternalLinkRefused(409, BELONGS_TO_ANOTHER);
  // What the push compared is only good while the employee's numbers are still the ones it saw.
  const checked = verdict === 'same' && !(await payrollIdentityChangedSince(companyId, id, String(sent[0]!.at)));
  const numbers = identitiesOf(employee);

  const name = `${employee.first_name} ${employee.last_name}`.trim();
  const answer = { employeeNumber: String(employee.employee_number), employeeName: name, idNumberChecked: checked };
  const reason = args.reason.trim();
  if (!checked) {
    if (!args.confirmed || reason === '') return { ...answer, linked: false };
    refuseNumberIn(reason, numbers);
  }

  await sql`
    INSERT INTO payroll_external_employee_links (company_id, source, external_ref, employee_id, created_by, id_unchecked)
    VALUES (${companyId}::uuid, ${EXTERNAL_HOURS_SOURCE}, ${workerRef}, ${id}::uuid, ${actor.userId}, ${!checked})
  `;
  await logAuditOrThrow({
    companyId, userId: actor.userId, userEmail: actor.userEmail, action: 'create', entityType: 'payroll_external_link', entityId: id,
    entityRef: employeeNumber,
    changes: { fields: [
      { field: 'external_ref', old: null, new: workerRef, label: 'FibreFlow worker linked again' },
      { field: 'id_check', old: null, new: checked ? 'numbers agree' : 'no ID check', label: 'ID or passport number' },
      ...(checked ? [] : [{ field: 'reason', old: null, new: reason, label: 'Confirmed as the same person because' }]),
    ] },
  });
  log.info('FibreFlow worker linked again', { companyId, workerRef, employeeId: id, idNumberChecked: checked }, 'payrollExternalHours');
  return { ...answer, linked: true };
}
