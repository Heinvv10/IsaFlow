/**
 * FibreFlow worker -> IsaFlow employee (Hein's plan ruling 6). A stored link wins; otherwise FF's payroll_code must equal
 * the employee_number exactly (trimmed, case kept: numbers are unique per company, so no fuzzy match can pick one of two),
 * and the ID numbers must agree where both are given. Nothing is matched by name. A worker that cannot be matched is held
 * with the reason, never dropped. Reads only: the new links are written by storeLinks, after every whole-push refusal.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { EXTERNAL_HOURS_SOURCE } from './externalHoursTypes';

export interface WorkerIdentity { workerRef: string; workerName: string; payrollCode: string | null; idNumber: string | null }

export interface MatchedEmployee {
  id: string;
  employeeNumber: string;
  name: string;
  idNumber: string | null;
  payBasis: 'monthly' | 'hourly' | 'daily';
  payFrequency: 'monthly' | 'fortnightly' | 'weekly';
  ordinarilyWorksSundays: boolean;
}

export interface MatchOutcome {
  worker: WorkerIdentity;
  employee: MatchedEmployee | null;
  held: string | null;
  /** True when this push matched the worker for the first time: storeLinks writes the link. */
  newLink: boolean;
}

function employeeOf(r: DbRow): MatchedEmployee {
  return {
    id: String(r.id), employeeNumber: String(r.employee_number), name: `${r.first_name} ${r.last_name}`.trim(),
    idNumber: r.id_number == null || String(r.id_number).trim() === '' ? null : String(r.id_number).trim(),
    payBasis: r.pay_basis as MatchedEmployee['payBasis'], payFrequency: r.pay_frequency as MatchedEmployee['payFrequency'],
    ordinarilyWorksSundays: r.ordinarily_works_sundays === true,
  };
}

/** Each worker's employee, or the reason it is held. One read of the links and one of the employees, company-scoped. */
export async function matchWorkers(companyId: string, workers: readonly WorkerIdentity[]): Promise<MatchOutcome[]> {
  if (workers.length === 0) return [];
  const refs = workers.map((w) => w.workerRef);
  const codes = workers.map((w) => w.payrollCode).filter((c): c is string => c !== null);
  const links = (await sql`
    SELECT external_ref, employee_id::text AS employee_id FROM payroll_external_employee_links
     WHERE company_id = ${companyId}::uuid AND source = ${EXTERNAL_HOURS_SOURCE} AND external_ref = ANY(${refs}::text[])
  `) as DbRow[];
  const linkedTo = new Map(links.map((l) => [String(l.external_ref), String(l.employee_id)]));
  const rows = (await sql`
    SELECT e.id::text AS id, e.employee_number, e.first_name, e.last_name, e.id_number, e.pay_basis, e.pay_frequency,
           e.ordinarily_works_sundays,
           (SELECT l.external_ref FROM payroll_external_employee_links l
             WHERE l.company_id = e.company_id AND l.source = ${EXTERNAL_HOURS_SOURCE} AND l.employee_id = e.id) AS linked_ref
      FROM payroll_employees e
     WHERE e.company_id = ${companyId}::uuid
       AND (e.id = ANY(${[...linkedTo.values()]}::uuid[]) OR e.employee_number = ANY(${codes}::text[]))
  `) as DbRow[];
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  const byNumber = new Map(rows.map((r) => [String(r.employee_number), r]));

  const outcomes = workers.map((worker): MatchOutcome => {
    const hold = (held: string): MatchOutcome => ({ worker, employee: null, held, newLink: false });
    const linked = linkedTo.get(worker.workerRef);
    let row: DbRow | undefined;
    if (linked) {
      row = byId.get(linked);
      if (!row) return hold('Linked to an IsaFlow employee that no longer exists in this company.');
      if (worker.payrollCode !== null && String(row.employee_number) !== worker.payrollCode) {
        return hold(`Linked to IsaFlow employee ${String(row.employee_number)}, but FibreFlow now sends payroll code ${worker.payrollCode}. Correct the payroll code in FibreFlow.`);
      }
    } else {
      if (worker.payrollCode === null) return hold('No payroll code in FibreFlow: set it to the IsaFlow employee number.');
      row = byNumber.get(worker.payrollCode);
      if (!row) return hold(`No IsaFlow employee has employee number ${worker.payrollCode}.`);
      if (row.linked_ref != null && String(row.linked_ref) !== worker.workerRef) {
        return hold(`IsaFlow employee ${worker.payrollCode} is already linked to another FibreFlow worker.`);
      }
    }
    const employee = employeeOf(row);
    if (worker.idNumber !== null && employee.idNumber !== null && worker.idNumber !== employee.idNumber) {
      return hold(`The ID number in FibreFlow does not match IsaFlow employee ${employee.employeeNumber}'s.`);
    }
    return { worker, employee, held: null, newLink: !linked };
  });

  // Two workers that reach one employee would pay that person twice: both are held.
  const count = new Map<string, number>();
  for (const o of outcomes) if (o.employee) count.set(o.employee.id, (count.get(o.employee.id) ?? 0) + 1);
  return outcomes.map((o) => (o.employee && (count.get(o.employee.id) ?? 0) > 1
    ? { worker: o.worker, employee: null, held: `Two FibreFlow workers in this week reach IsaFlow employee ${o.employee.employeeNumber}.`, newLink: false }
    : o));
}

/** Store the first-time links (after every whole-push refusal has passed, so a refused push writes none). */
export async function storeLinks(companyId: string, outcomes: readonly MatchOutcome[], createdBy: string): Promise<void> {
  for (const o of outcomes) {
    if (!o.newLink || !o.employee) continue;
    await sql`
      INSERT INTO payroll_external_employee_links (company_id, source, external_ref, employee_id, created_by)
      VALUES (${companyId}::uuid, ${EXTERNAL_HOURS_SOURCE}, ${o.worker.workerRef}, ${o.employee.id}::uuid, ${createdBy})
    `;
  }
}
