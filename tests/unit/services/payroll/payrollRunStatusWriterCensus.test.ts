/**
 * Wave 7 AD1 (W6 part 1; migration 1063): no application file writes payroll_run_headers.status or approval_history,
 * or deletes a header, itself; each transition calls its definer, from the one service that owns it. AD2 revokes the
 * direct UPDATE, so a writer this census misses would start failing in production with 42501.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const source = (path: string) => readFileSync(path, 'utf8');
function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (name === 'node_modules') return [];
    return statSync(p).isDirectory() ? tsFiles(p) : /\.tsx?$/.test(name) ? [p] : [];
  });
}

const MIGRATION = 'scripts/migrations/sql/1063_payroll_run_status_definers.sql';
const SERVICE = 'src/modules/accounting/services/payroll/';
// Each definer, the wrapper that calls it, and the services that call the wrapper.
const TRANSITIONS: Array<[string, string, string[]]> = [
  ['payroll_run_set_calculated', 'writeRunCalculated', ['payrollRunLock.ts']],
  ['payroll_run_approve', 'writeRunApproved', ['payrollApprovalService.ts']],
  ['payroll_run_reopen', 'writeRunReopened', ['payrollRunReopen.ts']],
  ['payroll_run_mark_paid', 'writeRunPaid', ['payrollRunMarkPaid.ts']],
  ['payroll_run_cancel_off_cycle', 'writeOffCycleCancelled', ['payrollRunCancel.ts']],
  ['payroll_run_reset_off_cycle_draft', 'writeOffCycleBackToDraft', ['payrollOffCycleAmount.ts']],
  ['payroll_run_delete_draft', 'deleteDraftRunHeader', ['payrollRunDelete.ts']],
  ['payroll_run_cancel_regular', 'deleteCancelledRegularRunHeader', ['payrollRunCancelRegular.ts']],
];

describe('pay run status writer census (AD1)', () => {
  const app = [...tsFiles('src'), ...tsFiles('pages')];

  it('no application statement sets status or approval_history on payroll_run_headers, or deletes a header', () => {
    const offenders: string[] = [];
    for (const file of app) {
      const text = source(file);
      for (const m of text.matchAll(/UPDATE\s+(?:public\.)?payroll_run_headers\b[^`]*/g)) {
        const set = m[0].split(/\bWHERE\b/)[0] ?? '';
        if (/\b(?:status|approval_history)\s*=/.test(set)) offenders.push(`${file}: ${set.slice(0, 80)}`);
      }
      if (/DELETE\s+FROM\s+(?:public\.)?payroll_run_headers\b/.test(text)) offenders.push(`${file}: DELETE`);
      if (/INSERT\s+INTO\s+(?:public\.)?payroll_run_headers\b[^`]*\bapproval_history\b/.test(text)) offenders.push(`${file}: INSERT history`);
    }
    expect(offenders).toEqual([]);
  });

  it('the scan sees the header UPDATEs that remain (not vacuous)', () => {
    const seen = app.filter((f) => /UPDATE\s+(?:public\.)?payroll_run_headers\b/.test(source(f)));
    expect(seen.length).toBeGreaterThan(3);
  });

  it.each(TRANSITIONS)('%s: defined in 1063, wrapped once, called only by its service', (definer, wrapper, callers) => {
    expect(source(MIGRATION)).toContain(`CREATE OR REPLACE FUNCTION public.${definer}(`);
    const writes = source(`${SERVICE}payrollRunStatusWrites.ts`);
    expect(writes.match(new RegExp(`public\\.${definer}\\(`, 'g'))).toHaveLength(1);
    const callingFiles = app.filter((f) => !f.endsWith('payrollRunStatusWrites.ts') && new RegExp(`\\b${wrapper}\\(`).test(source(f)));
    expect(callingFiles.map((f) => f.replace(SERVICE, '')).sort()).toEqual([...callers].sort());
    expect(app.filter((f) => !f.endsWith('payrollRunStatusWrites.ts') && source(f).includes(`${definer}(`))).toEqual([]);
  });
});
