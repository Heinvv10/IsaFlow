/**
 * A cancelled once-off (migration 1084) is read through one rule (payrollCancelledOnceOff). Every query that reads
 * payroll_employee_components either applies it (`stillReadAt`) or is listed here with why it needs no rule. A new
 * read around it fails this census.
 */
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

const DIR = 'src/modules/accounting/services/payroll/';
/** File -> [reads without the rule, why]. */
const WITHOUT_RULE: Record<string, [number, string]> = {
  [`${DIR}definedBenefitAssignment.ts`]: [2, 'the one row named by id, being edited or marked'],
  [`${DIR}payrollAssignmentWriteGuard.ts`]: [1, 'recurring rows only: only a once-off is cancelled this way'],
  [`${DIR}payrollComponentDateEdit.ts`]: [2, 'the row named and its history; a cancelled row is refused in code'],
  [`${DIR}payrollComponentService.ts`]: [1, 'recurring earnings only'],
  [`${DIR}payrollEmployeeComponentService.ts`]: [2, 'the employee card and a cancel\'s own answer: they show cancelled rows'],
  [`${DIR}payrollLeaverSuccessor.ts`]: [2, 'history: which row replaced which'],
  [`${DIR}payrollOffCycleMonthRead.ts`]: [1, 'history: the row a stored line was calculated from'],
  [`${DIR}payrollOnceOffGate.ts`]: [1, 'whether the employee has any once-off at all; the rows are judged after'],
  [`${DIR}payrollOnceOffHold.ts`]: [1, 'read with cancelled_after and judged per read date (readableOn)'],
  [`${DIR}payrollOnceOffUnclearCancel.ts`]: [2, 'the writer of the cancellation, and the check the other writers call: both read only rows not cancelled'],
  [`${DIR}payrollRecurringOverlap.ts`]: [1, 'recurring rows only'],
  [`${DIR}payrollRecurringProRata.ts`]: [1, 'recurring rows only'],
  [`${DIR}payrollRunPeriodInputsRead.ts`]: [2, 'rows by id, from the run reader that applied the rule'],
  [`${DIR}payrollRunRecalcGate.ts`]: [1, 'the audit trail: any change to a row'],
  [`${DIR}payrollRunRowWrite.ts`]: [1, 'a write to a row by id'],
  [`${DIR}payrollRunUnitsRead.ts`]: [1, 'row locks by id'],
};

const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []));
const READ = /\b(FROM|JOIN)\s+payroll_employee_components\b/g;

/** The template literals of a source that read the table, comments stripped. */
function reads(source: string): { templates: string[]; outside: number } {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const quoted = code.split('`').filter((_, i) => i % 2 === 1);
  return {
    templates: quoted.filter((t) => t.match(READ)),
    outside: (code.match(READ)?.length ?? 0) - (quoted.join('\n').match(READ)?.length ?? 0),
  };
}

describe('reads of payroll_employee_components', () => {
  const found = ['src', 'pages'].flatMap(walk).map((file) => ({ file, ...reads(readFileSync(file, 'utf8')) }));

  it('are all written as template literals, where this census sees them', () => {
    expect(found.filter((f) => f.outside !== 0).map((f) => f.file)).toEqual([]);
  });

  it('apply the cancelled rule, or are listed with why not', () => {
    const without = Object.fromEntries(found
      .map((f) => [f.file, f.templates.filter((t) => !t.includes('stillReadAt(')).length] as const)
      .filter(([, n]) => n > 0));
    expect(without).toEqual(Object.fromEntries(Object.entries(WITHOUT_RULE).map(([file, [n]]) => [file, n])));
  });
});
