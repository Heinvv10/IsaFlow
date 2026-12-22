/**
 * Wave 7 AAb (migration 1065): the schema half of the decider rule (behaviour: w7-aab-decider-rule.int.test.ts).
 *
 *  1. The catalogue: every function that decides an approval, or ranks or lists the members who could, applies
 *     approval_id_may_decide, or is named below with the reason it need not. A new one turns this red.
 *  2. The SQL rule and the app's idMayDecide give one answer.
 *  3. The halts before any lock (replayed from the 1065 file, in rolled-back transactions): a decision by, or an
 *     approving role held by, a user whose id is not UUID-shaped; a user id with a capital. Counts, never ids. A user
 *     who cannot approve does not halt.
 *  4. users.id is lower case: a second account differing only in case is refused, so an id stored lowered (a
 *     requester who left, a supplier's bank-details setter) can never name another person.
 */
import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { idMayDecide } from '@/modules/accounting/services/gl/approvalRank';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { outcome } from './r035-n1.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
afterAll(() => pool.end());

const FILE = readFileSync('scripts/migrations/sql/1065_ap_ar_actor_columns_text.sql', 'utf8');
const HALTS = (() => {
  const [start, end] = [FILE.indexOf('-- BEGIN pre-lock halts'), FILE.indexOf('-- END pre-lock halts')];
  if (start < 0 || end < 0) throw new Error('1065 no longer marks its pre-lock halts');
  return FILE.slice(start, end);
})();

async function rolledBack(fn: (db: PoolClient) => Promise<void>): Promise<void> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await fn(db);
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
}

describe('1: every function on an approval path applies the rule', () => {
  const VIA_ROSTER = 'reads members through approval_company_other_members, which lists such a member with no role';
  const SETTINGS = 'who may change a rule or a switch, not a decision on a document';
  const NEED_NOT: Record<string, string> = {
    approval_roster_snapshot: VIA_ROSTER,
    approval_request_raise: `stores the snapshot; ${VIA_ROSTER}`,
    approval_request_rebind: `stores the snapshot; ${VIA_ROSTER}`,
    approval_list_member_name: 'finds a name, no role',
    bank_rule_supersede_pending: 'closes a proposal another change overtook, nobody decides',
    bank_rule_decision_guard: `ranks the decider by bank_control_member_rank; ${VIA_ROSTER}`,
    approval_enforcement_bank_baseline: 'writes through supplier_bank_verification_guard',
    approval_enforcement_set: SETTINGS,
    approval_rule_assert_may_demand: SETTINGS,
    approval_rule_delete: SETTINGS,
    approval_rule_may_weaken: SETTINGS,
    approval_rule_update: SETTINGS,
  };
  const APPLY = ['approval_company_other_members', 'approval_request_decide', 'bank_control_member_rank', 'supplier_bank_verification_guard'];

  it('or is named with its reason', async () => {
    const { rows } = await pool.query(`
      SELECT p.proname AS name, p.prosrc ~ 'approval_id_may_decide\\(' AS applies
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname <> 'approval_id_may_decide' AND (p.proname = ANY($1) OR p.prosrc ~
        'approval_company_other_members\\(|approval_roster_snapshot\\(|approval_actor_rank\\(|bank_control_member_rank\\(|decided_by\\s*=\\s*v_|(INTO|UPDATE)\\s+public\\.(supplier_bank_verifications|bank_rule_change_decisions)\\M')
       ORDER BY 1`, [APPLY]);
    expect(rows.filter((r) => r.applies).map((r) => r.name)).toEqual(APPLY);
    expect(rows.filter((r) => !r.applies).map((r) => r.name)).toEqual(Object.keys(NEED_NOT).sort());
  });

  it('the roster lists such a member with no role, whatever they hold', async () => {
    await rolledBack(async (db) => {
      const [c, id] = [crypto.randomUUID(), crypto.randomUUID()];
      const bot = `w7-bot-${id}`;
      await db.query("INSERT INTO companies(id,name) VALUES($1,'w7 roster')", [c]);
      await db.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true),($3,$4,'admin',true)",
        [id, `${id}@example.invalid`, bot, `${bot}@example.invalid`]);
      await db.query("INSERT INTO company_users(company_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'owner')", [c, id, bot]);
      await db.query("SELECT set_config('request.jwt.claims', $1, true), set_config('app.current_company_id', $2, true)",
        [JSON.stringify({ sub: id }), c]);
      const { rows } = await db.query('SELECT user_id, role FROM approval_company_other_members($1, $2)', [c, id]);
      expect(rows).toEqual([{ user_id: bot, role: null }]);
    });
  });
});

describe('2: one rule', () => {
  it('SQL and the app agree on every shape', async () => {
    const id = 'ab54a98c-eb0e-4bc0-9b01-0123456789ab';
    const shapes = [id, id.toUpperCase(), id.replace(/-/g, ''), id.replace('-', ''), `{${id}}`, `${id}\n`, ` ${id}`, `${id}0`, 'sage-import-bot-1', 'admin-001', ''];
    const { rows } = await pool.query('SELECT x, approval_id_may_decide(x) AS sql FROM unnest($1::text[]) WITH ORDINALITY u(x, n) ORDER BY n', [shapes]);
    expect(rows.map((r) => r.sql)).toEqual(shapes.map((x) => idMayDecide(x)));
    expect(rows.map((r) => r.sql)).toEqual([true, true, ...shapes.slice(2).map(() => false)]);
    expect((await pool.query('SELECT approval_id_may_decide(NULL) AS n')).rows[0].n).toBe(false);
  });
});

