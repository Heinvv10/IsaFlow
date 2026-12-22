/**
 * Wave 7 AAb (migration 1065): who may approve, one rule for every document type (approval_id_may_decide in SQL,
 * idMayDecide in the app). A user whose id is not UUID-shaped creates and edits, but approves nothing, is nobody's
 * eligible approver and never uses the sole-approver exception. They may reject, as their role allows, and withdraw.
 *
 *  1. Every type that can be raised for approval, through the route and through the SQL function the previous release
 *     calls: such a member's approval is refused with nothing changed, a UUID-shaped owner approves; and their
 *     rejection stands, on both. A platform admin with no membership approves nothing.
 *  2. A company whose only other owner is such a member answers exactly as a company with no other owner.
 *  3. The only owner being such a member: refused their own request, with a plain sentence; they may withdraw it.
 *  4. A UUID written without dashes is not UUID-shaped, however the previous release stored it as a maker.
 *  5. Supplier bank details and bank rules, which count and rank members the same way.
 * The halts, the users.id CHECK and the function catalogue: w7-aab-decider-rule-schema.int.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import approvalRequests from '../../pages/api/accounting/approval-requests';
import { ENFORCEABLE_DOCUMENT_TYPES } from '@/modules/accounting/services/gl/approvalRuleOptions';
import { ID_MAY_NOT_DECIDE } from '@/modules/accounting/services/gl/approvalRank';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { callRoute, createUser, plantBill, plantRule, reasonOf, sign } from './r035-approval.helpers';
import { dataOf, enforce, messageOf, postableCompany } from './r035-pr2.helpers';
import { enforceType, noteCompany, plantNote, type NoteType } from './r035-pr3.helpers';
import { enforceInvoices, invoiceCompany, plantInvoice } from './r035-pr4.helpers';
import { enforcePay, payCompany, plantBatch, plantPayment, plantSupplier } from './r035-pr5.helpers';
import { enforceJournals, journalCompany, plantJournal } from './r035-pr6.helpers';
import { asRole, decideFn, outcome, requestRow } from './r035-n1.helpers';
import { bankCompany, bankRoutes, verificationsOf } from './supplier-bank-verification.helpers';
import { cleanupRuleChanges, enforceRules, ruleRoutes } from './bank-rule-changes.helpers';
import { rig, type Route } from './brkr.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const tokens: Record<string, string> = {};
const companies: string[] = [];
const BOT = `sage-import-bot-w7rule-${Date.now()}`;
const BARE = crypto.randomUUID().replace(/-/g, ''); // a uuid column takes it and gives back the dashed form
let owner: string, checker: string;

beforeAll(async () => {
  owner = await createUser(pool, tokens); checker = await createUser(pool, tokens);
  for (const id of [BOT, BARE]) {
    await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [id, `${id}@example.invalid`]);
    tokens[id] = await sign(id);
  }
});
afterAll(() => cleanupRuleChanges(pool, companies, [owner, checker, BOT, BARE]));

type Members = [string, string][];
/** Per type: a company of `members` with the type enforced, and a document of it made by `maker`. */
const PLANT: Record<string, (members: Members, maker: string) => Promise<{ c: string; id: string }>> = {
  supplier_invoice: async (members, maker) => {
    const c = await postableCompany(pool, members, companies);
    await enforce(pool, c, owner);
    return { c, id: (await plantBill(pool, c, maker)).id };
  },
  customer_credit_note: (members, maker) => note('customer', members, maker),
  supplier_credit_note: (members, maker) => note('supplier', members, maker),
  customer_invoice: async (members, maker) => {
    const c = await invoiceCompany(pool, members, companies);
    await enforceInvoices(pool, c, owner);
    return { c, id: (await plantInvoice(pool, c, maker)).id };
  },
  manual_journal: async (members, maker) => {
    const f = await journalCompany(pool, members, companies);
    await enforceJournals(pool, f.c, owner);
    return { c: f.c, id: await plantJournal(pool, f, maker) };
  },
  supplier_payment: async (members, maker) => {
    const { company: c, bank } = await payCompany(pool, members, companies);
    await enforcePay(pool, c, 'supplier_payment', owner);
    return { c, id: (await plantPayment(pool, c, maker, bank)).id };
  },
  payment_batch: async (members, maker) => {
    const { company: c, bank } = await payCompany(pool, members, companies);
    await enforcePay(pool, c, 'payment_batch', owner);
    return { c, id: (await plantBatch(pool, c, maker, bank)).id };
  },
};
async function note(type: NoteType, members: Members, maker: string) {
  const c = await noteCompany(pool, members, companies);
  await enforceType(pool, c, type, owner);
  return { c, id: (await plantNote(pool, c, maker, type)).id };
}

