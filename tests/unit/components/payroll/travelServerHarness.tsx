/**
 * A travel server for the cell's rule, stubbed at `fetch`: it keeps rows, refuses a save that expected something else, and
 * answers only when the test says so. With the reads and keystrokes its suites share.
 */
import React from 'react';
import { render, screen, fireEvent, within, act } from '@testing-library/react';
import { inputsBody, ok, line, runBody, RUN_ID } from './payrollRunFixtures';
import { puts, rowOf, serve, type } from './payRunGridHarness';
import { PayRunReviewGrid } from '@/components/payroll/PayRunReviewGrid';
import { useRunInputs } from '@/components/payroll/useRunInputs';

const run = runBody({ lines: [line('1', 'Riaan Smit'), line('2', 'Thandi Nkosi')] });
/** `amount`: set as the employee page can set it, apart from the km and rate. */
export interface Row { km: number; rate: number; amount?: number }
const cents = (r: Row) => Math.round(r.amount != null ? r.amount * 100 : (Math.round(r.km * 100) * Math.round(r.rate * 100)) / 100);
const derived = (r: Row) => (r.km > 0 ? Math.round(cents(r) / r.km) / 100 : null);
export let stored: Record<string, Row | null>;
/** What the page last received for Riaan: the figures it can call stored. */
export let delivered: Row | null;
export let waiting: Array<{ answer: (works: boolean) => void }>;
export let api: ReturnType<typeof useRunInputs>;

const state = () => {
  delivered = stored['e-1'] ?? null;
  const rows = Object.entries(stored).flatMap(([employeeId, r]) => (r
    ? [{ employeeId, kind: 'travel', multiplier: null, quantity: r.km, amount: cents(r) / 100 }] : []));
  return inputsBody(run, { units: { overtimeComponentId: null, travelComponentId: 'c-travel', rows, conflicts: [], kmToDate: [], rates: [] } });
};
const refusal = (status: number, message: string) => new Response(JSON.stringify({ success: false, error: { message } }), { status });

function save(init: RequestInit): Response {
  const { employeeId, units } = JSON.parse(String(init.body)) as { employeeId: string; units: Record<string, number | null> };
  const row = stored[employeeId] ?? null;
  const rate = row ? derived(row) : null;
  if ((row?.km ?? null) !== units.expectedQuantity || (units.expectedRatePerKm !== undefined && units.expectedRatePerKm !== rate)) {
    return refusal(409, 'Someone else changed this row');
  }
  stored[employeeId] = units.quantity == null ? null : { km: units.quantity, rate: units.ratePerKm ?? 0 };
  return ok(state());
}

const ignore = () => undefined;

let gate: Promise<void> | null = null;
/** The page's next re-reads of the rows wait until the returned function is called. */
export function holdReads(): () => Promise<void> {
  let release!: () => void;
  gate = new Promise<void>((resolve) => { release = resolve; });
  return async () => { gate = null; release(); await flush(); };
}

function Page() {
  const grid = useRunInputs(RUN_ID, true, ignore);
  api = grid;
  if (!grid.inputs) return null;
  return <PayRunReviewGrid {...grid} inputs={grid.inputs} runId={RUN_ID} lines={run.lines as never} onPayslip={() => undefined} onExplain={() => undefined} />;
}

export async function open(rows: Record<string, Row | null>) {
  stored = { ...rows };
  waiting = [];
  gate = null;
  serve((init) => new Promise<Response>((resolve) => {
    waiting.push({ answer: (works) => resolve(works ? save(init) : refusal(500, 'The server is down')) });
  }), { run, read: () => (gate ? gate.then(() => ok(state())) : ok(state())) as Response });
  render(<Page />);
  await screen.findByLabelText('Travel km, Riaan Smit');
}

export const flush = () => act(async () => { for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0)); });
export const km = (name = 'Riaan Smit') => screen.getByLabelText(`Travel km, ${name}`) as HTMLInputElement;
export const rate = () => screen.getByLabelText('Rate a km, Travel km, Riaan Smit') as HTMLInputElement;
export const enter = async (input: HTMLInputElement, text: string) => { type(input, text); fireEvent.blur(input); await flush(); };
export const answer = async (works = true) => { waiting.shift()!.answer(works); await flush(); };
export const answerAll = async () => { while (waiting.length > 0) await answer(); };
/** Another session changes Riaan's row; the page learns it from the answer to a save of another row. */
export const colleague = async (row: Row | null) => {
  stored['e-1'] = row;
  const held = stored['e-2']?.km ?? 0;
  act(() => api.commitUnits('e-2', 'travel', null, held === 10 ? 1100 : 1000, 600));
  await flush();
};
export const row = () => within(rowOf('Riaan Smit'));
export const sent = (n: number) => (JSON.parse(String(puts()[n]![1].body)) as { units: Record<string, unknown> }).units;
export const reason = () => row().queryByText(/not saved/i);
export const saved = () => row().queryByText(/^Saved/);
/** Whether approval is held, a failure reported once already set aside. */
export const held = async () => { let why: string | null = null; await act(async () => { await api.settled(); why = await api.settled(); }); return why as string | null; };
/** What the row says of a stored figure that arrived under typed text, and its two ways out. */
export const note = () => row().queryByText(/Stored now:/);
export const button = (name: 'Save' | 'Discard') => row().queryByRole('button', { name: new RegExp(`^${name} `) }) as HTMLButtonElement | null;
export const press = async (name: 'Save' | 'Discard') => { fireEvent.click(button(name)!); await flush(); };
