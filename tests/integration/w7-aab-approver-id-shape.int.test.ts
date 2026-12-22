/**
 * Wave 7 AAb (migration 1065), review fixes round 3: who may approve a document whose author list can hold an id other
 * than its maker's own. approval_request_decide refuses such a type (customer invoice, manual journal, supplier payment,
 * payment batch) to an approver whose id is not UUID-shaped; the list itself is derived by
 * tests/unit/guards/approvalMakerIdCensus.test.ts.
 *
 *  1. A manual journal through the real routes (create, raise, decide, post), for a maker of each id shape: the maker
 *     never approves or posts it, no refused request changes a row, and a UUID-shaped checker approves and posts it.
 *  2. The same document written and decided by the previous release's own statements (AAb part 1, 95a60d9847), verbatim
 *     but for the parameter markers: that release runs on this schema too.
 *  3. Every type on the list, through the route: refused to the one id shape, approved by the other; rejecting stays open.
 *  4. The refusal covers the approver's own request as well (the sole-approver exception).
 *  5. The author columns still uuid are the ones the census names.
 *  6. A pay run's preparer is matched in any case (its author list is read as stored, not through approval_add_author).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import journalEntries from '../../pages/api/accounting/journal-entries';
import approvalRequests from '../../pages/api/accounting/approval-requests';
import { authorColumns, refusedTypes, UUID_AUTHOR_COLUMNS } from '../unit/guards/approvalMakerIds';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { callRoute, createUser, plantRule, sign } from './r035-approval.helpers';
import { dataOf, messageOf } from './r035-pr2.helpers';
import { enforceInvoices, invoiceCompany, invoiceRoutes, plantInvoice } from './r035-pr4.helpers';
import { enforcePay, payCompany, payRoutes, plantBatch, plantPayment, plantSupplier } from './r035-pr5.helpers';
import { cleanupPr6, enforceJournals, journalCompany, journalRoutes, journalRule, plantJournal } from './r035-pr6.helpers';
import { asRole, decideFn, outcome, requestRow } from './r035-n1.helpers';
import { rig, type Route } from './brkr.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const tokens: Record<string, string> = {};
const companies: string[] = [];
const BOT = `sage-import-bot-w7shape-${Date.now()}`;
const NIL = '00000000-0000-0000-0000-000000000000';
const REFUSED = /This account cannot approve a customer invoice, a journal or a supplier payment; another member must approve it\./;
let owner: string, checker: string, uuidMaker: string;

beforeAll(async () => {
  owner = await createUser(pool, tokens); checker = await createUser(pool, tokens); uuidMaker = await createUser(pool, tokens);
  await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [BOT, `${BOT}@example.invalid`]);
  tokens[BOT] = await sign(BOT);
});
afterAll(() => cleanupPr6(pool, companies, [owner, checker, uuidMaker, BOT]));

/** Every row a decision or a post could change, as text. */
async function rowsOf(c: string): Promise<string> {
  const out: unknown[] = [];
  for (const t of ['approval_requests', 'gl_journal_entries', 'customer_invoices', 'supplier_payments', 'supplier_payment_batches',
    'gl_account_balances', 'audit_log']) {
    const { rows } = await pool.query(`SELECT to_jsonb(x)::text AS r FROM ${t} x WHERE to_jsonb(x)->>'company_id' = $1 ORDER BY 1`, [c]);
    out.push([t, rows.map((r) => r.r)]);
  }
  return JSON.stringify(out);
}

const idOf = (res: Parameters<typeof dataOf>[0]) => dataOf<{ id: string }>(res).id;
const digestOf = async (requestId: string) => (await pool.query(
  'SELECT document_digest FROM approval_requests WHERE id = $1', [requestId])).rows[0].document_digest as string;

/** A company of the three owners and `maker`, journals over R1 000 needing an owner. */
async function journals(maker: string) {
  const members = [...new Set([owner, checker, maker])].map((u): [string, string] => [u, 'owner']);
  const f = await journalCompany(pool, members, companies);
  await journalRule(plantRule, pool, f.c);
  await enforceJournals(pool, f.c, owner);
  return f;
}

