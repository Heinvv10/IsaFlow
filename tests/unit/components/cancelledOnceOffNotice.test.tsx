/** A cancelled once-off is answered with a short message naming it and its amount. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, renderHook, screen } from '@testing-library/react';
import { EmployeeComponentsCard } from '@/components/payroll/EmployeeComponentsCard';
import { useEmployeeDetail } from '@/components/payroll/useEmployeeDetail';

const answer = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ success: true, data }) }) as Response;
const fetched = vi.fn();
vi.mock('@/lib/apiFetch', async (original) => ({ ...await original<typeof import('@/lib/apiFetch')>(), apiFetch: (...args: unknown[]) => fetched(...args) }));

const deleteAnswers = (data: unknown) => fetched.mockImplementation(async (_url: string, init?: RequestInit) => answer(init?.method === 'DELETE' ? data : []));

describe('cancelled once-off message', () => {
  beforeEach(() => fetched.mockReset());

  it('names the component and the amount the server cancelled, and says nothing for an ended row', async () => {
    deleteAnswers({ ended: 'a', cancelled: { componentName: 'Allowance', amount: 120 } });
    const { result } = renderHook(() => useEmployeeDetail('e'));
    await act(async () => { await result.current.endAssignment('a', true); });
    expect(result.current.notice).toMatch(/^Cancelled: Allowance, R\s?120[.,]00\. It will not be paid\.$/);

    deleteAnswers({ ended: 'b' });
    await act(async () => { await result.current.endAssignment('b'); });
    expect(result.current.notice).toBe('');
  });

  it('is shown on the Pay Components card', () => {
    render(
      <EmployeeComponentsCard
        components={[]} assignments={[]} newComponentId="" newAmount="" newFrom="" newIsRecurring adding={false}
        onNewComponentId={vi.fn()} onNewAmount={vi.fn()} onNewFrom={vi.fn()} onNewIsRecurring={vi.fn()} onAssign={vi.fn()} onEnd={vi.fn()}
        notice="Cancelled: Allowance, R 120.00. It will not be paid."
      />,
    );
    expect(screen.getByRole('status').textContent).toBe('Cancelled: Allowance, R 120.00. It will not be paid.');
  });
});
