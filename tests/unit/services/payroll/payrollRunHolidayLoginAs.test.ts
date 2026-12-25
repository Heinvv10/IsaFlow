/** R-032 L5: holiday work on a pay run is money, so a platform-admin Login-as session is refused before any read or write. */
import { describe, expect, it, vi } from 'vitest';

const sql = vi.hoisted(() => vi.fn(async () => []));
vi.mock('@/lib/auth/impersonationSessions', () => ({ currentSessionActor: vi.fn(async () => 'impersonation') }));
vi.mock('@/lib/neon', () => ({ sql, withTransaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(sql) }));

import { ImpersonationForbiddenError } from '@/lib/auth/impersonationGuard';
import { setRunHolidayWork } from '@/modules/accounting/services/payroll/payrollRunHolidayInput';

describe('public holiday work under Login-as', () => {
  it.each([8, null])('is refused before any statement runs (hours worked: %s)', async (hoursWorked) => {
    await expect(setRunHolidayWork('co', 'run', 'employee', { date: '2026-12-25', hoursWorked, ordinaryDay: true, expected: null }, { userId: 'u', channel: 'rest' }))
      .rejects.toBeInstanceOf(ImpersonationForbiddenError);
    expect(sql).not.toHaveBeenCalled();
  });
});
