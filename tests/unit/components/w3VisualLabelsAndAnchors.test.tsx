/**
 * Wave 3 PR V follow-ups: a repeating row's controls carry the row number, and the Scan & Fill popover is anchored.
 */
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { LineItemsSection } from '@/components/accounting/recurringInvoices/LineItemsSection';
import { useRecurringVatLines } from '@/components/accounting/recurringInvoices/useRecurringVatLines';
import { blankTemplateLine, type TemplateFormLine } from '@/components/accounting/recurringInvoices/recurringFormVat';
import type { TaxMode } from '@/components/accounting/customer-invoices/taxMode';
import { ScanAndFillButton } from '@/components/accounting/ScanAndFillButton';

vi.mock('@/lib/apiFetch', () => ({
  apiFetch: vi.fn(async () => ({ json: async () => ({ data: { available: true } }) })),
  assertOk: vi.fn(),
  apiErrorMessage: vi.fn(),
  ApiEnvelopeError: class extends Error {},
}));
vi.mock('@/utils/toast', () => ({ notify: vi.fn() }));

afterEach(cleanup);

function Grid() {
  const [lines, setLines] = useState<TemplateFormLine[]>(() => [blankTemplateLine(), blankTemplateLine()]);
  const [taxMode, setTaxMode] = useState<TaxMode>('exclusive');
  const vat = useRecurringVatLines({ clientId: '', date: '2026-12-01', lines, setLines, taxMode, setTaxMode });
  return <LineItemsSection lines={lines} setLines={setLines} types={vat.types} mode={vat.mode} modeSwitch={vat.modeSwitch} date="2026-12-01" customerVat={null} defaultUnknown={false} />;
}

describe('recurring invoice LineItemsSection', () => {
  it('names every control with its row number', () => {
    render(<Grid />);
    for (const n of [1, 2]) {
      expect(screen.getByLabelText(`Description, line ${n}`)).toBeTruthy();
      expect(screen.getByLabelText(`Quantity, line ${n}`)).toBeTruthy();
      expect(screen.getByLabelText(`Unit price, line ${n}`)).toBeTruthy();
      expect(screen.getByLabelText(`VAT type, line ${n}`)).toBeTruthy();
      expect(screen.getByRole('button', { name: `Remove line ${n}` })).toBeTruthy();
    }
  });
});

describe('ScanAndFillButton', () => {
  it('is a positioned root, so its absolute warnings popover anchors to it', async () => {
    const { container } = render(<ScanAndFillButton onExtracted={vi.fn()} />);
    await waitFor(() => expect(container.firstElementChild).not.toBeNull());
    expect((container.firstElementChild as HTMLElement).classList.contains('relative')).toBe(true);
  });
});
