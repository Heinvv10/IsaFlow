import { readRunComponents } from './payrollRecurringShareRead';
import { shareBesideOnceOffResults } from './payrollRecurringShare';
import { getTerminationDetails } from './payrollTerminationService';
import { isoOfDate } from './payFrequencyPeriods';
import { applyFringeBenefits, FringeBenefitConfigError, selectBenefit, type FringeCadence } from './fringeBenefits';
import { loadFringeBenefitsByEmployee, loadVehicleBenefitComponent } from './fringeBenefitService';
import { loadVehicleLinesElsewhere, slotHolder, type VehicleLineElsewhere } from './vehicleSlotHeld';
import { loadLineSlots, type LineSlots } from './directiveSlotLoad';
import { markNonCashEmployerBenefits } from './employerContributions';
import { leftOutResults, rowsPaidAtOldFrequency } from './payrollPaidAtOldFrequency';
import { paidAsCashMoved, paidAsCashWarnings } from './payrollFrequencyTerms';
import { PayFrequencyRefusedError } from './payrollFrequencyGuard';
import { costPercentOfRfi } from './rfi';
import { costDefinedBenefitFund } from './definedBenefitFund';
import { appendTerminationIfEndingThisPeriod, severanceOnlyComponents } from './payrollRunTermination';
import { loadRegularPayDirectives } from './payrollRunRegularDirective';
import { assertRunKeepsItsDirectives } from './payrollRunDirectiveUses';
import { directiveAtFrequency, type RegularPayDirectiveState } from './directiveRegularPay';
import type { RunKindReason } from './payrollRunKindGuard';
import type { EmployeeComponent, PayFrequency, PayrollEmployee, PayrollPeriod, ValidationResult } from './payrollTypes';

export type PreparedRunEmployee = {
  employee: PayrollEmployee;
  severanceOnly: boolean;
  components: EmployeeComponent[];
  terminationWarnings: ValidationResult[];
  /** The IRP3(b)/(c) directive in force this period (DR), for every line the run costs (calculation and the loan preview). */
  regularPayDirective: RegularPayDirectiveState;
};

