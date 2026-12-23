/**
 * A supplier credit note lowers what the person was told it would: the bill it names and no other, or, naming none, exactly the
 * bills the preview listed. A bill it cannot credit correctly is refused with nothing written.
 *
 * Disposable databases only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from '@/lib/neon';
import { createSupplierInvoice } from '@/modules/accounting/services/ap/supplierInvoiceService';
import { cancelSupplierInvoice } from '@/modules/accounting/services/ap/supplierInvoiceCancelFlow';
import { approveSupplierInvoice } from '@/modules/accounting/services/ap/supplierInvoiceWorkflowService';
import { createCreditNote } from '@/modules/accounting/services/ar/creditNoteService';
import { approveCreditNote } from '@/modules/accounting/services/ar/creditNoteApproveService';
import { createJournalEntry, postJournalEntry, reverseJournalEntry } from '@/modules/accounting/services/gl/journalEntryService';
import { approveCreditNoteTool } from '@/lib/mcp/tools/writeCreditNotes';
import type { McpToolContext } from '@/lib/mcp/types';
import supplierCreditNotesRoute from '../../pages/api/accounting/supplier-credit-notes';
import { createAndPostAsPreviewed, previewSupplierCredit } from '@/modules/accounting/services/ap/supplierCreditNotePreview';
import { isDisposableDb } from '../helpers/assertDisposableDb';
import { billState, dropFixture, dropFixtureMember, inTx, seedBill, seedFixture, seedFixtureMember, seedSupplier, type Fixture } from './helpers/l1FifoFixture';

// The route's handler itself, inside this file's own request transaction.
vi.mock('@/lib/auth', async (orig) => ({ ...(await orig<object>()), withAuth: (fn: unknown) => fn, withWriteAccess: (fn: unknown) => fn }));
vi.mock('@/lib/auth/withCsrf', () => ({ withCsrf: (fn: unknown) => fn }));

const describeIfDisposable = isDisposableDb() ? describe : describe.skip;
type Row = Record<string, unknown>;
let fx: Fixture;
let other: Fixture;
let seq = 0;
let expenseId = '';

/** An approved, posted bill (no VAT) on its own expense account. */
async function bill(supplierId: string, amount: number, date = '2026-06-01'): Promise<string> {
  const created = await inTx(fx, () => createSupplierInvoice(fx.companyId, {
    supplierId, invoiceNumber: `CHB${++seq}-${fx.tag}`.slice(0, 50), invoiceDate: date, taxRate: 0,
    items: [{ description: 'Line', quantity: 1, unitPrice: amount, taxRate: 0, glAccountId: expenseId }],
  }, fx.userId));
  await inTx(fx, () => approveSupplierInvoice(fx.companyId, created.id, fx.userId));
  return created.id;
}
const input = (supplierId: string, billId: string | undefined, subtotal: number) => ({
  type: 'supplier' as const, supplierId, supplierInvoiceId: billId, creditDate: '2026-06-10', subtotal, taxRate: 0,
  ...(billId ? {} : { glAccountId: expenseId }),
});
const notesOf = async (supplierId: string): Promise<number> => Number(((await sql`
  SELECT COUNT(*) AS n FROM credit_notes WHERE company_id = ${fx.companyId}::UUID AND supplier_id = ${supplierId}::UUID`) as Row[])[0]!.n);
const paid = async (id: string) => (await billState(fx, id)).amountPaid;
const post = (supplierId: string, billId: string | undefined, subtotal: number, expected?: { invoiceId: string; amount: number }[],
  glAccountId?: string) => inTx(fx, () => createAndPostAsPreviewed(fx.companyId, fx.userId,
  { ...input(supplierId, billId, subtotal), ...(glAccountId ? { glAccountId } : {}) }, expected));
const later = () => new Promise<'waiting'>((r) => setTimeout(() => r('waiting'), 700));

