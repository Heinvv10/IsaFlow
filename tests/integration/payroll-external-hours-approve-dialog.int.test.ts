// @vitest-environment happy-dom
/**
 * The approve dialog shown the journal-plan route's own answer for a run with a held FibreFlow day (#1662): it reads the
 * blocker and the advice by the names the route sends, and where two things block, the second shows once the first is fixed.
 * Fixture: payroll-external-hours.helpers.ts (an hourly employee at R100, paid monthly). Disposable DB only.
 */
import { createElement } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import calculate from '../../pages/api/payroll/runs/[id]/calculate';
import createRun from '../../pages/api/payroll/runs/index';
import { PayrollApproveDialog } from '@/components/payroll/PayrollApproveDialog';
import type { ResponseFor } from '@/lib/apiRoutes';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { externalHoursFixture } from './payroll-external-hours.helpers';
import type { Route } from './w3-01-payroll.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const h = externalHoursFixture(pool);
const { state, line, body, post } = h;

async function calculatedRun(month: number): Promise<string> {
  const made = await h.fx.call(createRun as Route, 'POST', '/api/payroll/runs', undefined, { body: { month, year: 2026 } });
  expect(made.statusCode, JSON.stringify(made.body)).toBe(201);
  const id = String(made.body.data!.id);
  expect((await h.fx.call(calculate as Route, 'POST', `/api/payroll/runs/${id}/calculate`, id)).statusCode).toBe(200);
  return id;
}

/** The dialog, fed the route's answer as it goes over the wire; every other request answers with nothing. */
async function shownFor(run: string) {
  const answer = await h.fx.preview(run);
  expect(answer.statusCode, JSON.stringify(answer.body)).toBe(200);
  const wire = JSON.stringify(answer.body);
  const sent = (JSON.parse(wire) as { data: ResponseFor<'/api/payroll/runs/{}/journal-plan'> }).data;
  vi.stubGlobal('fetch', vi.fn(async (url: unknown) => new Response(String(url).includes('/journal-plan') ? wire : '{"success":true,"data":[]}',
    { status: 200, headers: { 'Content-Type': 'application/json' } })));
  render(createElement(PayrollApproveDialog, {
    runId: run, period: 'March 2026', warningCount: 0, open: true, onClose: vi.fn(), onApproved: vi.fn(), onUncertain: vi.fn(),
  }));
  return sent;
}
const approveButton = () => screen.getByRole('button', { name: /Approve and post journal/ }) as HTMLButtonElement;

beforeAll(h.fx.setUp);
beforeEach(h.each);
afterEach(async () => { cleanup(); vi.unstubAllGlobals(); await h.drop(); });
afterAll(h.fx.tearDown);

describe('the approve dialog on a run with a held day', () => {
  it('shows the route\'s blocker and advice, and the next blocker once the first is fixed', async () => {
    await calculatedRun(2);
    const pushed = await post(body([line('2026-02-25', 'overtime', 2), line('2026-03-01', 'overtime', 1)], 1, 'ff-week:2026-02-23',
      { start: '2026-02-23', end: '2026-03-01' }));
    expect(pushed.statusCode, JSON.stringify(pushed.body)).toBe(200);
    const march = await calculatedRun(3);
    const hours = async (quantity: number, expectedQuantity: number | null) => {
      const res = await h.fx.put(march, { employeeId: state.employee, quantity, expectedQuantity });
      expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
      cleanup();
    };

    // No hours recorded and nothing to pay: two things block, and the hours are asked for first.
    const first = await shownFor(march);
    expect(first.blocker?.code).toBe('hours_missing');
    const held = first.plan.advisories.find((a) => a.code === 'fibreflow_days_held')!;
    expect(held.detail).toContain('Wanda Test');
    expect(await screen.findByText(first.blocker!.detail)).toBeTruthy();
    expect(screen.getByText(held.detail)).toBeTruthy();
    expect(approveButton().disabled).toBe(true);

    await hours(0, null);
    const second = await shownFor(march);
    expect(second.blocker?.code).toBe('nothing_to_post');
    expect(await screen.findByText(second.blocker!.detail)).toBeTruthy();
    expect(screen.queryByText(first.blocker!.detail)).toBeNull();
    expect(approveButton().disabled).toBe(true);

    await hours(8, 0);
    const third = await shownFor(march);
    expect(third.blocker).toBeNull();
    expect(await screen.findByText(held.detail)).toBeTruthy();
    expect(approveButton().disabled).toBe(false);
  });
});
