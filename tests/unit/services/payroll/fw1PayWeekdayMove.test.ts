/**
 * FW1 review #1973 L-a (ported from the breaker's round-2 repro): a ONE-day pay weekday move mid-year repeats a vehicle
 * pay-day slot (fringeBenefits.payDaySlot is the calendar's), so the year passes 12 x monthly. setPayWeekSettings
 * therefore refuses a start-day / pay-day change while an open (not final, not cancelled) weekly or fortnightly run
 * exists, and an anchor change while an open fortnightly run exists, before any write. The SQL itself (any tax year,
 * cancelled excluded) is proven on PG16 in w7-fw1-fringe-frequency.int.test.ts; here the decision on its result.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface Held { week: boolean; anchor: boolean }
const db = vi.hoisted(() => ({ held: { week: false, anchor: false } as Held, writes: [] as string[] }));

vi.mock('@/lib/neon', () => {
  const run = async (strings: TemplateStringsArray): Promise<unknown[]> => {
    const text = strings.join('?');
    if (text.includes('INSERT INTO payroll_company_settings')) { db.writes.push('settings'); return []; }
    if (text.includes('FROM payroll_company_settings')) return [{ pay_week_start_dow: 1, pay_weekday: 7, fortnight_anchor: null }];
    if (text.includes("status <> 'cancelled'")) return [{ week: db.held.week || null, anchor: db.held.anchor || null }];
    if (text.includes('FROM payroll_run_headers')) return [{ week: null, anchor: null }]; // the final-run lock: none
    throw new Error(`unexpected query: ${text}`);
  };
  const sql = Object.assign(run, { unsafe: (s: string) => s });
  return { sql, withTransaction: async (cb: (tx: typeof sql) => Promise<unknown>) => cb(sql) };
});
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/modules/accounting/services/payroll/payrollCompanyLock', () => ({ lockCompanyPayrollForComponentChange: vi.fn(async () => undefined) }));
vi.mock('@/modules/accounting/services/core/auditTrailService', () => ({ logAuditOrThrow: vi.fn(async () => { db.writes.push('audit'); }) }));

import { vehiclePeriodBenefit } from '@/modules/accounting/services/payroll/fringeBenefits';
import { setPayWeekSettings } from '@/modules/accounting/services/payroll/payrollPayWeekSettings';

const iso = (n: number) => new Date(n * 86_400_000).toISOString().slice(0, 10);
const day = (s: string) => Date.parse(`${s}T00:00:00Z`) / 86_400_000;
const CO = '00000000-0000-0000-0000-00000000f001';
const ACTOR = { userId: '00000000-0000-0000-0000-00000000f002' };
const TODAY = '2026-08-31';
const outcome = (p: Promise<unknown>) => p.then(() => 'written', (e: unknown) => (e as Error).message);
const OPEN = (what: string) => `The ${what} cannot change while a weekly or fortnightly run is not yet approved: `
  + 'its pay date is already set. Approve or delete that run first.';

beforeEach(() => { db.held = { week: false, anchor: false }; db.writes = []; });

describe('the hazard: a ONE-day pay weekday move repeats a slot', () => {
  it('Sundays to 2026-08-30, then Saturdays: 53 pay days carry 171 230.77 on R400 000, not 12 x 14 000 = 168 000', () => {
    const pays: string[] = [];
    for (let d = day('2026-03-01'); d <= day('2026-08-30'); d += 7) pays.push(iso(d));
    for (let d = day('2026-09-05'); d <= day('2027-02-28'); d += 7) pays.push(iso(d));
    const sum = pays.reduce((s, p) => s + vehiclePeriodBenefit(400000, false, { frequency: 'weekly', payDate: p }).amount, 0);
    expect([pays.length, Math.round(sum * 100) / 100]).toEqual([53, 171230.77]);
  });
});

describe('setPayWeekSettings refuses that move while an open weekly or fortnightly run holds the week', () => {
  const sundayToSaturday = { payWeekStartDow: 1, payWeekday: 6, fortnightAnchor: null };
  const firstAnchor = { payWeekStartDow: 1, payWeekday: 7, fortnightAnchor: '2026-08-31' };

  it('an open weekly run: the Sunday -> Saturday move is refused before any write', async () => {
    db.held = { week: true, anchor: false };
    expect(await outcome(setPayWeekSettings(CO, sundayToSaturday, ACTOR, TODAY))).toBe(OPEN('pay week'));
    expect(db.writes).toEqual([]);
  });

  it('an open weekly run does not hold a first fortnight anchor', async () => {
    db.held = { week: true, anchor: false };
    expect(await outcome(setPayWeekSettings(CO, firstAnchor, ACTOR, TODAY))).toBe('written');
    expect(db.writes).toEqual(['settings', 'audit']);
  });

  it('an open fortnightly run holds the anchor (and the week), before any write', async () => {
    db.held = { week: true, anchor: true };
    expect(await outcome(setPayWeekSettings(CO, firstAnchor, ACTOR, TODAY))).toBe(OPEN('fortnight start'));
    expect(db.writes).toEqual([]);
  });

  it('no open run: the move is written and audited', async () => {
    expect(await outcome(setPayWeekSettings(CO, sundayToSaturday, ACTOR, TODAY))).toBe('written');
    expect(db.writes).toEqual(['settings', 'audit']);
  });
});