describeIfDisposable('supplier credit note: the chosen bill, or what was shown', () => {
  beforeAll(async () => {
    fx = await seedFixture('cnbill', process.env.DATABASE_URL!);
    other = await seedFixture('cnbill2', process.env.DATABASE_URL!);
    await seedFixtureMember(fx);
    expenseId = String(((await sql`
      INSERT INTO gl_accounts (company_id, account_code, account_name, account_type, normal_balance, is_active)
      VALUES (${fx.companyId}::UUID, '5999', ${`Own ${fx.tag}`}, 'expense', 'debit', true) RETURNING id`) as Row[])[0]!.id);
  });
  afterAll(async () => {
    if (!fx) return;
    const c = fx.companyId;
    await sql`DELETE FROM credit_note_expense_allocations WHERE company_id = ${c}::UUID`;
    await sql`DELETE FROM credit_note_allocations WHERE credit_note_id IN (SELECT id FROM credit_notes WHERE company_id = ${c}::UUID)`;
    await sql`DELETE FROM credit_notes WHERE company_id = ${c}::UUID`;
    await sql`DELETE FROM supplier_invoice_items WHERE supplier_invoice_id IN (SELECT id FROM supplier_invoices WHERE company_id = ${c}::UUID)`;
    await dropFixtureMember(fx);
    await dropFixture(fx);
    await dropFixture(other);
  });

  it('lowers the named bill only, on its own account; an older open bill keeps its amount and the rest stays on account', async () => {
    const s = await seedSupplier(fx, 'part');
    const older = await bill(s, 100, '2026-05-01');
    const named = await bill(s, 60);
    const shown = await inTx(fx, () => previewSupplierCredit(fx.companyId, s, named, 90));
    expect(shown.application.map((a) => [a.invoiceId, a.amount])).toEqual([[named, 60]]);
    expect(shown.remainder).toBe(30);
    await expect(post(s, named, 90, shown.application)).rejects.toThrow(/can still take/);
    const result = await post(s, named, 90, shown.application, expenseId);
    expect('posted' in result).toBe(true);
    expect(await paid(named)).toBe(60);
    expect(await paid(older)).toBe(0);
    // Every expense leg, the excess included: all on the account the note names.
    const credits = (await sql`
      SELECT jl.gl_account_id, SUM(jl.credit)::FLOAT8 AS credit FROM credit_notes cn
      JOIN gl_journal_lines jl ON jl.journal_entry_id = cn.gl_journal_entry_id
      WHERE cn.company_id = ${fx.companyId}::UUID AND cn.supplier_id = ${s}::UUID AND jl.credit > 0 GROUP BY 1`) as Row[];
    expect(credits.map((r) => [String(r.gl_account_id), r.credit])).toEqual([[expenseId, 90]]);
  });

  it('a paid named bill takes nothing and no other bill does', async () => {
    const s = await seedSupplier(fx, 'paid');
    const older = await bill(s, 100, '2026-05-01');
    const named = await bill(s, 60);
    await sql`UPDATE supplier_invoices SET amount_paid = total_amount, status = 'paid' WHERE id = ${named}::UUID AND company_id = ${fx.companyId}::UUID`;
    await post(s, named, 40, []);
    expect(await paid(older)).toBe(0);
    expect(await paid(named)).toBe(60);
  });

  it('refuses when the open bills changed since the preview, leaving no note and no change even when the transaction commits', async () => {
    const s = await seedSupplier(fx, 'stale');
    const first = await bill(s, 100, '2026-05-01');
    const shown = await inTx(fx, () => previewSupplierCredit(fx.companyId, s, null, 50));
    const earlier = await bill(s, 30, '2026-04-01');
    const refused = await inTx(fx, async () => {
      try {
        await createAndPostAsPreviewed(fx.companyId, fx.userId, input(s, undefined, 50), shown.application);
        return '';
      } catch (err) { return (err as Error).message; }
    });
    expect(refused).toContain('look again');
    expect(await notesOf(s)).toBe(0);
    expect([await paid(first), await paid(earlier)]).toEqual([0, 0]);
    const again = await inTx(fx, () => previewSupplierCredit(fx.companyId, s, null, 50));
    await post(s, undefined, 50, again.application);
    expect([await paid(earlier), await paid(first)]).toEqual([30, 20]);
  });

  it.each([
    ['reverse-charge', /reverse-charge/i, async (id: string) => { await sql`UPDATE supplier_invoices SET is_drc = true WHERE id = ${id}::UUID`; }],
    ['foreign-currency', /currency/i, async (id: string) => {
      // The bill predates the currency switch being off.
      await sql`UPDATE companies SET fx_documents_enabled = true WHERE id = ${fx.companyId}::UUID`;
      await sql`UPDATE supplier_invoices SET currency_code = 'USD' WHERE id = ${id}::UUID`;
    }],
  ])('refuses a %s bill at create, and a draft made before at post', async (kind, sentence, change) => {
    const s = await seedSupplier(fx, kind);
    const named = await bill(s, 100);
    const draft = await inTx(fx, () => createCreditNote(fx.companyId, input(s, named, 10), fx.userId));
    await change(named);
    await expect(inTx(fx, () => createCreditNote(fx.companyId, input(s, named, 10), fx.userId))).rejects.toThrow(sentence);
    await expect(inTx(fx, () => approveCreditNote(fx.companyId, draft.id, fx.userId))).rejects.toThrow(/Cancel this draft/);
    expect(await notesOf(s)).toBe(1);
    expect(await paid(named)).toBe(0);
  });

  it('refuses a bill with no posted journal', async () => {
    const s = await seedSupplier(fx, 'nojournal');
    const named = await seedBill(fx, { number: 'NOJ', date: '2026-06-01', total: 100, supplierId: s });
    await expect(inTx(fx, () => createCreditNote(fx.companyId, input(s, named, 10), fx.userId))).rejects.toThrow(/ask your accountant/);
    expect(await notesOf(s)).toBe(0);
  });

  it('refuses another supplier\'s bill and another company\'s bill', async () => {
    const s = await seedSupplier(fx, 'mine');
    const theirs = await bill(await seedSupplier(fx, 'theirs'), 100);
    const elsewhere = await seedBill(other, { number: 'ELSE', date: '2026-06-01', total: 100 });
    for (const id of [theirs, elsewhere]) {
      await expect(inTx(fx, () => createCreditNote(fx.companyId, input(s, id, 10), fx.userId))).rejects.toThrow();
    }
    expect(await notesOf(s)).toBe(0);
  });

  it('refuses a deleted bill, a status that is not in the books and a reversed journal, and does not offer the reversed one', async () => {
    const s = await seedSupplier(fx, 'dead');
    const [deleted, cancelled, reversed] = [await bill(s, 10), await bill(s, 20), await bill(s, 30)];
    await sql`UPDATE supplier_invoices SET deleted_at = NOW() WHERE id = ${deleted}::UUID AND company_id = ${fx.companyId}::UUID`;
    await sql`UPDATE supplier_invoices SET status = 'draft' WHERE id = ${cancelled}::UUID AND company_id = ${fx.companyId}::UUID`;
    const [row] = (await sql`SELECT gl_journal_entry_id AS je FROM supplier_invoices WHERE id = ${reversed}::UUID`) as Row[];
    await inTx(fx, () => reverseJournalEntry(fx.companyId, String(row!.je), fx.userId));
    for (const [id, why] of [[deleted, /was deleted/], [cancelled, /is .?draft/], [reversed, /reversed or not posted/]] as const) {
      await expect(inTx(fx, () => createCreditNote(fx.companyId, input(s, id, 5), fx.userId))).rejects.toThrow(why);
    }
    const shown = await inTx(fx, () => previewSupplierCredit(fx.companyId, s, null, 5));
    expect(shown.bills.map((b) => b.id)).toEqual([]);
  });

  it('a cancel that has the bill first makes the posting wait, then refuse', async () => {
    const s = await seedSupplier(fx, 'cancel-first');
    const named = await bill(s, 100);
    const note = await inTx(fx, () => createCreditNote(fx.companyId, input(s, named, 40), fx.userId));
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let cancelled!: () => void;
    const didCancel = new Promise<void>((r) => { cancelled = r; });
    const cancel = inTx(fx, async () => { await cancelSupplierInvoice(fx.companyId, named, fx.userId); cancelled(); await held; });
    await didCancel;
    const posting = inTx(fx, () => approveCreditNote(fx.companyId, note.id, fx.userId, { autoApply: 'none' }));
    posting.catch(() => undefined);
    expect(await Promise.race([posting.then(() => 'done', () => 'done'), later()])).toBe('waiting');
    release();
    await cancel;
    await expect(posting).rejects.toThrow(/is cancelled/);
  });

  it('a posting that has the bill first makes the cancel wait until the note is in the books', async () => {
    const s = await seedSupplier(fx, 'post-first');
    const named = await bill(s, 100);
    const note = await inTx(fx, () => createCreditNote(fx.companyId, input(s, named, 40), fx.userId));
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let posted!: () => void;
    const didPost = new Promise<void>((r) => { posted = r; });
    const posting = inTx(fx, async () => { await approveCreditNote(fx.companyId, note.id, fx.userId, { autoApply: 'none' }); posted(); await held; });
    await didPost;
    const cancel = inTx(fx, () => cancelSupplierInvoice(fx.companyId, named, fx.userId));
    const outcome = cancel.then(() => 'done', () => 'done');
    expect(await Promise.race([outcome, later()])).toBe('waiting');
    release();
    await posting;
    await outcome;
  });

  it('an opening balance of R115 credited by R23 with VAT: the supplier goes down by 23, input VAT by 3, the chosen account by 20', async () => {
    const s = await seedSupplier(fx, 'takeon');
    const named = await seedBill(fx, { number: 'TAKEON', date: '2026-06-01', total: 115, supplierId: s });
    const accounts = (await sql`
      SELECT id, account_code FROM gl_accounts WHERE company_id = ${fx.companyId}::UUID AND account_code IN ('2100', '1140')`) as Row[];
    const code = (c: string) => String(accounts.find((a) => a.account_code === c)!.id);
    const equity = String(((await sql`
      INSERT INTO gl_accounts (company_id, account_code, account_name, account_type, account_subtype, normal_balance, is_active)
      VALUES (${fx.companyId}::UUID, '3900', ${`OBE ${fx.tag}`}, 'equity', 'opening_balance_equity', 'credit', true) RETURNING id`) as Row[])[0]!.id);
    await inTx(fx, async () => {
      const je = await createJournalEntry(fx.companyId, { entryDate: '2026-06-01', description: 'Take-on', source: 'auto_migration',
        lines: [{ glAccountId: equity, debit: 115, credit: 0 }, { glAccountId: code('2100'), debit: 0, credit: 115 }] }, fx.userId);
      await postJournalEntry(fx.companyId, je.id, fx.userId);
      await sql`UPDATE supplier_invoices SET gl_journal_entry_id = ${je.id}::UUID WHERE id = ${named}::UUID AND company_id = ${fx.companyId}::UUID`;
    });
    const credit = { type: 'supplier' as const, supplierId: s, supplierInvoiceId: named, creditDate: '2026-06-10', subtotal: 20 };
    await expect(inTx(fx, () => createCreditNote(fx.companyId, { ...credit, taxAmount: 3 }, fx.userId))).rejects.toThrow(/opening balance/);
    await expect(inTx(fx, () => createCreditNote(fx.companyId, { ...credit, glAccountId: expenseId }, fx.userId))).rejects.toThrow(/its VAT is not known/);
    const draft = await inTx(fx, () => createCreditNote(fx.companyId, { ...credit, glAccountId: expenseId, taxRate: 15, taxAmount: 3 }, fx.userId));
    await inTx(fx, () => approveCreditNote(fx.companyId, draft.id, fx.userId));
    const lines = (await sql`
      SELECT jl.gl_account_id, (jl.debit - jl.credit)::float AS net FROM credit_notes cn
      JOIN gl_journal_lines jl ON jl.journal_entry_id = cn.gl_journal_entry_id
      WHERE cn.id = ${draft.id}::UUID AND cn.company_id = ${fx.companyId}::UUID`) as Row[];
    expect(Object.fromEntries(lines.map((l) => [String(l.gl_account_id), Number(l.net)])))
      .toEqual({ [code('2100')]: 23, [code('1140')]: -3, [expenseId]: -20 });
    expect(await paid(named)).toBe(23);
  });

  it('an opening balance caps VAT at the standard-rate share of the note, or at what the bill itself carries', async () => {
    const s = await seedSupplier(fx, 'takeon-vat');
    const equity = String(((await sql`SELECT id FROM gl_accounts WHERE company_id = ${fx.companyId}::UUID AND account_code = '3900'`) as Row[])[0]!.id);
    const control = String(((await sql`SELECT id FROM gl_accounts WHERE company_id = ${fx.companyId}::UUID AND account_code = '2100'`) as Row[])[0]!.id);
    const takeOn = async (number: string, headerVat: number) => {
      const id = await seedBill(fx, { number, date: '2026-06-01', total: 115, supplierId: s });
      await sql`UPDATE supplier_invoices SET tax_amount = ${headerVat}, subtotal = ${115 - headerVat} WHERE id = ${id}::UUID AND company_id = ${fx.companyId}::UUID`;
      await inTx(fx, async () => {
        const je = await createJournalEntry(fx.companyId, { entryDate: '2026-06-01', description: 'Take-on', source: 'auto_migration',
          lines: [{ glAccountId: equity, debit: 115, credit: 0 }, { glAccountId: control, debit: 0, credit: 115 }] }, fx.userId);
        await postJournalEntry(fx.companyId, je.id, fx.userId);
        await sql`UPDATE supplier_invoices SET gl_journal_entry_id = ${je.id}::UUID WHERE id = ${id}::UUID AND company_id = ${fx.companyId}::UUID`;
      });
      return id;
    };
    const credit = (bill: string, subtotal: number, taxAmount: number) => inTx(fx, () => createCreditNote(fx.companyId,
      { type: 'supplier', supplierId: s, supplierInvoiceId: bill, creditDate: '2026-06-10', glAccountId: expenseId, subtotal, taxRate: 15, taxAmount }, fx.userId));
    const bare = await takeOn('TAKEON-BARE', 0);
    await expect(credit(bare, 19, 4)).rejects.toThrow(/Lower the VAT/);
    await expect(credit(bare, 20, 3)).resolves.toBeDefined();
    const carrying = await takeOn('TAKEON-VAT', 2);
    await expect(credit(carrying, 20, 3)).rejects.toThrow(/Lower the VAT/);
    await expect(credit(carrying, 20, 2)).resolves.toBeDefined();
  });

  it('notes that are all excess cannot each take the VAT the bill has left', async () => {
    const s = await seedSupplier(fx, 'leftover-vat');
    const named = await seedBill(fx, { number: 'LEFTVAT', date: '2026-06-01', total: 115, supplierId: s });
    await sql`UPDATE supplier_invoices SET subtotal = 100, tax_amount = 15 WHERE id = ${named}::UUID AND company_id = ${fx.companyId}::UUID`;
    await inTx(fx, async () => {
      const lines = (await sql`SELECT id, account_code FROM gl_accounts WHERE company_id = ${fx.companyId}::UUID AND account_code IN ('2100', '1140', '5999')`) as Row[];
      const id = (c: string) => String(lines.find((l) => l.account_code === c)!.id);
      const je = await createJournalEntry(fx.companyId, { entryDate: '2026-06-01', description: 'Bill', source: 'manual',
        lines: [{ glAccountId: id('5999'), debit: 100, credit: 0 }, { glAccountId: id('1140'), debit: 15, credit: 0 },
          { glAccountId: id('2100'), debit: 0, credit: 115 }] }, fx.userId);
      await postJournalEntry(fx.companyId, je.id, fx.userId);
      await sql`UPDATE supplier_invoices SET gl_journal_entry_id = ${je.id}::UUID WHERE id = ${named}::UUID AND company_id = ${fx.companyId}::UUID`;
    });
    const credit = async (subtotal: number, taxAmount: number) => {
      const note = await inTx(fx, () => createCreditNote(fx.companyId, { type: 'supplier', supplierId: s, supplierInvoiceId: named,
        creditDate: '2026-06-10', glAccountId: expenseId, subtotal, taxRate: 15, taxAmount }, fx.userId));
      await inTx(fx, () => approveCreditNote(fx.companyId, note.id, fx.userId));
    };
    await credit(100, 0); // takes the whole net, none of the VAT
    await credit(10, 16.5); // all excess: its own 1.50 and the 15.00 the bill has left
    await expect(credit(10, 16.5)).rejects.toThrow(/Lower the VAT/);
  });

  it('a create-and-post an approval rule holds, sent again under the same key, keeps one draft', async () => {
    const s = await seedSupplier(fx, 'held');
    const held = await bill(s, 100);
    await sql`INSERT INTO approval_enforcement (company_id, document_type, enabled_by) VALUES (${fx.companyId}::UUID, 'supplier_credit_note', ${fx.userId}::UUID)`;
    await sql`INSERT INTO approval_rules (id, company_id, name, document_type, condition_field, condition_operator, condition_value, approver_role, is_active)
      VALUES (${crypto.randomUUID()}::UUID, ${fx.companyId}::UUID, 'held', 'supplier_credit_note', 'amount', 'any', 0, 'owner', true)`;
    try {
      const key = crypto.randomUUID();
      const extra = { supplierInvoiceId: held, expectedApplication: [{ invoiceId: held, amount: 40 }] };
      expect([await restPost(s, extra, key), await restPost(s, extra, key)]).toEqual([409, 409]);
      expect(await notesOf(s)).toBe(1);
    } finally {
      await sql`DELETE FROM approval_enforcement WHERE company_id = ${fx.companyId}::UUID AND document_type = 'supplier_credit_note'`;
      await sql`DELETE FROM approval_rules WHERE company_id = ${fx.companyId}::UUID AND name = 'held'`;
    }
  });

  it('a bill settled in full before the move has no journal: it is refused, and a note without a bill stays on the account', async () => {
    const s = await seedSupplier(fx, 'settled');
    const settled = await seedBill(fx, { number: 'SET', date: '2026-05-01', total: 115, status: 'paid', supplierId: s });
    await sql`UPDATE supplier_invoices SET amount_paid = total_amount WHERE id = ${settled}::UUID AND company_id = ${fx.companyId}::UUID`;
    await expect(inTx(fx, () => createCreditNote(fx.companyId, input(s, settled, 10), fx.userId))).rejects.toThrow(/without naming a bill/);
    const shown = await inTx(fx, () => previewSupplierCredit(fx.companyId, s, null, 23));
    expect([shown.application, shown.remainder]).toEqual([[], 23]);
    const result = await inTx(fx, () => createAndPostAsPreviewed(fx.companyId, fx.userId,
      { ...input(s, undefined, 20), taxAmount: 3 }, shown.application));
    expect('posted' in result).toBe(true);
    expect(await paid(settled)).toBe(115);
  });

  /** POST /api/accounting/supplier-credit-notes, creating and posting a note that names no bill. */
  async function restPost(supplierId: string, extra: Record<string, unknown>, key?: string): Promise<number> {
    let status = 0;
    const res = { statusCode: 200, setHeader: () => res, getHeader: () => undefined,
      status: (c: number) => { status = c; res.statusCode = c; return res; }, json: () => res, end: () => res };
    const req = { method: 'POST', url: '/api/accounting/supplier-credit-notes', headers: key ? { 'idempotency-key': key } : {}, query: {}, companyId: fx.companyId, user: { id: fx.userId },
      body: { supplierId, glAccountId: expenseId, creditDate: '2026-06-10', submitAction: 'post',
        lineItems: [{ description: 'Return', quantity: 1, unitPrice: 40, vatType: 'exempt' }], ...extra } };
    await inTx(fx, () => (supplierCreditNotesRoute as unknown as (a: unknown, b: unknown) => Promise<void>)(req, res));
    return status;
  }

  it('the preview shows the journal posting then writes, account for account, with an excess', async () => {
    const s = await seedSupplier(fx, 'shown');
    const named = await bill(s, 60);
    const figures = { net: 90, vat: 0, glAccountId: expenseId, creditDate: '2026-06-10' };
    const shown = await inTx(fx, () => previewSupplierCredit(fx.companyId, s, named, 90, 'fifo', figures));
    await post(s, named, 90, shown.application, expenseId);
    const written = (await sql`
      SELECT a.account_code, jl.debit::FLOAT8 AS debit, jl.credit::FLOAT8 AS credit FROM credit_notes cn
      JOIN gl_journal_lines jl ON jl.journal_entry_id = cn.gl_journal_entry_id
      JOIN gl_accounts a ON a.id = jl.gl_account_id AND a.company_id = jl.company_id
      WHERE cn.company_id = ${fx.companyId}::UUID AND cn.supplier_id = ${s}::UUID`) as Row[];
    const sorted = (rows: string[]) => [...rows].sort();
    expect(sorted(shown.posting!.map((l) => `${l.accountCode} ${l.debit} ${l.credit}`)))
      .toEqual(sorted(written.map((r) => `${String(r.account_code)} ${Number(r.debit)} ${Number(r.credit)}`)));
  });

  it('a resend under the same key books one note, for a paid bill and for a credit kept on account', async () => {
    const s = await seedSupplier(fx, 'resend');
    const settled = await bill(s, 100);
    await sql`UPDATE supplier_invoices SET amount_paid = total_amount, status = 'paid' WHERE id = ${settled}::UUID AND company_id = ${fx.companyId}::UUID`;
    const onBill = { supplierInvoiceId: settled, expectedApplication: [] };
    const kept = { autoApply: 'none', expectedApplication: [] };
    const [k1, k2] = [crypto.randomUUID(), crypto.randomUUID()];
    expect([await restPost(s, onBill, k1), await restPost(s, onBill, k1)]).toEqual([201, 201]);
    expect(await notesOf(s)).toBe(1);
    expect([await restPost(s, kept, k2), await restPost(s, kept, k2)]).toEqual([201, 201]);
    expect(await notesOf(s)).toBe(2);
  });

  it('REST: autoApply none keeps the credit on account; missing lowers the oldest open bill; a typo is refused', async () => {
    const s = await seedSupplier(fx, 'rest');
    const open = await bill(s, 100);
    expect(await restPost(s, { autoApply: 'off' })).toBe(400);
    expect(await notesOf(s)).toBe(0);
    expect(await restPost(s, { autoApply: 'none', expectedApplication: [] })).toBe(201);
    expect(await paid(open)).toBe(0);
    expect(await restPost(s, {})).toBe(201);
    expect(await paid(open)).toBe(40);
  });

  it('MCP approve_credit_note: auto_apply none keeps the credit on account', async () => {
    const s = await seedSupplier(fx, 'mcp');
    const open = await bill(s, 100);
    const draft = await inTx(fx, () => createCreditNote(fx.companyId, input(s, undefined, 40), fx.userId));
    const ctx = { companyId: fx.companyId, userId: fx.userId, tokenJti: 'jti', companyRole: 'owner', scopes: ['write:invoices'] } as unknown as McpToolContext;
    const out = await inTx(fx, () => approveCreditNoteTool.handler({ credit_note_id: draft.id, auto_apply: 'none', idempotency_key: 'keep' }, ctx));
    expect(out.isError, out.content[0]!.text).toBeFalsy();
    expect(await paid(open)).toBe(0);
  });
});
