/**
 * Wave 7 FW2 (review round 2), on real Postgres: an IRP3(c)'s year is counted in 52nds, for the employee and the tax year,
 * whichever directive or frequency each line was under (directiveSlotTaken.ts). R2 500 a month is R30 000 over all 52:
 *  - a directive replaced when the pay day changes, in both directions, weekly and fortnightly, at another amount, with
 *    days between the two, and at 1 March;
 *  - weekly to fortnightly and back during the year, the first pay day on and off a whole fortnight;
 *  - weeks without pay are not caught up;
 *  - a run corrected after a later one was calculated: approval refuses the later one until it is recalculated, and says so
 *    on the corrected line when the later run is already approved. Random years need one recalculation of each open run.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { insertDirective } from './w5-dr.helpers';
import { dropTenants, seedTenant, type Tenant } from './w6-fqb1.helpers';
import { daysOf, expectOnce, irp3cRig, plus, type Frequency } from './w7-fw2-irp3c.helpers';
import { regularDirectiveRefusal } from '@/modules/accounting/services/payroll/payrollRunRegularDirective';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
let A: Tenant;
let B: Tenant;
beforeAll(async () => { A = await seedTenant(pool, 'W7 FW2 irp3c units'); B = await seedTenant(pool, 'W7 FW2 irp3c units, another company'); });
afterAll(async () => { try { await dropTenants(pool, [A, B]); } finally { await pool.end(); } });
const { inCase, run, week, calc, paid, paidAt, directive, dropLine, approve, lineOf, said, total, db } = irp3cRig(pool, () => A);
const refusal = async (id: string) => (await regularDirectiveRefusal(A.company, id))?.code ?? null;
const NOT_WITHHELD = 'DIRECTIVE_SLOT_NOT_WITHHELD';

describe('FW2: an IRP3(c) replaced during the year', () => {
  // The pay days of the year, then the next period paid under the replacement, in force from `from`.
  it.each([
    ['weekly, 51 Mondays then Sunday 28 February', 'weekly', '2026-03-02', 51, '2027-02-28', ['2027-02-16', '2027-02-22'], '2027-02-16', [52]],
    ['weekly, 52 Sundays then Monday 22 February', 'weekly', '2026-03-01', 52, '2027-02-22', ['2027-02-22', '2027-02-28'], '2027-02-22', []],
    ['fortnightly, 25 Saturdays then Sunday 28 February', 'fortnightly', '2026-03-14', 25, '2027-02-28', ['2027-02-14', '2027-02-27'], '2027-02-14', [51, 52]],
    ['fortnightly, 26 Sundays then Monday 15 February', 'fortnightly', '2026-03-01', 26, '2027-02-15', ['2027-02-15', '2027-02-28'], '2027-02-15', []],
  ] as Array<[string, Frequency, string, number, string, [string, string], string, number[]]>)(
    'at the same amount as the pay day changes, %s: R30 000.00', async (_name, frequency, first, count, payDate, days, from, units) => {
      const got = await inCase(async ({ big }) => {
        await paidAt(big, frequency);
        await directive(big, 2500, '2026-03-01', plus(from, -1));
        await directive(big, 2500, from);
        const runs = await paid(frequency, first, count);
        const last = await calc(await run(frequency, payDate, days));
        return { year: await total([...runs, last], big), last: (await lineOf(last, big)).units };
      });
      expect(got).toEqual({ year: 30000, last: units });
    }, 300_000);

  it.each([
    // C(x) = round2(12 x monthly x x / 52). Slot 11 would have been paid on 10 May, slot 12 on 17 May.
    ['the old amount for the slot it was in force for', '2026-05-12', { paye: 1730.76, units: [11, 12] }], // 576.92 at R2 500 + 1 153.84 at R5 000
    ['nothing for a slot between the two', '2026-05-09', { paye: 1153.84, units: [12] }],
  ])('at another amount: %s', async (_name, expiry, expected) => {
    const got = await inCase(async ({ big }) => {
      await directive(big, 2500, '2026-03-01', expiry);
      await directive(big, 5000, '2026-05-13');
      await calc(await week('2026-05-03')); // slot 10
      const moved = await calc(await week('2026-05-10', '2026-05-17')); // slot 12
      return { line: await lineOf(moved, big), message: await said(moved, big, 'DIRECTIVE_FIXED_AMOUNT_PER_PERIOD') };
    });
    expect(got.line).toEqual(expected);
    expect(/slot 11.*R\s?2[\s,]?500\.00/.test(got.message!)).toBe(expected.units.length === 2);
  }, 120_000);

  it.each([['weekly', '2026-02-23', '2026-03-08', { paye: 1153.85, units: [1, 2] }], ['fortnightly', '2026-02-16', '2026-03-15', { paye: 2307.69, units: [1, 2, 3, 4] }]] as const)(
    'at 1 March, %s: the skipped first slot is withheld at the new amount', async (frequency, start, payDate, expected) => {
      const got = await inCase(async ({ big }) => {
        await paidAt(big, frequency);
        await directive(big, 4000, '2025-03-01', '2026-02-28');
        await directive(big, 2500, '2026-03-01');
        await calc(await run(frequency, '2026-02-28', [start, '2026-03-01']));
        return lineOf(await calc(await run(frequency, payDate)), big);
      });
      expect(got).toEqual(expected);
    }, 120_000);

  it('the line before counts whatever it was taxed under, and a percentage withholds no slot', async () => {
    const got = await inCase(async ({ big, young }) => {
      await directive(big, 2500, '2026-05-04'); // on the tables until then; young holds none until 11 May
      await directive(young, 1000, '2026-05-11');
      await calc(await week('2026-05-03'));
      const moved = await calc(await week('2026-05-10', '2026-05-17'));
      return [await lineOf(moved, big), await lineOf(moved, young)];
    });
    expect(got).toEqual([{ paye: 1153.85, units: [11, 12] }, { paye: 230.77, units: [12] }]); // C(12) - C(10); C(12) - C(11)
  }, 120_000);

  it('an approved week under a percentage leaves its own slot to the fixed amount paid in it', async () => {
    const got = await inCase(async ({ young }) => {
      await insertDirective(db() as unknown as Pool, A.company, young, { rate: 0.25, effective: '2026-03-01', expiry: '2026-05-10' });
      await directive(young, 1000, '2026-05-11');
      const percentage = await calc(await week('2026-05-10')); // slot 11
      await approve(percentage);
      return [await lineOf(percentage, young), await lineOf(await calc(await week('2026-05-17', '2026-05-16')), young)]; // slot 11 too
    });
    expect(got).toEqual([{ paye: 375, units: null }, { paye: 230.77, units: [11] }]); // 25% of R1 500; C(11) - C(10)
  }, 120_000);

  it('approval refuses a line stored with other slots, or none, at the same amount', async () => {
    const codes = await inCase(async ({ big }) => {
      await directive(big, 2500, '2026-03-01');
      const id = await calc(await week('2026-05-10'));
      const stored = async (change: string) => {
        await db().query(
          `UPDATE payroll_run_lines SET validation_results = (SELECT jsonb_agg(CASE WHEN v ? 'directive' THEN ${change} ELSE v END)
             FROM jsonb_array_elements(validation_results) v) WHERE run_id = $1 AND employee_id = $2`, [id, big]);
        return refusal(id);
      };
      return [await refusal(id), await stored("jsonb_set(v, '{directive,units}', '[13]')"), await stored("v #- '{directive,units}'")];
    });
    expect(codes).toEqual([null, 'recalculate_required', 'recalculate_required']); // slots 11 and 13 are R576.92 each
  }, 120_000);
});

describe('FW2: an IRP3(c) employee whose pay frequency changes during the year', () => {
  // Runs not approved: the app refuses the change once a run of the tax year is final (refuseMixedFrequencyYear).
  it.each([
    ['weekly to fortnightly after slot 10', ['weekly', '2026-03-01', 10], ['fortnightly', '2026-05-17', 21], [11, 12]],
    ['weekly to fortnightly after slot 11', ['weekly', '2026-03-01', 11], ['fortnightly', '2026-05-24', 20], [12, 13, 14]],
    ['fortnightly to weekly after 20 weeks', ['fortnightly', '2026-03-08', 10], ['weekly', '2026-07-19', 32], [21]],
    ['fortnightly to weekly after 19 weeks', ['fortnightly', '2026-03-01', 10], ['weekly', '2026-07-12', 33], []],
  ] as Array<[string, [Frequency, string, number], [Frequency, string, number], number[]]>)('%s: R30 000.00', async (_name, before, after, units) => {
    const got = await inCase(async ({ big }) => {
      await directive(big, 2500, '2026-03-01');
      await paidAt(big, before[0]);
      const old = await paid(...before);
      await paidAt(big, after[0]);
      const fresh = await paid(...after);
      const lines = [];
      for (const id of [...old, ...fresh]) lines.push(await lineOf(id, big));
      expectOnce(lines);
      return { year: await total([...old, ...fresh], big), first: lines[old.length]!.units };
    });
    expect(got).toEqual({ year: 30000, first: units });
  }, 300_000);

  it.each([['weekly', 'fortnightly'], ['fortnightly', 'weekly']] as Array<[Frequency, Frequency]>)(
    'at 1 March, %s to %s: the skipped first slot is withheld', async (before, after) => {
      const units = await inCase(async ({ big }) => {
        await directive(big, 2500, '2026-03-01');
        await paidAt(big, before);
        await calc(await run(before, '2026-02-28', [plus('2026-03-01', 1 - daysOf(before)), '2026-03-01']));
        await paidAt(big, after);
        return (await lineOf(await calc(await run(after, plus('2026-03-01', daysOf(after)))), big)).units;
      });
      expect(units).toEqual(after === 'weekly' ? [1, 2] : [1, 2, 3, 4]);
    }, 120_000);
});

describe('FW2: weeks without pay', () => {
  it.each([
    ['weekly', '2026-05-03', '2026-06-07', { paye: 576.93, units: [15] }], // C(15) - C(14) = 8 653.85 - 8 076.92
    ['fortnightly', '2026-05-10', '2026-06-21', { paye: 1153.85, units: [17, 18] }], // C(18) - C(16) = 10 384.62 - 9 230.77
  ] as const)('back after four weeks, %s: one period is withheld', async (frequency, last, back, expected) => {
    const got = await inCase(async ({ big }) => {
      await paidAt(big, frequency);
      await directive(big, 2500, '2026-03-01');
      await calc(await run(frequency, last));
      return lineOf(await calc(await run(frequency, back)), big);
    });
    expect(got).toEqual(expected);
  }, 120_000);
});

describe('FW2: a run corrected after a later one was calculated', () => {
  /** The week paid 28 February left `big` out; the week paid 8 March (slot 2) was calculated without it, then February corrected. */
  const corrected = (approveMarch: boolean) => inCase(async ({ big }) => {
    await directive(big, 2500, '2026-03-01');
    const february = await calc(await run('weekly', '2026-02-28', ['2026-02-23', '2026-03-01']));
    await dropLine(february, big);
    const march = await calc(await run('weekly', '2026-03-08'));
    const before = { line: await lineOf(march, big), refusal: await refusal(march) };
    if (approveMarch) await approve(march);
    await calc(february);
    const warned = await said(february, big, NOT_WITHHELD);
    const stale = await regularDirectiveRefusal(A.company, march);
    const february2 = await refusal(february);
    if (!approveMarch) await calc(march);
    return { before, warned, stale, february: february2, line: await lineOf(march, big), after: await refusal(march) };
  });

  it('approval refuses the later run, names why, and passes once it is recalculated', async () => {
    const got = await corrected(false);
    expect(got.before).toEqual({ line: { paye: 576.93, units: [2] }, refusal: null });
    expect(got.stale?.code).toBe('recalculate_required');
    expect(got.stale?.detail).toMatch(/slot 2.*slots 1 and 2.*Recalculate this run/);
    expect(got).toMatchObject({ warned: null, february: null, line: { paye: 1153.85, units: [1, 2] }, after: null });
  }, 120_000);

  it('a later run already approved keeps its line, and the corrected line says the slot is not withheld', async () => {
    const got = await corrected(true);
    expect(got.line).toEqual({ paye: 576.93, units: [2] });
    expect(got.warned).toMatch(/slot 1 is not withheld on any run: R\s?576[.,]92\..*8 Mar 2026.*[Rr]eopen/);
    expect(got.february).toBeNull();
  }, 120_000);

  it('the same inside the tax year', async () => {
    const got = await inCase(async ({ big }) => {
      await directive(big, 2500, '2026-03-01');
      const first = await calc(await week('2026-05-10')); // slot 11
      await dropLine(first, big);
      const moved = await calc(await week('2026-05-17', '2026-05-24')); // slot 13
      await approve(moved);
      await calc(first);
      return [await lineOf(first, big), await lineOf(moved, big), await said(first, big, NOT_WITHHELD)];
    });
    expect(got.slice(0, 2)).toEqual([{ paye: 576.92, units: [11] }, { paye: 576.92, units: [13] }]);
    expect(got[2]).toMatch(/slot 12 is not withheld on any run: R\s?576[.,]93\..*24 May 2026.*[Rr]eopen/);
  }, 120_000);

  it('a directive cancelled for a skipped slot is seen too', async () => {
    const codes = await inCase(async ({ big }) => {
      const old = await directive(big, 2500, '2026-03-01', '2026-05-12');
      await directive(big, 5000, '2026-05-13');
      await calc(await week('2026-05-03'));
      const moved = await calc(await week('2026-05-10', '2026-05-17'));
      const before = await refusal(moved);
      await db().query("UPDATE tax_directives SET tax_amount = 3000 WHERE id = $1", [old]);
      const amount = await refusal(moved);
      await db().query("UPDATE tax_directives SET status = 'cancelled' WHERE id = $1", [old]);
      return [before, amount, await refusal(moved)];
    });
    expect(codes).toEqual([null, 'recalculate_required', 'recalculate_required']);
  }, 120_000);

  it('random years: recalculating each open run once, in any order, leaves every one approvable and no slot twice', async () => {
    let seed = 1998;
    const next = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    let refused = 0;
    for (let round = 0; round < 12; round += 1) {
      await inCase(async ({ big }) => {
        await directive(big, 2500, '2025-03-01', '2026-02-28');
        await directive(big, 2500, '2026-03-01', '2026-03-24');
        await directive(big, 4000, '2026-03-25');
        const runs: string[] = [];
        for (let i = 0; i < 7; i += 1) {
          const sunday = plus('2026-02-22', 7 * i);
          runs.push(await week(sunday, plus(sunday, sunday < '2026-02-28' ? 0 : next(9) - 1)));
        }
        const shuffled = () => runs.map((id) => [next(1000), id] as const).sort((x, y) => x[0] - y[0]).map(([, id]) => id);
        for (const id of shuffled()) await calc(id);
        // Lines left out, then two runs approved as they stand (when approval allows), then the left-out lines corrected.
        const omitted = runs.filter(() => next(3) === 0);
        for (const id of omitted) await dropLine(id, big);
        const final = new Set<string>();
        for (const id of shuffled().filter((x) => !omitted.includes(x))) {
          if (final.size < 2 && next(2) === 0) { await calc(id); if (await refusal(id) === null) { await approve(id); final.add(id); } }
        }
        const open = () => shuffled().filter((id) => !final.has(id));
        for (const id of omitted) await calc(id);
        for (const id of open()) if (await refusal(id) !== null) refused += 1;
        for (const id of open()) await calc(id);
        const lines = [];
        for (const id of runs) { if (!final.has(id)) expect(await refusal(id), `round ${round}`).toBeNull(); lines.push(await lineOf(id, big)); }
        expectOnce(lines);
      });
    }
    expect(refused).toBeGreaterThan(0); // the check does refuse stale runs on the way
  }, 600_000);
});