describe.each([['UUID-shaped', () => uuidMaker], ['not UUID-shaped', () => BOT]] as const)('a manual journal whose maker id is %s', (_shape, who) => {
  it('through the routes: its maker neither approves nor posts it; another owner does both', async () => {
    const maker = who();
    const f = await journals(maker);
    const made = await callRoute(journalEntries, tokens[maker]!, f.c, 'POST', {
      entryDate: '2026-09-01', description: 'w7 shape',
      lines: [{ glAccountId: f.expA, debit: 50000, credit: 0 }, { glAccountId: f.bank, debit: 0, credit: 50000 }],
    }, '/api/accounting/journal-entries');
    expect(made.state.statusCode, JSON.stringify(made.state.body)).toBe(200);
    const journal = idOf(made);
    const r = journalRoutes(tokens);
    const raised = await r.raise(owner, f.c, journal);
    expect(raised.state.statusCode, JSON.stringify(raised.state.body)).toBe(200);
    const requestId = idOf(raised);

    const before = await rowsOf(f.c);
    const refused = await r.decide(pool, maker, f.c, requestId);
    expect(refused.state.statusCode, JSON.stringify(refused.state.body)).toBe(403);
    expect(messageOf(refused)).toMatch(maker === BOT ? REFUSED : /you authored the content it covers/);
    expect((await r.post(maker, f.c, journal)).state.statusCode).toBe(409);
    expect(await rowsOf(f.c)).toBe(before);

    const ok = await r.decide(pool, checker, f.c, requestId);
    expect(ok.state.statusCode, JSON.stringify(ok.state.body)).toBe(200);
    expect((await r.post(checker, f.c, journal)).state.statusCode).toBe(200);
    expect((await pool.query('SELECT status FROM gl_journal_entries WHERE id = $1', [journal])).rows[0].status).toBe('posted');
  });

  it("by the previous release's statements: the same answers", async () => {
    const maker = who();
    const f = await journals(maker);
    const journal = crypto.randomUUID();
    await asRole(pool, 'app_user', f.c, { sub: maker }, async (cl) => {
      // journalEntryCrudService.resolveUserUuid, then createJournalEntryInTransaction's header insert.
      const rows = /^[0-9a-f]{8}-/.test(maker) ? [{ id: maker }]
        : (await cl.query("SELECT id FROM users WHERE id::TEXT ~ '^[0-9a-f]{8}-' LIMIT 1")).rows;
      await cl.query(`
        INSERT INTO gl_journal_entries (
          id, company_id, entry_date, fiscal_period_id, description, source,
          source_document_id, source_record_id, reference, created_by,
          posting_agent, source_document_hash, extraction_confidence,
          actor_type, actor_token_jti
        ) VALUES (
          $1::UUID, $2::UUID, $3, $4,
          $5, $6,
          $7, $8::UUID,
          $9, $10::UUID,
          $11,
          $12,
          $13,
          $14,
          $15
        )
        RETURNING *`, [journal, f.c, '2026-09-01', null, 'w7 shape', 'manual', null, null, null, rows[0]?.id ?? NIL,
        `human:${maker}`, null, null, null, null]);
      await cl.query(`INSERT INTO gl_journal_lines(company_id,journal_entry_id,gl_account_id,debit,credit)
        VALUES($1,$2,$3,50000,0),($1,$2,$4,0,50000)`, [f.c, journal, f.expA, f.bank]);
    }, true);
    const requestId = idOf(await journalRoutes(tokens).raise(owner, f.c, journal));
    const digest = await digestOf(requestId);
    // approvalRequestWrites.decideRequestRow.
    const decide = (by: string) => asRole(pool, 'app_user', f.c, { sub: by }, async (cl) => (await cl.query(`
      SELECT * FROM approval_request_decide($1::UUID, $2::UUID, $3::TEXT,
                                            $4::TEXT, $5::TEXT, $6::TEXT)`,
    [f.c, requestId, 'approved', by.toLowerCase(), null, digest])).rows[0]?.status, true);
    const before = await rowsOf(f.c);
    // RA001 and RA002 are both a 403 with the sentence in that release (decideRefusal).
    expect(await outcome(decide(maker))).toBe(maker === BOT ? 'RA002' : 'RA001');
    expect(await rowsOf(f.c)).toBe(before);
    expect(await decide(checker)).toBe('approved');
  });
});

