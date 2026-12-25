/**
 * The one rule of the overtime and travel cell: approval opens only when what is on screen is what is stored; anything else
 * holds it with a reason on the row, and the row says "Saved" only when nothing on screen is unsent.
 * `fetch` is stubbed with a server that keeps rows and refuses a save that expected something else.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, cleanup, within, act } from '@testing-library/react';
import { inputsBody, ok, line, runBody, RUN_ID } from './payroll/payrollRunFixtures';
import { fetchMock, puts, rowOf, serve, type } from './payroll/payRunGridHarness';
import { PayRunReviewGrid } from '@/components/payroll/PayRunReviewGrid';
import { useRunInputs } from '@/components/payroll/useRunInputs';

const run = runBody({ lines: [line('1', 'Riaan Smit'), line('2', 'Thandi Nkosi')] });
interface Row { km: number; rate: number }
let stored: Record<string, Row | null>;
/** What the page last received for Riaan: the figures it can call stored. */
let delivered: Row | null;
let waiting: Array<{ answer: (works: boolean) => void }>;
let api: ReturnType<typeof useRunInputs>;

const state = () => {
  delivered = stored['e-1'] ?? null;
  const rows = Object.entries(stored).flatMap(([employeeId, r]) => (r
    ? [{ employeeId, kind: 'travel', multiplier: null, quantity: r.km, amount: Math.round(r.km * r.rate * 100) / 100 }] : []));
  return inputsBody(run, { units: { overtimeComponentId: null, travelComponentId: 'c-travel', rows, conflicts: [], kmToDate: [], rates: [] } });
};
const refusal = (status: number, message: string) => new Response(JSON.stringify({ success: false, error: { message } }), { status });

function save(init: RequestInit): Response {
  const { employeeId, units } = JSON.parse(String(init.body)) as { employeeId: string; units: Record<string, number | null> };
  const row = stored[employeeId] ?? null;
  const rate = row && row.km > 0 ? row.rate : null;
  if ((row?.km ?? null) !== units.expectedQuantity || (units.expectedRatePerKm !== undefined && units.expectedRatePerKm !== rate)) {
    return refusal(409, 'Someone else changed this row');
  }
  stored[employeeId] = units.quantity == null ? null : { km: units.quantity, rate: units.ratePerKm ?? 0 };
  return ok(state());
}

const ignore = () => undefined;

function Page() {
  const grid = useRunInputs(RUN_ID, true, ignore);
  api = grid;
  if (!grid.inputs) return null;
  return <PayRunReviewGrid {...grid} inputs={grid.inputs} runId={RUN_ID} lines={run.lines as never} onPayslip={() => undefined} onExplain={() => undefined} />;
}

async function open(rows: Record<string, Row | null>) {
  stored = { ...rows };
  waiting = [];
  serve((init) => new Promise<Response>((resolve) => {
    waiting.push({ answer: (works) => resolve(works ? save(init) : refusal(500, 'The server is down')) });
  }), { run, read: () => ok(state()) });
  render(<Page />);
  await screen.findByLabelText('Travel km, Riaan Smit');
}

const flush = () => act(async () => { for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0)); });
const km = (name = 'Riaan Smit') => screen.getByLabelText(`Travel km, ${name}`) as HTMLInputElement;
const rate = () => screen.getByLabelText('Rate a km, Travel km, Riaan Smit') as HTMLInputElement;
const enter = async (input: HTMLInputElement, text: string) => { type(input, text); fireEvent.blur(input); await flush(); };
const answer = async (works = true) => { waiting.shift()!.answer(works); await flush(); };
const answerAll = async () => { while (waiting.length > 0) await answer(); };
/** Another session changes Riaan's row; the page learns it from the answer to a save of another row. */
const colleague = async (row: Row | null) => {
  stored['e-1'] = row;
  const held = stored['e-2']?.km ?? 0;
  act(() => api.commitUnits('e-2', 'travel', null, held === 10 ? 1100 : 1000, 600));
  await flush();
};
const row = () => within(rowOf('Riaan Smit'));
const sent = (n: number) => (JSON.parse(String(puts()[n]![1].body)) as { units: Record<string, unknown> }).units;
const reason = () => row().queryByText(/not saved/i);
const saved = () => row().queryByText(/^Saved/);
/** Whether approval is held, a failure reported once already set aside. */
const held = async () => { let why: string | null = null; await act(async () => { await api.settled(); why = await api.settled(); }); return why as string | null; };

beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('km typed with no rate, then a stored rate arrives', () => {
  it('stays on screen, unsent and said, and holds approval until it is sent', async () => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    await enter(rate(), '');
    await enter(km(), '300');
    await colleague({ km: 100, rate: 8 });
    await answerAll();
    expect(km().value).toBe('300');
    expect(await held()).not.toBeNull();
    expect(reason()).toBeTruthy();
    expect(saved()).toBeNull();
    await enter(rate(), '8');
    await answerAll();
    expect(stored['e-1']).toEqual({ km: 300, rate: 8 });
    expect(await held()).toBeNull();
  });

  it('the same when the arriving rate is the cell\'s own earlier save', async () => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    await enter(rate(), '7');
    await enter(rate(), '');
    await enter(km(), '300');
    await answerAll();
    expect(km().value).toBe('300');
    expect(await held()).not.toBeNull();
    expect(reason()).toBeTruthy();
    expect(saved()).toBeNull();
  });
});

describe('refused km text while two saves wait', () => {
  it('stays in the box with its reason, and a readable figure then goes with the later rate', async () => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    await enter(km(), '200');
    await enter(rate(), '7');
    await enter(km(), 'abc');
    await answerAll();
    expect(km().value).toBe('abc');
    expect(await held()).toMatch(/could not be read/);
    expect(reason()).toBeTruthy();
    expect(saved()).toBeNull();
    await enter(rate(), '9');
    expect(waiting).toHaveLength(0);
    expect(saved()).toBeNull();
    await enter(km(), '200');
    await answerAll();
    expect(stored['e-1']).toEqual({ km: 200, rate: 9 });
    expect(await held()).toBeNull();
    expect(saved()).toBeTruthy();
  });
});

describe('a colleague clears the row under refused text', () => {
  it('keeps the text, its reason and the hold', async () => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    await enter(km(), 'abc');
    await colleague(null);
    await answerAll();
    expect(km().value).toBe('abc');
    expect(await held()).toMatch(/could not be read/);
    expect(reason()).toBeTruthy();
    expect(saved()).toBeNull();
  });
});

describe('the rest of the rule', () => {
  it('typed and not yet entered holds approval and takes Saved off the row', async () => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    await enter(km(), '200');
    await answerAll();
    expect(saved()).toBeTruthy();
    type(km(), '250');
    await flush();
    expect(saved()).toBeNull();
    // Not told off while someone is typing.
    expect(reason()).toBeNull();
    expect(await held()).not.toBeNull();
  });

  it('a rate typed on a row with no km is not saved, and says so', async () => {
    await open({ 'e-1': null });
    await enter(rate(), '7');
    expect(waiting).toHaveLength(0);
    expect(reason()).toBeTruthy();
    expect(await held()).not.toBeNull();
    await enter(rate(), '');
    expect(await held()).toBeNull();
  });

  it('a figure on its way is not called unsent; one typed over it that cannot go is, while the save still waits', async () => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    await enter(km(), '200');
    expect(reason()).toBeNull();
    await enter(km(), 'abc');
    expect(waiting).toHaveLength(1);
    expect(reason()).toBeTruthy();
  });

  it('a rate emptied on a row whose km were cleared holds nothing', async () => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    await enter(km(), '');
    await answerAll();
    await enter(rate(), '');
    expect(reason()).toBeNull();
    expect(await held()).toBeNull();
  });

  it('a row loaded with 0 km holds nothing', async () => {
    await open({ 'e-1': { km: 0, rate: 6 } });
    expect(reason()).toBeNull();
    expect(await held()).toBeNull();
  });

  it('emptying the km is sent though the rate box holds refused text, which still holds approval', async () => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    await enter(rate(), 'x');
    await enter(km(), '');
    await answerAll();
    expect(sent(0)).toMatchObject({ quantity: null, ratePerKm: null });
    expect(stored['e-1']).toBeNull();
    expect(await held()).toMatch(/could not be read/);
  });

  it('a row is Saved when its own save is answered, though another row still waits', async () => {
    await open({ 'e-1': { km: 100, rate: 6 }, 'e-2': { km: 50, rate: 6 } });
    await enter(km(), '200');
    await enter(km('Thandi Nkosi'), '60');
    await answer();
    expect(waiting).toHaveLength(1);
    expect(saved()).toBeTruthy();
  });

  it('a failed save keeps its error on the row, not the reason of another box that waits', async () => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    await enter(km(), '200');
    await answer(false);
    await enter(rate(), '');
    expect(row().getByText('The server is down')).toBeTruthy();
    expect(rate().getAttribute('aria-invalid')).toBe('true');
  });
});