const post = (user: string, c: string, body: Record<string, unknown>) =>
  callRoute(approvalRequests, tokens[user]!, c, 'POST', body, '/api/accounting/approval-requests');
async function raise(by: string, c: string, type: string, id: string): Promise<{ id: string; digest: string }> {
  const res = await post(by, c, { action: 'request', documentType: type, documentId: id });
  expect(res.state.statusCode, JSON.stringify(res.state.body)).toBe(200);
  const request = dataOf<{ id: string; documentDigest: string }>(res);
  return { id: request.id, digest: request.documentDigest };
}
const approve = (by: string, c: string, r: { id: string; digest: string }) =>
  post(by, c, { action: 'approve', requestId: r.id, expectedDigest: r.digest });
/** The previous release's decideRequestRow: approval_request_decide as app_user, the decider lowered. */
const decideSql = (by: string, c: string, r: { id: string; digest: string }, decision: string) =>
  outcome(asRole(pool, 'app_user', c, { sub: by }, async (cl) => decideFn(cl, c, r.id, decision, by.toLowerCase(), r.digest)));
const refusedPlainly = (res: Awaited<ReturnType<typeof post>>) => {
  expect(res.state.statusCode, JSON.stringify(res.state.body)).toBe(403);
  expect(messageOf(res)).toBe(ID_MAY_NOT_DECIDE);
};
const auditRows = async (c: string) => (await pool.query(
  'SELECT count(*)::int AS n FROM audit_log WHERE company_id = $1', [c])).rows[0].n as number;

describe('1: every document type', () => {
  it('is planted here: a new enforceable type needs its own case', () =>
    expect(Object.keys(PLANT).sort()).toEqual([...ENFORCEABLE_DOCUMENT_TYPES].sort()));

  it.each(Object.keys(PLANT))('%s: such a member cannot approve, a UUID-shaped owner can; such a member may reject', async (type) => {
    const { c, id } = await PLANT[type]!([[owner, 'owner'], [checker, 'owner'], [BOT, 'owner']], owner);
    await plantRule(pool, c, 'owner', { documentType: type, name: 'w7 rule' });
    const r = await raise(owner, c, type, id);
    const [before, audited] = [await requestRow(pool, r.id), await auditRows(c)];
    refusedPlainly(await approve(BOT, c, r));
    expect(await decideSql(BOT, c, r, 'approved')).toBe('RA002');
    expect(await decideSql(BOT, c, r, 'rejected')).toBe('ok'); // rolled back
    expect([await requestRow(pool, r.id), await auditRows(c)]).toEqual([before, audited]);
    const ok = await approve(checker, c, r);
    expect(ok.state.statusCode, JSON.stringify(ok.state.body)).toBe(200);
    expect(await requestRow(pool, r.id)).toMatchObject({ status: 'approved', decided_by: checker });
    const again = await PLANT[type]!([[owner, 'owner'], [BOT, 'owner'], [checker, 'viewer']], owner);
    await plantRule(pool, again.c, 'owner', { documentType: type, name: 'w7 rule' });
    const other = await raise(owner, again.c, type, again.id);
    expect((await post(BOT, again.c, { action: 'reject', requestId: other.id })).state.statusCode).toBe(200);
    expect(await requestRow(pool, other.id)).toMatchObject({ status: 'rejected', decided_by: BOT });
  });

  it('the role checks still govern a rejection: a manager of that id shape cannot reject what demands an owner', async () => {
    const { c, id } = await PLANT.supplier_invoice!([[owner, 'owner'], [BOT, 'manager']], owner);
    await plantRule(pool, c, 'owner', { name: 'w7 rule' });
    const r = await raise(owner, c, 'supplier_invoice', id);
    const refused = await post(BOT, c, { action: 'reject', requestId: r.id });
    expect([refused.state.statusCode, messageOf(refused)]).toEqual([403, 'This approval requires the owner role']);
    expect(await decideSql(BOT, c, r, 'rejected')).toBe('RA002');
  });

  it.each(['such an id', 'a UUID-shaped id'])('a platform admin with no membership approves nothing (%s)', async (shape) => {
    const admin = shape === 'such an id' ? `${BOT}-platform` : crypto.randomUUID();
    await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'super_admin',true)", [admin, `${admin}@example.invalid`]);
    try {
      tokens[admin] = await sign(admin);
      const { c, id } = await PLANT.supplier_invoice!([[owner, 'owner'], [checker, 'owner']], owner);
      await plantRule(pool, c, 'owner', { name: 'w7 rule' });
      const r = await raise(owner, c, 'supplier_invoice', id);
      expect((await approve(admin, c, r)).state.statusCode).toBe(403);
      // The SQL function answers a non-member with no row, as for a request that does not exist.
      expect(await asRole(pool, 'app_user', c, { sub: admin }, async (cl) => (await decideFn(cl, c, r.id, 'approved', admin, r.digest)).rowCount)).toBe(0);
      expect((await requestRow(pool, r.id))?.status).toBe('pending');
    } finally {
      await pool.query('DELETE FROM users WHERE id = $1', [admin]);
    }
  });
});

