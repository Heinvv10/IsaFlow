/** Posting a saved supplier credit note draft: the page says what it will lower first, and posts only that. */
import { useApiJsonOverMock } from '../helpers/apiJsonOverMock';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@/lib/apiFetch', async () => (await import('../helpers/apiJsonOverMock')).mockedApiFetchModule());
useApiJsonOverMock();
const query = vi.hoisted(() => ({ id: 'cn-1' } as Record<string, string>));
vi.mock('next/router', () => ({ useRouter: () => ({ query, push: vi.fn() }) }));
vi.mock('@/components/layout/AppLayout', () => ({ AppLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock('@/components/accounting/approvals/DocumentApprovalPanel', async (orig) => ({ ...(await orig<object>()), DocumentApprovalPanel: () => null }));

import { apiFetch } from '@/lib/apiFetch';
import Page from '../../../pages/accounting/supplier-credit-notes/[id]';

const fetchMock = apiFetch as unknown as ReturnType<typeof vi.fn>;
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const note = { id: 'cn-1', creditNoteNumber: 'CN-1', status: 'draft', supplierId: 'sup-1', supplierInvoiceId: 'bill-1',
  subtotal: 100, taxRate: 15, taxAmount: 15, totalAmount: 115, creditDate: '2026-07-04', createdAt: '2026-07-04' };
let patched: Record<string, unknown>[] = [];
let previewUrl = '';

beforeEach(() => {
  patched = [];
  delete query.keepNotSaved;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') { patched.push(JSON.parse(String(init.body)) as Record<string, unknown>); return json({ success: true, data: note }); }
    if (url.includes('preview')) {
      previewUrl = url;
      return json({ success: true, data: { bills: [], billRefusal: null, remainder: 15, application: [{ invoiceId: 'bill-1', invoiceNumber: 'INV-1', amount: 100 }],
        posting: [{ accountCode: '5010', accountName: 'Cost of sales', debit: 0, credit: 100 }] } });
    }
    return json({ success: true, data: note });
  });
});

describe('supplier credit note draft: Post', () => {
  it('shows the journal posting will write, asked with the draft\'s own figures', async () => {
    render(<Page />);
    expect(await screen.findByText('5010 Cost of sales')).toBeDefined();
    expect(previewUrl).toContain('net=100.00&vat=15.00');
  });

  it('shows what posting will lower and sends exactly that', async () => {
    render(<Page />);
    expect(await screen.findByText(/INV-1 by/)).toBeDefined();
    expect(previewUrl).toContain('supplierId=sup-1&billId=bill-1&total=115.00');
    const post = screen.getByRole('button', { name: /^post$/i });
    await waitFor(() => expect(post.hasAttribute('disabled')).toBe(false));
    fireEvent.click(post);
    await waitFor(() => expect(patched).toHaveLength(1));
    expect(patched[0]).toEqual({ id: 'cn-1', action: 'post', autoApply: 'fifo', expectedApplication: [{ invoiceId: 'bill-1', invoiceNumber: 'INV-1', amount: 100 }] });
  });

  it('posts with the fingerprint of the journal it showed', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') { patched.push(JSON.parse(String(init.body)) as Record<string, unknown>); return json({ success: true, data: note }); }
      if (url.includes('preview')) {
        return json({ success: true, data: { bills: [], billRefusal: null, remainder: 115, application: [], journalFingerprint: 'shown-journal',
          posting: [{ accountCode: '5010', accountName: 'Cost of sales', debit: 0, credit: 100 }] } });
      }
      return json({ success: true, data: note });
    });
    render(<Page />);
    await screen.findByText('5010 Cost of sales');
    const post = screen.getByRole('button', { name: /^post$/i });
    await waitFor(() => expect(post.hasAttribute('disabled')).toBe(false));
    fireEvent.click(post);
    await waitFor(() => expect(patched).toHaveLength(1));
    expect(patched[0]).toMatchObject({ journalFingerprint: 'shown-journal' });
  });

  it('arriving from a refused create-and-post, says the keep-on-account choice was not saved', async () => {
    query.keepNotSaved = '1';
    render(<Page />);
    expect(await screen.findByText(/was not saved: choose it again before you post/)).toBeDefined();
  });
});
