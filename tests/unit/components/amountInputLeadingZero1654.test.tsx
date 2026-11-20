/**
 * #1654: a 0 amount keeps its leading zero when the user types. Focus selects the field so typing replaces it,
 * and clearing it leaves it empty instead of snapping back to "0".
 */
import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InvoiceLineItemsTable, type InvoiceLine } from '@/components/accounting/customer-invoices/InvoiceLineItemsTable';
import { DecimalInput } from '@/components/ui/DecimalInput';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const OPTIONS = { accounts: [], projects: [], cc2s: [], bus: [], known: {}, status: 'ready' as const, error: '', retry: () => {} };
const line = (): InvoiceLine => ({ key: 'a', description: '', quantity: 1, unitPrice: 0, discount: 0, glAccountId: '', projectId: '', cc2Id: '', buId: '' });
let stored: InvoiceLine[] = [];

function Harness() {
  const [lines, setLines] = useState<InvoiceLine[]>([line()]);
  stored = lines;
  return (
    <InvoiceLineItemsTable
      lines={lines} currencyCode="ZAR" lineTotal={(l) => l.quantity * l.unitPrice} options={OPTIONS as never}
      onUpdate={(key, field, value) => setLines((p) => p.map((l) => (l.key === key ? { ...l, [field]: value } : l)))}
      onAdd={() => {}} onRemove={() => {}}
    />
  );
}

describe('invoice line unit price (#1654)', () => {
  it('focusing a 0 unit price selects it so typing replaces it', () => {
    const select = vi.spyOn(HTMLInputElement.prototype, 'select');
    render(<Harness />);
    fireEvent.focus(screen.getByLabelText('Unit price'));
    expect(select).toHaveBeenCalled();
  });

  it('typed decimals keep their value: 2325.32 stores 2325.32 and shows 2325.32', () => {
    render(<Harness />);
    const input = screen.getByLabelText('Unit price') as HTMLInputElement;
    for (const t of ['2', '23', '232', '2325', '2325.', '2325.3', '2325.32']) fireEvent.change(input, { target: { value: t } });
    expect(input.value).toBe('2325.32');
    expect(stored[0]!.unitPrice).toBe(2325.32);
  });

  it('clearing the field leaves it empty (stored 0) rather than snapping back to a leading "0"', () => {
    render(<Harness />);
    const input = screen.getByLabelText('Unit price') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '5' } });
    fireEvent.change(input, { target: { value: '' } });
    expect(input.value).toBe('');
    expect(stored[0]!.unitPrice).toBe(0);
  });

  it('a 0 quantity is treated the same way', () => {
    const select = vi.spyOn(HTMLInputElement.prototype, 'select');
    render(<Harness />);
    fireEvent.change(screen.getByLabelText('Quantity'), { target: { value: '' } });
    expect((screen.getByLabelText('Quantity') as HTMLInputElement).value).toBe('');
    fireEvent.focus(screen.getByLabelText('Quantity'));
    expect(select).toHaveBeenCalled();
  });
});

describe('DecimalInput', () => {
  it('follows an outside change of value', () => {
    const { rerender } = render(<DecimalInput aria-label="x" value={1} onValueChange={() => {}} />);
    rerender(<DecimalInput aria-label="x" value={7.5} onValueChange={() => {}} />);
    expect((screen.getByLabelText('x') as HTMLInputElement).value).toBe('7.5');
  });
});
