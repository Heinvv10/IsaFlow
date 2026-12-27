/**
 * Wave 7 AAb (migration 1065): a request stores the company roster it was raised on, and its sole-approver exception
 * needs that roster unchanged. 1065's approver rule must not look like a change of roster: a sole owner still approves
 * a request raised before 1065 beside a member whose id is not UUID-shaped and who could never approve. A real change
 * of any member's role, standing or membership still counts.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { createUser, plantRule, sign } from './r035-approval.helpers';
import { cleanupPr6 } from './r035-pr6.helpers';
import { messageOf } from './r035-pr2.helpers';
import { approvals, documentPlanters, type Members } from './w7-aab-decider-rule.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const tokens: Record<string, string> = {};
const companies: string[] = [];
const BOT = `import-bot-w7roster-${Date.now()}`;
const PLANT = documentPlanters(pool, companies, () => owner);
const { raise, approve, decideSql } = approvals(pool, tokens);
let owner: string, member: string;

beforeAll(async () => {
  owner = await createUser(pool, tokens); member = await createUser(pool, tokens);
  await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [BOT, `${BOT}@example.invalid`]);
  tokens[BOT] = await sign(BOT);
});
afterAll(() => cleanupPr6(pool, companies, [owner, member, BOT]));

async function raised(type: string, members: Members, role = 'owner') {
  const { c, id } = await PLANT[type]!(members, owner);
  await plantRule(pool, c, role, { documentType: type, name: 'w7 roster' });
  return { c, r: await raise(owner, c, type, id) };
}
/** The roster 708's approval_roster_snapshot stored before 1065: every other member with their own role. */
const storeAsBefore1065 = (c: string, requestId: string) => pool.query(`
  UPDATE approval_requests SET approver_roster = jsonb_build_object(
    'requester_role', (SELECT role FROM company_users WHERE company_id = $1 AND user_id = $3),
    'others', (SELECT jsonb_agg(jsonb_build_object('user_id', cu.user_id, 'role', cu.role, 'is_active', u.is_active, 'status', u.status,
                                                   'suspended', u.suspended_at IS NOT NULL) ORDER BY cu.user_id)
                 FROM company_users cu JOIN users u ON u.id = cu.user_id WHERE cu.company_id = $1 AND cu.user_id <> $3))
   WHERE id = $2`, [c, requestId, owner]);

describe('a request raised before 1065 beside a member who could never approve', () => {
  // 1010c stores a bookkeeper as a manager whose Approve is withheld.
  it.each(Object.keys(PLANT).flatMap((type) => ['viewer', 'bookkeeper'].map((role) => [type, role])))(
    '%s, a %s: the sole owner approves it, in SQL and through the route', async (type, role) => {
      const { c, r } = await raised(type!, [[owner, 'owner'], [BOT, role!]]);
      await storeAsBefore1065(c, r.id);
      expect(await decideSql(owner, c, r, 'approved')).toBe('ok');
      const ok = await approve(owner, c, r);
      expect(ok.state.statusCode, JSON.stringify(ok.state.body)).toBe(200);
    });

  it('and under a rule a viewer could clear', async () => {
    const { c, r } = await raised('manual_journal', [[owner, 'owner'], [BOT, 'viewer']], 'viewer');
    await storeAsBefore1065(c, r.id);
    expect((await approve(owner, c, r)).state.statusCode).toBe(200);
  });
});

describe('a real change of roster still counts', () => {
  const role = (who: () => string) => (c: string) => pool.query("UPDATE company_users SET role = 'manager' WHERE company_id = $1 AND user_id = $2", [c, who()]);
  it.each<[string, () => Members, (c: string) => Promise<unknown>]>([
    ['such a member is promoted', () => [[owner, 'owner'], [BOT, 'viewer']], role(() => BOT)],
    ['such a member is removed', () => [[owner, 'owner'], [BOT, 'viewer']],
      (c) => pool.query('DELETE FROM company_users WHERE company_id = $1 AND user_id = $2', [c, BOT])],
    ['such a member is added', () => [[owner, 'owner'], [member, 'viewer']],
      (c) => pool.query("INSERT INTO company_users(company_id,user_id,role) VALUES($1,$2,'viewer')", [c, BOT])],
    ['another member is promoted', () => [[owner, 'owner'], [member, 'viewer'], [BOT, 'viewer']], role(() => member)],
  ])('%s', async (_what, members, change) => {
    const { c, r } = await raised('supplier_invoice', members());
    await change(c);
    expect(await decideSql(owner, c, r, 'approved')).toBe('RA001');
    const refused = await approve(owner, c, r);
    expect([refused.state.statusCode, messageOf(refused)]).toEqual([403, expect.stringMatching(/members or roles changed since it was raised/)]);
  });
});
