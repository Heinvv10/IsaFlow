/**
 * The recurring invoices list: a run's per-template refusals reach the user. The run route answers each failed template as
 * "<id>: <message>" (e.g. a template of a company no longer registered for VAT); the banner names the template and shows
 * the message, not only "(1 errors)".
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useApiJsonOverMock } from '../helpers/apiJsonOverMock';
import { apiFetch } from '@/lib/apiFetch';
import RecurringInvoicesPage from '@/../pages/accounting/recurring-invoices/index';

vi.mock('@/lib/apiFetch', async () => (await import('../helpers/apiJsonOverMock')).mockedApiFetchModule());
useApiJsonOverMock();
vi.mock('@/components/layout/AppLayout', () => ({ AppLayout: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }));
vi.mock('@/lib/logger', () => ({ log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const ID = '11111111-2222-4333-8444-555555555555';
const REFUSAL = 'Recurring invoice 1111 charges VAT, but this company is no longer registered for VAT, so its invoices carry none: '
  + 'the template cannot be invoiced as priced. Edit the template and save it again without VAT.';
const item = { id: ID, templateName: 'Monthly retainer', clientId: 'c1', clientName: 'Acme', frequency: 'monthly', nextRunDate: '2026-12-01',
  runCount: 0, status: 'active', totalAmount: 115 };
beforeEach(() => {
  vi.mocked(apiFetch).mockReset().mockImplementation(async (url, init) => {
    if (String(url).endsWith('recurring-invoices-run') && init?.method === 'POST') {
      return json({ success: true, data: { generated: 0, invoice_ids: [], held_for_approval: [], errors: [`${ID}: ${REFUSAL}`, 'unknown-id: Something else'] } });
    }
    return json({ success: true, data: { items: [item], total: 1 } });
  });
});
afterEach(() => { cleanup(); });

it('Run Due shows each refused template by name with its message', async () => {
  render(<RecurringInvoicesPage />);
  const run = await screen.findByRole('button', { name: /Run Due/ });
  await waitFor(() => expect((run as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(run);
  expect(await screen.findByText(/0 invoices generated \(2 errors\)/)).toBeTruthy();
  expect(screen.getByText(`Monthly retainer: ${REFUSAL}`)).toBeTruthy();
  expect(screen.getByText('unknown-id: Something else')).toBeTruthy();
});
