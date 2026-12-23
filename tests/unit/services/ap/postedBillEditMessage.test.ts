/**
 * #1659: the one wording for "this bill cannot be edited, here is how to change it", shared by the
 * detail PUT's 400, MCP update_supplier_invoice's refusal and the detail page's notice.
 */
import { describe, expect, it } from 'vitest';
import { formatMoney } from '@/lib/money/formatMoney';
import {
  postedBillEditHeadline, postedBillEditRefusal, postedBillEditSteps,
} from '@/modules/accounting/services/ap/postedBillEditMessage';

describe('postedBillEditMessage', () => {
  it('a bill with money applied: status, the amount paid and all four steps in order', () => {
    const msg = postedBillEditRefusal({ invoiceNumber: 'INV-7', status: 'partially_paid', amountPaid: 500 });
    expect(msg).toBe(
      `Supplier invoice INV-7 is partially paid with ${formatMoney(500)} paid, so it cannot be edited. To change it: `
      + '1) unapply the payments and credit notes applied to it, 2) cancel the bill, '
      + '3) re-enter it as a new bill with the corrected figures, 4) apply the payments and credit notes to the new bill.',
    );
  });

  it('names the MCP tool for each step when asked', () => {
    const msg = postedBillEditRefusal({ invoiceNumber: 'INV-7', status: 'paid', amountPaid: 1150 }, { tools: true });
    expect(msg).toContain(`is paid with ${formatMoney(1150)} paid`);
    expect(msg).toContain('1) unapply the payments and credit notes applied to it (unapply_supplier_payment, unapply_credit_note)');
    expect(msg).toContain('2) cancel the bill (cancel_supplier_invoice)');
    expect(msg).toContain('3) re-enter it as a new bill with the corrected figures (create_supplier_invoice)');
    expect(msg).toContain('4) apply the payments and credit notes to the new bill (apply_payment_to_supplier_invoice, apply_credit_note)');
  });

  it('an approved bill with nothing applied: cancel and re-enter only', () => {
    expect(postedBillEditSteps({ status: 'approved', amountPaid: 0 })).toEqual(['cancel', 'reenter']);
    expect(postedBillEditSteps({ status: 'approved', amountPaid: 0.004 })).toEqual(['cancel', 'reenter']);
    expect(postedBillEditSteps({ status: 'approved', amountPaid: 0.01 })).toEqual(['unapply', 'cancel', 'reenter', 'reapply']);
    expect(postedBillEditHeadline({ invoiceNumber: 'A', status: 'approved', amountPaid: 0 }))
      .toBe(`Supplier invoice A is approved with ${formatMoney(0)} paid, so it cannot be edited.`);
  });

  it('a cancelled bill is only re-entered', () => {
    expect(postedBillEditSteps({ status: 'cancelled', amountPaid: 0 })).toEqual(['reenter']);
  });
});