describe('1: a pay run', () => {
  let r: Awaited<ReturnType<typeof rig>>;
  beforeAll(async () => { r = await rig('w7rule'); await r.setup(); await r.employee(20000); }, 90000);
  afterAll(() => r.teardown());

  it('such a member cannot approve; the approver can', async () => {
    await pool.query("INSERT INTO company_users(company_id,user_id,role) VALUES($1,$2,'owner')", [r.company, BOT]);
    try {
      const run = String((await r.api.createRun(5)).body.data!.id);
      expect((await r.api.calculate(run)).statusCode).toBe(200);
      const raised = await r.call(approvalRequests as Route, 'POST', '/api/accounting/approval-requests', undefined,
        { user: r.admin, body: { action: 'request', documentType: 'pay_run', documentId: run } });
      expect(raised.statusCode, JSON.stringify(raised.body)).toBe(200);
      const request = { id: String(raised.body.data!.id), digest: String(raised.body.data!.documentDigest) };
      refusedPlainly(await approve(BOT, r.company, request));
      expect(await decideSql(BOT, r.company, request, 'approved')).toBe('RA002');
      const ok = await r.call(approvalRequests as Route, 'POST', '/api/accounting/approval-requests', undefined,
        { user: r.approver, body: { action: 'approve', requestId: request.id, expectedDigest: request.digest } });
      expect(ok.statusCode, JSON.stringify(ok.body)).toBe(200);
    } finally {
      await pool.query('DELETE FROM company_users WHERE company_id = $1 AND user_id = $2', [r.company, BOT]);
    }
  }, 120000);
});