const KM = ['', '0', '100', '200', '300', 'abc'];
const RATE = ['', '6', '7', '8', 'x'];
const OTHERS: Array<Row | null> = [null, { km: 100, rate: 6 }, { km: 100, rate: 8 }, { km: 200, rate: 7 }, { km: 0, rate: 7 }];
const figure = (text: string): number | null => (text.trim() === '' ? null : /^\d+([.,]\d{1,2})?$/.test(text.trim()) ? Number(text.trim().replace(',', '.')) : NaN);

function randomly(seed: number) {
  let a = seed;
  return (n: number) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296 * n) | 0;
  };
}

async function check(log: string, typing: boolean) {
  if (waiting.length > 0) return;
  const shown = { km: figure(km().value), rate: figure(rate().value) };
  const keptKm = delivered?.km ?? null;
  const keptRate = delivered && delivered.km > 0 ? delivered.rate : null;
  const differs = shown.km !== keptKm || Number.isNaN(shown.rate) || (shown.km! > 0 && shown.rate !== keptRate);
  const why = await held();
  const seen = `${log}\nscreen km "${km().value}" rate "${rate().value}"; stored ${JSON.stringify(delivered)}; held: ${why}`;
  if (differs) {
    expect(why, seen).not.toBeNull();
    expect(saved(), seen).toBeNull();
  }
  const marked = [km(), rate()].some((i) => i.getAttribute('aria-invalid') === 'true');
  if (why && !typing) expect(Boolean(reason()) || marked || Boolean(row().queryByText(/server is down|changed this row/)), seen).toBe(true);
}

async function sequence(seed: number, steps: number) {
  const pick = randomly(seed);
  cleanup();
  fetchMock.mockReset();
  await open({ 'e-1': OTHERS[pick(OTHERS.length)]!, 'e-2': null });
  let log = `seed ${seed}; start ${JSON.stringify(stored['e-1'])}`;
  // Text typed and not entered: the row says nothing about it until a box is entered.
  let typing = false;
  for (let i = 0; i < steps; i += 1) {
    const what = pick(10);
    if (what <= 1) { const v = KM[pick(KM.length)]!; log += `\n  km "${v}" entered`; await enter(km(), v); typing = false; }
    else if (what <= 3) { const v = RATE[pick(RATE.length)]!; log += `\n  rate "${v}" entered`; await enter(rate(), v); typing = false; }
    else if (what === 4) {
      const box = pick(2) ? km() : rate();
      const v = box === km() ? KM[pick(KM.length)]! : RATE[pick(RATE.length)]!;
      log += `\n  "${v}" typed, not entered`;
      type(box, v);
      await flush();
      typing = true;
    } else if (what <= 7) {
      if (waiting.length === 0) continue;
      const works = what !== 7;
      log += `\n  answer ${works ? 'ok' : 'fails'}`;
      await answer(works);
    } else if (what === 8) { const other = OTHERS[pick(OTHERS.length)]!; log += `\n  colleague: ${JSON.stringify(other)}`; await colleague(other); }
    else { log += '\n  all answered'; await answerAll(); }
    await check(log, typing);
  }
  await answerAll();
  await check(`${log}\n  end`, typing);
}

describe('the rule after any sequence of typing, saving, failing and a colleague\'s changes', () => {
  it.each([0, 1, 2, 3, 4, 5, 6, 7])('holds in batch %i', async (batch) => {
    for (let n = 0; n < 15; n += 1) await sequence(7000 + batch * 15 + n, 14);
  }, 60_000);
});
