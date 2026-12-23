/**
 * #1659: the two corrections the posted-bill refusal offers, walked to the end against a real ledger on a part-paid
 * and on a paid bill. The payment and its allocation must be left as they are.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { sql } from '@/lib/neon';
import { createSupplierInvoice } from '@/modules/accounting/services/ap/supplierInvoiceService';
import { approveSupplierInvoice } from '@/modules/accounting/services/ap/supplierInvoiceWorkflowService';
import { processSupplierPayment } from '@/modules/accounting/services/ap/supplierPaymentWorkflowService';
import { createCreditNote } from '@/modules/accounting/services/ar/creditNoteService';
import { approveCreditNote } from '@/modules/accounting/services/ar/creditNoteApproveService';
import { assertNotProductionDb } from '../helpers/assertNotProductionDb';
import { dropFixture, inTx, seedFixture, type Fixture } from './helpers/l1FifoFixture';

const DATABASE_URL = process.env.DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;
type Row = Record<string, unknown>;
let fx: Fixture;
let seq = 0;

/** An approved R100 bill with `paid` of it paid by one processed payment. */
async function paidBill(paid: number) {
  const number = `PB-${++seq}-${fx.tag}`.slice(0, 50);
  const bill = await inTx(fx, () => createSupplierInvoice(fx.companyId, {
    supplierId: fx.supplierId, invoiceNumber: number, invoiceDate: '2026-05-01',
    items: [{ description: 'Original', quantity: 1, unitPrice: 100 }],
  }, fx.userId));
  await inTx(fx, () => approveSupplierInvoice(fx.companyId, bill.id, fx.userId));
  const [p] = (await sql`
    INSERT INTO supplier_payments (company_id, payment_number, supplier_id, payment_date, total_amount, status,
      payment_method, bank_account_id, created_by)
    VALUES (${fx.companyId}::UUID, ${`PC-${seq}-${fx.tag.slice(-12)}`}, ${fx.supplierId}::UUID, '2026-05-20', ${paid},
      'approved', 'eft', ${fx.bankAccountId}::UUID, ${fx.userId}::UUID)
    RETURNING id`) as Row[];
  await sql`INSERT INTO payment_allocations (payment_id, invoice_id, amount_allocated) VALUES (${String(p!.id)}::UUID, ${bill.id}::UUID, ${paid})`;
  await inTx(fx, () => processSupplierPayment(fx.companyId, String(p!.id), fx.userId));
  return { id: bill.id, number, paymentId: String(p!.id) };
}

const allocation = async (billId: string, paymentId: string) => Number(((await sql`
  SELECT amount_allocated FROM payment_allocations WHERE invoice_id = ${billId}::UUID AND payment_id = ${paymentId}::UUID`) as Row[])[0]?.amount_allocated);

describeIfDb('corrections for a posted bill (#1659)', () => {
  beforeAll(async () => {
    assertNotProductionDb('This test creates and approves supplier bills and credit notes.');
    fx = await seedFixture('PBC', DATABASE_URL!);
  }, 120000);
  afterAll(async () => {
    if (!fx) return;
    await sql`DELETE FROM credit_note_allocations WHERE company_id = ${fx.companyId}::UUID`;
    await sql`DELETE FROM credit_notes WHERE company_id = ${fx.companyId}::UUID`;
    await dropFixture(fx);
  });

  it.each([['part-paid', 40], ['paid', 100]])('a supplier credit note on a %s bill is posted and leaves the payment alone', async (_s, paid) => {
    const b = await paidBill(paid);
    const note = await inTx(fx, () => createCreditNote(fx.companyId, {
      type: 'supplier', supplierId: fx.supplierId, supplierInvoiceId: b.id, creditDate: '2026-05-25',
      reason: 'billed too high', subtotal: 10, taxRate: 0,
    }, fx.userId));
    const posted = await inTx(fx, () => approveCreditNote(fx.companyId, note.id, fx.userId));
    expect(posted.status).not.toBe('draft');
    const [je] = (await sql`SELECT gl_journal_entry_id FROM credit_notes WHERE id = ${note.id}::UUID`) as Row[];
    expect(je!.gl_journal_entry_id).not.toBeNull();
    expect(await allocation(b.id, b.paymentId)).toBe(paid);
  });

  it.each([['part-paid', 40], ['paid', 100]])('an additional bill beside a %s bill is approved and leaves the payment alone', async (_s, paid) => {
    const b = await paidBill(paid);
    const extra = await inTx(fx, () => createSupplierInvoice(fx.companyId, {
      supplierId: fx.supplierId, invoiceNumber: `${b.number}-A`.slice(-50), invoiceDate: '2026-05-25',
      items: [{ description: 'Difference', quantity: 1, unitPrice: 15 }],
    }, fx.userId));
    const approved = await inTx(fx, () => approveSupplierInvoice(fx.companyId, extra.id, fx.userId));
    expect(approved.status).toBe('approved');
    expect(await allocation(b.id, b.paymentId)).toBe(paid);
  });
});
