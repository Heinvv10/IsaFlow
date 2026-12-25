/**
 * Travel km and the rate a km are two inputs of one row: what a save sends is what the two inputs show.
 * `fetch` is stubbed, so the real page, grid, hook, apiFetch and apiJson run.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { inputsBody, ok, line, runBody } from './payroll/payrollRunFixtures';
import { body, cell, fetchMock, pressApprove, puts, rowOf, serve, settle, type } from './payroll/payRunGridHarness';

vi.mock('@/components/layout/AppLayout', () => ({
  AppLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
const route = vi.hoisted(() => ({ id: '11111111-1111-4111-8111-111111111111' }));
vi.mock('next/router', () => ({ useRouter: () => ({ isReady: true, query: { id: route.id }, push: vi.fn() }) }));
vi.mock('@/contexts/CompanyContext', () => ({ useCompany: () => ({ companyRole: 'admin' }) }));

import PayrollRunDetailPage from '@/../pages/payroll/runs/[id]';

const run = runBody({ lines: [line('1', 'Riaan Smit'), line('2', 'Thandi Nkosi')] });
const row = (quantity: number, rate: number) => ({ employeeId: 'e-1', kind: 'travel', multiplier: null, quantity, amount: quantity * rate });
const units = (rows: Array<Record<string, unknown>> = []) => ({
  units: { overtimeComponentId: 'c-ot', travelComponentId: 'c-travel', rows, conflicts: [], kmToDate: [], rates: [] },
});
const down = () => new Response(JSON.stringify({ success: false, error: { message: 'Not saved' } }), { status: 500 });

const km = () => cell('Riaan Smit', 'Travel km');
const rateInput = () => screen.getByLabelText('Rate a km, Travel km, Riaan Smit') as HTMLInputElement;
const enter = (input: HTMLInputElement, text: string) => { type(input, text); fireEvent.blur(input); };
const sent = (n: number) => (body(n) as { units: Record<string, unknown> }).units;
async function failedRead() {
  await screen.findByText('Not saved');
  await settle();
}
async function open(rows: Array<Record<string, unknown>>, put: Parameters<typeof serve>[0]) {
  serve(put, { run, inputs: units(rows) });
  render(<PayrollRunDetailPage />);
  return km();
}

beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('travel: what a save names', () => {
  it.each([
    ['a new row', [], null],
    ['a stored row', [row(100, 6)], 6],
  ])('the page always sends the rate %s showed, as a figure or null', async (_which, rows, shown) => {
    const input = await open(rows, () => ok(inputsBody(run, units([row(200, 6)]))));
    enter(input, '200');
    enter(rateInput(), '6');
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(Object.keys(sent(0))).toContain('expectedRatePerKm');
    expect(sent(0).expectedRatePerKm).toBe(shown);
  });
});

describe('travel after a failed save', () => {
  it('a new rate is sent with the stored km, not with the km that failed', async () => {
    const stored = [row(100, 6)];
    let n = 0;
    const input = await open(stored, () => (n++ === 0 ? down() : ok(inputsBody(run, units([row(100, 7)])))));
    enter(input, '500');
    await failedRead();
    expect(input.value).toBe('100');
    enter(rateInput(), '7');
    await waitFor(() => expect(puts()).toHaveLength(2));
    expect(sent(1)).toMatchObject({ quantity: 100, ratePerKm: 7, expectedQuantity: 100 });
  });

  it('the rate that failed leaves the box, and new km are sent at the stored rate', async () => {
    const stored = [row(100, 6)];
    let n = 0;
    const input = await open(stored, () => (n++ === 0 ? down() : ok(inputsBody(run, units([row(200, 6)])))));
    enter(rateInput(), '9');
    await failedRead();
    expect(rateInput().value.replace(',', '.')).toMatch(/^6(\.00)?$/);
    enter(input, '200');
    await waitFor(() => expect(puts()).toHaveLength(2));
    expect(sent(1)).toMatchObject({ quantity: 200, ratePerKm: 6 });
  });

  it('a new row that failed leaves both boxes empty, and a rate alone sends nothing', async () => {
    const input = await open([], () => down());
    enter(input, '1000');
    enter(rateInput(), '6');
    await failedRead();
    expect(input.value).toBe('');
    expect(rateInput().value).toBe('');
    enter(rateInput(), '7');
    await settle();
    expect(puts()).toHaveLength(1);
  });
});

describe('travel when a box holds refused text', () => {
  it.each([
    ['km', 'rate'],
    ['rate', 'km'],
  ])('a refused %s holds the save that the %s edit would make, until it is corrected', async (refused) => {
    const input = await open([row(100, 6)], () => ok(inputsBody(run, units([row(200, 7)]))));
    const bad = () => (refused === 'km' ? input : rateInput());
    const other = () => (refused === 'km' ? rateInput() : input);
    enter(bad(), 'abc');
    enter(other(), refused === 'km' ? '7' : '200');
    await settle();
    expect(puts()).toHaveLength(0);
    enter(bad(), refused === 'km' ? '200' : '7');
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(sent(0)).toMatchObject({ quantity: 200, ratePerKm: 7 });
  });
});

describe('travel when the stored row changes under the cell', () => {
  it('km waiting for a rate stay in the box when another stored figure arrives, and go when a rate is entered over it', async () => {
    let n = 0;
    const input = await open([], () => ok(inputsBody(run, units([n++ === 0 ? row(300, 6) : row(1000, 7)]))));
    enter(input, '1000');
    // Another cell's save brings the row another session stored.
    enter(await cell('Thandi Nkosi', 'Travel km'), '10');
    enter(screen.getByLabelText('Rate a km, Travel km, Thandi Nkosi') as HTMLInputElement, '6');
    await waitFor(() => expect(shownRate()).toMatch(/^6(\.00)?$/));
    expect(input.value).toBe('1000');
    pressApprove();
    expect(await screen.findByText(/is not saved/)).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    enter(rateInput(), '7');
    fireEvent.click(screen.getByRole('button', { name: /^Save my figure, Travel km, Riaan Smit/ }));
    await waitFor(() => expect(puts()).toHaveLength(2));
    expect(sent(1)).toMatchObject({ quantity: 1000, ratePerKm: 7, expectedQuantity: 300, expectedRatePerKm: 6 });
  });

  it('a new rate is sent with the km the box now shows', async () => {
    // The answer to the first save brings a travel figure another session stored in the meantime.
    let n = 0;
    const input = await open([row(100, 6)], () => ok(inputsBody(run, units([n++ === 0 ? row(100, 7) : row(300, 7)]))));
    enter(rateInput(), '7');
    await waitFor(() => expect(puts()).toHaveLength(1));
    await settle();
    enter(rateInput(), '8');
    await waitFor(() => expect(puts()).toHaveLength(2));
    await waitFor(() => expect(input.value).toBe('300'));
    enter(rateInput(), '9');
    await waitFor(() => expect(puts()).toHaveLength(3));
    expect(sent(2)).toMatchObject({ quantity: 300, ratePerKm: 9 });
  });

  it('a saved rate follows the rate stored later, so new km do not put the old one back', async () => {
    let n = 0;
    const input = await open([row(100, 6)], () => ok(inputsBody(run, units([n++ === 0 ? row(100, 7) : row(100, 8)]))));
    enter(rateInput(), '7');
    await waitFor(() => expect(puts()).toHaveLength(1));
    await settle();
    // Another cell's save brings the rate another session stored.
    enter(await cell('Thandi Nkosi', 'Travel km'), '10');
    enter(screen.getByLabelText('Rate a km, Travel km, Thandi Nkosi') as HTMLInputElement, '6');
    await waitFor(() => expect(rateInput().value).toBe('8.00'));
    enter(input, '150');
    await waitFor(() => expect(puts()).toHaveLength(3));
    expect(sent(2)).toMatchObject({ quantity: 150, ratePerKm: 8 });
  });

  it('quick edits: the next save carries the last km typed, not the first answer', async () => {
    const answers: Array<() => void> = [];
    const stores = [row(200, 6), row(300, 6), row(200, 6), row(200, 7)];
    const input = await open([row(100, 6)], () => {
      const n = answers.length;
      return new Promise<Response>((resolve) => { answers.push(() => resolve(ok(inputsBody(run, units([stores[n]!]))))); });
    });
    enter(input, '200');
    enter(input, '300');
    enter(input, '200');
    await waitFor(() => expect(answers).toHaveLength(1));
    answers[0]!();
    await waitFor(() => expect(answers).toHaveLength(2));
    answers[1]!();
    await waitFor(() => expect(answers).toHaveLength(3));
    enter(rateInput(), '7');
    answers[2]!();
    await waitFor(() => expect(answers).toHaveLength(4));
    expect(sent(3)).toMatchObject({ quantity: 200, ratePerKm: 7 });
  });
});

const other = async (rate = '6') => {
  enter(await cell('Thandi Nkosi', 'Travel km'), '10');
  enter(screen.getByLabelText('Rate a km, Travel km, Thandi Nkosi') as HTMLInputElement, rate);
};
const savedOn = () => within(rowOf('Riaan Smit')).findByText(/^Saved/);
const shownRate = () => rateInput().value.replace(',', '.');

describe('travel: the rate stays when the km are emptied or set to 0', () => {
  it.each([
    ['emptied', '', [], null],
    ['set to 0', '0', [row(0, 6)], 0],
  ])('km %s, then a new figure, is sent at the same rate', async (_how, text, after, expected) => {
    const answers = [units(after), units([row(200, 6)])];
    const input = await open([row(100, 6)], () => ok(inputsBody(run, answers.shift()!)));
    enter(input, text);
    await savedOn();
    expect(shownRate()).toMatch(/^6(\.00)?$/);
    enter(input, '200');
    await waitFor(() => expect(puts()).toHaveLength(2));
    expect(sent(1)).toMatchObject({ quantity: 200, ratePerKm: 6, expectedQuantity: expected, expectedRatePerKm: null });
  });

  it('a rate a colleague stored replaces the one the box kept', async () => {
    const answers = [units([]), units([row(150, 7)]), units([row(200, 7)])];
    const input = await open([row(100, 6)], () => ok(inputsBody(run, answers.shift()!)));
    enter(input, '');
    await savedOn();
    await other();
    await waitFor(() => expect(input.value).toBe('150'));
    expect(shownRate()).toMatch(/^7(\.00)?$/);
    enter(input, '200');
    await waitFor(() => expect(puts()).toHaveLength(3));
    expect(sent(2)).toMatchObject({ quantity: 200, ratePerKm: 7, expectedQuantity: 150, expectedRatePerKm: 7 });
  });
});

describe('travel km with no rate a km', () => {
  const MESSAGE = /not saved: enter the rate a km/i;
  const held = async () => {
    pressApprove();
    expect(await screen.findByText(/has km and no rate a km/)).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  };

  it.each([
    ['typed on a new row', [], (input: HTMLInputElement) => enter(input, '200'), 1],
    ['whose rate is emptied', [row(100, 6)], () => enter(rateInput(), ''), 0],
  ])('km %s say so on the row, show no Saved and hold approval until the rate is there', async (_how, rows, act, saves) => {
    const input = await open(rows, () => ok(inputsBody(run, units([row(200, 6)]))));
    act(input);
    expect(await within(rowOf('Riaan Smit')).findByText(MESSAGE)).toBeTruthy();
    expect(within(rowOf('Riaan Smit')).queryByText(/^Saved/)).toBeNull();
    expect(rateInput().getAttribute('aria-invalid')).toBe('true');
    expect(puts()).toHaveLength(0);
    await held();
    await held();
    enter(rateInput(), '6');
    // The stored rate put back is no change: only a new figure is sent.
    if (saves) await savedOn();
    await settle();
    expect(puts()).toHaveLength(saves);
    expect(within(rowOf('Riaan Smit')).queryByText(MESSAGE)).toBeNull();
    expect(rateInput().getAttribute('aria-invalid')).toBe('false');
    pressApprove();
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('an earlier save of the row does not show as Saved while km wait for a rate', async () => {
    const answers = [units([]), units([row(200, 6)])];
    const input = await open([row(100, 6)], () => ok(inputsBody(run, answers.shift()!)));
    enter(input, '');
    await savedOn();
    enter(rateInput(), '');
    enter(input, '200');
    expect(await within(rowOf('Riaan Smit')).findByText(MESSAGE)).toBeTruthy();
    expect(within(rowOf('Riaan Smit')).queryByText(/^Saved/)).toBeNull();
  });
});

describe('travel: refused text and a stored figure that arrives', () => {
  it('stays in the box and holds approval until it is put right', async () => {
    const input = await open([row(100, 6)], () => ok(inputsBody(run, units([row(150, 6), { ...row(10, 6), employeeId: 'e-2' }]))));
    enter(input, 'abc');
    await waitFor(() => expect(input.getAttribute('aria-invalid')).toBe('true'));
    await other();
    await waitFor(() => expect(puts()).toHaveLength(1));
    await settle();
    expect(input.value).toBe('abc');
    pressApprove();
    expect(await screen.findByText(/could not be read/)).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    enter(input, '150');
    await settle();
    expect(puts()).toHaveLength(1);
    pressApprove();
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });
});

describe('travel km queued behind another cell', () => {
  const server = async (colleague: ReturnType<typeof row>) => {
    const answers: Array<() => void> = [];
    const stored = () => units([colleague, { ...row(10, 6), employeeId: 'e-2' }]);
    const input = await open([row(100, 6)], () => new Promise<Response>((resolve) => { answers.push(() => resolve(ok(inputsBody(run, stored())))); }));
    await other();
    await waitFor(() => expect(answers).toHaveLength(1));
    enter(input, '200');
    answers[0]!();
    await waitFor(() => expect(answers).toHaveLength(2));
  };

  it.each([['km', row(150, 6)], ['rate', row(100, 7)]])('expects what the row showed when typed, not a colleague\'s new %s', async (_what, colleague) => {
    await server(colleague);
    expect(sent(1)).toMatchObject({ quantity: 200, ratePerKm: 6, expectedQuantity: 100, expectedRatePerKm: 6 });
  });
});
