/**
 * Wave 7 AAb part 2 (W20 + W18 types, migration 1065): the AP/AR and approval actor ids, and every document-author
 * array, are TEXT. users.id is varchar and need not be UUID-shaped; before 1065 such a user got 22P02 (a 500) writing
 * any of these documents or approvals.
 *
 *  1. Every column 1065 names is text / text[] (information_schema), and the defaults are '{}'::text[].
 *  2. A non-UUID session id writes and compares on each of the nine AP/AR tables' actor columns (vat_adjustments has
 *     been TEXT since 999w) and on approval_requests, through the real routes: it creates and edits a bill, raises its
 *     approval, decides another's, and approves a bill (approved_by), and is refused as an author of its own content.
 *  3. An upper-case spelling of a UUID maker is the maker: refused as an approver (RA001 in SQL, the route's
 *     contentAuthorRefusal in TypeScript), though the column stores the spelling it was given.
 *  4. The old colour (AAb part 1) runs on this schema: its exact author-array statements and the uuid[] overload.
 *  5. A stored requester is canonical (lower-case): rebind lowers a mixed-case requester, refuses an id the company
 *     holds under two spellings (RA009, as raise does), and the insert guard refuses a requester that is not exactly
 *     lower(subject). A SOLE member stored with upper-case letters is no twin: it raises, rebinds and decides.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { createUser, plantBill, plantRule, sign } from './r035-approval.helpers';
import { cleanupPr2, dataOf, enforce, messageOf, postableCompany, routes } from './r035-pr2.helpers';
import { asRole, decideFn, outcome, rebindFn, requestRow } from './r035-n1.helpers';
import { suspendCaseTwinIndex } from './caseTwinIndex.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const companies: string[] = [];
const tokens: Record<string, string> = {};
const users: string[] = [];
const BOT = `sage-import-bot-w7aab-${Date.now()}`;
/** A sole member whose stored id has upper-case letters (no case twin): acts like anyone else (security round L2). */
const MIXED = `Mixed-Bot-w7aab-${Date.now()}`;

const TEXT_COLUMNS: Record<string, string[]> = {
  supplier_invoices: ['created_by', 'approved_by'], supplier_payments: ['created_by', 'approved_by'],
  customer_payments: ['created_by', 'confirmed_by'], credit_notes: ['created_by', 'approved_by', 'cancelled_by'],
  recurring_invoices: ['created_by'], customer_write_offs: ['created_by', 'approved_by'],
  accounting_adjustments: ['created_by', 'approved_by'], supplier_payment_batches: ['created_by', 'processed_by'],
  recurring_journals: ['created_by'], vat_adjustments: ['created_by', 'approved_by'],
  approval_requests: ['requested_by', 'decided_by'],
};
const ARRAY_COLUMNS: [string, string][] = [
  ...['supplier_invoices', 'supplier_payments', 'credit_notes', 'recurring_invoices', 'supplier_payment_batches', 'recurring_journals',
    'approval_requests', 'customer_invoices', 'customer_quotes', 'customer_sales_orders', 'gl_journal_entries',
    'recurring_transaction_templates', 'time_entries'].map((t) => [t, 'content_authors'] as [string, string]),
  ['approval_requests', 'past_requesters'], ['suppliers', 'bank_details_setters'], ['gl_accounts', 'bank_details_setters'],
];

let a: string, b: string, m: string;
beforeAll(async () => {
  a = await createUser(pool, tokens); b = await createUser(pool, tokens); m = await createUser(pool, tokens);
  await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [BOT, `${BOT}@example.invalid`]);
  tokens[BOT] = await sign(BOT);
  await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [MIXED, `${MIXED}@example.invalid`]);
  tokens[MIXED] = await sign(MIXED);
  users.push(a, b, m, BOT, MIXED);
});
afterAll(async () => {
  for (const t of ['supplier_payments', 'customer_payments', 'credit_notes', 'recurring_invoices', 'customer_write_offs',
    'accounting_adjustments', 'supplier_payment_batches', 'recurring_journals']) {
    await pool.query(`DELETE FROM ${t} WHERE company_id = ANY($1)`, [companies]);
  }
  await cleanupPr2(pool, companies, users);
});

