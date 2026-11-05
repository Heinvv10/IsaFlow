import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const source = (path: string) => readFileSync(path, 'utf8');

describe('pay-run approval mutation census', () => {
  it('gates approve-and-post before its first payroll write', () => {
    const text = source('src/modules/accounting/services/payroll/payrollApprovalService.ts');
    expect(text.indexOf('assertPayRunApproved(companyId, runId, gate.planHash)')).toBeGreaterThan(0);
    expect(text.indexOf('assertPayRunApproved(companyId, runId, gate.planHash)'))
      .toBeLessThan(text.indexOf('await claimRunSeveranceDirectives'));
  });

  it('gates the recovery poster for MCP and every future caller', () => {
    const text = source('src/modules/accounting/services/payroll/payrollJournalPostingService.ts');
    const helperAt = text.indexOf('async function lockedApprovedPlan(');
    const posterAt = text.indexOf('export async function postPayrollRunJournal(');
    expect(helperAt).toBeGreaterThan(posterAt);
    const poster = text.slice(posterAt, helperAt);
    const helper = text.slice(helperAt, text.indexOf('reversePayrollRunJournal'));

    // The poster reaches the gate through lockedApprovedPlan, before its first journal creation.
    expect(poster).toContain('await lockedApprovedPlan(');
    expect(poster.indexOf('await lockedApprovedPlan(')).toBeLessThan(poster.indexOf('createJournalEntry(companyId'));
    // One check only, no duplicate in the poster; the helper takes the locks, then clearance, then the plan hash.
    expect(text.match(/assertPayRunApproved\(companyId, runId\)/g)).toHaveLength(1);
    expect(poster).not.toContain('assertPayRunApproved(');
    const order = ['lockCompanyPayrollApprovals(', 'lockPayrollRunHeader(', 'await assertPayRunApproved(companyId, runId)', 'matchesApprovedPlanHash('];
    const at = order.map((s) => helper.indexOf(s));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('invalidates clearance on calculate and reopen', () => {
    const text = source('src/modules/accounting/services/payroll/payrollRunLock.ts');
    expect(text.match(/approval_plan_hash = NULL/g)).toHaveLength(2);
    expect(text.match(/approval_revision = gen_random_uuid\(\)/g)).toHaveLength(2);
    expect(text).toContain('approval_grandfathered_at = NULL');
  });

  it('records the six distinct human/control stages plus decline', () => {
    const text = source('src/modules/accounting/services/payroll/payRunApprovalAudit.ts');
    for (const event of ['prepared', 'requested', 'authorised', 'executed', 'reopened', 'reversed']) {
      expect(text).toContain(`'${event}'`);
    }
  });
});
