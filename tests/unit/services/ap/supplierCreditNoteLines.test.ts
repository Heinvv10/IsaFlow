/** An opening balance bill whose VAT was never claimed is credited with No VAT. */
import { describe, expect, it } from 'vitest';
import { priceSupplierCreditLines } from '@/modules/accounting/services/ap/supplierCreditNoteLines';

const line = (vatType: string) => [{ description: 'Return', quantity: 1, unitPrice: 100, vatType }];

describe('priceSupplierCreditLines', () => {
  it('accepts no_vat and adds no VAT', () => {
    expect(priceSupplierCreditLines(line('no_vat'), '2026-06-10')).toMatchObject({ subtotal: 100, vat: 0, total: 100 });
  });
  it('still refuses an unknown type', () => {
    expect(priceSupplierCreditLines(line('banana'), '2026-06-10')).toHaveProperty('error');
  });
});
