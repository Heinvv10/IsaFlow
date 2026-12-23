/**
 * One step from "new employee" to "ready to pay": the employee and their salary, in the request transaction.
 *
 * Everything is judged before the first write. withAuth COMMITs a 4xx, so EmployeeOnboardingRefused is only ever
 * thrown before createPayrollEmployee; a failure after it stays a plain error, so the request answers 500 and rolls
 * the employee back. The caller answers EmployeeOnboardingRefused as a 400 and rethrows the rest.
 *
 * salary.amountCents is integer cents (what MoneyField hands over); payroll_employee_components.amount is rands.
 */
import { sql, withSavepoint } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { log } from '@/lib/logger';
import { fmtDate } from '@/lib/fmtDate';
import { isRealCalendarDate, isUuidParam } from '@/lib/validation';
import { MAX_SALARY_CENTS, isValidSaIdNumber, isValidSarsTaxNumber } from './employeeFieldRules';
import { payeTreatment } from './payeAnnualPayment';
import { assignComponentToEmployee } from './payrollEmployeeComponentService';
import { createPayrollEmployee } from './payrollEmployeeService';
import { PSP_PARTICULAR_KEYS } from './payrollEmployeePspEntity';
import { DEFAULT_TERMS, PRICED_KEYS, movesPricedTerm, termsFromRow, termsOfCreate, termsOfPatch } from './payrollEmployeeTerms';
import { salaryEndRefusal, salaryInPaidMonthRefusal } from './payrollOnboardingPaidMonth';
import type { PayrollEmployee } from './payrollTypes';

const EMPLOYMENT_TYPES: readonly string[] = ['permanent', 'contract', 'casual', 'director'];
const MAX_DEPENDANTS = 100;

/** The caller's role may not set the priced terms (tax status, pay basis, rates): answered 403, raised before any write. */
export class EmployeeTermsForbidden extends Error {
  constructor() {
    super('Only an owner or admin can set tax status, pay basis or rates');
    this.name = 'EmployeeTermsForbidden';
  }
}

export class EmployeeOnboardingRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EmployeeOnboardingRefused';
  }
}

const refused = (message: string) => new EmployeeOnboardingRefused(message);

type Body = Record<string, unknown>;
type NewEmployee = Omit<PayrollEmployee, 'id' | 'companyId' | 'payFrequency'>; // 999a: inserts take the column default, monthly
interface Salary { componentId: string; cents: number; effectiveFrom: string | null; effectiveTo: string | null }

const isBlank = (v: unknown) => v === undefined || v === null || v === '';

function requiredText(body: Body, key: string, maxLength: number): string {
  const value = body[key];
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw new EmployeeOnboardingRefused(`${key} is required`);
  if (text.length > maxLength) throw new EmployeeOnboardingRefused(`${key} must be at most ${maxLength} characters`);
  return text;
}

/**
 * UTC midnight, as `new Date('YYYY-MM-DD')` gives: createPayrollEmployee reads it through fmtDate (local getters), and on this UTC+2 host
 * UTC midnight is the same day there. The salary assignment takes the original YYYY-MM-DD string, not this Date.
 */
function dateOf(value: unknown, key: string): Date {
  if (typeof value !== 'string' || !isRealCalendarDate(value)) throw new EmployeeOnboardingRefused(`${key} must be a real date (YYYY-MM-DD)`);
  return new Date(value);
}
const optionalDate = (body: Body, key: string) => (isBlank(body[key]) ? undefined : dateOf(body[key], key));

function identifier(value: unknown, isValid: (v: string) => boolean, refusal: string): string | undefined {
  if (isBlank(value)) return undefined;
  if (typeof value !== 'string' || !isValid(value)) throw new EmployeeOnboardingRefused(refusal);
  return value.trim();
}

const TAX_REFUSAL = 'SARS tax number must be 10 digits starting with 0, 1, 2, 3 or 9';
const ID_REFUSAL = 'SA ID number must be 13 digits';

function dependantsOf(value: unknown): number {
  if (isBlank(value)) return 0;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_DEPENDANTS) {
    throw new EmployeeOnboardingRefused('Medical aid dependants must be a whole number of 0 or more');
  }
  return value;
}

