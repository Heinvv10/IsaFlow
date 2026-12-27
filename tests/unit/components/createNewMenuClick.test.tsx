/**
 * The header's "Create new" menu by mouse or touch: each row shows its shortcut ("N I") and clicking it goes there.
 * A real click is mousedown then click; the close-on-outside-click listener must not eat the first half.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const h = vi.hoisted(() => ({ push: vi.fn(async () => true) }));
vi.mock('next/router', () => ({ useRouter: () => ({ pathname: '/accounting', asPath: '/accounting', query: {}, push: h.push }) }));

import { CreateNewMenu, MENU_ITEMS } from '@/components/layout/CreateNewMenu';

beforeEach(() => { h.push.mockClear(); });
afterEach(cleanup);

async function openByButton() {
  render(<><CreateNewMenu /><p>outside</p></>);
  fireEvent.click(screen.getByRole('button', { name: 'Create new' }));
  // The outside-click listener is attached one tick after opening.
  await act(() => new Promise<void>((r) => setTimeout(r, 0)));
}
function press(el: HTMLElement) {
  fireEvent.mouseDown(el);
  // A row removed by the mousedown gets no click, as in a browser.
  if (el.isConnected) fireEvent.click(el);
}

describe('Create new menu clicks', () => {
  it.each(MENU_ITEMS.map((i) => [i.shortcutLetter, i.route]))('clicking the "N %s" row goes to %s', async (letter, route) => {
    await openByButton();
    press(screen.getByText(`N ${letter}`));
    expect(h.push).toHaveBeenCalledExactlyOnceWith(route);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('a press outside still closes the menu without navigating', async () => {
    await openByButton();
    press(screen.getByText('outside'));
    expect(screen.queryByRole('menu')).toBeNull();
    expect(h.push).not.toHaveBeenCalled();
  });
});
