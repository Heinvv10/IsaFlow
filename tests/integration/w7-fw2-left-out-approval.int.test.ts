/**
 * Wave 7 FW2, through the real routes: approving a week whose line left a component row out, by what has happened since to
 * February's monthly run, which paid it.
 * February reopened once the week that left its row out is calculated: that week is not approved until February is again.
 */
import { describe, expect, it } from 'vitest';
import type { Route } from './brkr.helpers';
import cancelRoute from '../../pages/api/payroll/runs/[id]/cancel';
import {
  amounts, end, february, firstRun, monthly, move, ok, said, type Fixture,
} from './w7-fw2-guard-period.helpers';

const PAID = 'COMPONENT_PAID_AT_OLD_FREQUENCY';

describe('FW2: February reopened after the week that left its row out was calculated', () => {
  const cancel = (f: Fixture, run: string) => f.r.call(cancelRoute as Route, 'POST', `/api/payroll/runs/${run}/cancel`, run, { body: {} });
  const blocked = async (f: Fixture, run: string) => String(((await f.r.api.preview(run)).body.data as { blocker?: { detail?: string } | null }).blocker?.detail ?? '');
  const status = async (f: Fixture, run: string) => (await f.r.header(run)).status;

  it.each(['3713', '3804'])('a %s row: the week is not approved, and what the refusal says gets both approved and the row paid once', async (code) => {
    const f = await monthly(`fw2-reopened-${code}`);
    const row = await f.row(code, 700, '2026-01-01');
    const feb = await february(f);
    ok(await end(f, row, '2026-02-28'));
    const run = await firstRun(f, 'weekly');
    ok(await f.r.api.reopen(feb));
    const says = `Component ${code} was paid by the monthly run for 2026-02 until that run was reopened: cancel this run, change the employee back to `
      + 'monthly pay, approve that run again, then change the pay frequency once more and create and calculate this run again.';
    expect(await blocked(f, run)).toContain(says);
    // The approve endpoint alone: the page does not submit a run its preview blocks.
    const refused = await f.r.api.approveOnly(run);
    expect([refused.statusCode, said(refused)]).toEqual([400, expect.stringContaining(says)]);
    expect(await status(f, run)).toBe('calculated');
    if (code === '3804') expect(said(await f.r.api.calculate(run))).toContain(says); // calculate says the same of this one

    ok(await cancel(f, run));
    ok(await move(f, '2026-03-01', 'monthly'));
    ok(await f.r.api.calculate(feb)); // February's own refusal asks for it: the row was ended after it was calculated
    ok(await f.r.api.approve(feb));
    const again = await firstRun(f, 'weekly');
    ok(await f.r.api.approve(again));
    expect([await status(f, feb), await status(f, again)]).toEqual(['approved', 'approved']);
    expect([await amounts(f, feb, code), await amounts(f, again, code)]).toEqual([[700], []]);
  }, 240_000);

  it('a week that left nothing out is approved as before, a row still running on both included', async () => {
    const f = await monthly('fw2-reopened-none');
    await f.row('3713', 700, '2026-01-01');
    const feb = await february(f);
    const run = await firstRun(f, 'weekly');
    ok(await f.r.api.reopen(feb));
    ok(await f.r.api.approve(run));
    expect(await amounts(f, run, '3713')).toEqual([700]);
  }, 240_000);

  it('only the rows the line says it left out are judged', async () => {
    const f = await monthly('fw2-reopened-line');
    const rows = [await f.row('3713', 700, '2026-01-01'), await f.row('3714', 50, '2026-01-01')];
    const feb = await february(f);
    for (const row of rows) ok(await end(f, row, '2026-02-28'));
    const run = await firstRun(f, 'weekly');
    ok(await f.r.api.reopen(feb));
    const name = (ids: string[]) => f.r.pool.query(
      `UPDATE payroll_run_lines SET validation_results = (SELECT jsonb_agg(CASE WHEN v->>'code' = $2 THEN jsonb_set(v, '{assignments}', $3::jsonb) ELSE v END)
         FROM jsonb_array_elements(validation_results) v) WHERE run_id = $1`, [run, PAID, JSON.stringify(ids)]);
    expect(await blocked(f, run)).toMatch(/Component 3713 was paid.*Component 3714 was paid/);
    await name([rows[0]!]);
    expect(await blocked(f, run)).toContain('Component 3713 was paid');
    expect(await blocked(f, run)).not.toContain('Component 3714');
    await name([]);
    ok(await f.r.api.approve(run));
  }, 240_000);

  it('a week approved before, then reopened, is approved again as before', async () => {
    const f = await monthly('fw2-reopened-both');
    const row = await f.row('3713', 700, '2026-01-01');
    const feb = await february(f);
    ok(await end(f, row, '2026-02-28'));
    const run = await firstRun(f, 'weekly');
    ok(await f.r.api.approve(run));
    ok(await f.r.api.reopen(run));
    ok(await f.r.api.reopen(feb));
    ok(await f.r.api.approve(run));
  }, 240_000);
});
