// Statements (send) and statement-run: both customer tables become labelled cards below lg; selection buttons are 44px
// tap targets; the header select-all is clipped in card mode, so a lg:hidden "Select all" button stands in. Class tokens
// only (happy-dom has no CSS).
import { afterEach, describe, it, expect, vi } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import { CustomerStatementTable as SendTable } from '@/components/accounting/statements/CustomerStatementTable';
import { CustomerStatementTable as RunTable } from '@/components/accounting/CustomerStatementTable';

afterEach(cleanup);
const cls = (el: Element) => el.className.split(/\s+/);
const labels = (table: HTMLElement) => [...table.querySelectorAll('tbody tr:first-child td')].map((td) => td.getAttribute('data-label'));

const sendRows = [
  { client_id: 'a', client_name: 'Acme', email: 'a@x.co', total_invoiced: 10, total_paid: 5, balance: 5, overdue: 2, invoice_count: 2 },
  { client_id: 'b', client_name: 'Bolt', email: null, total_invoiced: 0, total_paid: 0, balance: 0, overdue: 0, invoice_count: 0 },
];
const runRows = [
  { client_id: 'a', client_name: 'Acme', email: 'a@x.co', total_invoiced: 10, total_paid: 5, total_credits: 1, balance: 4, invoice_count: 2 },
];

describe.each([
  ['send', () => render(<SendTable rows={sendRows} selected={new Set()} onToggle={vi.fn()} onToggleAll={vi.fn()} />),
    [ 'Select', null, 'Email', 'Balance', 'Overdue', 'Preview' ]],
  ['run', () => render(<RunTable customers={runRows} selected={new Set()} onToggle={vi.fn()} onToggleAll={vi.fn()} />),
    [ 'Select', null, 'Invoiced', 'Paid', 'Credits', 'Balance', 'Invoices', 'Email' ]],
] as const)('%s table', (_n, draw, expected) => {
  it('is a card table with a label on every cell except the name', () => {
    draw();
    const table = screen.getByRole('table');
    expect(cls(table)).toContain('table-cards');
    expect(labels(table)).toEqual(expected);
  });

  it('row select buttons are 44px tap targets with an accessible name', () => {
    draw();
    const btn = screen.getAllByRole('button', { name: /select acme/i })[0];
    expect(cls(btn)).toEqual(expect.arrayContaining(['max-lg:min-h-11', 'max-lg:min-w-11']));
  });

  it('has a lg:hidden Select all button that toggles all', () => {
    const onToggleAll = vi.fn();
    if (_n === 'send') render(<SendTable rows={sendRows} selected={new Set()} onToggle={vi.fn()} onToggleAll={onToggleAll} />);
    else render(<RunTable customers={runRows} selected={new Set()} onToggle={vi.fn()} onToggleAll={onToggleAll} />);
    const all = screen.getByRole('button', { name: /^select all/i });
    expect(cls(all)).toContain('max-lg:min-h-11');
    expect(cls(all.parentElement as Element)).toContain('lg:hidden');
    fireEvent.click(all);
    expect(onToggleAll).toHaveBeenCalledTimes(1);
  });
});

describe('send table preview link', () => {
  it('is a 44px target below lg', () => {
    render(<SendTable rows={sendRows} selected={new Set()} onToggle={vi.fn()} onToggleAll={vi.fn()} />);
    expect(cls(screen.getByRole('link', { name: 'Preview statement for Acme' }))).toContain('max-lg:min-h-11');
    expect(screen.getByText('No email address', { selector: '.sr-only' })).toBeTruthy();
  });
});

describe('state and alignment', () => {
  it('select buttons expose pressed state', () => {
    render(<RunTable customers={runRows} selected={new Set(['a'])} onToggle={vi.fn()} onToggleAll={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Select Acme' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: /^select all/i }).getAttribute('aria-pressed')).toBe('true');
  });
  it('the email icon is not auto-margin centred in card mode', () => {
    const { container } = render(<RunTable customers={runRows} selected={new Set()} onToggle={vi.fn()} onToggleAll={vi.fn()} />);
    expect(cls(container.querySelector('td[data-label="Email"] svg') as Element)).toContain('max-lg:mx-0');
  });
});
