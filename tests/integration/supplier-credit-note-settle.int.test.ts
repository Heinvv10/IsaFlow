/**
 * The last cents of VAT on a bill: settled before approval and never after it, full credits typed any way, opening balances
 * credited once, and a retry that finds its own draft.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from '@/lib/neon';
import { createSupplierInvoice } from '@/modules/accounting/services/ap/supplierInvoiceService';
import { approveSupplierInvoice } from '@/modules/accounting/services/ap/supplierInvoiceWorkflowService';
import { createCreditNote } from '@/modules/accounting/services/ar/creditNoteService';
import { approveCreditNote } from '@/modules/accounting/services/ar/creditNoteApproveService';
import { cancelCreditNote } from '@/modules/accounting/services/ar/creditNoteCancelService';
import { reverseJournalEntry } from '@/modules/accounting/services/gl/journalEntryPostingService';
import { cancelDraftCreditNote } from '@/modules/accounting/services/ar/creditNoteDraftCancelService';
import { requestApproval } from '@/modules/accounting/services/gl/approvalDocuments';
import { decideRequest } from '@/modules/accounting/services/gl/approvalService';
import { createCreditNoteTool } from '@/lib/mcp/tools/writeCreditNotes';
import { bulkApproveCreditNotesTool } from '@/lib/mcp/tools/writeBulkApproveCreditNotes';
import type { McpToolContext } from '@/lib/mcp/types';
import route from '../../pages/api/accounting/supplier-credit-notes';
import { isDisposableDb } from '../helpers/assertDisposableDb';
import { dropFixture, dropFixtureMember, inTx, seedBill, seedFixture, seedFixtureMember, seedSupplier, type Fixture } from './helpers/l1FifoFixture';

vi.mock('@/lib/auth', async (orig) => ({ ...(await orig<object>()), withAuth: (fn: unknown) => fn, withWriteAccess: (fn: unknown) => fn }));
vi.mock('@/lib/auth/withAuth', async (orig) => ({ ...(await orig<object>()), withWriteAccess: (fn: unknown) => fn }));
vi.mock('@/lib/auth/withCsrf', () => ({ withCsrf: (fn: unknown) => fn }));
vi.mock('@/lib/auth/impersonationGuard', async (orig) => ({ ...(await orig<object>()), assertNotImpersonating: async () => undefined }));

const describeIfDisposable = describe.skipIf(!isDisposableDb());

type Row = Record<string, unknown>;
let fx: Fixture;
let seq = 0;
let expenseId = '';

/** A request transaction as the signed-in owner, which the approval functions ask for. */
const asUser = <T,>(run: () => Promise<T>): Promise<T> => inTx(fx, async () => {
  await sql`SELECT set_config('request.jwt.claims', ${JSON.stringify({ sub: fx.userId, role: 'authenticated', session_id: crypto.randomUUID() })}, true),
    set_config('app.current_company_id', ${fx.companyId}, true)`;
  return run();
});

const mcp = () => ({ companyId: fx.companyId, userId: fx.userId, tokenJti: 'jti', companyRole: 'owner', scopes: ['write:invoices'] }) as unknown as McpToolContext;

/** An approved, posted bill of one line per amount, at 15% VAT. */
async function bill(supplierId: string, ...amounts: number[]): Promise<string> {
  const created = await asUser(() => createSupplierInvoice(fx.companyId, { supplierId, invoiceNumber: `SET${++seq}-${fx.tag}`.slice(0, 50),
    invoiceDate: '2026-06-01', taxRate: 15,
    items: amounts.map((unitPrice) => ({ description: 'Line', quantity: 1, unitPrice, taxRate: 15, glAccountId: expenseId })) }, fx.userId));
  await asUser(() => approveSupplierInvoice(fx.companyId, created.id, fx.userId));
  return created.id;
}
const billVat = async (id: string) => Number(((await sql`SELECT tax_amount FROM supplier_invoices WHERE id = ${id}::UUID`) as Row[])[0]!.tax_amount);
const draft = (s: string, billId: string, net: number, extra: Record<string, unknown> = {}) => asUser(() => createCreditNote(fx.companyId,
  { type: 'supplier', supplierId: s, supplierInvoiceId: billId, creditDate: '2026-06-10', subtotal: net, taxRate: 15, ...extra }, fx.userId));
