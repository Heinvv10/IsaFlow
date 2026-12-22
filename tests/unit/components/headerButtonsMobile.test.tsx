// Statement Run (Email / Generate) and the admin Background Jobs page (Delete Old Jobs / Refresh): their header was a
// non-wrapping flex row, so at 390px the right-hand button ran past the viewport and, on Background Jobs, the first
// button was squashed to 98px tall. Below lg the header wraps, the action row spans the width and each button is a
// 44px target. Class tokens only (happy-dom has no CSS); everything is max-lg: so desktop is unchanged.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

vi.mock('next/router', () => ({ useRouter: () => ({ isReady: true, query: {}, push: vi.fn() }) }));
vi.mock('@/components/layout/AppLayout', () => ({ AppLayout: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('@/components/admin/AdminLayout', () => ({ AdminLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/apiFetch', async (original) => ({ ...await original<typeof import('@/lib/apiFetch')>(), apiFetch: vi.fn() }));
import { apiFetch } from '@/lib/apiFetch';
import StatementRunPage from '../../../pages/accounting/statement-run/index';
import JobQueuePage from '../../../pages/admin/job-queue';

const cls = (el: Element) => el.className.split(/\s+/);
beforeEach(() => {
  vi.mocked(apiFetch).mockReset().mockImplementation(async (url: RequestInfo | URL) => {
    const data = String(url).includes('job-queue') ? { jobs: [], total: 0 } : { customers: [] };
    return new Response(JSON.stringify({ success: true, data }), { status: 200 });
  });
});
afterEach(cleanup);

describe.each([
  ['Statement Run', () => render(<StatementRunPage />), [/^email/i, /^generate/i]],
  ['Background Jobs', () => render(<JobQueuePage />), [/delete old jobs/i, /^refresh/i]],
] as const)('%s header', (_name, draw, names) => {
  it('wraps below lg, the action row spans the width and each button is a 44px target', async () => {
    draw();
    for (const name of names) {
      const btn = await screen.findByRole('button', { name });
      expect(cls(btn)).toEqual(expect.arrayContaining(['max-lg:min-h-11', 'max-lg:flex-auto', 'max-lg:justify-center']));
      const actions = btn.parentElement as Element;
      expect(cls(actions)).toEqual(expect.arrayContaining(['max-lg:w-full', 'max-lg:flex-wrap']));
      expect(cls(actions.parentElement as Element)).toEqual(expect.arrayContaining(['max-lg:flex-wrap', 'max-lg:gap-3']));
      // desktop guard: none of the wrap/width tokens may appear unprefixed
      for (const t of ['flex-auto', 'justify-center', 'min-h-11']) expect(cls(btn)).not.toContain(t);
      for (const t of ['w-full', 'flex-wrap']) expect(cls(actions)).not.toContain(t);
      expect(cls(actions.parentElement as Element)).not.toContain('flex-wrap');
    }
  });
});
