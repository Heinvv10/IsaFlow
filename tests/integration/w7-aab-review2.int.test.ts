/**
 * Wave 7 AAb, second review of #1977 (migration 1065).
 *
 *  1. The member acting is the session's own id, exactly. Case is folded only to compare people, so a user whose id
 *     differs from a member's only in case is not that member.
 *  2. A sole approver stored with upper-case letters approves their own request: the audit row names their stored id.
 *  3. The previous build (rolled back onto this schema) keeps only UUID-shaped template authors; the dropped editor of a
 *     template never approves what it mints (the rule for every type: w7-aab-decider-rule).
 *  4. The approval list names a member whose stored id has upper-case letters.
 *  5. A NULL element in an author array hides no other author.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import approvalRequests from '../../pages/api/accounting/approval-requests';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { callRoute, createUser, plantBill, plantRule, sign } from './r035-approval.helpers';
import { dataOf, enforce, postableCompany, routes } from './r035-pr2.helpers';
import { enforceInvoices, invoiceCompany, invoiceRoutes, plantInvoice } from './r035-pr4.helpers';
import { cleanupPr6, enforceJournals, journalCompany, journalRoutes, journalRule, plantJournal } from './r035-pr6.helpers';
import { asRole, decideFn, outcome, raiseFn, rebindFn, requestRow } from './r035-n1.helpers';
import { allowCapitalUserIds } from './caseTwinIndex.helpers';

allowCapitalUserIds();

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const companies: string[] = [];
const tokens: Record<string, string> = {};
const users: string[] = [];
const STAMP = Date.now();
const BOT = `sage-import-bot-rv2-${STAMP}`;
/** A member stored with upper-case letters, and a different user, no member, whose id is its lower-case spelling. */
const MIXED = crypto.randomUUID().toUpperCase();
const LOWER = MIXED.toLowerCase();

async function namedUser(id: string, first: string): Promise<void> {
  await pool.query("INSERT INTO users(id,email,role,is_active,first_name) VALUES($1,$2,'admin',true,$3)",
    [id, `${first}-${id}@example.invalid`, first]);
  tokens[id] = await sign(id);
  users.push(id);
}

let a: string, b: string, m: string;
beforeAll(async () => {
  a = await createUser(pool, tokens); b = await createUser(pool, tokens); m = await createUser(pool, tokens); users.push(a, b, m);
  await namedUser(BOT, 'Bot');
  await namedUser(MIXED, 'Mixed');
  await namedUser(LOWER, 'Lower');
});
afterAll(async () => {
  for (const t of ['supplier_payments', 'recurring_invoices']) {
    await pool.query(`DELETE FROM ${t} WHERE company_id = ANY($1)`, [companies]);
  }
  await cleanupPr6(pool, companies, users);
});

const company = (members: [string, string][]) => postableCompany(pool, members, companies);
/** A supplier bill created by `creator`, under an owner rule, raised through the route by `requester`. */
async function pendingFor(c: string, creator: string, requester: string) {
  const rule = await plantRule(pool, c, 'owner', { name: 'rv2 owner' });
  await enforce(pool, c, a);
  const bill = await plantBill(pool, c, creator);
  const raised = await routes(tokens).raise(requester, c, bill.id);
  if (raised.state.statusCode !== 200) throw new Error(`raise: ${JSON.stringify(raised.state.body)}`);
  return { bill, rule, requestId: dataOf<{ id: string }>(raised).id };
}
const digestOf = async (requestId: string) => (await pool.query(
  'SELECT document_digest FROM approval_requests WHERE id = $1', [requestId])).rows[0].document_digest as string;