/** Each run employee's components for the period, termination and severance included (moved out of payrollRunService.ts, unchanged). */
export async function prepareRunComponents(args: {
  companyId: string;
  runId: string;
  period: PayrollPeriod;
  readDate: string;
  /** The run's pay date (payDateOf: run_date, else period_end); null for a monthly run. A weekly vehicle's slot (FW1). */
  payDate: string | null;
  population: Array<{ employee: PayrollEmployee; severanceOnly: boolean }>;
}): Promise<PreparedRunEmployee[]> {
  const { companyId, runId, period, readDate, payDate, population } = args;
  const prepared: PreparedRunEmployee[] = [];
  const directives = await loadRegularPayDirectives(companyId, population.map(p => p.employee.id), period, runId);
  // An ever-approved run keeps every directive it was approved with: refused here, before the first write (DR round 3).
  await assertRunKeepsItsDirectives(companyId, runId, population, directives);
  const benefits = await loadFringeBenefitsByEmployee(companyId, population.map((p) => p.employee.id));
  const vehicleComponent = await loadVehicleBenefitComponent(companyId);
  // FW1 round 3: the vehicle lines other runs already carry this tax year, so a pay-day slot is never carried twice.
  const withVehicle = population.map((p) => p.employee.id).filter((id) => (benefits.get(id) ?? []).some((b) => b.kind === 'company_vehicle'));
  const elsewhere = payDate && period.start ? await loadVehicleLinesElsewhere(companyId, runId, payDate, withVehicle) : new Map<string, VehicleLineElsewhere[]>();
  const slots = await runDirectiveSlots(companyId, runId, period, payDate, population.map((p) => p.employee), directives);
  // FW2: the rows a final run at the employee's old frequency already paid to their last day, left out by the readers.
  const leftOut = period.start ? await rowsPaidAtOldFrequency(companyId, population.map((p) => p.employee.id), period.start) : null;
  const moved: RunKindReason[] = [];
  for (const { employee, severanceOnly: onlySeverance } of population) {
    const terminationWarnings: ValidationResult[] = [];
    // W29: a recurring earning starting or ending inside employment is paid its share of the period (payrollRecurringShareRead).
    const read = onlySeverance ? [] : await readRunComponents(employee, companyId, period, readDate);
    // W29 (review #1901 M2): a share beside a once-off earning is recorded on the line; approval needs an acknowledgement.
    terminationWarnings.push(...shareBesideOnceOffResults(read));
    if (period.start && !onlySeverance) moved.push(...await paidAsCashMoved(companyId, runId, employee, read));
    if (period.start && !onlySeverance) terminationWarnings.push(...await leftOutResults(companyId, employee, leftOut?.get(employee.id)), ...paidAsCashWarnings(read));
    const components = onlySeverance
      ? await severanceOnlyComponents(companyId, runId, employee, period, terminationWarnings)
      // A weekly or fortnightly run (it has its own dates, wave 6 FQc) costs no termination pay-outs: refused on the line.
      : period.start ? read.concat(await nonMonthlyTermination(companyId, employee, period, terminationWarnings))
        : await appendTerminationIfEndingThisPeriod(companyId, runId, employee, read, period, terminationWarnings);
    if (onlySeverance && components.length === 0) continue;
    const { covers, warning } = slots.get(employee.id) ?? {};
    if (warning) terminationWarnings.push(warning);
    // The whole reading (partial month, overlap, unusable row) reaches the line: each is warned there, none dropped.
    prepared.push({
      employee, severanceOnly: onlySeverance, terminationWarnings,
      components: onlySeverance ? components
        : withRfiCosted(withFringe(components, benefits.get(employee.id) ?? [], vehicleComponent, period, terminationWarnings,
          lineFringeCadence(employee, period, payDate, elsewhere.get(employee.id))), terminationWarnings),
      // FW2: a weekly or fortnightly line's IRP3(c) is the share of the year of the pay-day slots it covers (ruling (a)).
      regularPayDirective: directiveAtFrequency(directives.get(employee.id) ?? { current: null, ended: null }, lineFrequency(employee, period), payDate, covers),
    });
  }
  // FW2: a reopened run's hand-entered 38xx, now at another amount: refused before the first write.
  if (moved.length > 0) throw new PayFrequencyRefusedError(400, moved);
  return prepared;
}

/** FW2: what each line of a weekly or fortnightly run covers of the year, for its employees under an IRP3(c) (directiveSlotLoad). */
async function runDirectiveSlots(
  companyId: string, runId: string, period: PayrollPeriod, payDate: string | null, employees: PayrollEmployee[],
  directives: ReadonlyMap<string, RegularPayDirectiveState>,
): Promise<Map<string, LineSlots>> {
  const out = new Map<string, LineSlots>();
  if (!payDate || !period.start || !period.end) return out;
  for (const frequency of ['weekly', 'fortnightly'] as const) {
    const ids = employees.filter((e) => lineFrequency(e, period) === frequency).map((e) => e.id);
    const fixed = ids.filter((id) => directives.get(id)?.current?.type === 'fixed_amount');
    const run = { runId, frequency, periodStart: period.start, periodEnd: period.end, payDate };
    for (const [id, line] of await loadLineSlots(companyId, run, fixed, ids.filter((id) => !fixed.includes(id)))) out.set(id, line);
  }
  return out;
}

/** A line's frequency for its fringe benefits (FW1): a run with its own dates pays its employees' frequency; else monthly. */
export function lineFrequency(employee: PayrollEmployee, period: PayrollPeriod): PayFrequency {
  return period.start && (employee.payFrequency === 'weekly' || employee.payFrequency === 'fortnightly') ? employee.payFrequency : 'monthly';
}

/**
 * The line's fringe cadence (FW1): monthly, or its frequency with the run's pay date, which places the vehicle's slot,
 * and the run already carrying that slot for the employee among `elsewhere` (round 3: the vehicle is then nil).
 */