/** The flag buys a PAYE and SDL deduction: no receipt on record means none, and anything but a boolean is refused. */
function s18aReceiptHeldOf(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') throw new EmployeeOnboardingRefused('s18aReceiptHeld must be true or false');
  return value;
}

/** Boolean('false') is true: anything but a boolean is refused, so a string cannot take someone out of UIF. */
function uifExcludedOf(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') throw new EmployeeOnboardingRefused('uifExcluded must be true or false');
  return value;
}

function employeeOf(body: Body): NewEmployee {
  const employmentType = body.employmentType;
  if (typeof employmentType !== 'string' || !EMPLOYMENT_TYPES.includes(employmentType)) {
    throw new EmployeeOnboardingRefused(`employmentType must be one of: ${EMPLOYMENT_TYPES.join(', ')}`);
  }
  const startDate = dateOf(body.startDate, 'startDate');
  const endDate = optionalDate(body, 'endDate');
  if (endDate && endDate < startDate) throw new EmployeeOnboardingRefused('endDate cannot be before startDate');
  return {
    firstName: requiredText(body, 'firstName', 100),
    lastName: requiredText(body, 'lastName', 100),
    employeeNumber: requiredText(body, 'employeeNumber', 20),
    employmentType: employmentType as PayrollEmployee['employmentType'],
    startDate,
    endDate,
    taxNumber: identifier(body.taxNumber, isValidSarsTaxNumber, TAX_REFUSAL),
    idNumber: identifier(body.idNumber, isValidSaIdNumber, ID_REFUSAL),
    dateOfBirth: optionalDate(body, 'dateOfBirth'),
    uifExcluded: uifExcludedOf(body.uifExcluded),
    // Only an explicit true makes a main member: the flag buys a monthly medical tax credit,
    // so a default of true under-deducts PAYE for everyone captured without medical aid.
    medicalAidMainMember: body.medicalAidMainMember === true,
    medicalAidDependantsCount: dependantsOf(body.medicalAidDependantsCount),
    s18aReceiptHeld: s18aReceiptHeldOf(body.s18aReceiptHeld),
    ...termsOfCreate(body, refused),
  };
}

function salaryOf(raw: unknown): Salary | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new EmployeeOnboardingRefused('salary must be { componentId, amountCents }');
  const { componentId, amount, amountCents, effectiveFrom, effectiveTo } = raw as Body;
  // The components route's `amount` is rands: read as cents here, R25 000 would be stored as R250.
  if (amount !== undefined) throw new EmployeeOnboardingRefused('salary.amount is not accepted: send salary.amountCents, in whole cents');
  if (!isUuidParam(componentId)) throw new EmployeeOnboardingRefused('salary.componentId must be a pay component id');
  if (typeof amountCents !== 'number' || !Number.isSafeInteger(amountCents) || amountCents <= 0 || amountCents > MAX_SALARY_CENTS) {
    throw new EmployeeOnboardingRefused('salary.amountCents must be a positive number of whole cents');
  }
  if (!isBlank(effectiveFrom) && (typeof effectiveFrom !== 'string' || !isRealCalendarDate(effectiveFrom))) {
    throw new EmployeeOnboardingRefused('salary.effectiveFrom must be a real date (YYYY-MM-DD)');
  }
  if (!isBlank(effectiveTo) && (typeof effectiveTo !== 'string' || !isRealCalendarDate(effectiveTo))) {
    throw new EmployeeOnboardingRefused('salary.effectiveTo must be a real date (YYYY-MM-DD)');
  }
  return {
    componentId, cents: amountCents, effectiveFrom: isBlank(effectiveFrom) ? null : String(effectiveFrom),
    effectiveTo: isBlank(effectiveTo) ? null : String(effectiveTo),
  };
}

/** The same answer for another company's component as for one that does not exist. */
async function assertSalaryComponent(companyId: string, componentId: string): Promise<void> {
  const rows = (await sql`
    SELECT sars_source_code, component_type, is_active, is_taxable FROM payroll_components
    WHERE id = ${componentId}::uuid AND company_id = ${companyId}::uuid
  `) as DbRow[];
  const component = rows[0];
  if (!component) throw new EmployeeOnboardingRefused('That pay component was not found in this company');
  if (!component.is_active) throw new EmployeeOnboardingRefused('That pay component is inactive');
  if (component.component_type !== 'earning') throw new EmployeeOnboardingRefused('A salary must be an earning component');
  if (!component.is_taxable) throw new EmployeeOnboardingRefused('A salary must be a taxable component: this one would deduct no PAYE');
  // A recurring 3605 or 39xx would be taxed as a lump of the year every month. Monthly pay is 'periodic'.
  if (payeTreatment(String(component.sars_source_code)) !== 'periodic') {
    throw new EmployeeOnboardingRefused('A salary must be a monthly earning, not an annual payment or a lump sum');
  }
}

