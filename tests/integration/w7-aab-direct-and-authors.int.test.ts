/**
 * Wave 7 AAb (migration 1065), where the approver rule stops, and whom an invoice's authors name:
 *  1. The rule governs approvals under a control that is on. With a type's control off, whoever holds the Approve
 *     permission approves such a document directly, their own included, whatever the shape of their id.
 *  2. Importer and allocator: a member who may not approve is nobody's second pair of eyes, so an importer with only
 *     such a member beside them allocates their own lines; with another approver beside them they do not.
 *  3. A customer invoice counts the makers and editors of the quote and the sales order it came from as its own.
 *  4. A request keeps its own list of authors beside the document's, and approval_request_decide reads both.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { createUser, plantBill, plantRule, reasonOf, sign } from './r035-approval.helpers';
import { asRole, decideFn, outcome, pendingBill } from './r035-n1.helpers';
import { enforce as enforceBills, postableCompany, routes } from './r035-pr2.helpers';
import { invoiceCompany, plantInvoice } from './r035-pr4.helpers';
import { actionRoute, bankCompany, cleanupBankControlsA, enforce, plantBatch, plantLine, refusalOf } from './bank-controls-a.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const companies: string[] = [];
const tokens: Record<string, string> = {};
const BOT = `sage-import-bot-w7direct-${Date.now()}`;
const extra: string[] = [];
let owner: string, other: string;

beforeAll(async () => {
  owner = await createUser(pool, tokens);
  other = await createUser(pool, tokens);
  await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [BOT, `${BOT}@example.invalid`]);
  tokens[BOT] = await sign(BOT);
});
afterAll(async () => {
  await pool.query('DELETE FROM customer_sales_orders WHERE company_id = ANY($1)', [companies]);
  await pool.query('DELETE FROM customer_quotes WHERE company_id = ANY($1)', [companies]);
  await cleanupBankControlsA(pool, companies, [owner, other, BOT, ...extra]);
});

describe('1: the rule belongs to the control', () => {
  it.each(['off', 'on'])('own bill, the control %s: one answer for both shapes of id', async (control) => {
    for (const [maker, colleague] of [[() => BOT, () => owner], [() => owner, () => other]] as const) {
      const c = await postableCompany(pool, [[maker(), 'owner'], [colleague(), 'owner']], companies);
      await plantRule(pool, c, 'owner', { name: 'w7 direct' });
      if (control === 'on') await enforceBills(pool, c, owner);
      const bill = await plantBill(pool, c, maker());
      const res = await routes(tokens).approveBill(maker(), c, bill.id);
      const row = (await pool.query('SELECT status, approved_by FROM supplier_invoices WHERE id = $1', [bill.id])).rows[0];
      if (control === 'off') {
        expect(res.state.statusCode, JSON.stringify(res.state.body)).toBe(200);
        expect(row).toEqual({ status: 'approved', approved_by: maker() });
      } else {
        expect([res.state.statusCode, reasonOf(res)]).toEqual([409, 'APPROVAL_REQUIRED']);
        expect(row).toMatchObject({ approved_by: null });
      }
    }
  });
});

describe('2: the importer of a statement', () => {
  it('allocates its lines when the only other admin may not approve, not when one may', async () => {
    const act = actionRoute(tokens);
    const allocate = async (beside: string) => {
      const f = await bankCompany(pool, [[owner, 'owner'], [beside, 'admin']], companies);
      await enforce(pool, f.c, owner, ['manual_journal']);
      const line = await plantLine(pool, f, await plantBatch(pool, f, owner));
      return refusalOf(await act(owner, f.c, { action: 'allocate', bankTransactionId: line, allocationType: 'account', contraAccountId: f.expA }));
    };
    expect(await allocate(other)).toMatchObject({ status: 403, reason: 'IMPORTER_MAY_NOT_ALLOCATE' });
    expect((await allocate(BOT)).status).toBe(200);
  });
});

describe('3: the authors of a customer invoice', () => {
  it('include the maker and the editors of its quote and of its sales order', async () => {
    const c = await invoiceCompany(pool, [[owner, 'owner']], companies);
    const customer = (await pool.query("INSERT INTO customers(company_id,name) VALUES($1,'w7 authors') RETURNING id", [c])).rows[0].id;
    const quote = async (maker: string, editor: string, link: Record<string, string>) => (await pool.query(
      `INSERT INTO customer_quotes(company_id, quote_number, created_by, content_authors, converted_invoice_id)
       VALUES($1,$2,$3,ARRAY[$4]::text[],$5) RETURNING id`, [c, `Q-${maker.slice(0, 8)}`, maker, editor, link.invoice ?? null])).rows[0].id as string;
    const order = (invoice: string, maker: string, editor: string, from: string | null) => pool.query(
      `INSERT INTO customer_sales_orders(company_id, order_number, customer_id, created_by, content_authors, invoice_id, quote_id)
       VALUES($1,$2,$3,$4,ARRAY[$5]::text[],$6,$7)`, [c, `SO-${maker.slice(0, 8)}`, customer, maker, editor, invoice, from]);
    const authors = async (id: string) => (await pool.query(
      "SELECT approval_document_authors($1,'customer_invoice',$2) AS a", [c, id])).rows[0].a as string[];

    // The makers' columns are uuid, the editors' lists take any id.
    const [quoteMaker, orderMaker, firstMaker] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const direct = (await plantInvoice(pool, c, owner)).id;
    await quote(quoteMaker, 'quote-editor', { invoice: direct });
    expect((await authors(direct)).sort()).toEqual([owner, 'quote-editor', quoteMaker].sort());

    const ordered = (await plantInvoice(pool, c, owner)).id;
    await order(ordered, orderMaker, 'order-editor', await quote(firstMaker, 'first-editor', {}));
    expect((await authors(ordered)).sort()).toEqual([owner, 'first-editor', firstMaker, 'order-editor', orderMaker].sort());
  });
});

describe('4: the authors a request was raised with', () => {
  it('count in the database as well, when the document no longer names them', async () => {
    const third = await createUser(pool, tokens);
    extra.push(third);
    const f = await pendingBill(pool, tokens, { a: owner, b: other, m: third, v: BOT }, companies,
      { members: [[owner, 'owner'], [other, 'owner'], [third, 'owner'], [BOT, 'viewer']] });
    const decide = () => asRole(pool, 'app_user', f.c, { sub: third }, async (cl) => {
      const digest = (await pool.query('SELECT document_digest AS d FROM approval_requests WHERE id = $1', [f.requestId])).rows[0].d as string;
      return outcome(decideFn(cl, f.c, f.requestId, 'approved', third, digest));
    });
    const live = (await pool.query("SELECT approval_document_authors($1,'supplier_invoice',$2) AS a", [f.c, f.bill.id])).rows[0].a;
    expect(live).toEqual([owner]);
    expect(await decide()).toBe('ok'); // rolled back: asRole does not commit
    await pool.query('UPDATE approval_requests SET content_authors = ARRAY[$2]::text[] WHERE id = $1', [f.requestId, third]);
    expect(await decide()).toBe('RA001');
  });
});