describe('FW2: whose lines count', () => {
  it("another company's run does not take a slot", async () => {
    const got = await inCase(async ({ big }) => {
      await directive(big, 2500, '2026-03-01');
      const id = await calc(await week('2026-05-10'));
      const other = String((await db().query(
        `INSERT INTO payroll_run_headers (company_id, period_month, period_year, status, pay_frequency, period_start, period_end, run_date)
         VALUES ($1, 5, 2026, 'draft', 'weekly', '2026-05-11', '2026-05-17', '2026-05-11') RETURNING id`, [B.company])).rows[0].id);
      await db().query('UPDATE payroll_run_lines SET run_id = $2 WHERE run_id = $1 AND employee_id = $3', [id, other, big]);
      return lineOf(await calc(id), big);
    });
    expect(got).toEqual({ paye: 576.92, units: [11] });
  }, 120_000);

  it('a line with no regular pay covers its slot and does not claim to withhold it; nor does a capped one', async () => {
    const got = await inCase(async ({ big }) => {
      await directive(big, 60_000, '2026-03-01');
      const capped = await calc(await week('2026-05-10'));
      const code = 'DIRECTIVE_FIXED_AMOUNT_PER_PERIOD';
      const first = [await lineOf(capped, big), await said(capped, big, code)] as const;
      await db().query(`UPDATE payroll_components SET sars_source_code = '3605' WHERE name = 'Basic Salary' AND company_id = $1`, [A.company]);
      const bonus = await calc(await week('2026-05-17'));
      return { capped: first, bonus: [(await lineOf(bonus, big)).units, await said(bonus, big, code)] as const };
    });
    expect(got.capped[0]).toEqual({ paye: 5940, units: [11] }); // R6 000 less R60 UIF
    expect(got.bonus[0]).toEqual([12]);
    for (const message of [got.capped[1], got.bonus[1]]) expect(message).not.toMatch(/carr(y|ies) R/);
    expect(got.bonus[1]).toMatch(/no regular pay.*nothing is withheld/);
  }, 120_000);
});