describe('a supplier payment written by the previous release', () => {
  it('is approved by a UUID-shaped owner, not by its maker of the other shape', async () => {
    const { company: c, bank } = await payCompany(pool, [[owner, 'owner'], [checker, 'owner'], [BOT, 'owner']], companies);
    await plantRule(pool, c, 'owner', { documentType: 'supplier_payment', name: 'w7 shape' });
    await enforcePay(pool, c, 'supplier_payment', owner);
    const supplier = await plantSupplier(pool, c);
    const payment = await asRole(pool, 'app_user', c, { sub: BOT }, async (cl) => {
      const createdBy = (await cl.query("SELECT id FROM users WHERE id::TEXT ~ '^[0-9a-f]{8}-' LIMIT 1")).rows[0]?.id ?? NIL;
      // supplierRefundDocument's insert: the status is a parameter there, so a draft is written by the same statement.
      return (await cl.query(`
    INSERT INTO supplier_payments (
      company_id, supplier_id, payment_date, total_amount, payment_method,
      bank_account_id, reference, description, status, gl_journal_entry_id,
      created_by, approved_by, approved_at, processed_at
    ) VALUES (
      $1::UUID, $2::UUID, $3::DATE,
      $4, $5,
      $6::UUID, $7, $8, $9,
      $10::UUID,
      $11, $12, NOW(), NOW()
    )
    RETURNING id`, [c, supplier, '2026-09-01', 1150, 'eft', bank, 'w7 ref', 'w7 shape', 'draft', null, createdBy, createdBy])).rows[0].id as string;
    }, true);
    const r = payRoutes(tokens);
    const requestId = idOf(await r.raise(owner, c, 'supplier_payment', payment));
    const before = await rowsOf(c);
    const refused = await r.decide(pool, BOT, c, requestId);
    expect(refused.state.statusCode, JSON.stringify(refused.state.body)).toBe(403);
    expect(messageOf(refused)).toMatch(REFUSED);
    expect(await rowsOf(c)).toBe(before);
    expect((await r.decide(pool, checker, c, requestId)).state.statusCode).toBe(200);
  });
});

/** Per refused type: a company of owner, checker and BOT, a document made by `owner`, and the way to raise it. */
const PLANT: Record<string, () => Promise<{ c: string; id: string }>> = {
  customer_invoice: async () => {
    const c = await invoiceCompany(pool, [[owner, 'owner'], [checker, 'owner'], [BOT, 'owner']], companies);
    await enforceInvoices(pool, c, owner);
    return { c, id: (await plantInvoice(pool, c, owner)).id };
  },
  manual_journal: async () => {
    const f = await journalCompany(pool, [[owner, 'owner'], [checker, 'owner'], [BOT, 'owner']], companies);
    await enforceJournals(pool, f.c, owner);
    return { c: f.c, id: await plantJournal(pool, f, owner) };
  },
  supplier_payment: async () => {
    const { company: c, bank } = await payCompany(pool, [[owner, 'owner'], [checker, 'owner'], [BOT, 'owner']], companies);
    await enforcePay(pool, c, 'supplier_payment', owner);
    return { c, id: (await plantPayment(pool, c, owner, bank)).id };
  },
  payment_batch: async () => {
    const { company: c, bank } = await payCompany(pool, [[owner, 'owner'], [checker, 'owner'], [BOT, 'owner']], companies);
    await enforcePay(pool, c, 'payment_batch', owner);
    return { c, id: (await plantBatch(pool, c, owner, bank)).id };
  },
};

