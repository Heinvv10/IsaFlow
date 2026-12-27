import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
vi.mock('next/router', () => ({ useRouter: () => ({ isReady: true, query: { supplierId: '8feca858-a00a-41ff-b71d-2b77d0dcfaa5' } }) }));
vi.mock('@/components/layout/AppLayout', () => ({ AppLayout: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('@/lib/apiFetch', async (original) => ({ ...await original<typeof import('@/lib/apiFetch')>(), apiFetch: vi.fn() }));
import { apiFetch } from '@/lib/apiFetch';
import Page from '../../../pages/accounting/supplier-statements/[supplierId]';
afterEach(cleanup);
it('shows an API failure instead of claiming no transactions exist', async () => {
  vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify({ success: false, error: { message: 'An internal error occurred' } }), { status: 500 }));
  render(<Page />);
  expect(await screen.findByText('An internal error occurred')).toBeTruthy();
  expect(screen.queryByText('No transactions found for this supplier')).toBeNull();
});
it('shows the refusal of a statement too long to show, and offers no PDF or CSV of it', async () => {
  const message = 'This statement has 10,001 lines, more than the 10,000 one statement can show. Choose a shorter period on the supplier ledger report, or an earlier statement date.';
  vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify({ success: false, error: { message } }), { status: 400 }));
  render(<Page />);
  expect(await screen.findByText(message)).toBeTruthy();
  expect([screen.queryByRole('button', { name: /pdf/i }), screen.queryByRole('button', { name: /csv/i })]).toEqual([null, null]);
});
