/**
 * "Link again" (#1662): a FibreFlow worker whose stored link to an IsaFlow employee is gone is held on every push (the match
 * never guesses again by payroll code). A person with payroll rights names the employee; the ID number FibreFlow last sent for
 * the worker must agree with that employee's where both are known, and the act is written to the audit log. It writes the link
 * only: the hours go on the run when FibreFlow locks the week again. Refusals come before the first write (a 4xx commits).
 */
import { createHash } from 'crypto';
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { assertNotImpersonating } from '@/lib/auth/impersonationGuard';
import { log } from '@/lib/logger';
import { logAuditOrThrow } from '@/modules/accounting/services/core/auditTrailService';
import type { ComponentChangeActor } from '../payrollComponentAudit';
import { lockCompanyPayrollApprovals } from '../payrollRunLock';
import { matchedBefore } from './externalHoursMatch';
import { EXTERNAL_HOURS_SOURCE } from './externalHoursTypes';

export const idNumberHash = (idNumber: string | null): string | null =>
  (idNumber === null ? null : createHash('sha256').update(idNumber.trim()).digest('hex'));

export class ExternalLinkRefused extends Error {
  constructor(readonly status: 400 | 409, message: string) {
    super(message);
    this.name = 'ExternalLinkRefused';
  }
}

export interface LinkedAgain {
  employeeNumber: string;
  employeeName: string;
  /** False when FibreFlow or IsaFlow records no ID number, so nothing could be compared. */
  idNumberChecked: boolean;
}

export async function linkAgain(
  companyId: string, args: { workerRef: string; employeeNumber: string }, actor: ComponentChangeActor,
): Promise<LinkedAgain> {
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
    SELECT e.id::text AS id, e.employee_number, e.first_name, e.last_name, e.id_number,
           EXISTS (SELECT 1 FROM payroll_external_employee_links l
                    WHERE l.company_id = e.company_id AND l.source = ${EXTERNAL_HOURS_SOURCE} AND l.employee_id = e.id) AS taken
      FROM payroll_employees e
     WHERE e.company_id = ${companyId}::uuid AND e.employee_number = ${employeeNumber}
  `) as DbRow[];
  const employee = found[0];
  if (!employee) throw new ExternalLinkRefused(400, `No IsaFlow employee has the number ${employeeNumber}.`);
  if (employee.taken) throw new ExternalLinkRefused(409, `Employee ${employeeNumber} is already linked to another FibreFlow worker.`);

  const sent = (await sql`
    SELECT w.id_number_sha256 FROM payroll_external_hours_workers w
      JOIN payroll_external_hours_pushes p ON p.id = w.push_id AND p.company_id = w.company_id
     WHERE w.company_id = ${companyId}::uuid AND p.source = ${EXTERNAL_HOURS_SOURCE} AND w.worker_ref = ${workerRef}
     ORDER BY p.created_at DESC LIMIT 1
  `) as DbRow[];
  const theirs = sent[0]?.id_number_sha256 == null ? null : String(sent[0].id_number_sha256);
  const ours = employee.id_number == null || String(employee.id_number).trim() === '' ? null : idNumberHash(String(employee.id_number));
  if (theirs !== null && ours !== null && theirs !== ours) {
    throw new ExternalLinkRefused(409, `The ID number FibreFlow sent for this worker is not the one on employee ${employeeNumber}.`);
  }
  const idNumberChecked = theirs !== null && ours !== null;

  const id = String(employee.id);
  await sql`
    INSERT INTO payroll_external_employee_links (company_id, source, external_ref, employee_id, created_by)
    VALUES (${companyId}::uuid, ${EXTERNAL_HOURS_SOURCE}, ${workerRef}, ${id}::uuid, ${actor.userId})
  `;
  await logAuditOrThrow({
    companyId, userId: actor.userId, userEmail: actor.userEmail, action: 'create', entityType: 'payroll_external_link', entityId: id,
    entityRef: employeeNumber,
    changes: { fields: [
      { field: 'external_ref', old: null, new: workerRef, label: 'FibreFlow worker linked again' },
      { field: 'id_number_checked', old: null, new: idNumberChecked ? 'yes' : 'no', label: 'ID numbers compared' },
    ] },
  });
  log.info('FibreFlow worker linked again', { companyId, workerRef, employeeId: id, idNumberChecked }, 'payrollExternalHours');
  return { employeeNumber: String(employee.employee_number), employeeName: `${employee.first_name} ${employee.last_name}`.trim(), idNumberChecked };
}
