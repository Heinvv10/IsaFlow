/**
 * Wave 7 AAb (migration 1065): the approver rule on the paths where the database holds it for every release that runs on
 * this schema. The statements are those both releases send, as app_user with the user's own session: a tax directive's
 * approval and expiry change (taxDirectiveService.updateTaxDirective), and a bill or invoice written under the import
 * exemption (approvalGateExempt). A directive's approval through its route too, where the refusal is one 403. Then a supplier's bank details whose latest verifier may not approve.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import directiveRoute from '../../pages/api/accounting/tax-directives/[id]';
import { ID_MAY_NOT_DECIDE } from '@/modules/accounting/services/gl/approvalRank';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { callRoute, createUser, newCompany, plantRule, reasonOf, sign } from './r035-approval.helpers';
import { enforce } from './r035-pr2.helpers';
import { enforceInvoices } from './r035-pr4.helpers';
import { cleanupPr5, plantApprovedBatch } from './r035-pr5.helpers';
import { asRole, outcome } from './r035-n1.helpers';
import { bankCompany, bankRoutes } from './supplier-bank-verification.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const companies: string[] = [];
const tokens: Record<string, string> = {};
const BOT = `sage-import-bot-w7paths-${Date.now()}`;
let owner: string, other: string;

beforeAll(async () => {
  owner = await createUser(pool, tokens);
  other = await createUser(pool, tokens);
  await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [BOT, `${BOT}@example.invalid`]);
  tokens[BOT] = await sign(BOT);
});
afterAll(async () => {
  await pool.query('DELETE FROM tax_directives WHERE company_id = ANY($1)', [companies]);
  await cleanupPr5(pool, companies, [owner, other, BOT]);
});

/** `fn` rolled back, as app_user in `user`'s session, or as a job (no session): 'ok' or the SQLSTATE. */
async function as(user: string | null, c: string, fn: (db: PoolClient) => Promise<unknown>): Promise<string> {
  if (user !== null) return outcome(asRole(pool, 'app_user', c, { sub: user }, fn));
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    return await outcome(fn(db));
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
}

describe('a tax directive', () => {
  const directive = async (status: string, expiry: string | null) => {
    // 'accountant' is stored as a manager with Approve withheld (1010c).
    const c = await newCompany(pool, [[owner, 'owner'], [BOT, 'accountant'], [other, 'accountant']], companies);
    const id = (await pool.query(
      `INSERT INTO tax_directives(company_id, employee_name, directive_type, amount, tax_rate, effective_date, expiry_date, status, requested_by)
       VALUES($1,'Wanda Test','fixed_percentage',0,0.2,'2026-03-01',$2,$3,$4) RETURNING id`, [c, expiry, status, owner])).rows[0].id as string;
    const update = (user: string | null, change: { status?: string; expiry?: string | null; by?: string | null }) => as(user, c, async (db) => {
      const { rowCount } = await db.query(
        `UPDATE tax_directives SET status = COALESCE($3::text, status), expiry_date = CASE WHEN $4 THEN $5::date ELSE expiry_date END,
           approved_by = COALESCE($6, approved_by), updated_at = NOW() WHERE company_id = $1 AND id = $2`,
        [c, id, change.status ?? null, 'expiry' in change, change.expiry ?? null, change.by ?? null]);
      expect(rowCount).toBe(1);
    });
    return { c, id, update };
  };

  it('is approved by a user who may approve, and by nobody else; anyone with access still declines or cancels it', async () => {
    const { c, update } = await directive('pending', null);
    expect(await update(BOT, { status: 'approved', by: BOT })).toBe('RA002');
    expect(await update(BOT, { status: 'approved', by: owner })).toBe('RA002');
    expect(await update(null, { status: 'approved', by: BOT })).toBe('RA002');
    expect(await update(other, { status: 'approved', by: other })).toBe('ok');
    expect(await update(null, { status: 'approved' })).toBe('ok');
    expect(await update(BOT, { status: 'cancelled' })).toBe('ok');
    const insert = (user: string, status: string) => as(user, c, (db) => db.query(
      `INSERT INTO tax_directives(company_id, employee_name, directive_type, amount, effective_date, status)
       VALUES($1,'Wanda Test','severance',100,'2026-03-01',$2)`, [c, status]));
    expect([await insert(BOT, 'pending'), await insert(BOT, 'approved'), await insert(other, 'approved')]).toEqual(['ok', 'RA002', 'ok']);
  });

  it('once approved, has its expiry extended only by a user who may approve; shortening it is open', async () => {
    const { update } = await directive('approved', '2026-03-31');
    expect([await update(BOT, { expiry: '2026-12-31' }), await update(BOT, { expiry: null })]).toEqual(['RA002', 'RA002']);
    expect([await update(other, { expiry: '2026-12-31' }), await update(other, { expiry: null })]).toEqual(['ok', 'ok']);
    expect([await update(BOT, { expiry: '2026-03-15' }), await update(BOT, {})]).toEqual(['ok', 'ok']);
    expect(await update(BOT, { status: 'cancelled' })).toBe('ok');
  });
});

