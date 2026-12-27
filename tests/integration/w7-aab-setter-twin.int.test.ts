/**
 * Wave 7 AAb (migration 1065), #1977 ledger breaker R1 (ported from aab2-breaker-r1.int.test.ts and
 * r1-verification-guard-case.sql). Since 1065 a setter's id is TEXT: written in the case it was given, a case twin
 * (UP re-points the bank details, low verifies) recorded an independent 'verified' through the real route, where
 * master's uuid[] column had lowered the setter and refused it. Closed both ways:
 *  (a) write time: approval_add_author(text[], text) appends the id lowered, so a setter is stored in one spelling;
 *  (b) read time: supplierBankVerifiers.facts, supplier_bank_verification_guard and approval_enforcement_bank_baseline
 *      compare lower() on both sides (the SQL pair is pinned by w7-aab-setter-case).
 * Twins themselves can no longer be members of one company (1065's unique lower index, w7-aab-case-twin-index), so the
 * route case is the same person under another spelling: a member whose users.id has upper-case letters.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';

const submitEftBatch = vi.hoisted(() => vi.fn());
vi.mock('@/modules/accounting/services/ap/netcashService', () => ({ submitEftBatch }));

import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { createUser, sign } from './r035-approval.helpers';
import { cleanupPr5, plantSupplier } from './r035-pr5.helpers';
import { bankCompany, bankRoutes, verificationsOf } from './supplier-bank-verification.helpers';
import { allowCapitalUserIds } from './caseTwinIndex.helpers';

allowCapitalUserIds();

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const companies: string[] = [];
const tokens: Record<string, string> = {};
const r = bankRoutes(pool, tokens);
const up = crypto.randomUUID().toUpperCase();
let owner = '';

beforeAll(async () => {
  owner = await createUser(pool, tokens);
  await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [up, `${up.toLowerCase()}-up@test.local`]);
  tokens[up] = await sign(up);
});
afterAll(() => cleanupPr5(pool, companies, [owner, up]));

describe('R1: a bank-details setter is one person in any spelling', () => {
  it('(a) the setter is stored lowered; (b) the same person under an upper-case id is refused as a setter, never "verified"', async () => {
    const { company: c } = await bankCompany(pool, [[up, 'admin'], [owner, 'owner']], companies);
    const s = await plantSupplier(pool, c);
    expect((await r.toggle(owner, c, true)).state.statusCode).toBe(200);
    await r.changeBank(up, c, s, { bankAccountNumber: '62444444444' });
    const { rows: [row] } = await pool.query('SELECT bank_details_setters::text[] AS s FROM suppliers WHERE id = $1', [s]);
    expect(row.s).toEqual([up.toLowerCase()]); // (a)
    const res = await r.verify(up, c, s);
    // (b): the route refuses a setter while another member (the owner) could verify, with its own message (a reader
    // that missed the setter would try 'verified' and meet the database guard instead).
    expect(res.state.statusCode, JSON.stringify(res.state.body)).toBe(403);
    expect(JSON.stringify(res.state.body)).toMatch(/SETTER_FORBIDDEN/);
    expect((await verificationsOf(pool, s)).map((x) => x.kind)).not.toContain('verified');
    // The owner, who set nothing, verifies.
    expect((await r.verify(owner, c, s)).state.statusCode).toBe(200);
    expect((await verificationsOf(pool, s)).map((x) => x.kind)).toContain('verified');
  });
});
