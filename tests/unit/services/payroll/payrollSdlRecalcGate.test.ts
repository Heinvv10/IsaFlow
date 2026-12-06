/**
 * IL-10 ruling 2: a recalculation never silently rewrites stored SDL (payrollSdlRecalcGate).
 * Filed EMP201 + moved SDL, and the run feeds or fed that EMP201 (approved/paid or wasApprovedBefore):
 * refused (SDL_EMP201_FILED). A never-approved draft in a filed month is allowed. Not filed + pre-957 or
 * approved before: warned (SDL_CHANGED_ON_RECALC, both amounts). Unchanged, or a first calculation: nothing,
 * no EMP201 read.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/neon', () => ({ sql: vi.fn() }));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/modules/accounting/services/payroll/payrollOffCycleCorrection', async (orig) => ({
  ...(await orig<typeof import('@/modules/accounting/services/payroll/payrollOffCycleCorrection')>()),
  emp201FilingFor: vi.fn(),
}));

import { sql } from '@/lib/neon';
import { emp201FilingFor } from '@/modules/accounting/services/payroll/payrollOffCycleCorrection';
import {
  judgeSdlRecalc, readStoredRunSdl, SDL_CHANGED_ON_RECALC, SdlEmp201FiledError, type StoredRunSdl,
} from '@/modules/accounting/services/payroll/payrollSdlRecalcGate';

const CO = '22222222-2222-2222-2222-222222222222';
const RUN = { id: 'run-1', period_year: 2026, period_month: 10, approval_history: null, status: 'calculated' };
const APPROVED_BEFORE = {
  ...RUN,
  approval_history: '{["2026-10-25 10:00:00+00","2026-10-26 10:00:00+00")}',
};
const FINAL = { ...RUN, status: 'approved', approved_at: '2026-10-15T10:00:00Z' };
const stored = (over: Partial<StoredRunSdl> = {}): StoredRunSdl => ({
  hasLines: true, total: 1000, byEmployee: new Map([['e1', 1000]]), pre957: true, ...over,
});
const line = (sdl: number, employeeId = 'e1') => ({ employeeId, sdl, validationResults: JSON.stringify([{ code: 'X', severity: 'info', message: 'kept' }]) });
const codes = (l: { validationResults: string }) => (JSON.parse(l.validationResults) as Array<{ code: string }>).map((v) => v.code);

beforeEach(() => vi.mocked(emp201FilingFor).mockReset());

describe('judgeSdlRecalc', () => {
  it('refuses when the SDL moves and the month EMP201 is filed, naming both amounts and the filing', async () => {
    vi.mocked(emp201FilingFor).mockResolvedValue({ source: 'filed_version', reference: '7123', versionNo: 1 });
    const l = line(940);
    const err = await judgeSdlRecalc(CO, APPROVED_BEFORE, stored(), [l], 940).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(SdlEmp201FiledError);
    expect((err as SdlEmp201FiledError).code).toBe('SDL_EMP201_FILED');
    expect((err as SdlEmp201FiledError).status).toBe(409);
    const msg = (err as Error).message;
    expect(msg).toMatch(/from R\s?1[\s,]?000\.00 to R\s?940\.00/);
    expect(msg).toContain('EMP201 for 2026-10');
    expect(msg).toContain('is filed (reference 7123)');
    expect(vi.mocked(emp201FilingFor)).toHaveBeenCalledWith(CO, 2026, 10);
    expect(codes(l)).toEqual(['X']);
  });

  it('refuses a finalised (not filed) EMP201 too, as the reopen does', async () => {
    vi.mocked(emp201FilingFor).mockResolvedValue({ source: 'finalised_version', reference: null, versionNo: 2 });
    await expect(judgeSdlRecalc(CO, APPROVED_BEFORE, stored({ pre957: false }), [line(940)], 940)).rejects.toThrow(/finalised as version 2/);
  });

  it('refuses a currently final run in a filed month (approved, with an approval time)', async () => {
    vi.mocked(emp201FilingFor).mockResolvedValue({ source: 'filed_version', reference: '7123', versionNo: 1 });
    await expect(judgeSdlRecalc(CO, FINAL, stored({ pre957: false }), [line(940)], 940)).rejects.toBeInstanceOf(SdlEmp201FiledError);
  });

  it('allows a never-approved draft in a filed month: post-957, no warning', async () => {
    vi.mocked(emp201FilingFor).mockResolvedValue({ source: 'filed_version', reference: '7123', versionNo: 1 });
    const l = line(1100);
    await judgeSdlRecalc(CO, RUN, stored({ pre957: false }), [l], 1100);
    expect(codes(l)).toEqual(['X']);
  });

  it('allows a never-approved pre-957 draft in a filed month, with the usual warning', async () => {
    vi.mocked(emp201FilingFor).mockResolvedValue({ source: 'filed_version', reference: '7123', versionNo: 1 });
    const l = line(940);
    await judgeSdlRecalc(CO, RUN, stored(), [l], 940);
    expect(codes(l)).toEqual(['X', SDL_CHANGED_ON_RECALC]);
  });

  it('warns on a pre-957 run when the month is not filed, with previous and new amounts, keeping other results', async () => {
    vi.mocked(emp201FilingFor).mockResolvedValue(null);
    const l = line(940);
    await judgeSdlRecalc(CO, RUN, stored(), [l], 940);
    expect(codes(l)).toEqual(['X', SDL_CHANGED_ON_RECALC]);
    const w = (JSON.parse(l.validationResults) as Array<{ code: string; severity: string; message: string }>)[1]!;
    expect(w.severity).toBe('warning');
    expect(w.message).toMatch(/from R\s?1[\s,]?000\.00 to R\s?940\.00/);
    expect(w.message).toContain('costed before');
  });

  it('warns on a post-957 run that was approved before', async () => {
    vi.mocked(emp201FilingFor).mockResolvedValue(null);
    const l = line(1100);
    await judgeSdlRecalc(CO, { ...RUN, approval_history: '{["2026-10-25 10:00:00+00","2026-10-26 10:00:00+00")}' }, stored({ pre957: false }), [l], 1100);
    expect(codes(l)).toContain(SDL_CHANGED_ON_RECALC);
    expect(l.validationResults).toContain('approved before');
  });

  it('does not warn a post-957 draft never approved (an ordinary recalculation)', async () => {
    vi.mocked(emp201FilingFor).mockResolvedValue(null);
    const l = line(1100);
    await judgeSdlRecalc(CO, RUN, stored({ pre957: false }), [l], 1100);
    expect(codes(l)).toEqual(['X']);
  });

  it('puts the warning only on the lines whose SDL moved', async () => {
    vi.mocked(emp201FilingFor).mockResolvedValue(null);
    const a = line(500, 'e1');
    const b = line(440, 'e2');
    await judgeSdlRecalc(CO, RUN, stored({ total: 1000, byEmployee: new Map([['e1', 500], ['e2', 500]]) }), [a, b], 940);
    expect(codes(a)).toEqual(['X']);
    expect(codes(b)).toEqual(['X', SDL_CHANGED_ON_RECALC]);
  });

  it('unchanged SDL (within a cent): no refusal, no warning, no EMP201 read, even when filed', async () => {
    vi.mocked(emp201FilingFor).mockResolvedValue({ source: 'filed_version', reference: '7123', versionNo: 1 });
    const l = line(1000);
    await judgeSdlRecalc(CO, RUN, stored(), [l], 1000.004);
    expect(codes(l)).toEqual(['X']);
    expect(vi.mocked(emp201FilingFor)).not.toHaveBeenCalled();
  });

  it('a first calculation (no stored lines) is never judged', async () => {
    const l = line(940);
    await judgeSdlRecalc(CO, RUN, stored({ hasLines: false, total: 0, byEmployee: new Map() }), [l], 940);
    expect(vi.mocked(emp201FilingFor)).not.toHaveBeenCalled();
    expect(codes(l)).toEqual(['X']);
  });
});

describe('readStoredRunSdl', () => {
  it('sums the stored lines, flags a pre-957 line and scopes by company', async () => {
    vi.mocked(sql).mockResolvedValueOnce([
      { employee_id: 'e1', sdl: 600.005, pre957: false }, { employee_id: 'e2', sdl: 400, pre957: true },
    ] as never);
    const s = await readStoredRunSdl(CO, 'run-1');
    expect(s).toMatchObject({ hasLines: true, total: 1000.01, pre957: true });
    expect(s.byEmployee.get('e2')).toBe(400);
    const call = vi.mocked(sql).mock.calls[0]!;
    expect((call[0] as TemplateStringsArray).join('?')).toContain('company_id');
    expect(call.slice(1)).toContain(CO);
  });
});
