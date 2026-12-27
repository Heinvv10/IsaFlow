/** The overtime hours by date a cell's writes carry, over every lock (#1662, migration 1086). */
import { describe, expect, it } from 'vitest';
import { planWrites } from '@/modules/accounting/services/payroll/externalHours/externalHoursPlan';
import type { Contribution, NewContribution } from '@/modules/accounting/services/payroll/externalHours/externalHoursStore';

const cell = { employeeId: 'e1', payFrequency: 'monthly', periodStart: '2026-12-01', periodEnd: '2026-12-31', runId: 'r1' };
const held = (lockId: string, quantity: number, days: Record<string, number>, kind = 'overtime_1_5' as const): Contribution =>
  ({ ...cell, lockId, kind, quantity, days });
const sent = (quantity: number, days: Record<string, number>): Map<string, NewContribution> =>
  new Map([['e1|monthly|2026-12-01|overtime_1_5', { ...cell, kind: 'overtime_1_5', quantity, days, carried: false }]]);

describe('the dates of a cell', () => {
  it('are the other locks\' and this push\'s, without this lock\'s previous version', () => {
    const prior = [held('week-1', 200, { '2026-12-02': 200 }), held('week-2', 300, { '2026-12-09': 300 })];
    const [write] = planWrites('week-2', prior, sent(100, { '2026-12-10': 100 })).get('e1')!;
    expect(write).toMatchObject({ expected: 500, target: 300, days: { '2026-12-02': 200, '2026-12-10': 100 } });
  });

  it('are listed for an overtime cell this lock still holds at the same total, so its parts can be put right', () => {
    const writes = planWrites('week-1', [held('week-1', 200, { '2026-12-02': 200 })], sent(200, { '2026-12-03': 200 })).get('e1');
    expect(writes).toMatchObject([{ expected: 200, target: 200, days: { '2026-12-03': 200 } }]);
  });

  it('are not listed for another lock\'s unchanged cell, or for ordinary hours', () => {
    const ordinary = { ...held('week-1', 800, {}), kind: 'ordinary' as const };
    const next = new Map([['e1|monthly|2026-12-01|ordinary', { ...cell, kind: 'ordinary' as const, quantity: 800, days: {}, carried: false }]]);
    expect(planWrites('week-1', [ordinary], next).size).toBe(0);
    expect(planWrites('week-2', [held('week-1', 200, { '2026-12-02': 200 })], new Map()).size).toBe(0);
  });
});
