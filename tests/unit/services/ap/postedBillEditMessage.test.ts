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
  it('names the status, the amount paid, the additional bill and the journal, and when a bill takes effect', () => {
    const msg = postedBillEditRefusal({ invoiceNumber: 'INV-7', status: 'partially_paid', amountPaid: 500 });
    expect(msg).toContain('Supplier invoice INV-7 is partially paid with');
    expect(msg).toContain('if the bill is too high, ask your accountant');
    expect(msg).toContain('an additional bill for the difference, under its own invoice number');
    expect(msg).toContain('a correcting journal by your accountant, not on the supplier control account');
    expect(msg.endsWith('An additional bill takes effect once it is approved.')).toBe(true);
    expect(msg).not.toMatch(/credit|cancel|unapply|re-enter|create_/i);
  });

  it('names the MCP tool only when asked, and never a credit note', () => {
    const msg = postedBillEditRefusal({ invoiceNumber: 'INV-7', status: 'paid', amountPaid: 1150 }, { tools: true });
    expect(msg).toContain('(create_supplier_invoice)');
    expect(msg).not.toMatch(/credit|cancel|unapply/i);
  });

  it('does not offer an additional bill where the bill\'s currency cannot be written', () => {
    const msg = postedBillEditRefusal({ invoiceNumber: 'INV-7', status: 'paid', amountPaid: 0, noAdditionalBill: true }, { tools: true });
    expect(msg).toContain('if the total is wrong, ask your accountant');
    expect(msg).toContain('not on the supplier control account');
    expect(msg).not.toMatch(/additional bill|create_|credit/i);
  });

  it('offers nothing for a bill that is not posted', () => {
    expect(postedBillCorrections('cancelled')).toEqual([]);
    expect(postedBillCorrections('disputed')).toEqual([]);
    expect(postedBillEditRefusal({ invoiceNumber: 'A', status: 'cancelled', amountPaid: 0 }))
      .toBe('Supplier invoice A is cancelled, so it cannot be edited.');
  });
});

describe('a bill awaiting approval, told to the MCP tool', () => {
  it('says it can be edited on its page', () => {
    const facts = { invoiceNumber: 'INV-1', status: 'pending_approval', amountPaid: 0 };
    expect(postedBillEditRefusal(facts, { tools: true })).toBe('Supplier invoice INV-1 is pending approval, so this tool cannot edit it. It can be edited on its page.');
  });
});