const post = (id: string) => asUser(() => approveCreditNote(fx.companyId, id, fx.userId));
const figures = async (id: string) => {
  const [r] = (await sql`SELECT tax_amount, total_amount, status FROM credit_notes WHERE id = ${id}::UUID`) as Row[];
  return [Number(r!.tax_amount), Number(r!.total_amount), r!.status === 'draft' ? 'draft' : 'posted'];
};

async function rest(method: 'GET' | 'POST', body: Record<string, unknown>, query: Record<string, string> = {}) {
  let status = 0;
  let text = '';
  const res = { statusCode: 200, setHeader: () => res, getHeader: () => undefined,
    status: (c: number) => { status = c; res.statusCode = c; return res; }, json: (b: unknown) => { text = JSON.stringify(b); return res; }, end: () => res };
  const req = { method, url: '/api/accounting/supplier-credit-notes', headers: {}, query, companyId: fx.companyId, user: { id: fx.userId }, body };
  await asUser(() => (route as unknown as (a: unknown, b: unknown) => Promise<void>)(req, res));
  return { status, text };
}
const lines = (...amounts: number[]) => amounts.map((unitPrice) => ({ description: 'Part', quantity: 1, unitPrice, vatType: 'standard' }));
const postLines = (supplierId: string, supplierInvoiceId: string, ...amounts: number[]) =>
  rest('POST', { supplierId, supplierInvoiceId, creditDate: '2026-06-10', submitAction: 'post', lineItems: lines(...amounts) });

const submit = (id: string) => asUser(() => requestApproval(fx.companyId, { documentType: 'supplier_credit_note', documentId: id, requestedBy: fx.userId }));
async function approveRequestOf(id: string): Promise<void> {
  const request = await submit(id);
  const [d] = (await sql`SELECT approval_document_digest(${fx.companyId}::UUID, 'supplier_credit_note', ${id}::UUID) AS digest`) as Row[];
  await asUser(() => decideRequest(fx.companyId, request.id, 'approved', fx.userId, undefined, String(d!.digest)));
}
async function withApprovals(run: () => Promise<void>): Promise<void> {
  await sql`INSERT INTO approval_enforcement (company_id, document_type, enabled_by) VALUES (${fx.companyId}::UUID, 'supplier_credit_note', ${fx.userId}::UUID)`;
  await sql`INSERT INTO approval_rules (id, company_id, name, document_type, condition_field, condition_operator, condition_value, approver_role, is_active)
    VALUES (${crypto.randomUUID()}::UUID, ${fx.companyId}::UUID, 'settle', 'supplier_credit_note', 'amount', 'any', 0, 'owner', true)`;
  try {
    await run();
  } finally {
    await sql`DELETE FROM approval_enforcement WHERE company_id = ${fx.companyId}::UUID AND document_type = 'supplier_credit_note'`;
    await sql`UPDATE approval_rules SET is_active = false WHERE company_id = ${fx.companyId}::UUID AND name = 'settle'`;
  }
}