describe('3: the halts before any lock', () => {
  const BOT = `w7-halt-bot-${Date.now()}`;
  /** The message 1065 halts with on a database where `BOT` holds `role`, or 'ok'. */
  async function run(db: PoolClient): Promise<string> {
    await db.query('SAVEPOINT h');
    try {
      await db.query(HALTS);
      return 'ok';
    } catch (error) {
      return `${(error as { code?: string }).code} ${(error as Error).message}`;
    } finally {
      await db.query('ROLLBACK TO SAVEPOINT h');
    }
  }
  const member = async (db: PoolClient, role: string, set = '') => {
    const c = crypto.randomUUID();
    await db.query("INSERT INTO companies(id,name) VALUES($1,'w7 halt')", [c]);
    await db.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [BOT, `${BOT}@example.invalid`]);
    if (set) await db.query(`UPDATE users SET ${set} WHERE id = $1`, [BOT]);
    await db.query('INSERT INTO company_users(company_id,user_id,role) VALUES($1,$2,$3)', [c, BOT, role]);
    return c;
  };

  it('come before the first LOCK, ALTER, CREATE and function', () => {
    const code = FILE.replace(/^\s*--.*$/gm, (l) => ' '.repeat(l.length));
    expect(FILE.indexOf('-- END pre-lock halts')).toBeLessThan(code.search(/\b(LOCK TABLE|ALTER TABLE|CREATE )/));
    expect(code.match(/\bNOT VALID\b/)).toBeNull();
  });

  it.each(['owner', 'admin', 'manager'])('an active %s whose id is not UUID-shaped halts it, by count', async (role) => {
    await rolledBack(async (db) => {
      expect(await run(db)).toBe('ok');
      await member(db, role);
      const message = await run(db);
      expect(message).toMatch(/^23514 1065: .*decided 0 approval\(s\) and hold 1 active membership\(s\)/);
      expect(message).not.toContain(BOT);
    });
  });

  it.each([['a viewer', 'viewer', ''], ['a suspended owner', 'owner', "status = 'suspended', suspended_at = now()"],
    ['an inactive owner', 'owner', 'is_active = false']])('%s does not', async (_who, role, set) => {
    await rolledBack(async (db) => {
      await member(db, role, set);
      expect(await run(db)).toBe('ok');
    });
  });

  it.each([['an approval by such a user', 'approved', 'other', 1], ['a rejection by such a user', 'rejected', 'other', 1],
    ['a self-approval by such a user', 'approved', BOT, 1], ['but not a withdrawal', 'rejected', BOT, 0]])('%s halts it', async (_what, status, requester, n) => {
    await rolledBack(async (db) => {
      const c = await member(db, 'viewer');
      await db.query(`INSERT INTO approval_requests(company_id, document_type, document_id, requested_by, required_role, status, decided_by, decided_at)
        VALUES($1,'supplier_invoice',$2,$3,'owner',$4,$5,now())`,
      [c, crypto.randomUUID(), requester === BOT ? BOT : crypto.randomUUID(), status, BOT]);
      expect(await run(db)).toMatch(n === 1 ? /decided 1 approval\(s\) and hold 0/ : /^ok$/);
    });
  });

  it('a bank-details verification and a bank-rule decision by such a user halt it', async () => {
    await rolledBack(async (db) => {
      const c = await member(db, 'viewer');
      await db.query('SET LOCAL session_replication_role = replica'); // rows from before the guards knew the rule
      await db.query(`INSERT INTO supplier_bank_verifications(seq, company_id, supplier_id, fingerprint, kind, verified_by)
        VALUES(0, $1, gen_random_uuid(), repeat('a', 64), 'baseline', $2)`, [c, BOT]);
      expect(await run(db)).toMatch(/decided 1 approval\(s\)/);
      await db.query(`INSERT INTO bank_rule_change_decisions(company_id, change_id, decision, decided_by)
        VALUES($1, gen_random_uuid(), 'rejected', $2), ($1, gen_random_uuid(), 'superseded', $2)`, [c, BOT]);
      expect(await run(db)).toMatch(/decided 2 approval\(s\)/);
    });
  });

  it('a user id with a capital halts it, by count', async () => {
    await rolledBack(async (db) => {
      await db.query('ALTER TABLE users DROP CONSTRAINT users_id_lower_case');
      const id = crypto.randomUUID().replace(/^./, 'A');
      await db.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'viewer',true)", [id, `${id}@example.invalid`]);
      const message = await run(db);
      expect(message).toMatch(/^23514 1065: 1 user id\(s\) hold a capital letter/);
      expect(message).not.toContain(id);
    });
  });
});

describe('4: users.id is lower case', () => {
  it('the CHECK is validated', async () => {
    const { rows } = await pool.query("SELECT convalidated AS v FROM pg_constraint WHERE conname = 'users_id_lower_case' AND conrelid = 'users'::regclass");
    expect(rows).toEqual([{ v: true }]);
  });

  it.each([['a departed requester', 'mixed-rv2', 'Mixed-Rv2'], ["a departed bank-details setter", 'john', 'John'],
    ['a UUID', 'ab54a98c-eb0e-4bc0-9b01-0123456789ab', 'AB54A98C-EB0E-4BC0-9B01-0123456789AB']])(
    '%s has no case twin: neither spelling with a capital can be an account', async (_who, lower, upper) => {
      await rolledBack(async (db) => {
        await db.query("INSERT INTO users(id,email) VALUES($1,$2)", [lower, `${lower}-w7@example.invalid`]);
        await db.query('SAVEPOINT u');
        expect(await outcome(db.query('INSERT INTO users(id,email) VALUES($1,$2)', [upper, `${lower}-w7-up@example.invalid`]))).toBe('23514');
        await db.query('ROLLBACK TO SAVEPOINT u');
        expect(await outcome(db.query('UPDATE users SET id = $1 WHERE id = $2', [upper, lower]))).toBe('23514');
      });
    });
});
