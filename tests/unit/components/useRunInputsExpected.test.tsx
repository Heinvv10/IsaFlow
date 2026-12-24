/**
 * What a queued save says the grid last showed is fixed when the user acts, not when the queue gets to it: an answer to
 * another cell's save can bring a colleague's change in between, and sending that as "expected" would overwrite or
 * remove it unseen. A second edit of the same cell still expects what the first one wrote.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { useRunInputs } from '@/components/payroll/useRunInputs';
import { inputsBody, ok, runBody, RUN_ID } from './payroll/payrollRunFixtures';
import { body, fetchMock, puts, serve } from './payroll/payRunGridHarness';

const DATE = '2026-12-25';
const held = (hoursWorked: number) => ({ employeeId: 'e-1', date: DATE, hoursWorked, ordinaryDay: true });
const inputs = (hours: number, amount: number) => ({
  holiday: { componentId: 'c-ot', dates: [DATE], employees: [], rows: [held(hours)] },
  amounts: [{ employeeId: 'e-1', componentId: 'c-ot', amount, conflict: false, quantity: null }],
});

async function mounted(put: () => Promise<Response>) {
  serve(put, { inputs: inputs(4, 100) });
  const onRun = vi.fn();
  const hook = renderHook(() => useRunInputs(RUN_ID, true, onRun));
  await waitFor(() => expect(hook.result.current.inputs).not.toBeNull());
  return hook;
}
/** The server's answer to a save, with the holiday row and the amount cell as they are stored by then. */
const answer = (hours: number, amount: number) => ok(inputsBody(runBody(), inputs(hours, amount)));

beforeEach(() => vi.stubGlobal('fetch', fetchMock));
afterEach(() => { cleanup(); fetchMock.mockReset(); vi.unstubAllGlobals(); });

/** A server holding one employee's Basic cell, refusing as the real one does when the expected value is not the stored one. */
function basicCellServer() {
  const cell = { amount: 100 as number, quantity: null as number | null };
  const inputsNow = () => ({
    amounts: [{ employeeId: 'e-1', componentId: 'c-basic', conflict: false, ...cell }],
    hours: { componentId: 'c-basic', problem: null, duplicates: [], employees: [{ employeeId: 'e-1', unit: 'hour', rate: 50, componentId: 'c-basic' }] },
  });
  const refused = () => new Response(JSON.stringify({ success: false, error: { code: 'CONFLICT', message: 'changed' } }), { status: 409 });
  const put = async (init: RequestInit) => {
    const b = JSON.parse(String(init.body)) as { quantity?: number; amount?: number; expectedQuantity?: number | null; expectedAmount?: number };
    if (b.quantity === undefined) {
      if (b.expectedAmount !== cell.amount) return refused();
      Object.assign(cell, { amount: b.amount, quantity: null });
    } else {
      if (b.expectedQuantity !== cell.quantity || (cell.quantity === null && b.expectedAmount !== cell.amount)) return refused();
      Object.assign(cell, { amount: b.quantity * 50, quantity: b.quantity });
    }
    return ok(inputsBody(runBody(), inputsNow()));
  };
  return { cell, put, inputsNow };
}

describe('useRunInputs: the expected value', () => {
  async function basicCell(put?: (server: ReturnType<typeof basicCellServer>, init: RequestInit) => Promise<Response>) {
    const server = basicCellServer();
    serve((init) => (put ? put(server, init) : server.put(init)), { inputs: server.inputsNow() });
    const onRun = vi.fn();
    const hook = renderHook(() => useRunInputs(RUN_ID, true, onRun));
    await waitFor(() => expect(hook.result.current.inputs).not.toBeNull());
    return { ...hook, server };
  }

  it('includes the user\'s own save still in the queue: an amount then hours for one person are both saved', async () => {
    const { result, server } = await basicCell();
    await act(async () => {
      result.current.commit('e-1', 'c-basic', 50000);
      result.current.commitHours('e-1', 800);
      await result.current.drained();
    });
    expect(server.cell).toEqual({ amount: 400, quantity: 8 });
    expect(Object.values(result.current.saves).map((s) => s.state)).toEqual(['saved', 'saved']);
  });

  it('a colleague\'s change between those two is still refused', async () => {
    const { result, server } = await basicCell(async (s, init) => {
      const answer = await s.put(init);
      if (puts().length === 1) s.cell.amount = 999; // the colleague, after the first save was answered
      return answer;
    });
    await act(async () => {
      result.current.commit('e-1', 'c-basic', 50000);
      result.current.commitHours('e-1', 800);
      await result.current.drained();
    });
    expect(server.cell).toEqual({ amount: 999, quantity: null });
    expect(result.current.saves['e-1:hours']!.state).toBe('error');
  });

  it('is the one on screen at the click, though an earlier save answers with a colleague\'s change first', async () => {
    let release!: (r: Response) => void;
    let n = 0;
    const { result } = await mounted(() => (n++ === 0 ? new Promise((r) => { release = r; }) : Promise.resolve(answer(10, 200))));
    act(() => { result.current.commit('e-2', 'c-ot', 5000); });
    act(() => { result.current.commitHoliday('e-1', DATE, null, true); });
    await waitFor(() => expect(puts()).toHaveLength(1));
    await act(async () => { release(answer(10, 200)); await result.current.drained(); });
    expect(body(1)).toMatchObject({ holiday: { hoursWorked: null, expected: { hoursWorked: 4, ordinaryDay: true } } });
  });

  it('of a second edit of the same cell is what the first one wrote', async () => {
    const answers = [answer(6, 100), answer(7, 100)];
    const { result } = await mounted(() => Promise.resolve(answers.shift()!));
    await act(async () => {
      result.current.commitHoliday('e-1', DATE, 6, true);
      result.current.commitHoliday('e-1', DATE, 7, true);
      await result.current.drained();
    });
    expect([body(0), body(1)]).toMatchObject([{ holiday: { expected: { hoursWorked: 4 } } }, { holiday: { expected: { hoursWorked: 6 } } }]);
  });

  it('of an edit made after the first answered is what the grid then showed', async () => {
    const answers = [answer(6, 100), answer(6, 300), answer(8, 300)];
    const { result } = await mounted(() => Promise.resolve(answers.shift()!));
    await act(async () => { result.current.commitHoliday('e-1', DATE, 6, true); await result.current.drained(); });
    await act(async () => { result.current.commit('e-1', 'c-ot', 30000); await result.current.drained(); });
    await act(async () => { result.current.commit('e-1', 'c-ot', 40000); await result.current.drained(); });
    expect([body(1), body(2)]).toMatchObject([{ expectedAmount: 100 }, { expectedAmount: 300 }]);
  });
});
