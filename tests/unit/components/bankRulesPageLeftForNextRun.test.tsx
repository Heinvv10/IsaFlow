// A capped rule run is not finished: the rules page says how many are done and how many are left.
import { useApiJsonOverMock } from '../helpers/apiJsonOverMock';
import { describe, it, expect, vi } from 'vitest';
import React from 'react';
import { render, screen } from '@testing-library/react';

vi.mock('@/components/layout/AppLayout', () => ({ AppLayout: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('@/lib/apiFetch', async () => (await import('../helpers/apiJsonOverMock')).mockedApiFetchModule());
useApiJsonOverMock();
vi.mock('@/lib/logger', () => ({ log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('@/components/accounting/bank-rules/useBankRules', async (original) => {
  const real = await original<typeof import('@/components/accounting/bank-rules/useBankRules')>();
  return { ...real, useBankRules: (...args: Parameters<typeof real.useBankRules>) => ({ ...real.useBankRules(...args),
    applyResult: { applied: 100, skipped: 34, autoPostLeftForNextRun: 34 } }) };
});

import BankRulesPage from '../../../pages/accounting/bank-reconciliation/rules';

describe('bank rules page after a capped run', () => {
  it('says how many were categorised and how many are left', async () => {
    render(<BankRulesPage />);
    expect((await screen.findByText(/Rules applied:/)).textContent).toBe('Rules applied: 100 categorised, 0 skipped, 34 left: run the rules again');
  });
});
