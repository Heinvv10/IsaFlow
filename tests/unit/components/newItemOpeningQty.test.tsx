/**
 * New Item always sends its opening quantity as a number the items API takes (the API refuses a blank): 0 for a field left alone or
 * emptied again, else what was typed.
 */
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, configure, fireEvent, render, waitFor } from '@testing-library/react';
import { useApiJsonOverMock } from '../helpers/apiJsonOverMock';

configure({ asyncUtilTimeout: 4000 });
vi.mock('@/lib/apiFetch', async () => (await import('../helpers/apiJsonOverMock')).mockedApiFetchModule());
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock('next/router', () => ({ useRouter: () => ({ query: {}, isReady: true, push: vi.fn(async () => true), replace: vi.fn(async () => true) }) }));
vi.mock('@/contexts/CompanyContext', () => ({ useCompany: () => ({ activeCompany: { name: 'Demo Co' }, companyRole: 'owner', companyId: 'c1' }) }));
vi.mock('@/components/layout/AppLayout', () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }));

import { apiFetch } from '@/lib/apiFetch';
import { enteredQuantity } from '@/modules/accounting/services/items/typedQuantity';
import NewItemPage from '../../../pages/accounting/items/new';

useApiJsonOverMock();
beforeEach(() => { vi.mocked(apiFetch).mockReset(); vi.mocked(apiFetch).mockImplementation(async () => new Response(JSON.stringify({ success: true, data: [] }), { status: 200 })); });
afterEach(() => { cleanup(); });

it.each([['left alone', [], 0], ['typed and emptied again', ['5', ''], 0], ['typed', ['12'], 12]] as const)('%s', async (_name, typed, sent) => {
  render(<NewItemPage />);
  for (const value of typed) fireEvent.change(document.querySelector('#item-form-sections-opening-qty')!, { target: { value } });
  fireEvent.submit(document.querySelector('form')!);
  const post = () => vi.mocked(apiFetch).mock.calls.find(([, init]) => init?.method === 'POST');
  await waitFor(() => expect(post()).toBeTruthy());
  const body = JSON.parse(String(post()![1]!.body)) as { opening_qty: unknown };
  expect(body.opening_qty).toBe(sent);
  expect(enteredQuantity(body.opening_qty, 'opening_qty')).toEqual({ ok: true, quantity: String(sent) });
});