describe('2: a company whose only other owner is such a member answers as one with no other owner', () => {
  const COMPANIES: [string, () => Members][] = [
    ['no other owner', () => [[owner, 'owner'], [checker, 'manager']]],
    ['such an owner as well', () => [[owner, 'owner'], [checker, 'manager'], [BOT, 'owner']]],
  ];
  const answers = async (type: string, members: Members) => {
    // Raised by the owner, who made it: the sole-approver exception, through the route.
    const own = await PLANT[type]!(members, owner);
    await plantRule(pool, own.c, 'owner', { documentType: type, name: 'w7 sole' });
    const first = await approve(owner, own.c, await raise(owner, own.c, type, own.id));
    // And through the SQL function alone, on what the previous release reads for the same test.
    const old = await PLANT[type]!(members, owner);
    await plantRule(pool, old.c, 'owner', { documentType: type, name: 'w7 sole' });
    const request = await raise(owner, old.c, type, old.id);
    const others = await asRole(pool, 'app_user', old.c, { sub: owner }, async (cl) => (await cl.query(
      "SELECT count(*)::int AS n FROM approval_company_other_members($1, $2) m WHERE m.role = 'owner'", [old.c, owner])).rows[0].n);
    const second = await decideSql(owner, old.c, request, 'approved');
    // Raised by the manager on the owner's document: the owner is its author, and nobody else is left.
    const stuck = await PLANT[type]!(members, owner);
    await plantRule(pool, stuck.c, 'owner', { documentType: type, name: 'w7 sole' });
    const dead = await approve(owner, stuck.c, await raise(checker, stuck.c, type, stuck.id));
    return { route: first.state.statusCode, others, sql: second, author: [dead.state.statusCode, messageOf(dead)] };
  };

  it.each(['supplier_invoice', 'customer_invoice', 'manual_journal'])('%s', async (type) => {
    const [without, withOne] = [await answers(type, COMPANIES[0]![1]()), await answers(type, COMPANIES[1]![1]())];
    expect(without).toMatchObject({ route: 200, others: 0, sql: 'ok' });
    expect(without.author[0]).toBe(403);
    expect(without.author[1]).toMatch(/You are the only eligible approver/);
    expect(withOne).toEqual(without);
  });
});

describe('2: under a rule any member could clear', () => {
  it('such a member still does not count', async () => {
    const { c, id } = await PLANT.manual_journal!([[owner, 'owner'], [BOT, 'owner']], owner);
    await plantRule(pool, c, 'viewer', { documentType: 'manual_journal', name: 'w7 viewer' });
    const r = await raise(owner, c, 'manual_journal', id);
    expect(await decideSql(owner, c, r, 'approved')).toBe('ok');
    const again = await PLANT.manual_journal!([[owner, 'owner'], [BOT, 'owner']], owner);
    await plantRule(pool, again.c, 'viewer', { documentType: 'manual_journal', name: 'w7 viewer' });
    expect((await approve(owner, again.c, await raise(owner, again.c, 'manual_journal', again.id))).state.statusCode).toBe(200);
  });
});

describe('3: the only owner is such a member', () => {
  it.each(['customer_invoice', 'manual_journal', 'supplier_invoice'])('%s: refused their own request, which they may withdraw', async (type) => {
    const { c, id } = await PLANT[type]!([[BOT, 'owner'], [checker, 'manager']], checker);
    await plantRule(pool, c, 'owner', { documentType: type, name: 'w7 bot' });
    const r = await raise(BOT, c, type, id);
    refusedPlainly(await approve(BOT, c, r));
    expect(await decideSql(BOT, c, r, 'approved')).toBe('RA002');
    expect((await requestRow(pool, r.id))?.status).toBe('pending');
    expect((await post(BOT, c, { action: 'reject', requestId: r.id })).state.statusCode).toBe(200);
    expect((await requestRow(pool, r.id))?.status).toBe('rejected');
  });
});

describe('4: a UUID without its dashes', () => {
  it("stored dashed as a bill's author by the previous release: that member is refused, not taken for someone else", async () => {
    const { c, id } = await PLANT.supplier_invoice!([[owner, 'owner'], [checker, 'owner'], [BARE, 'owner']], owner);
    await plantRule(pool, c, 'owner', { name: 'w7 bare' });
    // supplierInvoiceContentEditor (part 1): approval_add_author(col, $1::UUID).
    const { rows } = await pool.query(`UPDATE supplier_invoices SET content_authors = approval_add_author(content_authors, $1::UUID)
      WHERE id = $2 RETURNING content_authors AS s`, [BARE, id]);
    expect(rows[0].s).not.toContain(BARE);
    const r = await raise(owner, c, 'supplier_invoice', id);
    refusedPlainly(await approve(BARE, c, r));
    expect(await decideSql(BARE, c, r, 'approved')).toBe('RA002');
    expect((await approve(checker, c, r)).state.statusCode).toBe(200);
  });
});

