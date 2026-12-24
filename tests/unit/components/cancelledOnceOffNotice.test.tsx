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

describe('cancelling a once-off a run may have paid', () => {
  beforeEach(() => fetched.mockReset());
  const consequence = 'After this, one payment of R 120,00 counts for the remaining once-off. Nothing more is paid unless you enter it again.';
  const asks = () => fetched.mockImplementation(async (_url: string, init?: RequestInit) => {
    if (init?.method !== 'DELETE') return answer([]);
    if (String(init.body).includes('confirmUnclear')) return answer({ ended: 'a', cancelled: { componentName: 'Allowance', amount: 120 } });
    const body = { success: false, error: { message: consequence, details: { reason: 'once_off_unclear_confirm', consequence } } };
    return { ok: false, status: 409, json: async () => body, clone() { return this; } } as unknown as Response;
  });
  const deletes = () => fetched.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'DELETE').map((c) => JSON.parse(String((c[1] as RequestInit).body)));

  it('holds the cancel with what follows, and sends it again confirmed', async () => {
    asks();
    const { result } = renderHook(() => useEmployeeDetail('e'));
    await act(async () => { await result.current.endAssignment('a', true); });
    expect([result.current.unclearCancel, result.current.notice, result.current.error]).toEqual([{ assignmentId: 'a', consequence }, '', '']);
    expect(deletes()[0]).not.toHaveProperty('confirmUnclear');

    await act(async () => { await result.current.endAssignment('a', true, true); });
    expect(deletes()[1]).toMatchObject({ cancel: true, confirmUnclear: true });
    expect(result.current.unclearCancel).toBeNull();
    expect(result.current.notice).toContain('Cancelled: Allowance');
  });

  it('can be put down without cancelling', async () => {
    asks();
    const { result } = renderHook(() => useEmployeeDetail('e'));
    await act(async () => { await result.current.endAssignment('a', true); });
    act(() => result.current.dismissUnclearCancel());
    expect(result.current.unclearCancel).toBeNull();
    expect(deletes()).toHaveLength(1);
  });

  it('marks a cancelled once-off on the card and offers nothing more on it', () => {
    render(
      <EmployeeComponentsCard
        components={[]} newComponentId="" newAmount="" newFrom="" newIsRecurring adding={false}
        assignments={[{ id: 'a', componentId: 'c', componentName: 'Allowance', componentType: 'earning', amount: 120, effectiveFrom: '2026-02-10',
          effectiveTo: '2026-02-28', isRecurring: false, componentActive: true, isTaxable: true, cancelled: true }] as never}
        onNewComponentId={vi.fn()} onNewAmount={vi.fn()} onNewFrom={vi.fn()} onNewIsRecurring={vi.fn()} onAssign={vi.fn()} onEnd={vi.fn()} onEditDates={vi.fn()}
      />,
    );
    expect(screen.getByText('Cancelled')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /cancel|end|edit/i })).toBeNull();
  });
});
