/**
 * #1659: the one wording for "this bill cannot be edited, here is how to change it", shared by the
 * detail PUT's 400, MCP update_supplier_invoice's refusal and the detail page's notice.
 */
import { describe, expect, it } from 'vitest';
import { formatMoney } from '@/lib/money/formatMoney';
import {
  postedBillEditHeadline, postedBillEditRefusal, postedBillCorrections,
} from '@/modules/accounting/services/ap/postedBillEditMessage';

describe('postedBillEditMessage', () => {
  it('names the status, the amount paid and the corrections that leave payments alone', () => {
    const msg = postedBillEditRefusal({ invoiceNumber: 'INV-7', status: 'partially_paid', amountPaid: 500 });
    expect(msg).toContain('Supplier invoice INV-7 is partially paid with');
    expect(msg).toContain('supplier credit note for the difference');
    expect(msg).toContain('an additional bill for the difference, under its own invoice number');
    expect(msg).toContain('a correcting journal by your accountant');
    expect(msg).not.toMatch(/cancel|unapply|re-enter|create_/i);
  });

  it('names the MCP tools only when asked', () => {
    const msg = postedBillEditRefusal({ invoiceNumber: 'INV-7', status: 'paid', amountPaid: 1150 }, { tools: true });
    expect(msg).toContain('(create_credit_note)');
    expect(msg).toContain('(create_supplier_invoice)');
    expect(msg).not.toMatch(/cancel|unapply/i);
  });

  it('offers nothing for a bill that is not posted', () => {
    expect(postedBillCorrections('cancelled')).toEqual([]);
    expect(postedBillCorrections('disputed')).toEqual([]);
    expect(postedBillEditRefusal({ invoiceNumber: 'A', status: 'cancelled', amountPaid: 0 }))
      .toBe('Supplier invoice A is cancelled, so it cannot be edited.');
  });
});
