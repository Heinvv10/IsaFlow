/**
 * #1661: a supplier's new or changed bank details need a SECOND person's approval before the supplier can be paid.
 * The approval is a supplier bank verification (migration 876, ap/supplierBankVerification*.ts); the payment gate is
 * assertSuppliersBankVerified, in front of the only two ways money leaves (eft-generate, netcash/submit).
 *
 * Every write here runs as app_user, as a request does: the routes through withAuth, the bank change through the
 * MCP update_supplier tool (the only writer of a supplier's bank details after creation, the app's PUT refuses
 * them), and the service-level verify with a person's session claims. The fixture rows (company, members, the
 * payment batch) are planted directly; they are not the subject.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';

const submitEftBatch = vi.hoisted(() => vi.fn());
vi.mock('@/modules/accounting/services/ap/netcashService', () => ({ submitEftBatch }));

import { als } from '@/lib/als';
import { verifySupplierBankDetails } from '@/modules/accounting/services/ap/supplierBankVerification';
import { enableEnforcement } from '@/modules/accounting/services/gl/approvalEnforcement';
import { SUPPLIER_BANK_DETAILS } from '@/modules/accounting/services/gl/approvalRuleOptions';
import { assertSuppliersBankVerified } from '@/modules/accounting/services/ap/supplierBankVerificationGate';
import { importSuppliers } from '@/modules/accounting/services/core/migrationContactService';
import { createSession } from '@/modules/accounting/services/core/migrationService';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { createUser, reasonOf } from './r035-approval.helpers';
import { cleanupPr5 } from './r035-pr5.helpers';
import { mcpCall } from './entity-changes-mcp.helpers';
import {
  approvedBatchPaying, bankCompany, bankRoutes, createSupplierAs, submissionsOf, verificationsOf,
} from './supplier-bank-verification.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const companies: string[] = [];
const tokens: Record<string, string> = {};
/** a admin (enters the supplier), b owner (switches on), c admin (the second person), x super_admin (rank, no Approve). */
const u = { a: '', b: '', c: '', x: '' };
const r = bankRoutes(pool, tokens);

beforeAll(async () => {
  for (const k of Object.keys(u) as (keyof typeof u)[]) u[k] = await createUser(pool, tokens);
});
beforeEach(() => {
  submitEftBatch.mockReset();
  submitEftBatch.mockResolvedValue({ success: true, batchReference: 'SBA-SPY', mock: true });
});
afterAll(() => cleanupPr5(pool, companies, Object.values(u)));

/** `user` changes the supplier's account number through MCP update_supplier, as app_user. */
async function changeAccountAs(user: string, c: string, supplierId: string, account: string): Promise<void> {
  const out = await mcpCall(pool, user, c, 'admin', 'update_supplier', { supplier_id: supplierId, bank_account_number: account });
  expect(out.isError, out.content[0]?.text).toBeFalsy();
}