export function lineFringeCadence(
  employee: PayrollEmployee, period: PayrollPeriod, payDate: string | null, elsewhere: readonly VehicleLineElsewhere[] = [],
): FringeCadence {
  const frequency = lineFrequency(employee, period);
  if (frequency === 'monthly') return { frequency };
  // Unreachable today: payDateOf falls back to period.end and createPeriodRun always sets run_date; kept as a guard.
  if (!payDate) throw new Error(`A ${frequency} run has no pay date: the vehicle's pay-day slot cannot be placed`);
  const slotHeldBy = slotHolder(elsewhere, frequency, payDate);
  return slotHeldBy ? { frequency, payDate, slotHeldBy } : { frequency, payDate };
}

/**
 * The employee's components with their fringe benefits applied (vehicle 3802, travel 3701 inclusion) and a 3810
 * earning marked non-cash. A benefit that cannot be shown is an error on the line (blocks approval), not a silent drop.
 * `at`: a weekly or fortnightly line's vehicle is its pay-day slot's share of the year (FW1, fringeBenefits.vehiclePeriodBenefit).
 */
export function withFringe(
  components: EmployeeComponent[], benefits: Parameters<typeof applyFringeBenefits>[1],
  vehicleComponent: Parameters<typeof applyFringeBenefits>[2], period: PayrollPeriod, warnings: ValidationResult[],
  at: FringeCadence,
): EmployeeComponent[] {
  try {
    return applyFringeBenefits(components, benefits, vehicleComponent, period, at);
  } catch (err) {
    if (!(err instanceof FringeBenefitConfigError)) throw err;
    warnings.push({ code: 'FRINGE_BENEFIT_NOT_APPLIED', severity: 'error', message: `${err.message}. The benefit was left off this line: fix it and recalculate.` });
    // The opt-in still decides the 3810, whether or not the vehicle could be shown.
    return markNonCashEmployerBenefits(components, selectBenefit(benefits, 'medical_gross_up', period) !== undefined);
  }
}

/**
 * The percent_of_rfi rows costed on the line's RFI (RF, rfi.ts), after the fringe step, so an employer's 3817 / 3825 /
 * 3828 is already non-cash. Done once here: the loan preview (judgeLoanApplications) and the stored line read the same
 * prepared components, so they cannot cost the contribution differently.
 */
export function withRfiCosted(components: EmployeeComponent[], warnings: ValidationResult[]): EmployeeComponent[] {
  const costed = costPercentOfRfi(components);
  warnings.push(...costed.warnings);
  // DBF: a defined-benefit row is valued after the percent rows, whose employee contributions are its C (para 12D(3)).
  return costDefinedBenefitFund(costed.components, warnings);
}

/**
 * Wave 6 FQc: leave and notice pay-outs are costed on a MONTHLY salary (payrollRunTermination), so a weekly or
 * fortnightly leaver with a termination reason, leaving in this run's period, gets a warning on the line instead:
 * the pay-outs are captured by hand as once-offs. Logged for wave 7. Adds no component.
 */
async function nonMonthlyTermination(
  companyId: string, employee: PayrollEmployee, period: PayrollPeriod, warnings: ValidationResult[],
): Promise<EmployeeComponent[]> {
  const end = employee.endDate ? isoOfDate(employee.endDate) : null;
  if (!end || !period.start || !period.end || end < period.start || end > period.end) return [];
  if (!(await getTerminationDetails(companyId, employee.id))?.reason) return [];
  warnings.push({
    code: 'TERMINATION_NOT_COSTED_AT_FREQUENCY', severity: 'warning',
    message: 'This employee leaves in this run, with a termination reason, but leave and notice pay-outs are worked out on a '
      + 'monthly salary and are not costed on a weekly or fortnightly run yet: none was added. Add any that are due as '
      + 'once-off earnings, then recalculate.',
  });
  return [];
}