describeIfDisposable('supplier credit note: the last cents of VAT', () => {
  beforeAll(async () => {
    fx = await seedFixture('cnsettle', process.env.DATABASE_URL!);
    await seedFixtureMember(fx);
    expenseId = String(((await sql`
      INSERT INTO gl_accounts (company_id, account_code, account_name, account_type, normal_balance, is_active)
      VALUES (${fx.companyId}::UUID, '5999', ${`Own ${fx.tag}`}, 'expense', 'debit', true) RETURNING id`) as Row[])[0]!.id);
  });
  afterAll(async () => {
    if (!fx) return;
    const c = fx.companyId;
    await sql`DELETE FROM approval_requests WHERE company_id = ${c}::UUID`;
    await sql`DELETE FROM approval_rules WHERE company_id = ${c}::UUID AND document_type = 'supplier_credit_note'`;
    await sql`DELETE FROM credit_note_expense_allocations WHERE company_id = ${c}::UUID`;
    await sql`DELETE FROM credit_note_allocations WHERE credit_note_id IN (SELECT id FROM credit_notes WHERE company_id = ${c}::UUID)`;
    await sql`DELETE FROM credit_notes WHERE company_id = ${c}::UUID`;
    await sql`DELETE FROM supplier_invoice_items WHERE supplier_invoice_id IN (SELECT id FROM supplier_invoices WHERE company_id = ${c}::UUID)`;
    await sql`DELETE FROM audit_log WHERE user_id::TEXT = ${fx.userId}`;
    await dropFixtureMember(fx);
    await dropFixture(fx);
  });

  it('an approved note whose VAT must move is refused by name, keeps its figures, and posts after a new approval', async () => {
    const s = await seedSupplier(fx, 'approved');
    const named = await bill(s, 99.9);
    await withApprovals(async () => {
      const [a, b, c] = [await draft(s, named, 33.3), await draft(s, named, 33.3), await draft(s, named, 33.3)];
      for (const d of [a, b, c]) await approveRequestOf(d.id);
      await post(a.id);
      await post(b.id);
      expect((await rest('GET', {}, { id: c.id })).text).toContain('"state":"stale"');
      const dry = await asUser(() => bulkApproveCreditNotesTool.handler({ credit_note_ids: [c.id], dry_run: true, idempotency_key: 'd' }, mcp()));
      expect(dry.content[0]!.text).toContain('Submit it for approval again');
      await expect(post(c.id)).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED', message: expect.stringMatching(/R\s4\.99/) });
      expect(await figures(c.id)).toEqual([5, 38.3, 'draft']);
      await approveRequestOf(c.id);
      expect(await figures(c.id)).toEqual([4.99, 38.29, 'draft']); // settled before it was approved
      await post(c.id);
      expect(await figures(c.id)).toEqual([4.99, 38.29, 'posted']);
    });
  });

  it('in a bulk approval the refused note does not pull the others back', async () => {
    const s = await seedSupplier(fx, 'bulk');
    const [named, other] = [await bill(s, 99.9), await bill(s, 100)];
    await withApprovals(async () => {
      const drafts = [await draft(s, named, 33.3), await draft(s, named, 33.3), await draft(s, named, 33.3), await draft(s, other, 100)];
      for (const d of drafts) await approveRequestOf(d.id);
      const out = await asUser(() => bulkApproveCreditNotesTool.handler({ credit_note_ids: drafts.map((d) => d.id), idempotency_key: 'b' }, mcp()));
      expect(out.isError ?? false, out.content[0]!.text).toBe(false);
      const posted = await Promise.all(drafts.map(async (d) => (await figures(d.id))[2]));
      expect(posted.filter((p) => p === 'posted')).toHaveLength(3);
      expect(posted[3]).toBe('posted');
    });
  });

  it.each([[3], [12]])('a full credit typed as one line takes the VAT of a bill of %i rounded lines', async (count) => {
    const s = await seedSupplier(fx, `one-line-${count}`);
    const named = await bill(s, ...Array<number>(count).fill(33.3));
    const net = Math.round(3330 * count) / 100;
    expect((await postLines(s, named, net)).status).toBe(201);
    const [note] = (await sql`SELECT tax_amount FROM credit_notes WHERE supplier_invoice_id = ${named}::UUID`) as Row[];
    expect(Number(note!.tax_amount)).toBe(await billVat(named));
  });

  it.each([[14.99], [0]])('an opening balance bill (header VAT %d) is credited in full once, to the cent', async (vat) => {
    const s = await seedSupplier(fx, `opening-${vat}`);
    const named = await seedBill(fx, { number: `OPEN-${vat}`, date: '2026-06-01', total: 114.89, supplierId: s });
    const share = String(((await sql`
      INSERT INTO gl_accounts (company_id, account_code, account_name, account_type, normal_balance, is_active)
      VALUES (${fx.companyId}::UUID, ${`39${vat ? '01' : '02'}`}, 'Opening balance equity', 'equity', 'credit', true) RETURNING id`) as Row[])[0]!.id);
    const [ap] = (await sql`SELECT id FROM gl_accounts WHERE company_id = ${fx.companyId}::UUID AND account_code = '2100'`) as Row[];
    const je = String(((await sql`
      INSERT INTO gl_journal_entries (company_id, entry_number, entry_date, description, source, status, created_by)
      VALUES (${fx.companyId}::UUID, ${`TO-${vat}-${fx.tag}`.slice(0, 30)}, '2026-06-01', 'Take-on', 'auto_migration', 'draft', ${fx.userId})
      RETURNING id`) as Row[])[0]!.id);
    await sql`INSERT INTO gl_journal_lines (company_id, journal_entry_id, gl_account_id, debit, credit)
      VALUES (${fx.companyId}::UUID, ${je}::UUID, ${share}::UUID, 114.89, 0), (${fx.companyId}::UUID, ${je}::UUID, ${String(ap!.id)}::UUID, 0, 114.89)`;
    await sql`UPDATE gl_journal_entries SET status = 'posted' WHERE id = ${je}::UUID`;
    await sql`UPDATE supplier_invoices SET gl_journal_entry_id = ${je}::UUID, tax_amount = ${vat}, subtotal = ${Math.round((114.89 - vat) * 100) / 100} WHERE id = ${named}::UUID`;
    const untyped = await rest('POST', { supplierId: s, supplierInvoiceId: named, creditDate: '2026-06-10', glAccountId: expenseId,
      submitAction: 'draft', lineItems: [{ description: 'Part', quantity: 1, unitPrice: 10 }] });
    expect([untyped.status, untyped.text.includes('choose the VAT type')]).toEqual([400, true]);
    const third = () => draft(s, named, 33.3, { glAccountId: expenseId, taxAmount: 5 });
    for (let i = 0; i < 2; i++) await post((await third()).id);
    const last = await third();
    expect(await figures(last.id)).toEqual([4.99, 38.29, 'draft']);
    await post(last.id);
    await expect(draft(s, named, 33.3, { glAccountId: expenseId, taxAmount: 5 })).rejects.toThrow(/can still take R\s0\.00/);
  });

  it('a line of no value does not make a bill mixed; zero-rated beside exempt does', async () => {
    const s = await seedSupplier(fx, 'valueless');
    const named = await bill(s, 100);
    await sql`INSERT INTO supplier_invoice_items (supplier_invoice_id, description, quantity, unit_price, tax_rate, tax_amount, line_total)
      VALUES (${named}::UUID, 'Note', 1, 0, 0, 0, 0)`;
    await expect(draft(s, named, 10)).resolves.toBeDefined();
    await sql`INSERT INTO supplier_invoice_items (supplier_invoice_id, description, quantity, unit_price, tax_rate, tax_amount, line_total, vat_classification)
      VALUES (${named}::UUID, 'Exempt', 1, 5, 0, 0, 5, 'exempt'), (${named}::UUID, 'Zero', 1, 5, 0, 0, 5, 'zero_rated')`;
    await sql`DELETE FROM supplier_invoice_items WHERE supplier_invoice_id = ${named}::UUID AND tax_rate > 0`;
    await expect(draft(s, named, 1)).rejects.toThrow(/different VAT types/);
    const standard = await bill(s, 100);
    await sql`INSERT INTO supplier_invoice_items (supplier_invoice_id, description, quantity, unit_price, tax_rate, tax_amount, line_total)
      VALUES (${standard}::UUID, 'No VAT', 1, 5, 0, 0, 5)`;
    await expect(draft(s, standard, 1)).rejects.toThrow(/different VAT types/);
  });

  it('a deactivated account the note takes nothing of does not stop it', async () => {
    const s = await seedSupplier(fx, 'unused');
    const other = String(((await sql`
      INSERT INTO gl_accounts (company_id, account_code, account_name, account_type, normal_balance, is_active)
      VALUES (${fx.companyId}::UUID, '5998', ${`Two cents ${fx.tag}`}, 'expense', 'debit', true) RETURNING id`) as Row[])[0]!.id);
    const created = await asUser(() => createSupplierInvoice(fx.companyId, { supplierId: s, invoiceNumber: `UNU-${fx.tag}`.slice(0, 50),
      invoiceDate: '2026-06-01', taxRate: 15,
      items: [[1000, expenseId], [0.02, other]].map(([unitPrice, glAccountId]) =>
        ({ description: 'Line', quantity: 1, unitPrice: unitPrice as number, taxRate: 15, glAccountId: glAccountId as string })) }, fx.userId));
    await asUser(() => approveSupplierInvoice(fx.companyId, created.id, fx.userId));
    const note = await draft(s, created.id, 10);
    await sql`UPDATE gl_accounts SET is_active = false WHERE id = ${other}::UUID`;
    await post(note.id);
    expect((await figures(note.id))[2]).toBe('posted');
  });

  it('an MCP create sent again under a new key finds the draft that took a cent less', async () => {
    const s = await seedSupplier(fx, 'retry');
    const named = await bill(s, 99.9);
    for (let i = 0; i < 2; i++) await post((await draft(s, named, 33.3)).id);
    const create = (key: string) => asUser(() => createCreditNoteTool.handler({ type: 'supplier', supplier_id: s, supplier_invoice_id: named,
      credit_date: '2026-06-10', subtotal: 33.3, idempotency_key: key, external_system: undefined }, mcp()));
    expect((await create('one')).isError ?? false).toBe(false);
    const again = await create('two');
    expect(again.content[0]!.text).toContain('identical draft credit note already exists');
  });

  it('submitting a draft somebody else holds gives up with the named refusal', async () => {
    const s = await seedSupplier(fx, 'locked');
    const note = await draft(s, await bill(s, 100), 10);
    const holder = await fx.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM credit_notes WHERE id = $1 FOR UPDATE', [note.id]);
      await expect(submit(note.id)).rejects.toMatchObject({ name: 'CreditNoteLockTimeoutError' });
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  }, 20_000);

  it('two full credits approved at the same moment: one posts, the other is refused', async () => {
    const s = await seedSupplier(fx, 'race');
    for (let round = 0; round < 4; round++) {
      const named = await bill(s, 100);
      const two = [await draft(s, named, 100), await draft(s, named, 100)];
      const out = await Promise.allSettled(two.map((d) => post(d.id)));
      expect(out.map((o) => o.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(String((out.find((o) => o.status === 'rejected') as PromiseRejectedResult).reason)).toContain('can still take');
    }
  });

  it('a bill already credited twice can still have either note cancelled', async () => {
    const s = await seedSupplier(fx, 'over');
    const named = await bill(s, 100);
    const first = await draft(s, named, 100);
    await post(first.id);
    // Over-credited as older code left it: the first note is out of the count while the second posts on an account.
    await sql`UPDATE credit_notes SET supplier_invoice_id = NULL WHERE id = ${first.id}::UUID`;
    const second = await draft(s, named, 100, { glAccountId: expenseId });
    await sql`UPDATE credit_notes SET supplier_invoice_id = NULL WHERE id = ${second.id}::UUID`;
    await post(second.id);
    await sql`UPDATE credit_notes SET supplier_invoice_id = ${named}::UUID WHERE id IN (${first.id}::UUID, ${second.id}::UUID)`;
    for (const id of [second.id, first.id]) {
      await asUser(() => cancelCreditNote(fx.companyId, id, fx.userId));
      const [r] = (await sql`SELECT status FROM credit_notes WHERE id = ${id}::UUID`) as Row[];
      expect(r!.status).toBe('cancelled');
    }
  });

  it.each([['paid', 1150], ['partly paid', 500]] as const)('a %s bill is credited up to its total, never beyond, with or without an account', async (_how, paid) => {
    const s = await seedSupplier(fx, `paid-${paid}`);
    const named = await bill(s, 1000);
    await sql`UPDATE supplier_invoices SET amount_paid = ${paid}, status = ${paid === 1150 ? 'paid' : 'partially_paid'} WHERE id = ${named}::UUID`;
    const first = await draft(s, named, 600);
    await post(first.id);
    await post((await draft(s, named, 400)).id);
    const [n] = (await sql`SELECT credit_note_number FROM credit_notes WHERE id = ${first.id}::UUID`) as Row[];
    for (const extra of [{}, { glAccountId: expenseId }]) {
      const refused = await draft(s, named, 1, extra).then(() => '', (e: Error) => e.message);
      expect(refused).toContain('record the rest as a note without a bill');
      expect(refused).toContain(String(n!.credit_note_number));
      expect(refused).toMatch(/Bill SET\d+.* already has R\s1.150[.,]00 credited/);
    }
    // The way out: the same money as a note naming no bill, its input VAT reversed.
    const rest = await asUser(() => createCreditNote(fx.companyId,
      { type: 'supplier', supplierId: s, creditDate: '2026-06-10', subtotal: 100, taxRate: 15, glAccountId: expenseId }, fx.userId));
    await post(rest.id);
    const legs = (await sql`
      SELECT l.credit::float8 AS credit, l.vat_type FROM gl_journal_lines l JOIN credit_notes c ON c.gl_journal_entry_id = l.journal_entry_id
      WHERE c.id = ${rest.id}::UUID AND l.credit > 0`) as Row[];
    expect(legs.map((l) => [Number(l.credit), l.vat_type]).sort()).toEqual([[100, null], [15, 'standard']].sort());
    await asUser(() => cancelCreditNote(fx.companyId, first.id, fx.userId));
    await expect(draft(s, named, 600)).resolves.toBeDefined(); // a cancelled note's amount is free again
  });

  it('an older draft for more than the bill is refused at posting with the same words, and can be cancelled', async () => {
    const s = await seedSupplier(fx, 'old-draft');
    const named = await bill(s, 100);
    const old = await draft(s, named, 100, { glAccountId: expenseId });
    await sql`UPDATE credit_notes SET subtotal = 200, tax_amount = 30, total_amount = 230 WHERE id = ${old.id}::UUID`;
    await expect(post(old.id)).rejects.toThrow(/record the rest as a note without a bill\. Cancel this draft/);
    await asUser(() => cancelDraftCreditNote(fx.companyId, old.id, fx.userId));
    expect((await sql`SELECT status FROM credit_notes WHERE id = ${old.id}::UUID` as Row[])[0]!.status).toBe('cancelled');
  });

  it('a mirrored or opening VAT figure and a stored total move together or not at all', async () => {
    const s = await seedSupplier(fx, 'stored');
    const named = await bill(s, 99.9);
    const drafts = [await draft(s, named, 33.3), await draft(s, named, 33.3), await draft(s, named, 33.3)];
    for (const d of drafts) await post(d.id);
    expect(await figures(drafts[2]!.id)).toEqual([4.99, 38.29, 'posted']);
    // Drafted before the others were posted, so it is posting that takes the cent off: VAT and total together.
    const early = await bill(s, 99.9);
    const three = [await draft(s, early, 33.3), await draft(s, early, 33.3), await draft(s, early, 33.3)];
    for (const d of three) await post(d.id);
    expect(await figures(three[2]!.id)).toEqual([4.99, 38.29, 'posted']);
    const held = await bill(s, 99.9);
    const mirrored = await draft(s, held, 33.3, { vatBasis: 'mirror_bill', taxAmount: 5 });
    for (let i = 0; i < 2; i++) await post((await draft(s, held, 33.3)).id);
    await expect(post(mirrored.id)).rejects.toThrow();
    expect(await figures(mirrored.id)).toEqual([5, 38.3, 'draft']);
    const later = await bill(s, 99.9);
    for (let i = 0; i < 2; i++) await post((await draft(s, later, 33.3)).id);
    await expect(draft(s, later, 33.3, { vatBasis: 'mirror_bill', taxAmount: 5 })).rejects.toThrow(/Lower the VAT/);
  });

  // Posting holds the bill and then numbers its journal; a new note numbers itself and then needs the bill. One order: bill first.
  it('drafting, and creating and posting, while a note on the same bill is posted: nobody deadlocks', async () => {
    const s = await seedSupplier(fx);
    const failures: string[] = [];
    for (let round = 0; round < 8; round += 1) {
      const b = await bill(s, 1000);
      const first = await draft(s, b, 100);
      const out = await Promise.allSettled([post(first.id), draft(s, b, 100), draft(s, b, 100),
        postLines(s, b, 100), postLines(s, b, 100),
        rest('POST', { supplierId: s, glAccountId: expenseId, creditDate: '2026-06-10', submitAction: 'post', lineItems: lines(10) })]);
      for (const o of out) {
        if (o.status === 'rejected') failures.push((o.reason as Error).message);
        else if (o.value && typeof o.value === 'object' && 'text' in o.value && (o.value as { status: number }).status >= 300) failures.push((o.value as { text: string }).text);
      }
    }
    expect(failures).toEqual([]);
  }, 60_000);

  it('after a note\'s journal is reversed on its own, the refusal says to cancel that note', async () => {
    const s = await seedSupplier(fx);
    const b = await bill(s, 1000);
    const note = await draft(s, b, 1000);
    await post(note.id);
    const [j] = (await sql`SELECT gl_journal_entry_id AS id, credit_note_number AS n FROM credit_notes WHERE id = ${note.id}::UUID`) as Row[];
    await expect(draft(s, b, 1)).rejects.not.toThrow(/cancel/i);
    await asUser(() => reverseJournalEntry(fx.companyId, String(j!.id), fx.userId));
    await expect(draft(s, b, 1)).rejects.toThrow(`The journal of ${String(j!.n)} was reversed: cancel that note to free its amount.`);
    // The reversal reversed: the note's journal stands again, so there is nothing to cancel.
    const [r] = (await sql`SELECT id FROM gl_journal_entries WHERE reversal_of_id = ${String(j!.id)}::UUID`) as Row[];
    await asUser(() => reverseJournalEntry(fx.companyId, String(r!.id), fx.userId));
    await expect(draft(s, b, 1)).rejects.not.toThrow(/cancel/i);
  });
});
