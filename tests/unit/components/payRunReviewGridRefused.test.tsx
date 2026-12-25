/**
 * After a save is refused because someone else changed the row: what is entered while the row is read back is kept, a
 * discarded or already-stored figure leaves nothing to say, and approval is told what the refusal left on screen.
 * `fetch` is stubbed with a server that keeps rows and refuses a save that expected something else.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent } from '@testing-library/react';
import { fetchMock, type } from './payroll/payRunGridHarness';
import {
  answer, answerAll, api, button, enter, flush, holdReads, km, note, open, press, rate, row, stored, waiting,
} from './payroll/travelServerHarness';

beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

/** Review & approve pressed once: what it answers. */
const approve = async () => { let why: string | null = null; await act(async () => { why = await api.settled(); }); return why as string | null; };
/** Review & approve pressed: the answer is read later. */
const pressApprove = () => { let why!: Promise<string | null>; act(() => { why = api.settled(); }); return why; };

/** What the server said when it refused, as the row shows it. */
const refusalSaid = () => row().queryByText(/Someone else changed this row/);
/** Riaan's km typed over a row someone else has changed since, and the save refused. */
const refused = async (theirs: { km: number; rate: number }) => {
  await open({ 'e-1': { km: 100, rate: 6 } });
  stored['e-1'] = theirs;
  await enter(km(), '200');
  await answer();
};

describe('entered again while the row is read back after a refusal', () => {
  it.each([['km', km, '210', { km: 210, rate: 8 }], ['rate a km', rate, '9', { km: 200, rate: 9 }]] as const)(
    'keeps the %s, says both figures and saves it on Save', async (_box, input, text, saved) => {
      await open({ 'e-1': { km: 100, rate: 6 } });
      stored['e-1'] = { km: 160, rate: 8 };
      await enter(km(), '200');
      const release = holdReads();
      await answer();
      await enter(input(), text);
      await release();
      await answerAll();
      expect(input().value).toMatch(new RegExp(`^${text}(\\.00)?$`));
      expect(note()).not.toBeNull();
      expect(refusalSaid()).toBeTruthy();
      await press('Save');
      await answerAll();
      // Km go with the rate the box shows now, and a rate with the km typed.
      expect(stored['e-1']).toEqual(saved);
      expect(await approve()).toBeNull();
    });
});

describe('a refusal with nothing left to save', () => {
  it('is gone from the row after Discard, and approval opens at the first press', async () => {
    await refused({ km: 160, rate: 6 });
    expect(refusalSaid()).toBeTruthy();
    await press('Discard');
    expect(km().value).toBe('160');
    expect(refusalSaid()).toBeNull();
    expect(await approve()).toBeNull();
  });

  it.each([['with the refusal', false], ['after the refusal is on the row', true]])(
    'is gone from the row when the other person stored the same figure, read back %s', async (_when, later) => {
      await open({ 'e-1': { km: 100, rate: 6 } });
      stored['e-1'] = { km: 200, rate: 6 };
      await enter(km(), '200');
      const release = later ? holdReads() : null;
      await answer();
      await release?.();
      await flush();
      expect(km().value).toBe('200');
      expect(note()).toBeNull();
      expect(refusalSaid()).toBeNull();
      expect(await approve()).toBeNull();
    });

  it('is not taken for a save that failed otherwise, even where what that carried is what is stored', async () => {
    await refused({ km: 160, rate: 6 });
    await press('Save');
    stored['e-1'] = { km: 200, rate: 6 };
    await answer(false);
    expect(km().value).toBe('200');
    expect(row().getByText('The server is down')).toBeTruthy();
    expect(await approve()).toMatch(/A save failed/);
  });

  it('stays said while the stored figure is only being typed, and goes when the box is left', async () => {
    await refused({ km: 160, rate: 6 });
    await flush();
    type(km(), '160');
    await flush();
    expect(refusalSaid()).toBeTruthy();
    fireEvent.blur(km());
    await flush();
    expect(refusalSaid()).toBeNull();
  });

  it('goes when the stored figure was typed back while the refused save was still waiting', async () => {
    await open({ 'e-1': { km: 100, rate: 6 }, 'e-2': null });
    // Another row's save is ahead, and its answer brings the other person's change under the km typed here.
    act(() => api.commitUnits('e-2', 'travel', null, 1000, 600));
    await flush();
    await enter(km(), '200');
    stored['e-1'] = { km: 160, rate: 6 };
    await answer();
    await enter(km(), '160');
    await answerAll();
    expect(km().value).toBe('160');
    expect(refusalSaid()).toBeNull();
    expect(await approve()).toBeNull();
  });

  it('stays said while the typed figure differs', async () => {
    await refused({ km: 160, rate: 6 });
    await flush();
    expect(button('Save')).not.toBeNull();
    expect(refusalSaid()).toBeTruthy();
    expect(await approve()).toMatch(/A figure in the grid is not saved/);
    expect(refusalSaid()).toBeTruthy();
  });
});

describe('approve pressed before the grid has redrawn', () => {
  it('says the box is unsent where the save is refused over someone else\'s change', async () => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    stored['e-1'] = { km: 160, rate: 6 };
    await enter(km(), '200');
    const why = pressApprove();
    // Outside act, as in a browser: React has not rendered the refusal when the waiting approval goes on.
    waiting.shift()!.answer(true);
    expect(await why).toMatch(/A figure in the grid is not saved/);
    await flush();
  });

  it('says a save failed where a later save of a once refused cell fails for another reason', async () => {
    await refused({ km: 160, rate: 6 });
    await press('Save');
    const why = pressApprove();
    waiting.shift()!.answer(false);
    expect(await why).toMatch(/A save failed/);
    await flush();
    // That failure is its own: boxes back on the stored figure do not take its reason off the row.
    expect(row().getByText('The server is down')).toBeTruthy();
    type(km(), '160');
    fireEvent.blur(km());
    await flush();
    expect(row().getByText('The server is down')).toBeTruthy();
  });
});
