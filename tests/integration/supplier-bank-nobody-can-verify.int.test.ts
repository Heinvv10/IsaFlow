/**
 * #1661: can somebody always verify a supplier's bank details? These cases RECORD what the app does today, through the
 * real routes. They are not requirements: when the issue "supplier bank details: make sure somebody can always verify"
 * (#2045) is decided, change the expectations with it. The setter approving their own entry is not the fix (it removes the
 * control), except where it already applies: nobody else in the company reaches the admin role.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';

vi.mock('@/modules/accounting/services/ap/netcashService', () => ({ submitEftBatch: vi.fn() }));

import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { createUser, reasonOf } from './r035-approval.helpers';
import { cleanupPr5 } from './r035-pr5.helpers';
import { mcpCall } from './entity-changes-mcp.helpers';
import {
  approvedBatchPaying, bankCompany, bankRoutes, createSupplierAs, verificationsOf,
} from './supplier-bank-verification.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const companies: string[] = [];
const tokens: Record<string, string> = {};
/** o owner, a admin, b a second admin, x super_admin as a company role (no app path writes it: planted directly). */
const u = { o: '', a: '', b: '', x: '' };
const r = bankRoutes(pool, tokens);

beforeAll(async () => {
  for (const k of Object.keys(u) as (keyof typeof u)[]) u[k] = await createUser(pool, tokens);
});
afterAll(() => cleanupPr5(pool, companies, Object.values(u)));

/** A company with the control on, then a supplier the owner entered and an approved batch paying it. */
async function ownerEntered(members: [string, string][]) {
  const { company: c, bank } = await bankCompany(pool, members, companies);
  expect((await r.toggle(u.o, c, true)).state.statusCode).toBe(200);
  const s = await createSupplierAs(tokens, u.o, c);
  return { c, s, batch: await approvedBatchPaying(pool, c, bank, s, u.o) };
}

const outcome = (res: Awaited<ReturnType<typeof r.verify>>) => [res.state.statusCode, reasonOf(res)];

describe('who can verify, as it is today (#1661)', () => {
  it('owner entered the details, the only other high-rank member is a super_admin: NOBODY can verify', async () => {
    const { c, s, batch } = await ownerEntered([[u.o, 'owner'], [u.x, 'super_admin']]);

    const own = await r.verify(u.o, c, s);
    expect(outcome(own)).toEqual([403, 'SETTER_FORBIDDEN']);
    // It counts the super_admin as "another member" who must do it, and that member cannot.
    expect(JSON.stringify(own.state.body)).toContain('Another member with the admin role or above');
    expect((await r.verify(u.x, c, s)).state.statusCode).toBe(403);
    expect([(await r.state(u.o, c, s)).canVerify, (await r.state(u.x, c, s)).canVerify]).toEqual([false, false]);
    expect(await verificationsOf(pool, s)).toEqual([]);
    expect(outcome(await r.eft(u.o, c, batch))).toEqual([409, 'SUPPLIER_BANK_DETAILS_UNVERIFIED']);
  });

  it('a single owner and nobody else: the owner verifies their own entry (no second person at all)', async () => {
    const { c, s, batch } = await ownerEntered([[u.o, 'owner']]);

    expect(outcome(await r.eft(u.o, c, batch))).toEqual([409, 'SUPPLIER_BANK_DETAILS_UNVERIFIED']);
    expect((await r.verify(u.o, c, s)).state.statusCode).toBe(200);
    expect((await verificationsOf(pool, s)).map((v) => [v.kind, v.verified_by])).toEqual([['self_verified', u.o]]);
    expect((await r.eft(u.o, c, batch)).state.statusCode).toBe(200);
  });

  it('two admins who each changed part of the details: NOBODY can verify until a third one is added', async () => {
    const { c, s, batch } = await ownerEntered([[u.o, 'owner'], [u.a, 'admin']]);
    // A branch-code edit adds its editor to the people who set the current details; it does not replace the first.
    const edit = await mcpCall(pool, u.a, c, 'admin', 'update_supplier', { supplier_id: s, bank_branch_code: '632005' });
    expect(edit.isError, edit.content[0]?.text).toBeFalsy();

    for (const who of [u.o, u.a]) expect(outcome(await r.verify(who, c, s))).toEqual([403, 'SETTER_FORBIDDEN']);
    expect(await verificationsOf(pool, s)).toEqual([]);
    expect(outcome(await r.eft(u.o, c, batch))).toEqual([409, 'SUPPLIER_BANK_DETAILS_UNVERIFIED']);

    // The way out: somebody who set none of it.
    await pool.query("INSERT INTO company_users(company_id,user_id,role) VALUES($1,$2,'admin')", [c, u.b]);
    expect((await r.verify(u.b, c, s)).state.statusCode).toBe(200);
    expect((await r.eft(u.o, c, batch)).state.statusCode).toBe(200);
  });
});