const company = (members: [string, string][]) => postableCompany(pool, members, companies);
async function pendingFor(c: string, creator: string, requester: string) {
  const rule = await plantRule(pool, c, 'owner', { name: 'w7 aab owner' });
  await enforce(pool, c, a);
  const bill = await plantBill(pool, c, creator);
  const raised = await routes(tokens).raise(requester, c, bill.id);
  if (raised.state.statusCode !== 200) throw new Error(`raise: ${JSON.stringify(raised.state.body)}`);
  return { bill, rule, requestId: dataOf<{ id: string }>(raised).id };
}

describe('1065: the actor and author columns are TEXT', () => {
  it('every column 1065 names is text or text[], and the array defaults are text[]', async () => {
    const { rows } = await pool.query(`SELECT table_name, column_name, udt_name, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND (table_name, column_name) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
    [[...Object.entries(TEXT_COLUMNS).flatMap(([t, cs]) => cs.map(() => t)), ...ARRAY_COLUMNS.map(([t]) => t)],
      [...Object.values(TEXT_COLUMNS).flat(), ...ARRAY_COLUMNS.map(([, c]) => c)]]);
    expect(rows).toHaveLength(Object.values(TEXT_COLUMNS).flat().length + ARRAY_COLUMNS.length);
    for (const r of rows) {
      const isArray = ARRAY_COLUMNS.some(([t, c]) => t === r.table_name && c === r.column_name);
      expect(r.udt_name, `${r.table_name}.${r.column_name}`).toBe(isArray ? '_text' : 'text');
      // Every array keeps its '{}' default, except the two that never had one; a missing default is a failure.
      const bare = !isArray || ['gl_accounts.bank_details_setters', 'approval_requests.content_authors']
        .includes(`${r.table_name}.${r.column_name}`);
      expect(r.column_default, `${r.table_name}.${r.column_name}`).toBe(bare ? null : "'{}'::text[]");
    }
  });

  it("app_user may execute the two new approval_add_author overloads by its own grant, not only through PUBLIC's", async () => {
    const { rows } = await pool.query(`SELECT oidvectortypes(p.proargtypes) AS args FROM pg_proc p, aclexplode(p.proacl) x
      WHERE p.proname = 'approval_add_author' AND x.grantee = 'app_user'::regrole AND x.privilege_type = 'EXECUTE' ORDER BY 1`);
    expect(rows.map((r) => r.args)).toEqual(['text[], text', 'text[], uuid']);
  });
});

describe('a non-UUID session id writes and compares (W20)', () => {
  it('on each AP/AR table: the actor written untyped is stored as given and found by an equality compare', async () => {
    const c = await company([[a, 'owner'], [BOT, 'owner']]);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const supplier = (await client.query("INSERT INTO suppliers(company_id,name) VALUES($1,'aab') RETURNING id", [c])).rows[0].id;
      const customer = (await client.query("INSERT INTO customers(company_id,name) VALUES($1,'aab') RETURNING id", [c])).rows[0].id;
      const invoice = (await client.query(`INSERT INTO customer_invoices(company_id,customer_id,client_id,invoice_number,invoice_date,due_date,
        subtotal,tax_amount,total_amount,status,created_by) VALUES($1,$2,$2,$3,'2026-06-01','2026-07-01',100,15,115,'draft',$4) RETURNING id`,
      [c, customer, `AAB-${Date.now()}`, BOT])).rows[0].id;
      const ins: Record<string, [string, unknown[]]> = {
        supplier_invoices: ["INSERT INTO supplier_invoices(company_id,supplier_id,invoice_number,invoice_date,created_by,approved_by) VALUES($1,$2,'AAB-SI','2026-06-01',$3,$3)", [c, supplier, BOT]],
        supplier_payments: ["INSERT INTO supplier_payments(company_id,supplier_id,payment_date,total_amount,created_by,approved_by) VALUES($1,$2,'2026-06-01',1,$3,$3)", [c, supplier, BOT]],
        customer_payments: ["INSERT INTO customer_payments(company_id,client_id,payment_date,total_amount,created_by,confirmed_by) VALUES($1,$2,'2026-06-01',1,$3,$3)", [c, customer, BOT]],
        credit_notes: ["INSERT INTO credit_notes(company_id,type,credit_date,created_by,approved_by,cancelled_by) VALUES($1,'customer','2026-06-01',$2,$2,$2)", [c, BOT]],
        recurring_invoices: ["INSERT INTO recurring_invoices(company_id,client_id,template_name,frequency,next_run_date,created_by) VALUES($1,$2,'aab','monthly','2027-01-01',$3)", [c, customer, BOT]],
        customer_write_offs: ["INSERT INTO customer_write_offs(company_id,client_id,invoice_id,write_off_number,amount,reason,created_by,approved_by) VALUES($1,$2,$3,'AAB-WO',1,'aab',$4,$4)", [c, customer, invoice, BOT]],
        accounting_adjustments: ["INSERT INTO accounting_adjustments(company_id,adjustment_number,entity_type,entity_id,adjustment_type,amount,reason,created_by,approved_by) VALUES($1,'AAB-ADJ','customer',$2,'debit',1,'aab',$3,$3)", [c, customer, BOT]],
        supplier_payment_batches: ["INSERT INTO supplier_payment_batches(company_id,batch_number,created_by,processed_by) VALUES($1,'AAB-BAT',$2,$2)", [c, BOT]],
        recurring_journals: ["INSERT INTO recurring_journals(company_id,template_name,frequency,next_run_date,created_by) VALUES($1,'aab','monthly','2027-01-01',$2)", [c, BOT]],
      };
      for (const [table, [text, params]] of Object.entries(ins)) {
        await client.query(text, params);
        for (const col of TEXT_COLUMNS[table]!) {
          const n = (await client.query(`SELECT count(*)::int AS n FROM ${table} WHERE company_id = $1 AND ${col} = $2`, [c, BOT])).rows[0].n;
          expect(n, `${table}.${col}`).toBe(1);
        }
      }
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('on approval_requests and the documents, through the routes: edit, raise, decide, approve; an author is refused', async () => {
    const c = await company([[a, 'owner'], [b, 'owner'], [BOT, 'owner']]);
    // The bot made the bill (created_by); b raised it: the bot may not approve it, a may.
    const own = await pendingFor(c, BOT, b);
    const refused = await routes(tokens).decide(pool, BOT, c, own.requestId);
    expect(refused.state.statusCode).toBe(403);
    expect(messageOf(refused)).toMatch(/authored the content/);
    expect((await requestRow(pool, own.requestId))?.status).toBe('pending');
    const ok = await routes(tokens).decide(pool, a, c, own.requestId);
    expect(ok.state.statusCode).toBe(200);
    expect(await requestRow(pool, own.requestId)).toMatchObject({ status: 'approved', decided_by: a, requested_by: b });
    // The bot raises a request (requested_by) and decides another's (decided_by), each stored as given.
    const second = await plantBill(pool, c, a);
    const raised = await routes(tokens).raise(BOT, c, second.id);
    expect(raised.state.statusCode).toBe(200);
    const reqId = dataOf<{ id: string }>(raised).id;
    expect(await requestRow(pool, reqId)).toMatchObject({ status: 'pending', requested_by: BOT });
    const third = await plantBill(pool, c, a);
    const thirdReq = dataOf<{ id: string }>(await routes(tokens).raise(b, c, third.id)).id;
    expect((await routes(tokens).decide(pool, BOT, c, thirdReq)).state.statusCode).toBe(200);
    expect(await requestRow(pool, thirdReq)).toMatchObject({ status: 'approved', decided_by: BOT });
    // The approved bill: the bot approves it (supplier_invoices.approved_by), found by an equality compare.
    const approved = await routes(tokens).approveBill(BOT, c, third.id);
    expect(approved.state.statusCode).toBe(200);
    const { rows } = await pool.query('SELECT id FROM supplier_invoices WHERE company_id = $1 AND approved_by = $2', [c, BOT]);
    expect(rows.map((r) => r.id)).toEqual([third.id]);
  });
});

describe('an upper-case spelling of a UUID maker is the maker (AAa breaker input a)', () => {
  it('the maker stored upper-case is refused as an approver in SQL (RA001) and by the route; another owner approves', async () => {
    const c = await company([[a, 'owner'], [b, 'owner'], [m, 'owner']]);
    const f = await pendingFor(c, m.toUpperCase(), b);
    expect((await pool.query('SELECT created_by FROM supplier_invoices WHERE id = $1', [f.bill.id])).rows[0].created_by).toBe(m.toUpperCase());
    const digest = (await pool.query('SELECT document_digest FROM approval_requests WHERE id = $1', [f.requestId])).rows[0].document_digest;
    expect(await outcome(asRole(pool, 'app_user', c, { sub: m },
      async (cl) => (await decideFn(cl, c, f.requestId, 'approved', m, digest)).rows))).toBe('RA001');
    const route = await routes(tokens).decide(pool, m, c, f.requestId);
    expect(route.state.statusCode).toBe(403);
    expect(messageOf(route)).toMatch(/authored the content/);
    expect((await requestRow(pool, f.requestId))?.status).toBe('pending');
    expect((await routes(tokens).decide(pool, a, c, f.requestId)).state.statusCode).toBe(200);
  });
});

describe('the old colour (AAb part 1) runs on this schema', () => {
  it("its author-array statements, verbatim, and the uuid[] overload a practice copy calls", async () => {
    const c = await company([[a, 'owner']]);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const supplier = (await client.query("INSERT INTO suppliers(company_id,name) VALUES($1,'aab old') RETURNING id", [c])).rows[0].id;
      // supplierPaymentAuthors.recordBankDetailsSetter (part 1), a re-point then an append.
      for (const [repointed, by] of [[true, a], [false, m]] as const) {
        await client.query(`UPDATE suppliers SET bank_details_setters = approval_add_author(CASE WHEN $1 THEN NULL ELSE bank_details_setters END,
          $2::UUID) WHERE id = $3::UUID AND company_id = $4::UUID`, [repointed, by, supplier, c]);
      }
      expect((await client.query('SELECT bank_details_setters AS s FROM suppliers WHERE id = $1', [supplier])).rows[0].s).toEqual([a, m]);
      // supplierInvoiceContentEditor / manualJournalApproval (part 1): approval_add_author(col, $1::UUID).
      const bill = await plantBill(client, c, a);
      await client.query('UPDATE supplier_invoices SET content_authors = approval_add_author(content_authors, $1::UUID) WHERE id = $2', [m, bill.id]);
      expect((await client.query('SELECT content_authors AS s FROM supplier_invoices WHERE id = $1', [bill.id])).rows[0].s).toEqual([m]);
      // recurringInvoiceService (part 1): ARRAY[$1::UUID] into content_authors; practiceTimeEntryWorkflow: the uuid[] overload.
      const r = await client.query(`SELECT ARRAY[$1::UUID]::text[] AS lit, approval_add_author($2::UUID[], $1::UUID)::text[] AS copy`, [a, `{${m}}`]);
      expect(r.rows[0]).toEqual({ lit: [a], copy: [m, a] });
      // customerInvoiceUpstreamAuthors / manualJournalAuthors (part 1): the author read as lower-case text.
      const read = await client.query(`SELECT lower(x) AS author FROM suppliers s, unnest(s.bank_details_setters::TEXT[] || ARRAY[NULL::text]) x
        WHERE s.id = $1 AND x ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`, [supplier]);
      expect(read.rows.map((x) => x.author).sort()).toEqual([a, m].sort());
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});

describe('a stored requester is canonical (1065: case-twin actor confusion)', () => {
  it('rebind stores a mixed-case requester lowered, and the one it replaces as a past requester', async () => {
    const c = await company([[a, 'owner'], [b, 'owner'], [m, 'owner']]);
    const f = await pendingFor(c, a, b);
    await pool.query("UPDATE supplier_invoices SET invoice_date = DATE '2026-09-08' WHERE id = $1", [f.bill.id]);
    const [row] = await asRole(pool, 'app_user', c, { sub: m },
      async (cl) => (await rebindFn(cl, c, f.requestId, null, m.toUpperCase())).rows, true);
    expect(row).toMatchObject({ requested_by: m, past_requesters: [b] });
  });

  // Behind 1065's unique lower index (a twin membership cannot exist), so the index is suspended for this case only.
  it('rebind refuses an id the company holds under two spellings (RA009), as raise does', async () => {
    const c = await company([[a, 'owner'], [b, 'owner'], [m, 'owner']]);
    const f = await pendingFor(c, a, b);
    const twin = m.toUpperCase();
    users.push(twin);
    await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [twin, `twin-${m}@example.invalid`]);
    const restoreIndex = await suspendCaseTwinIndex(pool);
    try {
      await pool.query("INSERT INTO company_users(company_id,user_id,role) VALUES($1,$2,'viewer')", [c, twin]);
      await pool.query("UPDATE supplier_invoices SET invoice_date = DATE '2026-09-08' WHERE id = $1", [f.bill.id]);
      expect(await outcome(asRole(pool, 'app_user', c, { sub: m },
        async (cl) => (await rebindFn(cl, c, f.requestId, null, m)).rows, true))).toBe('RA009');
      expect(await requestRow(pool, f.requestId)).toMatchObject({ status: 'pending', requested_by: b });
    } finally {
      await pool.query('DELETE FROM company_users WHERE company_id = $1 AND user_id = $2', [c, twin]);
      await restoreIndex();
    }
  });

  it('a sole member stored with upper-case letters (no twin) raises, rebinds and decides; the roster leaves them out', async () => {
    const c = await company([[a, 'owner'], [b, 'owner'], [MIXED, 'owner']]);
    const f = await pendingFor(c, a, MIXED); // raised through the route by MIXED
    const row = (await pool.query('SELECT requested_by, approver_roster FROM approval_requests WHERE id = $1', [f.requestId])).rows[0];
    expect(row.requested_by).toBe(MIXED.toLowerCase());
    expect(row.approver_roster.requester_role).toBe('owner');
    expect((row.approver_roster.others as { user_id: string }[]).map((o) => o.user_id).sort()).toEqual([a, b].sort());
    await pool.query("UPDATE supplier_invoices SET invoice_date = DATE '2026-09-08' WHERE id = $1", [f.bill.id]);
    const [rebound] = await asRole(pool, 'app_user', c, { sub: MIXED },
      async (cl) => (await rebindFn(cl, c, f.requestId, null, MIXED)).rows, true);
    expect(rebound).toMatchObject({ requested_by: MIXED.toLowerCase(), past_requesters: [] });
    const otherBill = await plantBill(pool, c, a);
    const other = dataOf<{ id: string }>(await routes(tokens).raise(b, c, otherBill.id)).id;
    const decided = await routes(tokens).decide(pool, MIXED, c, other);
    expect(decided.state.statusCode, JSON.stringify(decided.state.body)).toBe(200);
    expect(await requestRow(pool, other)).toMatchObject({ status: 'approved', decided_by: MIXED.toLowerCase() });
  });

  it('the insert guard refuses a requester that is not exactly lower(subject)', async () => {
    const c = await company([[a, 'owner']]);
    const role = `w7aab_guard_${Date.now()}`;
    const client = await pool.connect();
    const attempt = async (requester: string): Promise<string> => {
      await client.query('SAVEPOINT g');
      try {
        await client.query(`INSERT INTO approval_requests(company_id, document_type, document_id, requested_by, required_role)
          VALUES($1, 'customer_invoice', $2, $3, 'owner')`, [c, crypto.randomUUID(), requester]);
        return 'ok';
      } catch (error) {
        return (error as Error).message;
      } finally {
        await client.query('ROLLBACK TO SAVEPOINT g');
      }
    };
    try {
      await client.query('BEGIN');
      // A role that reaches the trigger: app_user's privileges plus INSERT (872 revoked app_user's), no bypass.
      await client.query(`CREATE ROLE ${role} NOLOGIN IN ROLE app_user`);
      await client.query(`GRANT INSERT ON approval_requests TO ${role}`);
      await client.query(`SET LOCAL ROLE ${role}`);
      await client.query("SELECT set_config('request.jwt.claims', $1, true), set_config('app.current_company_id', $2, true)",
        [JSON.stringify({ sub: a, role: 'authenticated' }), c]);
      expect(await attempt(a.toUpperCase())).toMatch(/R035_APPROVAL_REQUEST_FORGED/);
      expect(await attempt(a)).not.toMatch(/R035_APPROVAL_REQUEST_FORGED/);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
