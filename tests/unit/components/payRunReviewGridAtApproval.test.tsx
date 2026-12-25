/**
 * Approval is decided at the moment of pressing, from what the boxes hold and what was last stored; a rate with no km says
 * what to do; and a save of the cell's own is known by the amount the server stored, not by a rate worked back from it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent } from '@testing-library/react';
import { cell, fetchMock, type } from './payroll/payRunGridHarness';
import {
  answer, answerAll, api, colleague, enter, flush, held, km, note, open, rate, reason, row, sent, stored, waiting,
} from './payroll/travelServerHarness';

beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

/** Review & approve pressed: what it will answer. */
const press = () => { let why!: Promise<string | null>; act(() => { why = api.settled(); }); return why; };

describe('approve pressed while a save is under way', () => {
  it('does not go through later when something was typed since, the old stored figure included', async () => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    await enter(km(), '200');
    const why = press();
    type(km(), '100');
    await answerAll();
    expect(await why).not.toBeNull();
    expect(km().value).toBe('100');
    expect(stored['e-1']).toEqual({ km: 200, rate: 6 });
  });

  it('is refused for text typed before the press that the answer will make unsaved, though the box was never left', async () => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    await enter(km(), '200');
    type(km(), '100');
    await flush();
    const why = press();
    await answerAll();
    expect(await why).not.toBeNull();
  });

  it('is judged from the answer itself, which can be in before the grid has redrawn', async () => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    // The stored figure written another way: nothing differs until another session's change arrives.
    type(km(), '100,00');
    await colleague({ km: 160, rate: 6 });
    const why = press();
    // Outside act, as in a browser: React has not rendered the answer when the waiting approval goes on.
    waiting.shift()!.answer(true);
    expect(await why).not.toBeNull();
    await flush();
  });

  it('says a save failed, not that a box is unsent, when the failure is in before the grid has redrawn', async () => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    await enter(km(), '200');
    const why = press();
    waiting.shift()!.answer(false);
    expect(await why).toMatch(/A save failed/);
    await flush();
  });

  it('goes through when nothing was typed since and the boxes show what the save stored', async () => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    await enter(km(), '200');
    const why = press();
    await answerAll();
    expect(await why).toBeNull();
  });
});

describe('a rate with no km', () => {
  it('says in the cell what to do, on entering it and on Enter', async () => {
    await open({ 'e-1': null });
    type(rate(), '7');
    fireEvent.keyDown(rate(), { key: 'Enter' });
    await flush();
    expect(row().getByText('Enter the km, or clear the rate')).toBeTruthy();
    expect(await held()).toMatch(/Enter the km, or clear the rate/);
  });

  it('keeps its reason on the row beside another cell\'s failed save', async () => {
    await open({ 'e-1': null });
    await enter(await cell('Riaan Smit'), '500');
    await enter(rate(), '7');
    await answer(false);
    expect(row().getByText('The server is down')).toBeTruthy();
    expect(row().getAllByText(/enter the km, or clear the rate/i).length).toBeGreaterThan(1);
  });
});

describe('a rate the stored amount does not give back (0.5 km at 4.55 is stored as 2.28)', () => {
  it('is still the cell\'s own save: the rate stays as typed and nothing is held', async () => {
    await open({ 'e-1': null });
    await enter(km(), '0.5');
    await enter(rate(), '4.55');
    await answerAll();
    expect(stored['e-1']).toEqual({ km: 0.5, rate: 4.55 });
    expect(rate().value).toBe('4.55');
    expect(note()).toBeNull();
    expect(reason()).toBeNull();
    expect(await held()).toBeNull();
  });

  it('km typed while that save was under way are sent on leaving the box, at the rate typed', async () => {
    await open({ 'e-1': null });
    await enter(km(), '0.5');
    await enter(rate(), '4.55');
    type(km(), '100');
    await answerAll();
    expect(note()).toBeNull();
    fireEvent.blur(km());
    await flush();
    await answerAll();
    expect(stored['e-1']).toEqual({ km: 100, rate: 4.55 });
    expect(sent(1)).toMatchObject({ quantity: 100, ratePerKm: 4.55, expectedQuantity: 0.5, expectedRatePerKm: 4.56 });
  });
});

describe('a save of the cell\'s own is told by the km and amount stored, to the cent', () => {
  it('is its own where the amount was rounded up: 0.1 km at 4.55', async () => {
    await open({ 'e-1': null });
    await enter(km(), '0.1');
    await enter(rate(), '4.55');
    await answerAll();
    expect(rate().value).toBe('4.55');
    expect(note()).toBeNull();
    expect(await held()).toBeNull();
  });

  it.each([['rate a km', rate, '4.555'], ['km', km, '0.125']] as const)('has no 3-decimal case: such a %s is refused, not sent, and holds approval', async (_box, input, text) => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    await enter(input(), text);
    expect(waiting).toHaveLength(0);
    expect(input().getAttribute('aria-invalid')).toBe('true');
    expect(await held()).toMatch(/could not be read/);
  });

  /** Another row's save is under way, ours waits behind it, and km are typed on: then its answer brings Riaan's row. */
  const arrives = async (ratePerKm: string, theirs: { km: number; rate: number; amount?: number }) => {
    await open({ 'e-1': { km: 50, rate: 6 }, 'e-2': null });
    act(() => api.commitUnits('e-2', 'travel', null, 1000, 600));
    await flush();
    type(rate(), ratePerKm);
    await enter(km(), '100');
    type(km(), '300');
    stored['e-1'] = theirs;
    await answer();
  };

  it('is somebody else\'s with the same amount and other km', async () => {
    await arrives('7', { km: 140, rate: 5 });
    expect(note()).not.toBeNull();
  });

  it('is somebody else\'s with the same km and another amount, though that amount over the km rounds to the rate sent', async () => {
    await arrives('6', { km: 100, rate: 6, amount: 600.1 });
    expect(note()).not.toBeNull();
  });
});

describe('what the cell keeps', () => {
  it('follows the last stored rate: a row a colleague re-rated and then cleared leaves that rate for the next km', async () => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    await colleague({ km: 100, rate: 8 });
    await answerAll();
    await colleague(null);
    await answerAll();
    expect(rate().value).toMatch(/^8(\.00)?$/);
    await enter(km(), '50');
    await answerAll();
    expect(stored['e-1']).toEqual({ km: 50, rate: 8 });
  });

  it('drops a rate that went with a save, so a later stored rate shows', async () => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    type(rate(), '9');
    await enter(km(), '0');
    await answerAll();
    await colleague({ km: 100, rate: 8 });
    await answerAll();
    expect(rate().value).toMatch(/^8(\.00)?$/);
    expect(note()).toBeNull();
    expect(await held()).toBeNull();
    expect(waiting).toHaveLength(0);
  });
});
