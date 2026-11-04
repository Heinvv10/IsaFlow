// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PayrollLoanReviewActions } from '@/components/payroll/PayrollLoanReviewActions';

const fetchMock = vi.fn();
const blocked = [{
  employeeId: 'employee-1', employeeName: 'Zanele Grid',
  validationResults: [{ code: 'LOAN_INSTALMENT_EXCEEDS_PAY', severity: 'error' as const, message: 'blocked' }],
}];
const view = (props: Partial<React.ComponentProps<typeof PayrollLoanReviewActions>> = {}) => React.createElement(
  PayrollLoanReviewActions,
  { runId: 'run-1', lines: blocked, enabled: true, beforeReview: async () => null, onRecalculated: async () => undefined, ...props },
);

beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('PayrollLoanReviewActions', () => {
  it('records the review, recalculates, then refreshes the run', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ success: true, data: {} }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    }));
    const refreshed = vi.fn().mockResolvedValue(undefined);
    render(view({ onRecalculated: refreshed }));
    fireEvent.change(screen.getByLabelText('Review note for Zanele Grid'), { target: { value: 'Defer after payroll review' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review and recalculate Zanele Grid' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/payroll/runs/run-1/loan-review');
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      employeeId: 'employee-1', resolution: 'defer_instalment', note: 'Defer after payroll review',
    });
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/payroll/runs/run-1/calculate');
    await waitFor(() => expect(refreshed).toHaveBeenCalledOnce());
  });

  it('does not offer an action on a non-blocked or locked run', () => {
    const { rerender } = render(view({ lines: [] }));
    expect(screen.queryByRole('button')).toBeNull();
    rerender(view({ enabled: false }));
    expect(screen.queryByRole('button')).toBeNull();
  });
});