describe('1: a user whose id differs from a member only in case is not that member', () => {
  it('cannot raise, rebind, decide or read the roster; the member itself still can', async () => {
    const c = await company([[a, 'owner'], [b, 'owner'], [MIXED, 'owner']]);
    const f = await pendingFor(c, a, b);
    const digest = await digestOf(f.requestId);
    const as = <T>(sub: string, fn: Parameters<typeof asRole<T>>[4]) => asRole<T>(pool, 'app_user', c, { sub }, fn, true);

    expect(await as(LOWER, async (cl) => (await decideFn(cl, c, f.requestId, 'approved', LOWER, digest)).rows.length)).toBe(0);
    expect((await requestRow(pool, f.requestId))?.status).toBe('pending');
    expect(await as(LOWER, async (cl) => (await rebindFn(cl, c, f.requestId, null, LOWER)).rows.length)).toBe(0);
    expect(await outcome(as(LOWER, async (cl) => raiseFn(cl, c, 'supplier_invoice', f.bill.id, f.rule, LOWER)))).toBe('RA006');
    for (const fn of ['approval_company_other_members', 'approval_roster_snapshot']) {
      expect(await outcome(as(LOWER, async (cl) => cl.query(`SELECT * FROM ${fn}($1, $2)`, [c, LOWER]))), fn).toBe('42501');
    }
    // The role check itself, not only the gates before it (owner-only function, so called without SET ROLE).
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: LOWER })]);
      expect(await outcome(client.query('SELECT approval_request_assert_write_role($1, $2, false)', [c, LOWER]))).toBe('RA008');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }

    expect(await as(MIXED, async (cl) => (await decideFn(cl, c, f.requestId, 'approved', MIXED, digest)).rows[0]?.status))
      .toBe('approved');
  });
});

describe('2: the sole approver stored with upper-case letters approves their own request', () => {
  it('through the route: 200, and the audit row holds their stored id', async () => {
    const c = await company([[MIXED, 'owner'], [b, 'viewer']]);
    await plantRule(pool, c, 'owner', { name: 'rv2 sole' });
    await enforce(pool, c, MIXED);
    const bill = await plantBill(pool, c, MIXED);
    const raised = await routes(tokens).raise(MIXED, c, bill.id);
    expect(raised.state.statusCode, JSON.stringify(raised.state.body)).toBe(200);
    const requestId = dataOf<{ id: string }>(raised).id;
    const decided = await routes(tokens).decide(pool, MIXED, c, requestId);
    expect(decided.state.statusCode, JSON.stringify(decided.state.body)).toBe(200);
    const { rows } = await pool.query(
      "SELECT user_id FROM audit_log WHERE company_id = $1 AND entity_type = 'approval_request' AND entity_id::text = $2",
      [c, requestId]);
    expect(rows).toEqual([{ user_id: MIXED }]);
  });
});

/** AAb part 1's template-author read, verbatim: only UUID-shaped authors survive it. */
const OLD_READ = `SELECT lower(a) AS author FROM recurring_journals rj, unnest(rj.content_authors::TEXT[] || ARRAY[rj.created_by::TEXT]) a
  WHERE rj.id = $1::UUID AND rj.company_id = $2::UUID
    AND a ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`;

describe('3: the previous build on this schema, with a template editor whose id is not UUID-shaped', () => {
  async function templateEditedByBot(c: string): Promise<string[]> {
    const id = (await pool.query(`INSERT INTO recurring_journals(company_id,template_name,frequency,next_run_date,created_by,content_authors)
      VALUES($1,'rv2','monthly','2027-01-01',$2,ARRAY[$3]::text[]) RETURNING id`, [c, a, BOT])).rows[0].id;
    const authors = (await pool.query(OLD_READ, [id, c])).rows.map((r) => r.author as string);
    expect(authors).toEqual([a]); // the drop this case is about
    return authors;
  }

  it('manual journal: the dropped editor is refused as its approver; a UUID owner approves', async () => {
    const f = await journalCompany(pool, [[a, 'owner'], [b, 'owner'], [m, 'owner'], [BOT, 'owner']], companies);
    await journalRule(plantRule, pool, f.c);
    await enforceJournals(pool, f.c, a);
    const authors = await templateEditedByBot(f.c);
    const journal = await plantJournal(pool, f, b); // minted by `b`, who also submits it
    for (const author of authors) {
      await pool.query('UPDATE gl_journal_entries SET content_authors = approval_add_author(content_authors, $1::UUID) WHERE id = $2',
        [author, journal]);
    }
    const raised = await journalRoutes(tokens).raise(b, f.c, journal);
    expect(raised.state.statusCode, JSON.stringify(raised.state.body)).toBe(200);
    const requestId = dataOf<{ id: string }>(raised).id;
    const refused = await journalRoutes(tokens).decide(pool, BOT, f.c, requestId);
    expect(refused.state.statusCode, JSON.stringify(refused.state.body)).toBe(403);
    expect((await requestRow(pool, requestId))?.status).toBe('pending');
    const ok = await journalRoutes(tokens).decide(pool, m, f.c, requestId); // `a` priced the template
    expect(ok.state.statusCode, JSON.stringify(ok.state.body)).toBe(200);
  });

  it('customer invoice: the same editor is refused; another owner who authored nothing approves', async () => {
    const c = await invoiceCompany(pool, [[a, 'owner'], [b, 'owner'], [BOT, 'owner']], companies);
    await plantRule(pool, c, 'owner', { documentType: 'customer_invoice', name: 'rv2 ci' });
    await enforceInvoices(pool, c, a);
    const authors = await templateEditedByBot(c);
    const invoice = await plantInvoice(pool, c, a);
    for (const author of authors) {
      await pool.query('UPDATE customer_invoices SET content_authors = approval_add_author(content_authors, $1::UUID) WHERE id = $2',
        [author, invoice.id]);
    }
    const raised = await invoiceRoutes(tokens).raise(a, c, invoice.id);
    expect(raised.state.statusCode, JSON.stringify(raised.state.body)).toBe(200);
    const requestId = dataOf<{ id: string }>(raised).id;
    const refused = await invoiceRoutes(tokens).decide(pool, BOT, c, requestId);
    expect(refused.state.statusCode, JSON.stringify(refused.state.body)).toBe(403);
    expect((await requestRow(pool, requestId))?.status).toBe('pending');
    const ok = await invoiceRoutes(tokens).decide(pool, b, c, requestId);
    expect(ok.state.statusCode, JSON.stringify(ok.state.body)).toBe(200);
  });
});

