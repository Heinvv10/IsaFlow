// What the new goods received note form says about a send: which message stands, for how long, and that it is seen and read out.
import { useApiJsonOverMock } from '../helpers/apiJsonOverMock';
import { fireEvent, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

const { push, reload } = vi.hoisted(() => ({ push: vi.fn(), reload: vi.fn() }));
vi.mock('next/link', () => ({ default: ({ children, href }: { children: ReactNode; href: string }) => <a href={href}>{children}</a> }));
vi.mock('next/router', () => ({ useRouter: () => ({ push, reload, query: {}, pathname: '/' }) }));
vi.mock('@/components/layout/AppLayout', () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('@/lib/logger', () => ({ log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/apiFetch', async () => (await import('../helpers/apiJsonOverMock')).mockedApiFetchModule());
useApiJsonOverMock();

import { ALREADY_SAVED, UNCONFIRMED, bookings, button, lostAnswer, openForm, pickAgain, pickOther, quantity, refusal, server, submit, useGoodsReceivedServer } from '../helpers/goodsReceivedForm';

useGoodsReceivedServer();
beforeEach(() => { push.mockReset().mockResolvedValue(true); reload.mockReset(); });

describe('the messages of the new goods received note form', () => {
  // A refusal says the key was free when it was judged, not that the lost send will not still arrive.
  it.each([[400, 'A valid receipt date is required'], [403, 'CSRF token mismatch'], [404, 'Purchase order not found'],
    [409, 'This request is still being processed'], [503, 'Another request is changing this record']])(
    '"not confirmed" stays through another order and a %i, and goes once a send is answered', async (status, message) => {
      server.before = (n) => (n === 2 ? refusal(status, message) : null);
      server.after = (n) => (n === 1 ? lostAnswer() : null);
      await openForm();
      await submit();
      await pickAgain();
      expect(screen.getByText(UNCONFIRMED)).toBeTruthy();
      await submit();
      expect(screen.getByText(status === 503 ? /wait a moment/i : message)).toBeTruthy();
      expect(screen.getByText(UNCONFIRMED)).toBeTruthy();
      await pickAgain();
      expect(screen.queryAllByRole('alert').map((a) => a.textContent)).toEqual([expect.stringMatching(UNCONFIRMED)]);
      await submit();
      expect(screen.queryAllByRole('alert')).toHaveLength(0);
      expect(screen.getByRole('status').textContent).toMatch(ALREADY_SAVED);
    });

  it('a refusal with no lost answer before it is only that refusal', async () => {
    server.before = () => refusal(400, 'A valid receipt date is required');
    await openForm();
    await submit();
    expect(screen.queryAllByRole('alert').map((a) => a.textContent)).toEqual(['A valid receipt date is required']);
  });

  it('a saved message does not stand beside the next error', async () => {
    push.mockRejectedValue(new Error('chunk not found'));
    await openForm();
    await submit();
    expect(screen.getByRole('status').textContent).toMatch(/was saved/);
    quantity('0');
    fireEvent.click(button());
    expect(screen.getByRole('alert').textContent).toBe('Enter at least one received quantity');
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('a saved message goes when another order is picked: it is not about that one', async () => {
    push.mockRejectedValue(new Error('chunk not found'));
    await openForm();
    await submit();
    expect(screen.getByRole('status').textContent).toMatch(/was saved/);
    fireEvent.change(screen.getByLabelText(/Purchase order/), { target: { value: '' } });
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('every message is brought into view, the same one again too', async () => {
    const scroll = vi.fn();
    vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(scroll);
    server.after = () => lostAnswer();
    await openForm();
    expect(scroll).not.toHaveBeenCalled(); // nothing to show yet
    quantity('0');
    for (const times of [1, 2]) {
      fireEvent.click(button());
      expect(scroll).toHaveBeenCalledTimes(times);
    }
    quantity('5');
    for (let i = 0; i < 2; i += 1) {
      await submit();
      const seen = scroll.mock.contexts.at(-1) as HTMLElement;
      expect(seen.textContent).toMatch(UNCONFIRMED);
      scroll.mockClear();
    }
    server.after = () => null;
    await submit();
    expect((scroll.mock.contexts.at(-1) as HTMLElement).textContent).toMatch(ALREADY_SAVED);
  });

  it('the same message after another send is a new alert, so that it is read out again; picking an order does not repeat it', async () => {
    server.after = () => lostAnswer();
    await openForm();
    await submit();
    const first = screen.getByRole('alert');
    await pickAgain();
    expect(screen.getByRole('alert')).toBe(first);
    await submit();
    const second = screen.getByRole('alert');
    expect(second.textContent).toBe(first.textContent);
    expect(second).not.toBe(first);
  });

  it('the same mistake pressed again is a new alert too', async () => {
    await openForm();
    quantity('0');
    fireEvent.click(button());
    const first = screen.getByRole('alert');
    fireEvent.click(button());
    expect(screen.getByRole('alert').textContent).toBe('Enter at least one received quantity');
    expect(screen.getByRole('alert')).not.toBe(first);
  });

  it.each([['at once', 1], ['after the first was also refused', 2]])(
    'another version saved while an earlier one was never answered says that one was not booked, and stays: %s', async (_when, failed) => {
      server.before = (n) => (n === 1 ? lostAnswer() : n <= failed ? refusal(400, 'A valid receipt date is required') : null);
      await openForm();
      for (let i = 0; i < failed; i += 1) await submit();
      await pickOther();
      await submit();
      expect(bookings.map((b) => JSON.parse(b.body).purchaseOrderId)).toEqual(['po2']);
      expect(push).not.toHaveBeenCalled();
      expect(screen.getByRole('status').textContent).toMatch(
        /This version was saved as GRN-00012\. What was sent before from this form was not booked\. Check the goods received list before you enter it again in a new note/);
      expect(screen.queryAllByRole('alert')).toHaveLength(0);
    });

  it.each([['another version was never answered', true], ['nothing else was sent', false]])(
    'a repeated answer says to check the list for the rest only when there is a rest: %s', async (_when, other) => {
      server.before = (n) => (other && n === 1 ? lostAnswer() : null);
      server.after = (n) => (n === (other ? 2 : 1) ? lostAnswer() : null);
      await openForm();
      if (other) { await submit(); await pickOther(); }
      await submit();
      await submit();
      expect(bookings).toHaveLength(1);
      const said = screen.getByRole('status').textContent ?? '';
      expect(said).toContain('already saved as GRN-00012, so nothing was added now');
      expect(/What else was sent from this form was not booked under it: check the goods received list before you enter it again/.test(said)).toBe(other);
    });

  it('the unanswered version sent again and saved for the first time goes to the list, whatever was refused in between', async () => {
    server.before = (n) => (n === 1 ? lostAnswer() : n === 2 ? refusal(400, 'A valid receipt date is required') : null);
    await openForm();
    quantity('5');
    await submit();
    quantity('2');
    await submit();
    quantity('5');
    await submit();
    expect(bookings.map((b) => JSON.parse(b.body).items[0].quantityReceived)).toEqual([5]);
    expect(push).toHaveBeenCalledWith('/accounting/goods-received');
  });

  it.each([['a page of something in front of the app', '<html>Sign in</html>', undefined], ['an answer with no note number', '{"success":true,"data":{}}', undefined],
    ['a repeated answer with no note number', '{"success":true,"data":null}', { 'Idempotent-Replayed': 'true' }]])(
    'a 200 that is %s is not a saved note: not confirmed, and the form stays', async (_what, body, headers) => {
      server.before = (n) => (n === 1 ? new Response(body, { status: 200, headers }) : null);
      await openForm();
      await submit();
      expect(screen.getByRole('alert').textContent).toMatch(UNCONFIRMED);
      expect(screen.getByRole('status').textContent).toBe('');
      expect(push).not.toHaveBeenCalled();
      await submit();
      expect(push).toHaveBeenCalledTimes(1);
      expect(bookings).toHaveLength(1);
    });
});