describe("a tax directive's route", () => {
  it('refuses such a user with one 403, whether the directive is pending or approved already, and changes nothing', async () => {
    const c = await newCompany(pool, [[owner, 'owner'], [BOT, 'accountant'], [other, 'admin']], companies);
    await pool.query("INSERT INTO company_user_permissions(company_id, user_id, module_key, can_read, can_write) VALUES($1,$2,'payroll',true,true)", [c, BOT]);
    const plant = async (status: string, by: string | null) => (await pool.query(
      `INSERT INTO tax_directives(company_id, employee_name, directive_type, amount, effective_date, status, requested_by, approved_by)
       VALUES($1,'Wanda Test','severance',100,'2026-03-01',$2,$3,$4) RETURNING id`, [c, status, owner, by])).rows[0].id as string;
    const row = async (id: string) => (await pool.query('SELECT to_jsonb(d) AS d FROM tax_directives d WHERE id = $1', [id])).rows[0].d;
    const patch = async (user: string, id: string, body: Record<string, unknown>) => {
      const { state } = await callRoute(directiveRoute, tokens[user]!, c, 'PATCH', body, `/api/accounting/tax-directives/${id}`, { id });
      return { status: state.statusCode, message: (state.body as { error?: { message?: string } }).error?.message };
    };
    const [pending, approved] = [await plant('pending', null), await plant('approved', other)];
    for (const id of [pending, approved]) {
      const before = await row(id);
      expect(await patch(BOT, id, { status: 'approved' })).toEqual({ status: 403, message: ID_MAY_NOT_DECIDE });
      expect(await row(id)).toEqual(before);
    }
    expect((await patch(BOT, approved, { issued_date: '2026-03-01' })).status).toBe(200);
    expect((await patch(other, pending, { status: 'approved' })).status).toBe(200);
  });
});

describe('the import exemption', () => {
  const members: [string, string][] = [];
  const write = (table: 'supplier' | 'customer') => async () => {
    members.splice(0, members.length, [owner, 'owner'], [BOT, 'accountant'], [other, 'accountant']);
    const c = await newCompany(pool, members, companies);
    await plantRule(pool, c, 'manager', { documentType: `${table}_invoice` });
    await (table === 'supplier' ? enforce : enforceInvoices)(pool, c, owner);
    const party = (await pool.query(`INSERT INTO ${table}s(company_id,name) VALUES($1,'w7 import') RETURNING id`, [c])).rows[0].id;
    return (user: string | null, paid: number, exempt = true) => as(user, c, async (db) => {
      if (exempt) await db.query("SELECT set_config('isaflow.approval_gate_exempt', 'import', true)");
      await db.query(
        `INSERT INTO ${table}_invoices(company_id,${table}_id,invoice_number,invoice_date,due_date,subtotal,tax_amount,total_amount,amount_paid,status,created_by)
         VALUES($1,$2,'W7-1','2026-09-01','2026-10-01',100,15,115,$3,$4,$5)`, [c, party, paid, paid >= 115 ? 'paid' : paid > 0 ? 'partially_paid' : 'approved', user ?? owner]);
    });
  };

  it.each(['supplier', 'customer'] as const)('brings in an open %s invoice only for a user who may approve; one paid in full for anyone', async (table) => {
    const insert = await write(table)();
    expect([await insert(BOT, 0), await insert(BOT, 50), await insert(BOT, 115)]).toEqual(['P0001', 'P0001', 'ok']);
    expect([await insert(other, 0), await insert(null, 0)]).toEqual(['ok', 'ok']);
    expect(await insert(other, 0, false)).toBe('P0001');
  });
});

describe("a supplier's bank details", () => {
  it('last verified by a user who may not approve are unverified: no payment leaves until an approver verifies them', async () => {
    const r = bankRoutes(pool, tokens);
    const { company: c, bank } = await bankCompany(pool, [[owner, 'owner'], [other, 'admin'], [BOT, 'viewer']], companies);
    const batch = await plantApprovedBatch(pool, c, owner, bank, [1150]);
    const s = batch.members[0]!.supplierId;
    expect((await r.toggle(owner, c, true)).state.statusCode).toBe(200);
    const db = await pool.connect();
    try { // a verification from before 1065
      await db.query('BEGIN');
      await db.query('SET LOCAL session_replication_role = replica');
      await db.query(`INSERT INTO supplier_bank_verifications(company_id, supplier_id, fingerprint, kind, method, note, verified_by)
        SELECT company_id, id, supplier_bank_fingerprint(bank_name, bank_account_number, bank_branch_code, bank_account_type, bank_account_holder),
               'verified', 'phone_known_number', 'Called the number on file', $2 FROM suppliers WHERE id = $1`, [s, BOT]);
      await db.query('COMMIT');
    } finally { db.release(); }
    const state = async () => (await r.state(owner, c, s)).state;
    expect(await state()).toBe('unverified');
    await r.changeBank(owner, c, s, { bankAccountNumber: '62000000002' });
    await r.changeBank(owner, c, s, { bankAccountNumber: '62000000001' });
    expect(await state()).toBe('unverified');
    const refused = await r.eft(owner, c, batch.id);
    expect([refused.state.statusCode, reasonOf(refused)]).toEqual([409, 'SUPPLIER_BANK_DETAILS_UNVERIFIED']);
    const verified = await r.verify(other, c, s);
    expect(verified.state.statusCode, JSON.stringify(verified.state.body)).toBe(200);
    expect(await state()).toBe('verified');
    const paid = await r.eft(owner, c, batch.id);
    expect(paid.state.statusCode, JSON.stringify(paid.state.body)).toBe(200);
  });
});