describe('5: supplier bank details and bank rules', () => {
  it('bank details: such an owner neither verifies nor counts, so the only other owner verifies their own change', async () => {
    const r = bankRoutes(pool, tokens);
    const { company: c } = await bankCompany(pool, [[owner, 'owner'], [BOT, 'owner']], companies);
    const s = await plantSupplier(pool, c);
    const switched = await r.toggle(BOT, c, true);
    expect([switched.state.statusCode, reasonOf(switched)]).toEqual([403, 'VERIFIER_ROLE_REQUIRED']);
    expect((await r.toggle(owner, c, true)).state.statusCode).toBe(200);
    await r.changeBank(owner, c, s, { bankAccountNumber: '62444444444' });
    refusedPlainly(await r.verify(BOT, c, s));
    // The guard alone, as the previous release reaches it.
    const { fingerprint } = await r.state(owner, c, s);
    expect(await outcome(asRole(pool, 'app_user', c, { sub: BOT }, async (cl) => cl.query(`INSERT INTO supplier_bank_verifications
      (company_id, supplier_id, fingerprint, kind, method, note, verified_by) VALUES ($1,$2,$3,'verified','phone_known_number','called',$4)`,
    [c, s, fingerprint, BOT])))).toBe('23514');
    expect((await r.verify(owner, c, s)).state.statusCode).toBe(200);
    expect((await verificationsOf(pool, s)).at(-1)).toMatchObject({ kind: 'self_verified', verified_by: owner });
  });

  it('a bank rule: such an owner neither approves nor counts, so the only other owner approves their own proposal; such an owner may reject', async () => {
    const r = ruleRoutes(tokens);
    const f = await journalCompany(pool, [[owner, 'owner'], [BOT, 'owner']], companies);
    await enforceRules(pool, f.c, owner);
    const change = dataOf<{ changeId: string }>(await r.create(owner, f.c, { glAccountId: f.expA, autoCreateEntry: true })).changeId;
    refusedPlainly(await r.decide(BOT, f.c, change, 'approve'));
    // The guard alone, as the previous release reaches it: an approval refused, a rejection taken (rolled back).
    const decideRow = (decision: string) => outcome(asRole(pool, 'app_user', f.c, { sub: BOT }, async (cl) => cl.query(
      `INSERT INTO bank_rule_change_decisions (company_id, change_id, decision, decided_by, rule_id)
       VALUES ($1, $2, $3, $4, CASE WHEN $3 = 'approved' THEN gen_random_uuid() END)`, [f.c, change, decision, BOT])));
    expect([await decideRow('approved'), await decideRow('rejected')]).toEqual(['23514', 'ok']);
    expect((await r.decide(owner, f.c, change, 'approve')).state.statusCode).toBe(200);

    const second = dataOf<{ changeId: string }>(await r.create(owner, f.c, { glAccountId: f.expA, autoCreateEntry: true, ruleName: 'w7 second' })).changeId;
    expect((await r.changes(BOT, f.c)).find((x) => x.id === second)).toMatchObject({ canDecide: true });
    expect((await r.decide(BOT, f.c, second, 'reject')).state.statusCode).toBe(200);
  });

  it('a bank rule: the only owner, being such a member, withdraws their own proposal but cannot approve it or switch approval on', async () => {
    const r = ruleRoutes(tokens);
    const f = await journalCompany(pool, [[BOT, 'owner'], [checker, 'manager']], companies);
    expect(reasonOf(await bankRoutes(pool, tokens).toggle(BOT, f.c, true, undefined, 'bank_rule'))).toBe('APPROVER_ROLE_REQUIRED');
    await enforceRules(pool, f.c, owner);
    const change = dataOf<{ changeId: string }>(await r.create(BOT, f.c, { glAccountId: f.expA, autoCreateEntry: true })).changeId;
    refusedPlainly(await r.decide(BOT, f.c, change, 'approve'));
    expect((await r.decide(BOT, f.c, change, 'reject')).state.statusCode).toBe(200);
  });
});