async function assertEmployeeNumberFree(companyId: string, employeeNumber: string): Promise<void> {
  const rows = (await sql`
    SELECT id FROM payroll_employees
    WHERE company_id = ${companyId}::uuid AND employee_number = ${employeeNumber}
  `) as DbRow[];
  if (rows.length > 0) throw new EmployeeOnboardingRefused(`Employee number ${employeeNumber} is already in use`);
}

/**
 * Two requests can both pass assertEmployeeNumberFree; the loser dies on the unique constraint. Its own savepoint keeps
 * the request transaction usable, so the re-read can run and the 400 can commit. Nothing was written. The re-read
 * decides: a 23505 with the number still free is some other constraint, and stays a failure.
 */
async function insertEmployee(companyId: string, fields: NewEmployee): Promise<PayrollEmployee> {
  try {
    return await withSavepoint('employee_insert', () => createPayrollEmployee(companyId, fields));
  } catch (err) {
    if ((err as { code?: string }).code === '23505') await assertEmployeeNumberFree(companyId, fields.employeeNumber);
    throw err;
  }
}

function changedIdentifier(value: unknown, stored: string | undefined, isValid: (v: string) => boolean, refusal: string): unknown {
  return isBlank(value) || value === stored ? value : identifier(value, isValid, refusal);
}

/**
 * The API answers a date as `YYYY-MM-DDT00:00:00.000Z` and the profile sends that back; that and a plain day are the
 * only shapes taken. The day is returned, not the value, so what is stored is what was judged: fmtDate passes anything
 * without a T straight to SQL, where '2030-01-01 BC' is a date. Blank stays blank: it means no change.
 */
function patchedDay(value: unknown, key: string): unknown {
  if (isBlank(value)) return value;
  const day = typeof value === 'string' ? value.replace(/T00:00:00\.000Z$/, '') : value;
  dateOf(day, key);
  return day;
}

function changedEndDate(value: unknown, current: Pick<PayrollEmployee, 'startDate' | 'endDate'>): unknown {
  const day = patchedDay(value, 'endDate');
  if (isBlank(day) || day === fmtDate(current.endDate)) return day;
  if (dateOf(day, 'endDate') < dateOf(fmtDate(current.startDate), 'startDate')) {
    throw new EmployeeOnboardingRefused('endDate cannot be before startDate');
  }
  return day;
}

/**
 * The PATCH body with its tax and ID numbers and dates judged as create judges them; raises EmployeeOnboardingRefused
 * before the update. The profile form resends them all on every save, so a number or end date already stored (older
 * rows hold values the rules refuse) is left alone: refusing it would block every other edit to that employee.
 * updatePayrollEmployee does not write startDate, so a start date in the body is not judged.
 */
