/**
 * FibreFlow worker -> IsaFlow employee (Hein's plan ruling 6). The link is stored once matched and then wins: a changed
 * payroll code does not move or hold the worker. Without one, FF's payroll_code must equal the employee_number exactly
 * (trimmed, case kept: numbers are unique per company, so no fuzzy match can pick one of two). The ID or passport numbers
 * must agree, where both are given, at EVERY push, and one that only another
 * employee has holds the worker (externalHoursIdentity). A link that was stored and is gone is not matched again by code;
 * two workers of one week reaching one employee are both held. Nothing is matched by name. A worker that cannot be matched is held with the
 * reason, never dropped. Reads only: the new links are written by storeLinks, after every whole-push refusal.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { BELONGS_TO_ANOTHER, identitiesOf, identityVerdict, isMalformedId, kindSent, type IdentityKind } from './externalHoursIdentity';
import { EXTERNAL_HOURS_SOURCE } from './externalHoursTypes';

export interface WorkerIdentity {
  workerRef: string; workerName: string; payrollCode: string | null; idNumber: string | null; idKind: IdentityKind | null;
}

export interface MatchedEmployee {
  id: string;
  employeeNumber: string;
  name: string;
  payBasis: 'monthly' | 'hourly' | 'daily';
  payFrequency: 'monthly' | 'fortnightly' | 'weekly';
  ordinarilyWorksSundays: boolean;
  startDate: string | null;
  hoursPerDay: number | null;
  /** Their last working day ('YYYY-MM-DD'), null while employed with no end date. */
  endDate: string | null;
}

export interface MatchOutcome {
  worker: WorkerIdentity;
  employee: MatchedEmployee | null;
  held: string | null;
  /** True when this push matched the worker for the first time: storeLinks writes the link. */
  newLink: boolean;
  /** What comparing the sent number gave, all that is kept of it: its kind, and the company's employees who have it. */
  idKind: IdentityKind | null;
  idMatches: string[];
}

function employeeOf(r: DbRow): MatchedEmployee {
  return {
    id: String(r.id), employeeNumber: String(r.employee_number), name: `${r.first_name} ${r.last_name}`.trim(),
    payBasis: r.pay_basis as MatchedEmployee['payBasis'], payFrequency: r.pay_frequency as MatchedEmployee['payFrequency'],
    ordinarilyWorksSundays: r.ordinarily_works_sundays === true,
    startDate: r.start_date == null ? null : fmtDate(r.start_date as Date | string),
    hoursPerDay: r.hours_per_day == null ? null : Number(r.hours_per_day),
    endDate: r.end_date == null ? null : fmtDate(r.end_date as Date | string),
  };
}

/** The refs an earlier push matched to an employee: a link was stored for each. */
export async function matchedBefore(companyId: string, refs: readonly string[]): Promise<Set<string>> {
  const rows = (await sql`
    SELECT DISTINCT w.worker_ref FROM payroll_external_hours_workers w
      JOIN payroll_external_hours_pushes p ON p.id = w.push_id AND p.company_id = w.company_id
     WHERE w.company_id = ${companyId}::uuid AND p.source = ${EXTERNAL_HOURS_SOURCE} AND w.employee_id IS NOT NULL
       AND w.worker_ref = ANY(${refs}::text[])
  `) as DbRow[];
  return new Set(rows.map((r) => String(r.worker_ref)));
}

/** Each worker's employee, or the reason it is held. Company-scoped reads of the links, the employees and earlier pushes. */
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
           e.ordinarily_works_sundays, e.passport_number, e.start_date, e.hours_per_day, e.end_date,
           (SELECT l.external_ref FROM payroll_external_employee_links l
             WHERE l.company_id = e.company_id AND l.source = ${EXTERNAL_HOURS_SOURCE} AND l.employee_id = e.id) AS linked_ref
      FROM payroll_employees e
     WHERE e.company_id = ${companyId}::uuid
       AND (e.id = ANY(${[...linkedTo.values()]}::uuid[]) OR e.employee_number = ANY(${codes}::text[]))
  `) as DbRow[];
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  const byNumber = new Map(rows.map((r) => [String(r.employee_number), r]));
  const earlier = await matchedBefore(companyId, refs.filter((ref) => !linkedTo.has(ref)));

  // The employee each worker points at, by its link or else its code. Two on one would pay that person twice.
  const reachOf = (w: WorkerIdentity): string | undefined => linkedTo.get(w.workerRef)
    ?? (w.payrollCode === null ? undefined : byNumber.get(w.payrollCode)?.id as string | undefined);
  const count = new Map<string, number>();
  for (const w of workers) {
    const id = reachOf(w);
    if (id) count.set(String(id), (count.get(String(id)) ?? 0) + 1);
  }

  const holders = workers.some((w) => w.idNumber !== null) ? (await sql`
    SELECT id::text AS id, id_number, passport_number FROM payroll_employees
     WHERE company_id = ${companyId}::uuid AND (id_number IS NOT NULL OR passport_number IS NOT NULL)
  `) as DbRow[] : [];

  return workers.map((worker): MatchOutcome => {
    const sent = worker.idNumber;
    const compared = {
      idKind: sent === null || worker.idKind === null ? null : kindSent(sent, worker.idKind),
      idMatches: sent === null ? [] : holders.filter((e) => identitiesOf(e).includes(sent)).map((e) => String(e.id)),
    };
    const hold = (held: string): MatchOutcome => ({ worker, employee: null, held, newLink: false, ...compared });
    const reached = reachOf(worker);
    if (reached && (count.get(String(reached)) ?? 0) > 1) {
      return hold(`Two FibreFlow workers in this week reach IsaFlow employee ${String(byId.get(String(reached))?.employee_number ?? '')}.`);
    }
    const linked = linkedTo.get(worker.workerRef);
    let row: DbRow | undefined;
    if (linked) {
      row = byId.get(linked);
      if (!row) return hold('Linked to an IsaFlow employee that no longer exists in this company.');
    } else {
      if (earlier.has(worker.workerRef)) return hold('This worker\'s link to an IsaFlow employee is gone, so IsaFlow will not guess who they are.');
      if (worker.payrollCode === null) return hold('No payroll code in FibreFlow: set it to the IsaFlow employee number.');
      row = byNumber.get(worker.payrollCode);
      if (!row) return hold(`No IsaFlow employee has employee number ${worker.payrollCode}.`);
      if (row.linked_ref != null && String(row.linked_ref) !== worker.workerRef) {
        return hold(`IsaFlow employee ${worker.payrollCode} is already linked to another FibreFlow worker.`);
      }
    }
    const employee = employeeOf(row);
    const verdict = identityVerdict(compared.idKind, compared.idMatches, employee.id, row);
    if (verdict === 'differs') {
      return hold(`The ID or passport number in FibreFlow does not match IsaFlow employee ${employee.employeeNumber}'s.`);
    }
    if (verdict === 'another') return hold(BELONGS_TO_ANOTHER);
    if (verdict === 'unknown' && sent !== null && isMalformedId(sent)) {
      return hold('The ID number in FibreFlow is not 13 digits: correct it in FibreFlow.');
    }
    return { worker, employee, held: null, newLink: !linked, ...compared };
  });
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
