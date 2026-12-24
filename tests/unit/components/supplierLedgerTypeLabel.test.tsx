/** A credit note on the supplier ledger is named as one, in the table and the CSV. */
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SupplierLedgerResults, typeLabel } from '@/components/reports/SupplierLedgerResults';

describe('supplier ledger type label', () => {
  it('reads as words', () => {
    expect(['invoice', 'payment', 'credit_note'].map(typeLabel)).toEqual(['Invoice', 'Payment', 'Credit note']);
  });
});

describe('supplier ledger for a period without movements', () => {
  it('still shows the balance owed', () => {
    const { container } = render(<SupplierLedgerResults ledger={{ supplier_name: 'Bolt', opening_balance: 1036.5, closing_balance: 1036.5, transactions: [] }} />);
    expect(screen.getByText('Opening Balance')).toBeTruthy();
    expect(screen.getByText('Closing Balance')).toBeTruthy();
    expect(container.textContent!.replace(/\u00a0/g, ' ').match(/R\s?1\s?036[.,]50/g)).toHaveLength(2);
  });
});
