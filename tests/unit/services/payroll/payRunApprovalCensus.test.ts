import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const source = (path: string) => readFileSync(path, 'utf8');

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (name === 'node_modules' || name === 'migrations') return [];
    return statSync(p).isDirectory() ? tsFiles(p) : /\.tsx?$/.test(name) ? [p] : [];
  });
}

describe('pay-run approval mutation census', () => {
  it('gates approve-and-post before its first payroll write', () => {
    const text = source('src/modules/accounting/services/payroll/payrollApprovalService.ts');
    expect(text.indexOf('assertPayRunApproved(companyId, runId, gate.planHash)')).toBeGreaterThan(0);
    expect(text.indexOf('assertPayRunApproved(companyId, runId, gate.planHash)'))
      .toBeLessThan(text.indexOf('await claimRunSeveranceDirectives'));
  });

  it('gates the recovery poster for MCP and every future caller', () => {
    const text = source('src/modules/accounting/services/payroll/payrollJournalPostingService.ts');
    expect(text).toContain('await assertPayRunApproved(companyId, runId)');
    expect(text.indexOf('await assertPayRunApproved(companyId, runId)'))
      .toBeLessThan(text.indexOf('createJournalEntry(companyId'));
  });

  // Wave 7 AD1: the calculate and reopen status writes are migration 1063's definers.
  const definer = (name: string) => {
    const text = source('scripts/migrations/sql/1063_payroll_run_status_definers.sql');
    const start = text.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`);
    expect(start, name).toBeGreaterThan(0);
    return text.slice(start, text.indexOf('\n$$;', start));
  };

  it('invalidates clearance on calculate and reopen', () => {
    for (const name of ['payroll_run_set_calculated', 'payroll_run_reopen']) {
      expect(definer(name), name).toMatch(/approval_plan_hash = NULL/);
      expect(definer(name), name).toMatch(/approval_revision = gen_random_uuid\(\)/);
    }
    expect(definer('payroll_run_reopen')).toContain('approval_grandfathered_at = NULL');
  });

  it('every writer that sets a pay run approved also sets approved_at in the same statement (payslip finality reads it)', () => {
    const writers: string[] = [];
    for (const file of [...tsFiles('src'), ...tsFiles('pages'), ...tsFiles('scripts')]) {
      for (const m of source(file).matchAll(/UPDATE\s+(?:public\.)?payroll_run_headers[^`]*/g)) {
        // A literal 'approved'/'paid', or a status taken from a variable ($1, ${...}): the latter could be either. Its
        // SET list only (wave 7 AD1: reopen's approved_taxed_employees UPDATE names status = 'approved' in its WHERE).
        const set = m[0].split(/\bWHERE\b/)[0] ?? '';
        if (/status\s*=\s*(?:'(?:approved|paid)'|\$\{|\$\d)/.test(set)) writers.push(`${file}: ${/approved_at\s*=/.test(set) ? 'ok' : 'MISSING approved_at'}`);
      }
    }
    expect(writers.length).toBeGreaterThan(0); // the scan finds the approve UPDATE, so it is not vacuous
    // Wave 7 MP: mark paid moves an ALREADY final run approved -> paid. It must keep the approval's approved_at (999n
    // freezes the stamps while a run stays approved/paid; payslip finality reads them), so it names no approved_at.
    // Wave 7 AD1: both writes are migration 1063's definers; no TypeScript file writes either status any more.
    const KEEPS_APPROVED_AT = 'src/modules/accounting/services/payroll/payrollRunMarkPaid.ts';
    expect([...source(KEEPS_APPROVED_AT).matchAll(/UPDATE\s+(?:public\.)?payroll_run_headers[^`]*/g)]).toHaveLength(0);
    expect(definer('payroll_run_approve')).toMatch(/status = 'approved', approved_by = p_approved_by,\s+approved_at = /);
    const markPaid = definer('payroll_run_mark_paid');
    expect(markPaid).toMatch(/status = 'paid'/);
    expect(markPaid).toMatch(/v\.status <> 'approved' OR COALESCE\(v\.approved_at, v\.approval_grandfathered_at\) IS NULL/);
    expect(markPaid).not.toMatch(/approved_at\s*=/);
    expect(writers.filter((w) => w.endsWith('MISSING approved_at') && !w.startsWith(`${KEEPS_APPROVED_AT}:`))).toEqual([]);
  });

  it('records the six distinct human/control stages plus decline', () => {
    const text = source('src/modules/accounting/services/payroll/payRunApprovalAudit.ts');
    for (const event of ['prepared', 'requested', 'authorised', 'executed', 'reopened', 'reversed']) {
      expect(text).toContain(`'${event}'`);
    }
  });
});
