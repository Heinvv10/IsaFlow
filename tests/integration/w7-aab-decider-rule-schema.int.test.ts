/**
 * Wave 7 AAb (migration 1065): the schema half of the decider rule (behaviour: w7-aab-decider-rule.int.test.ts).
 *
 *  1. The catalogue: every function that approves, or ranks or lists the members who could, applies
 *     approval_id_may_decide, or is named below with the reason it need not. A new one turns this red.
 *  2. The SQL rule and the app's idMayDecide give one answer.
 *  3. The halts before any lock, asked again under the locks (w7-aab-lock-tries) (replayed from the 1065 file, in rolled-back transactions): an active member who can
 *     approve today and whose id is not UUID-shaped; a user id with a capital. Supplier bank details such a user verified
 *     last do not halt it: a NOTICE counts them, where that control is on. Nor do tax directive approvers without Approve: a second NOTICE. Counts and the fix, never ids. Nobody else halts, and the fix each message names clears it.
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
/** 876's reading of "verified", which the halts run on: 1065 replaces it further down. */
const VERIFIED_876 = (() => {
  const sql = readFileSync('scripts/migrations/sql/876_supplier_bank_verification.sql', 'utf8');
  const start = sql.indexOf('CREATE OR REPLACE FUNCTION public.supplier_bank_verified(');
  return sql.slice(start, sql.indexOf('\n$$;', start) + 4);
})();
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
  const ROSTER = 'lists members with their own role and counts nobody: whoever counts approvers asks the rule';
  const SETTINGS = 'who may change a rule or a switch, not a decision on a document';
  const NEED_NOT: Record<string, string> = {
    approval_roster_snapshot: ROSTER,
    approval_request_raise: `stores the snapshot; ${ROSTER}`,
    approval_request_rebind: `stores the snapshot; ${ROSTER}`,
    approval_list_member_name: 'finds a name, no role',
    bank_rule_supersede_pending: 'closes a proposal another change overtook, nobody decides',
    approval_enforcement_bank_baseline: 'writes through supplier_bank_verification_guard',
    approval_enforcement_set: SETTINGS,
    approval_rule_assert_may_demand: SETTINGS,
    approval_rule_delete: SETTINGS,
    approval_rule_may_weaken: SETTINGS,
    approval_rule_update: SETTINGS,
  };
  const APPLY = ['approval_request_decide', 'bank_control_sole_at_floor', 'bank_rule_decision_guard', 'supplier_bank_verification_guard'];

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

  it('so does every function that reads the members\' roles and sets a document approved, by name or by a status it was handed', async () => {
    const SETS = `p.prosrc ~* '\\m(update|insert\\s+into)\\s[^;]*(''approved''|\\mset\\M[^;]*\\mstatus\\s*=\\s*[pv]_\\w+)'`;
    const { rows } = await pool.query(`
      SELECT p.proname AS name, p.prosrc ~ 'approval_id_may_decide\\(' AS applies
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND ${SETS}
         AND p.prosrc ~ '\\mcompany_users\\M|\\mapproval_company_other_members\\(|\\mapproval_actor_rank\\('
       ORDER BY 1`);
    expect(rows).toEqual([{ name: 'approval_request_decide', applies: true },
      { name: 'goods_received_note_cancel', applies: false }]); // works out the receipt status of an order approved before
  });

  it('the roster lists such a member with the role they hold', async () => {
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
      expect(rows).toEqual([{ user_id: bot, role: 'owner' }]);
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
  const member = async (db: PoolClient, role: string, id = BOT) => {
    const c = crypto.randomUUID();
    await db.query("INSERT INTO companies(id,name) VALUES($1,'w7 halt')", [c]);
    await db.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [id, `${id}@example.invalid`]);
    await db.query('INSERT INTO company_users(company_id,user_id,role) VALUES($1,$2,$3)', [c, id, role]);
    return c;
  };
  const APPROVER = /^23514 1065: 1 active membership\(s\) that can approve .* Fix: suspend those users, or make those memberships viewer/;

  it('come before the first LOCK, ALTER and CREATE of anything that stays', () => {
    const code = FILE.replace(/^\s*--.*$/gm, (l) => ' '.repeat(l.length));
    expect(FILE.indexOf('-- END pre-lock halts')).toBeLessThan(code.search(/\b(LOCK TABLE|ALTER TABLE|CREATE (?!OR REPLACE FUNCTION pg_temp\.))/));
    expect(code.match(/\bNOT VALID\b/)).toBeNull();
  });

  it.each(['owner', 'admin', 'manager'])('an active %s whose id is not UUID-shaped halts it, by count; each fix it names clears it', async (role) => {
    await rolledBack(async (db) => {
      expect(await run(db)).toBe('ok');
      const c = await member(db, role);
      const message = await run(db);
      expect(message).toMatch(APPROVER);
      expect(message).not.toContain(BOT);
      await db.query('UPDATE users SET is_active = false WHERE id = $1', [BOT]);
      expect(await run(db)).toBe('ok');
      await db.query('UPDATE users SET is_active = true WHERE id = $1', [BOT]);
      expect(await run(db)).toMatch(APPROVER);
      await db.query("UPDATE company_users SET role = 'viewer' WHERE company_id = $1", [c]);
      expect(await run(db)).toBe('ok');
    });
  });

  it('a manager whose Approve is withheld does not halt it, until a module grants it back', async () => {
    await rolledBack(async (db) => {
      const c = await member(db, 'accountant'); // stored as a manager, Approve withheld (1010c)
      expect((await db.query('SELECT role, approve_withheld AS w FROM company_users WHERE company_id = $1', [c])).rows).toEqual([{ role: 'manager', w: true }]);
      expect(await run(db)).toBe('ok');
      await db.query("INSERT INTO company_user_permissions(company_id, user_id, module_key, can_approve) VALUES($1,$2,'suppliers',true)", [c, BOT]);
      expect(await run(db)).toMatch(APPROVER);
    });
  });

  it.each([['a viewer', 'viewer', ''], ['an owner with a UUID', 'owner', ''],
    ['a suspended owner', 'owner', "UPDATE users SET suspended_at = now() WHERE id = $1"],
    ['an owner of another status', 'owner', "UPDATE users SET status = 'suspended' WHERE id = $1"],
    ["a suspended company's owner", 'owner', "UPDATE companies SET status = 'suspended' WHERE id = (SELECT company_id FROM company_users WHERE user_id = $1)"],
    ['a platform admin with no membership', 'owner', 'DELETE FROM company_users WHERE user_id = $1'],
  ])('%s does not', async (who, role, change) => {
    await rolledBack(async (db) => {
      await member(db, role, who.endsWith('UUID') ? crypto.randomUUID() : BOT);
      if (who.startsWith('a platform')) await db.query("UPDATE users SET role = 'super_admin' WHERE id = $1", [BOT]);
      if (change) await db.query(change, [BOT]);
      expect(await run(db)).toBe('ok');
    });
  });

  it("supplier bank details such a user verified last do not halt it: a notice counts them where the control is on", async () => {
    await rolledBack(async (db) => {
      await db.query(VERIFIED_876);
      const notices: string[] = [];
      db.on('notice', (n) => notices.push(String(n.message)));
      const c = await member(db, 'viewer');
      await db.query('SET LOCAL session_replication_role = replica'); // rows from before the guard knew the rule
      const s = (await db.query("INSERT INTO suppliers(company_id, name, bank_name, bank_account_number) VALUES($1,'w7 halt','FNB','62000001') RETURNING id", [c])).rows[0].id;
      await db.query(`INSERT INTO supplier_bank_verifications(company_id, supplier_id, fingerprint, kind, verified_by)
        SELECT company_id, id, supplier_bank_fingerprint(bank_name, bank_account_number, bank_branch_code, bank_account_type, bank_account_holder), 'baseline', $2
          FROM suppliers WHERE id = $1`, [s, BOT]);
      expect(await run(db)).toBe('ok');
      expect(notices).toEqual([]); // the control is off: no payment reads a verification
      await db.query("INSERT INTO approval_enforcement(company_id, document_type, enabled_by) VALUES($1,'supplier_bank_details','w7')", [c]);
      expect(await run(db)).toBe('ok');
      expect(notices).toEqual([expect.stringMatching(/^1065: 1 supplier\(s\) have bank details last verified by .* until another approver verifies the details\.$/)]);
      expect(notices[0]).not.toContain(BOT);
      db.removeAllListeners('notice');
    });
  });

  it('a manager without Approve who may approve tax directives through Payroll does not halt it: a notice counts them', async () => {
    await rolledBack(async (db) => {
      const notices: string[] = [];
      db.on('notice', (n) => notices.push(String(n.message)));
      const c = await member(db, 'accountant'); // stored as a manager, Approve withheld (1010c)
      const grant = (read: boolean, write: boolean) => db.query(`INSERT INTO company_user_permissions(company_id, user_id, module_key, can_read, can_write)
        VALUES($1,$2,'payroll',$3,$4) ON CONFLICT (company_id, user_id, module_key) DO UPDATE SET can_read = $3, can_write = $4`, [c, BOT, read, write]);
      expect(await run(db)).toBe('ok');
      await grant(true, false);
      expect(await run(db)).toBe('ok');
      await grant(false, true);
      expect(await run(db)).toBe('ok');
      expect(notices).toEqual([]); // the route asks both
      await grant(true, true);
      expect(await run(db)).toBe('ok');
      expect(notices).toEqual([expect.stringMatching(/^1065: 1 active membership\(s\) without Approve, .* may approve tax directives today through Payroll\. .* another owner, admin or manager approves them\.$/)]);
      expect(notices[0]).not.toContain(BOT);
      await db.query('UPDATE users SET is_active = false WHERE id = $1', [BOT]);
      expect(await run(db)).toBe('ok');
      expect(notices).toHaveLength(1);
      db.removeAllListeners('notice');
    });
  });

  it("such a user's finished decisions do not: no later step judges them again", async () => {
    await rolledBack(async (db) => {
      const c = await member(db, 'viewer');
      await db.query('SET LOCAL session_replication_role = replica');
      await db.query(`INSERT INTO bank_rule_change_decisions(company_id, change_id, decision, decided_by, rule_id)
        VALUES($1, gen_random_uuid(), 'approved', $2, gen_random_uuid())`, [c, BOT]);
      expect(await run(db)).toBe('ok');
    });
  });

  it('a user id with a capital halts it, by count', async () => {
    await rolledBack(async (db) => {
      await db.query('ALTER TABLE users DROP CONSTRAINT users_id_lower_case');
      const id = crypto.randomUUID().replace(/^./, 'A');
      await db.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'viewer',true)", [id, `${id}@example.invalid`]);
      const message = await run(db);
      expect(message).toMatch(/^23514 1065: 1 user id\(s\) hold a capital letter.* Fix: delete the accounts no record names/);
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
