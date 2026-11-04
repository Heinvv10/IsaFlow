/**
 * Budget controls settings form (P5-4 review r2): a save sends ONLY the fields the user changed; the
 * email digest switch is gone from the form; an unsaved edit survives a
 * refresh that brings the same saved settings, and gives way when the saved settings change; the
 * comma-separated threshold field is a text keyboard, not a numeric one.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PolicySettings } from '@/components/accounting/budgets/controls/PolicySettings';
import type { ControlsView } from '@/components/accounting/budgets/controls/controlsClient';

afterEach(cleanup);

const view = (over: Partial<ControlsView['settings']> = {}): ControlsView => ({
  settings: { checkPolicy: 'warn', defaultThresholds: [80, 100, 120], updatedAt: '2026-11-03T08:00:00.000Z', ...over },
  overrides: [], options: { accounts: [], cc1: [], cc2: [], units: [] }, lastEvaluated: { daily: null, manual: null },
});

describe('PolicySettings', () => {
  it('sends only the changed field', () => {
    const onSave = vi.fn(async () => true);
    render(<PolicySettings view={view()} canEdit busy={false} onSave={onSave} />);
    fireEvent.change(screen.getByLabelText('Budget check on bill approval'), { target: { value: 'block' } });
    fireEvent.click(screen.getByTestId('budget-settings-save'));
    expect(onSave).toHaveBeenCalledWith({ checkPolicy: 'block' });
  });

  it('sends the thresholds alone when only they changed', () => {
    const onSave = vi.fn(async () => true);
    render(<PolicySettings view={view()} canEdit busy={false} onSave={onSave} />);
    fireEvent.change(screen.getByLabelText('Default alert thresholds (% of budget)'), { target: { value: '120, 90' } });
    fireEvent.click(screen.getByTestId('budget-settings-save'));
    expect(onSave).toHaveBeenCalledWith({ defaultThresholds: [90, 120] });
  });

  it('keeps an unsaved edit across a refresh with the same saved settings; resets when they change', () => {
    const { rerender } = render(<PolicySettings view={view()} canEdit busy={false} onSave={vi.fn(async () => true)} />);
    const field = () => screen.getByLabelText('Default alert thresholds (% of budget)') as HTMLInputElement;
    fireEvent.change(field(), { target: { value: '50, 75' } });
    rerender(<PolicySettings view={view()} canEdit busy={false} onSave={vi.fn(async () => true)} />);
    expect(field().value).toBe('50, 75');
    rerender(<PolicySettings view={view({ defaultThresholds: [70], updatedAt: '2026-11-03T09:00:00.000Z' })} canEdit busy={false} onSave={vi.fn(async () => true)} />);
    expect(field().value).toBe('70');
  });

  it('has no email digest switch', () => {
    render(<PolicySettings view={view()} canEdit busy={false} onSave={vi.fn(async () => true)} />);
    expect(screen.queryByTestId('budget-email-toggle')).toBeNull();
    expect(screen.queryByTestId('budget-email-off')).toBeNull();
    expect(screen.queryByText(/digest/i)).toBeNull();
  });

  it('the threshold field takes text (commas), not a numeric keypad', () => {
    render(<PolicySettings view={view()} canEdit busy={false} onSave={vi.fn(async () => true)} />);
    expect(screen.getByLabelText('Default alert thresholds (% of budget)')).toHaveAttribute('inputmode', 'text');
  });
});
