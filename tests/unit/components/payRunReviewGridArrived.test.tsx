/**
 * A stored figure arrives under text the cell has not sent: the row shows both, sends nothing by itself, and offers Save or
 * Discard. The user's own save landing is not such an arrival.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, cleanup, act } from '@testing-library/react';
import { fetchMock, puts, type } from './payroll/payRunGridHarness';
import {
  answer, answerAll, api, button, colleague, enter, flush, held, holdReads, km, note, open, press, rate, reason, row, sent, stored, waiting,
} from './payroll/travelServerHarness';

beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

/** The saves of Riaan's row; the colleague's change reaches the page through a save of another row. */
const mine = () => puts().map((_, n) => sent(n)).filter((u) => u.expectedQuantity !== null && u.quantity !== 1000 && u.quantity !== 1100);
const arrives = async (row: { km: number; rate: number } | null) => { await colleague(row); await answerAll(); };

describe('typed text, then a stored figure arrives under it', () => {
  it('shows what was typed and what is stored, holds approval, and sends nothing when the box is left', async () => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    type(km(), '300');
    await arrives({ km: 150, rate: 8 });
    // The rate box was never typed in, so it shows the stored rate of the moment and that is what goes with the typed km.
    expect(note()!.textContent).toMatch(/300 km at 8\.00 a km/);
    expect(note()!.textContent).toMatch(/Stored now: 150 km at 8\.00 a km/);
    fireEvent.blur(km());
    await flush();
    expect(mine()).toEqual([]);
    expect(km().value).toBe('300');
    expect(await held()).not.toBeNull();
    expect(reason()).toBeTruthy();
  });

  it('Save sends the typed figure over the stored one, naming the stored one as expected', async () => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    type(km(), '300');
    await arrives({ km: 150, rate: 8 });
    await press('Save');
    await answerAll();
    expect(mine()).toEqual([expect.objectContaining({ quantity: 300, ratePerKm: 8, expectedQuantity: 150, expectedRatePerKm: 8 })]);
    expect(stored['e-1']).toEqual({ km: 300, rate: 8 });
    expect(note()).toBeNull();
    expect(await held()).toBeNull();
  });

  it('Enter in the box sends it too', async () => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    type(km(), '300');
    await arrives({ km: 150, rate: 6 });
    fireEvent.keyDown(km(), { key: 'Enter' });
    await flush();
    await answerAll();
    expect(stored['e-1']).toEqual({ km: 300, rate: 6 });
  });

  it('Discard puts the stored figure back, sends nothing and releases approval', async () => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    type(km(), '300');
    await arrives({ km: 150, rate: 8 });
    await press('Discard');
    expect(mine()).toEqual([]);
    expect(km().value).toBe('150');
    expect(rate().value).toMatch(/^8(\.00)?$/);
    expect(note()).toBeNull();
    expect(reason()).toBeNull();
    expect(await held()).toBeNull();
  });

  it('with no rate there is nothing to save: only Discard, and the typed km are still named', async () => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    await enter(rate(), '');
    await enter(km(), '300');
    await arrives({ km: 150, rate: 8 });
    expect(note()!.textContent).toMatch(/300 km and no rate/);
    expect(button('Save')).toBeNull();
    expect(button('Discard')).toBeTruthy();
    await enter(rate(), '9');
    expect(mine()).toEqual([]);
    expect(button('Save')).toBeTruthy();
  });

  it('refused text stays named beside a row that was cleared', async () => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    await enter(km(), 'abc');
    await arrives(null);
    expect(note()!.textContent).toMatch(/abc/);
    expect(note()!.textContent).toMatch(/Stored now: nothing/);
    expect(button('Save')).toBeNull();
    await press('Discard');
    expect(km().value).toBe('');
    expect(await held()).toBeNull();
  });

  it('the cell\'s own save landing while the next figure is typed is no such arrival: leaving the box sends it', async () => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    await enter(km(), '200');
    type(rate(), '7');
    await answerAll();
    expect(note()).toBeNull();
    fireEvent.blur(rate());
    await flush();
    await answerAll();
    expect(stored['e-1']).toEqual({ km: 200, rate: 7 });
    expect(row().queryByText(/Stored now:/)).toBeNull();
  });

  it('the same with two of its own saves still on their way', async () => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    await enter(km(), '200');
    await enter(km(), '250');
    type(rate(), '7');
    await answerAll();
    expect(note()).toBeNull();
  });
});