describe('4: the approval list names a member stored with upper-case letters', () => {
  it('as requester and as decider, to another member and to themselves', async () => {
    const c = await company([[a, 'owner'], [MIXED, 'owner']]);
    const f = await pendingFor(c, a, MIXED);
    const other = await plantBill(pool, c, a);
    const second = dataOf<{ id: string }>(await routes(tokens).raise(a, c, other.id)).id;
    expect((await routes(tokens).decide(pool, MIXED, c, second)).state.statusCode).toBe(200);
    for (const viewer of [a, MIXED]) {
      const res = await callRoute(approvalRequests, tokens[viewer]!, c, 'GET', undefined, '/api/accounting/approval-requests', {});
      const rows = dataOf<{ items: { id: string; requestedByName?: string; decidedByName?: string }[] }>(res).items;
      expect(rows.find((r) => r.id === f.requestId)?.requestedByName, viewer).toBe('Mixed');
      expect(rows.find((r) => r.id === second)?.decidedByName, viewer).toBe('Mixed');
    }
  });
});

describe('5: a NULL element in an author array hides no other author', () => {
  it('approval_add_author drops NULL elements', async () => {
    const { rows } = await pool.query(`SELECT approval_add_author(ARRAY['x', NULL]::text[], 'y') AS appended,
      approval_add_author(ARRAY[NULL, 'x']::text[], NULL::text) AS kept`);
    expect(rows[0]).toEqual({ appended: ['x', 'y'], kept: ['x'] });
  });

  it("a payment's supplier setters and an invoice's quote authors are still authors", async () => {
    const c = await company([[a, 'owner']]);
    const supplier = (await pool.query(
      "INSERT INTO suppliers(company_id,name,bank_details_setters) VALUES($1,'rv2',ARRAY[$2]) RETURNING id", [c, b])).rows[0].id;
    const payment = (await pool.query(`INSERT INTO supplier_payments(company_id,supplier_id,payment_date,total_amount,created_by,content_authors)
      VALUES($1,$2,'2026-06-01',1,$3,ARRAY[NULL]::text[]) RETURNING id`, [c, supplier, a])).rows[0].id;
    const paid = await pool.query("SELECT approval_document_authors($1, 'supplier_payment', $2) AS s", [c, payment]);
    expect(paid.rows[0].s).toEqual([a, b]);

    const invoice = await plantInvoice(pool, c, a);
    await pool.query('UPDATE customer_invoices SET content_authors = ARRAY[NULL]::text[] WHERE id = $1', [invoice.id]);
    await pool.query(`INSERT INTO customer_quotes(company_id,quote_number,client_id,quote_date,converted_invoice_id,content_authors)
      VALUES($1,$2,$3,'2026-06-01',$4,ARRAY[$5])`, [c, `Q-${invoice.id.slice(0, 8)}`, invoice.customerId, invoice.id, b]);
    const invoiced = await pool.query("SELECT approval_document_authors($1, 'customer_invoice', $2) AS s", [c, invoice.id]);
    expect(invoiced.rows[0].s).toEqual([a, b]);
  });
});
