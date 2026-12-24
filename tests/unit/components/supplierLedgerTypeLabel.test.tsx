/** A credit note on the supplier ledger is named as one, in the table and the CSV. */
import { describe, expect, it } from 'vitest';
import { typeLabel } from '@/components/reports/SupplierLedgerResults';

describe('supplier ledger type label', () => {
  it('reads as words', () => {
    expect(['invoice', 'payment', 'credit_note'].map(typeLabel)).toEqual(['Invoice', 'Payment', 'Credit note']);
  });
});