describe('after Save under an arrived figure', () => {
  it('the typed text counts as typed over what is stored now: km typed during that save go on leaving the box', async () => {
    await open({ 'e-1': { km: 100, rate: 6 } });
    type(km(), '300');
    await arrives({ km: 160, rate: 6 });
    expect(note()).not.toBeNull();
    await press('Save');
    type(km(), '350');
    fireEvent.blur(km());
    await flush();
    expect(note()).toBeNull();
    await answerAll();
    expect(stored['e-1']).toEqual({ km: 350, rate: 6 });
  });
});

describe('the server refuses a save because someone else changed the row', () => {
  /** The page shows 150 km at 6; another session has since stored `theirs`, and 175 km are entered here. */
  const conflict = async (theirs: { km: number; rate: number }) => {
    await open({ 'e-1': { km: 150, rate: 6 } });
    stored['e-1'] = theirs;
    await enter(km(), '175');
  };

  it('keeps what was typed beside what is stored now, sends nothing by itself, and Save sends it', async () => {
    await conflict({ km: 150, rate: 8 });
    await answerAll();
    expect(km().value).toBe('175');
    expect(note()!.textContent).toMatch(/Yours: 175 km at 8\.00 a km.*Stored now: 150 km at 8\.00 a km\./);
    expect(row().getByText('Someone else changed this row')).toBeTruthy();
    // The very first press names the unsent figure: the grid does not show what is stored.
    let first: string | null = null;
    await act(async () => { first = await api.settled(); });
    expect(first).toMatch(/A figure in the grid is not saved/);
    fireEvent.blur(km());
    await flush();
    expect(waiting).toHaveLength(0);
    await press('Save');
    await answerAll();
    expect(stored['e-1']).toEqual({ km: 175, rate: 8 });
    expect(note()).toBeNull();
    expect(await held()).toBeNull();
  });

  it('a change of the rate alone shows the new rate and what Save will pay beside the typed km', async () => {
    await conflict({ km: 150, rate: 8 });
    await answerAll();
    expect(rate().value).toBe('8.00');
    expect(note()!.textContent).toMatch(/Yours: 175 km at 8\.00 a km, which pays R\D*1\D?400\.00\./);
  });

  it('Save compares with the figure now on screen: a further change by someone else is refused again, never overwritten', async () => {
    await conflict({ km: 150, rate: 8 });
    await answerAll();
    stored['e-1'] = { km: 160, rate: 9 };
    await press('Save');
    expect(sent(1)).toMatchObject({ quantity: 175, expectedQuantity: 150, expectedRatePerKm: 8 });
    await answerAll();
    expect(stored['e-1']).toEqual({ km: 160, rate: 9 });
    expect(km().value).toBe('175');
    expect(note()!.textContent).toMatch(/175 km at 9\.00 a km, which pays R\D*1\D?575\.00\. Stored now: 160 km at 9\.00 a km/);
    await press('Save');
    await answerAll();
    expect(stored['e-1']).toEqual({ km: 175, rate: 9 });
    expect(note()).toBeNull();
  });

  it('a refused save is not the cell\'s own: the same figure stored by someone else still shows under what is typed next', async () => {
    await open({ 'e-1': { km: 150, rate: 8 } });
    stored['e-1'] = { km: 175, rate: 8 }; // someone else, with the same km; this page has not heard
    await enter(km(), '175');
    const release = holdReads();
    await answer(); // refused; the page is still reading the row again
    type(km(), '190');
    await release();
    expect(note()!.textContent).toMatch(/Yours: 190 km.*Stored now: 175 km/);
    fireEvent.blur(km());
    await flush();
    await answerAll();
    expect(mine()).toHaveLength(1);
    expect(stored['e-1']).toEqual({ km: 175, rate: 8 });
  });

  it('nor is one queued behind a failed save, which is never sent', async () => {
    await open({ 'e-1': { km: 150, rate: 8 } });
    await enter(km(), '160');
    const release = holdReads();
    await answer(false);
    await enter(km(), '175');
    await release();
    expect(mine()).toHaveLength(1);
    type(km(), '190');
    await arrives({ km: 175, rate: 8 });
    expect(note()!.textContent).toMatch(/Yours: 190 km.*Stored now: 175 km/);
  });

  it('Discard puts the stored figure back', async () => {
    await conflict({ km: 160, rate: 6 });
    await answerAll();
    await press('Discard');
    expect(km().value).toBe('160');
    expect(note()).toBeNull();
    expect(await held()).toBeNull();
    expect(stored['e-1']).toEqual({ km: 160, rate: 6 });
  });

  it('an approve pressed while that save was under way does not go through, even where their km are the km typed', async () => {
    await conflict({ km: 175, rate: 8 });
    let why!: Promise<string | null>;
    act(() => { why = api.settled(); });
    await answerAll();
    expect(await why).toMatch(/A save failed/);
    expect(km().value).toBe('175');
    expect(rate().value).toBe('8.00');
    expect(note()).toBeNull();
  });
});