describe('every type on the list', () => {
  const post = (user: string, c: string, body: Record<string, unknown>) =>
    callRoute(approvalRequests, tokens[user]!, c, 'POST', body, '/api/accounting/approval-requests');

  it('is planted below', () => expect(Object.keys(PLANT).sort()).toEqual(refusedTypes()));

  it.each(Object.keys(PLANT))('%s: refused to an id that is not UUID-shaped, which may still reject; a UUID-shaped owner approves', async (type) => {
    const { c, id } = await PLANT[type]!();
    await plantRule(pool, c, 'owner', { documentType: type, name: 'w7 shape' });
    const raise = async (by: string) => {
      const res = await post(by, c, { action: 'request', documentType: type, documentId: id });
      expect(res.state.statusCode, JSON.stringify(res.state.body)).toBe(200);
      return idOf(res);
    };
    const first = await raise(owner);
    const before = await rowsOf(c);
    const refused = await post(BOT, c, { action: 'approve', requestId: first, expectedDigest: await digestOf(first) });
    expect(refused.state.statusCode, JSON.stringify(refused.state.body)).toBe(403);
    expect(messageOf(refused)).toMatch(REFUSED);
    expect(await rowsOf(c)).toBe(before);
    expect((await post(BOT, c, { action: 'reject', requestId: first })).state.statusCode).toBe(200);
    const second = await raise(owner);
    const ok = await post(checker, c, { action: 'approve', requestId: second, expectedDigest: await digestOf(second) });
    expect(ok.state.statusCode, JSON.stringify(ok.state.body)).toBe(200);
    expect(await requestRow(pool, second)).toMatchObject({ status: 'approved', decided_by: checker });
  });

  it('the refusal covers the only owner approving their own request; they may withdraw it', async () => {
    const f = await journalCompany(pool, [[BOT, 'owner'], [checker, 'viewer']], companies);
    await journalRule(plantRule, pool, f.c);
    await enforceJournals(pool, f.c, BOT);
    const journal = await plantJournal(pool, f, checker);
    const r = journalRoutes(tokens);
    const requestId = idOf(await r.raise(BOT, f.c, journal));
    const before = await rowsOf(f.c);
    const refused = await r.decide(pool, BOT, f.c, requestId);
    expect(refused.state.statusCode, JSON.stringify(refused.state.body)).toBe(403);
    expect(messageOf(refused)).toMatch(REFUSED);
    expect(await rowsOf(f.c)).toBe(before);
    expect((await r.decide(pool, BOT, f.c, requestId, 'reject')).state.statusCode).toBe(200);
  });
});

describe('the author columns', () => {
  it('still uuid are the ones the census names', async () => {
    const all = [...new Set([...authorColumns().values()].flat())];
    const { rows } = await pool.query(`SELECT table_name || '.' || column_name AS c, udt_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name || '.' || column_name = ANY($1)`, [all]);
    expect(rows).toHaveLength(all.length);
    expect(rows.filter((r) => String(r.udt_name).endsWith('uuid')).map((r) => r.c).sort()).toEqual([...UUID_AUTHOR_COLUMNS].sort());
  });
});

describe("a pay run's preparer", () => {
  let r: Awaited<ReturnType<typeof rig>>;
  beforeAll(async () => { r = await rig('w7shape'); await r.setup(); await r.employee(20000); }, 90000);
  afterAll(() => r.teardown());

  it('stored in upper case is still its author: refused in SQL and by the route; another approver approves', async () => {
    const preparer = await r.addUser('owner');
    const run = String((await r.api.createRun(5)).body.data!.id);
    expect((await r.api.calculate(run)).statusCode).toBe(200);
    await r.pool.query('UPDATE payroll_run_headers SET prepared_by = $2 WHERE id = $1', [run, preparer.toUpperCase()]);
    const ar = (user: string, body: unknown) =>
      r.call(approvalRequests as Route, 'POST', '/api/accounting/approval-requests', undefined, { user, body });
    const raised = await ar(r.admin, { action: 'request', documentType: 'pay_run', documentId: run });
    expect(raised.statusCode, JSON.stringify(raised.body)).toBe(200);
    const { id, documentDigest } = raised.body.data as { id: string; documentDigest: string };
    const { rows: [a] } = await r.pool.query("SELECT approval_document_authors($1, 'pay_run', $2) AS s", [r.company, run]);
    expect(a.s).toEqual([preparer.toUpperCase()]);
    expect(await outcome(asRole(r.pool, 'app_user', r.company, { sub: preparer },
      async (cl) => decideFn(cl, r.company, id, 'approved', preparer, documentDigest)))).toBe('RA001');
    expect((await ar(preparer, { action: 'approve', requestId: id, expectedDigest: documentDigest })).statusCode).toBe(403);
    expect((await requestRow(r.pool, id))?.status).toBe('pending');
    const ok = await ar(r.approver, { action: 'approve', requestId: id, expectedDigest: documentDigest });
    expect(ok.statusCode, JSON.stringify(ok.body)).toBe(200);
  }, 120000);
});