export function employeeChangesOf<T extends Body>(
  body: T, current: Pick<PayrollEmployee, 'taxNumber' | 'idNumber' | 'startDate' | 'endDate'> & Partial<PayrollEmployee>,
  mayChangePricedTerms = false,
): T {
  if (body.s18aReceiptHeld !== undefined && typeof body.s18aReceiptHeld !== 'boolean') {
    throw new EmployeeOnboardingRefused('s18aReceiptHeld must be true or false');
  }
  const stored = termsFromRow({
    tax_status: current.taxStatus, pay_basis: current.payBasis, hours_per_week: current.hoursPerWeek, hours_per_day: current.hoursPerDay,
    hourly_rate: current.hourlyRate, daily_rate: current.dailyRate, occupation: current.occupation, eti_id_document: current.etiIdDocument,
    psp_entity_type: current.pspEntityType, ordinarily_works_sundays: current.ordinarilyWorksSundays,
  });
  const terms = termsOfPatch(body, refused, stored);
  if (!mayChangePricedTerms && movesPricedTerm(terms, stored)) throw new EmployeeTermsForbidden();
  // The employment type is priced too (it feeds the director check and the hours warning; bulk needs the same role): a lower role
  // may resend the stored value (the profile form resends every field) but not move it.
  const movesType = body.employmentType !== undefined && body.employmentType !== current.employmentType;
  if (!mayChangePricedTerms && movesType) throw new EmployeeTermsForbidden();
  // PSP-H: the entity particulars a PSP's H certificate is filed under are priced terms too (security review): a lower role may
  // resend the stored value but not move one, and never writes them (stripped below).
  const blank = (v: unknown) => (typeof v === 'string' ? v.trim() || null : v ?? null);
  if (!mayChangePricedTerms && PSP_PARTICULAR_KEYS.some((k) => body[k] !== undefined && blank(body[k]) !== (current[k] ?? null))) {
    throw new EmployeeTermsForbidden();
  }
  const changes = {
    ...body,
    ...terms,
    dateOfBirth: patchedDay(body.dateOfBirth, 'dateOfBirth'),
    endDate: changedEndDate(body.endDate, current),
    taxNumber: changedIdentifier(body.taxNumber, current.taxNumber, isValidSarsTaxNumber, TAX_REFUSAL),
    idNumber: changedIdentifier(body.idNumber, current.idNumber, isValidSaIdNumber, ID_REFUSAL),
  };  // A caller without the role never writes a priced term, equal to the stored value or not: the stored one was read
  // before the lock, and writing it back could undo a concurrent change by an owner.
  if (!mayChangePricedTerms) for (const k of [...PRICED_KEYS, ...PSP_PARTICULAR_KEYS, 'employmentType']) delete (changes as Record<string, unknown>)[k];
  return changes;

}

/** `salary` in the body is optional: without it the employee is created with no pay, as before. */
export async function createEmployeeWithPay(
  companyId: string, userId: string, body: Body, mayChangePricedTerms = false,
): Promise<PayrollEmployee> {
  const fields = employeeOf(body);
  if (!mayChangePricedTerms && movesPricedTerm(fields, DEFAULT_TERMS)) throw new EmployeeTermsForbidden();
  const salary = salaryOf(body.salary);
  await assertEmployeeNumberFree(companyId, fields.employeeNumber);
  if (salary) await assertSalaryComponent(companyId, salary.componentId);
  const salaryFrom = salary?.effectiveFrom ?? String(body.startDate);
  const endDay = isBlank(body.endDate) ? null : String(body.endDate).slice(0, 10);
  // The salary ends with the employment, or earlier when asked (salary.effectiveTo), never later.
  const salaryTo = salary?.effectiveTo ?? endDay;
  if (salary) {
    if (salaryFrom < String(body.startDate).slice(0, 10)) throw new EmployeeOnboardingRefused('salary.effectiveFrom cannot be before the startDate');
    if (salaryTo !== null && salaryFrom > salaryTo) throw new EmployeeOnboardingRefused('salary.effectiveFrom cannot be after the end of the salary (salary.effectiveTo or the endDate)');
    if (salaryTo !== null && endDay !== null && salaryTo > endDay) throw new EmployeeOnboardingRefused('salary.effectiveTo cannot be after the endDate');
    const endsWithEmployment = salaryTo !== null && salaryTo === endDay;
    // Paid months first: its advice (where to start) is the one to follow; the end check's advice could land in a paid month.
    const paidMonth = await salaryInPaidMonthRefusal(companyId, salaryFrom, salaryTo, endsWithEmployment, endDay);
    if (paidMonth) throw new EmployeeOnboardingRefused(paidMonth);
    const endRefusal = salaryEndRefusal(salaryFrom, salaryTo, endsWithEmployment, endDay);
    if (endRefusal) throw new EmployeeOnboardingRefused(endRefusal);
  }

  const employee = await insertEmployee(companyId, fields);
  if (salary) {
    await assignComponentToEmployee(
      companyId, employee.id, salary.componentId, salary.cents / 100, salaryFrom, salaryTo ?? undefined, true, { userId, channel: 'rest' },
    );
  }
  log.info('Employee onboarded', { companyId, employeeId: employee.id, userId, withSalary: salary !== null }, 'payrollEmployeeOnboarding');
  return employee;
}