/** `fn` as a person in their own session (app_user, session claims, the company GUC), committed unless it throws. */
async function asPerson<T>(user: string, c: string, fn: () => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE app_user');
    const claims = { sub: user, role: 'authenticated', company_id: c, session_id: crypto.randomUUID() };
    await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
    await client.query("SELECT set_config('app.current_company_id', $1, true)", [c]);
    const out = await als.run({ client, userId: user, companyId: c, claims } as never, fn);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/** The verify service itself: the app's route is closed to a super_admin member before it (withWriteAccess). */
const verifyAsPerson = (user: string, c: string, supplierId: string, fingerprint: string) => asPerson(user, c,
  () => verifySupplierBankDetails({
    companyId: c, userId: user, supplierId, fingerprint, method: 'phone_known_number', note: 'Called the number on file',
  }));

const eftStatus = async (user: string, c: string, batchId: string) => {
  const res = await r.eft(user, c, batchId);
  return { status: res.state.statusCode, reason: reasonOf(res) };
};

describe('second-person approval of a supplier\'s bank details (#1661)', () => {
  it('unapproved blocks payment; the same user is refused; a different user with Suppliers Approve unblocks; a change re-blocks', async () => {
    const { company: c, bank } = await bankCompany(pool, [[u.a, 'admin'], [u.b, 'owner'], [u.c, 'admin'], [u.x, 'super_admin']], companies);
    expect((await r.toggle(u.b, c, true)).state.statusCode).toBe(200);
    const s = await createSupplierAs(tokens, u.a, c);
    const batch = await approvedBatchPaying(pool, c, bank, s, u.a);

    // New details, nobody approved them: neither way money leaves is open.
    expect(await eftStatus(u.c, c, batch)).toEqual({ status: 409, reason: 'SUPPLIER_BANK_DETAILS_UNVERIFIED' });
    const nc = await r.netcash(u.c, c, { batchPaymentId: batch });
    expect([nc.state.statusCode, reasonOf(nc)]).toEqual([409, 'SUPPLIER_BANK_DETAILS_UNVERIFIED']);
    expect(submitEftBatch).not.toHaveBeenCalled();
    expect(await submissionsOf(pool, c)).toBe(0);

    // The person who entered them cannot approve them.
    const self = await r.verify(u.a, c, s);
    expect([self.state.statusCode, reasonOf(self)]).toEqual([403, 'SETTER_FORBIDDEN']);
    // Rank alone is not enough: a super_admin member holds no Suppliers Approve.
    const fp = (await r.state(u.c, c, s)).fingerprint!;
    // Their role cannot be granted it, so the refusal names who can act instead.
    await expect(verifyAsPerson(u.x, c, s, fp)).rejects.toMatchObject({
      code: 'APPROVE_PERMISSION_REQUIRED', message: expect.stringMatching(/cannot be granted to it\. An owner or admin/),
    });
    expect(await verificationsOf(pool, s)).toEqual([]);
    expect(await eftStatus(u.c, c, batch)).toEqual({ status: 409, reason: 'SUPPLIER_BANK_DETAILS_UNVERIFIED' });

    // A different person, with Suppliers Approve, approves: the batch can be paid.
    const ok = await r.verify(u.c, c, s);
    expect(ok.state.statusCode, JSON.stringify(ok.state.body)).toBe(200);
    expect((await verificationsOf(pool, s)).map((v) => [v.kind, v.verified_by])).toEqual([['verified', u.c]]);
    expect((await eftStatus(u.c, c, batch)).status).toBe(200);

    // Changed again (by the approver this time): blocked again, and the approver is now the one who may not approve.
    await changeAccountAs(u.c, c, s, '62222222222');
    expect(await eftStatus(u.a, c, batch)).toEqual({ status: 409, reason: 'SUPPLIER_BANK_DETAILS_UNVERIFIED' });
    const again = await r.verify(u.c, c, s);
    expect([again.state.statusCode, reasonOf(again)]).toEqual([403, 'SETTER_FORBIDDEN']);
    expect((await r.verify(u.a, c, s)).state.statusCode).toBe(200);
    expect((await eftStatus(u.a, c, batch)).status).toBe(200);
  });

  it('switching the control on (a mass approval, the baseline) also needs Suppliers Approve', async () => {
    const { company: c } = await bankCompany(pool, [[u.x, 'super_admin'], [u.b, 'owner']], companies);
    await expect(asPerson(u.x, c, () => enableEnforcement(c, SUPPLIER_BANK_DETAILS, { userId: u.x, role: 'super_admin' })))
      .rejects.toMatchObject({ code: 'APPROVE_PERMISSION_REQUIRED' });
    expect((await pool.query(
      "SELECT count(*)::INT AS n FROM approval_enforcement WHERE company_id = $1 AND document_type = 'supplier_bank_details'", [c],
    )).rows[0].n).toBe(0);
  });

  it('a supplier created by import records who set its details: the importer may not approve them', async () => {
    const { company: c } = await bankCompany(pool, [[u.a, 'admin'], [u.b, 'owner'], [u.c, 'admin']], companies);
    expect((await r.toggle(u.b, c, true)).state.statusCode).toBe(200);
    const name = `SBA import ${crypto.randomUUID().slice(0, 6)}`;
    const out = await asPerson(u.a, c, async () => importSuppliers(c, (await createSession(c, 'csv', u.a)).id, [{ name,
      bankName: 'FNB', bankAccountNumber: '62133333333', bankBranchCode: '250655', bankAccountType: 'current' }], 'skip', u.a));
    expect(out).toMatchObject({ imported: 1, errors: [] });
    const { rows: [s] } = await pool.query('SELECT id FROM suppliers WHERE company_id = $1 AND name = $2', [c, name]);
    const self = await r.verify(u.a, c, s.id);
    expect([self.state.statusCode, reasonOf(self)]).toEqual([403, 'SETTER_FORBIDDEN']);
    expect((await r.verify(u.c, c, s.id)).state.statusCode).toBe(200);
  });
});

describe('the gate in front of money leaving', () => {
  /** A supplier whose details a second person approved, under the control, and the fingerprint approved. */
  async function approvedSupplier() {
    const { company: c } = await bankCompany(pool, [[u.a, 'admin'], [u.b, 'owner'], [u.c, 'admin']], companies);
    expect((await r.toggle(u.b, c, true)).state.statusCode).toBe(200);
    const s = await createSupplierAs(tokens, u.a, c);
    expect((await r.verify(u.c, c, s)).state.statusCode).toBe(200);
    return { c, s, fingerprint: (await r.state(u.c, c, s)).fingerprint! };
  }

  it('refuses a file line built from other details, although the supplier\'s current ones are approved', async () => {
    const { c, s, fingerprint } = await approvedSupplier();
    const gate = (read: string) => asPerson(u.c, c, () => assertSuppliersBankVerified(c, [{ supplierId: s, fingerprint: read }]));
    await expect(gate(fingerprint)).resolves.toBeUndefined();
    await expect(gate('read-before-an-edit')).rejects.toMatchObject({ code: 'SUPPLIER_BANK_DETAILS_UNVERIFIED' });
  });

  it('holds the payee to the end of its request: an edit of the details waits', async () => {
    const { c, s, fingerprint } = await approvedSupplier();
    const edit = async () => {
      const other = await pool.connect();
      try {
        await other.query('BEGIN');
        await other.query("SET LOCAL lock_timeout = '500ms'");
        await other.query("UPDATE suppliers SET bank_account_number = '62144444444' WHERE id = $1", [s]);
        return 'edited';
      } catch (err) {
        return (err as { code?: string }).code;
      } finally {
        await other.query('ROLLBACK');
        other.release();
      }
    };
    await asPerson(u.c, c, async () => {
      await assertSuppliersBankVerified(c, [{ supplierId: s, fingerprint }]);
      expect(await edit()).toBe('55P03'); // lock_not_available
    });
    expect(await edit()).toBe('edited');
  });
});
