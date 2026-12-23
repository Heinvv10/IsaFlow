/**
 * The bank rules pass that follows a statement upload (bulk-commit, `applyBankRules`) takes only the lines of that
 * upload: a line of another file on the same account waits for a rules run a person starts. Through the real route,
 * with an account rule, a transfer rule and a suggestion rule.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import bulkCommit from '../../pages/api/accounting/bank-transactions-bulk-commit';
import { applyRules } from '../../src/modules/accounting/services/bank/bankRulesMatchingService';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { callRoute, createUser } from './r035-approval.helpers';
import { inRequest } from './r035-pr5.helpers';
import { bankCompany, cleanupBankControlsA, type BankCompany } from './bank-controls-a.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const companies: string[] = [];
const tokens: Record<string, string> = {};
let user = '';

beforeAll(async () => { user = await createUser(pool, tokens); });
afterAll(async () => {
  await pool.query('DELETE FROM supplier_coding_history WHERE company_id = ANY($1)', [companies]);
  await cleanupBankControlsA(pool, companies, [user]);
});

async function company(): Promise<BankCompany> {
  const f = await bankCompany(pool, [[user, 'admin']], companies);
  for (const [name, pattern, account, autoCreate] of [
    ['fee', 'RPFEE', f.expA, true], ['move', 'RPMOVE', f.bank2, true], ['hint', 'RPHINT', f.expA, false],
  ] as const) {
    await pool.query(
      `INSERT INTO bank_categorisation_rules(company_id,rule_name,match_field,match_type,match_pattern,gl_account_id,
         priority,auto_create_entry,vat_code) VALUES($1,$2,'description','contains',$3,$4,1,$5,'none')`,
      [f.c, name, pattern, account, autoCreate]);
  }
  return f;
}

async function upload(f: BankCompany, content: string, fileType: 'csv' | 'qif' = 'csv', bankFormat = 'generic'): Promise<string> {
  const res = await callRoute(bulkCommit as never, tokens[user]!, f.c, 'POST', {
    bankAccountId: f.bank, bulkImportId: crypto.randomUUID(), bulkSequence: 1, filename: `s.${fileType}`, fileType,
    statementDate: '2026-09-30', csvContent: content, applyBankRules: true, ...(fileType === 'csv' ? { bankFormat } : {}),
  }, '/api/accounting/bank-transactions-bulk-commit');
  expect(res.state.statusCode, JSON.stringify(res.state.body)).toBe(200);
  return (res.state.body as { data: { batchId: string } }).data.batchId;
}

/** `<description>: posted | suggested | untouched`, for every line of the company. */
async function lines(f: BankCompany): Promise<string[]> {
  const { rows } = await pool.query(
    `SELECT description || ': ' || CASE WHEN matched_journal_line_id IS NOT NULL OR provisional_je_id IS NOT NULL THEN 'posted' -- the auto-post's is provisional
       WHEN suggested_gl_account_id IS NOT NULL THEN 'suggested' ELSE 'untouched' END AS line
     FROM bank_transactions WHERE company_id = $1 ORDER BY description`, [f.c]);
  return (rows as { line: string }[]).map((r) => r.line);
}
const csv = (...rows: string[]) => ['Date,Description,Amount,Balance', ...rows].join('\n');
const checked = (tag: string) => csv(
  '2026-09-09,Opening balance,,1000.00', `2026-09-10,RPFEE ${tag},-10.00,990.00`, `2026-09-11,RPHINT ${tag},-20.00,970.00`, `2026-09-12,RPMOVE ${tag},-30.00,940.00`);
const done = (tag: string) => [`RPFEE ${tag}: posted`, `RPHINT ${tag}: suggested`, `RPMOVE ${tag}: posted`];
const waiting = (tag: string) => [`RPFEE ${tag}: untouched`, `RPHINT ${tag}: untouched`, `RPMOVE ${tag}: untouched`];
const sorted = (...groups: string[][]) => groups.flat().sort();

describe('the rules pass after a statement upload', () => {
  it('posts and suggests nothing on the lines of a file with no verdict uploaded earlier; a person\'s rules run does', async () => {
    const f = await company();
    await upload(f, ['Date,Description,Amount', '2026-09-01,RPFEE A,-11.00', '2026-09-02,RPHINT A,-21.00', '2026-09-03,RPMOVE A,-31.00'].join('\n'));
    expect(await lines(f)).toEqual(waiting('A'));
    await upload(f, checked('B'));
    expect(await lines(f)).toEqual(sorted(waiting('A'), done('B')));
    await inRequest(pool, user, f.c, () => applyRules(f.c, f.bank, user));
    expect(await lines(f)).toEqual(sorted(done('A'), done('B')));
  });

  it('leaves a file with no verdict to a person with auto-posting on, also after a later checked upload', async () => {
    const f = await bankCompany(pool, [[user, 'admin']], companies);
    await pool.query(`INSERT INTO bank_auto_post_settings(company_id, enabled, min_confidence, amount_cap, llm_enabled,
      llm_min_confidence, llm_amount_cap, updated_at) VALUES ($1, true, 0.50, 0, false, 0.95, 2000, NOW())`, [f.c]);
    const { rows: [supplier] } = await pool.query("INSERT INTO suppliers(company_id,name) VALUES($1,'Acmeprov Holdings') RETURNING id", [f.c]);
    await pool.query('INSERT INTO supplier_coding_history(company_id,supplier_id,gl_account_id,posted_by) VALUES($1,$2,$3,$4)',
      [f.c, supplier.id, f.expA, user]);
    // Two lines of one day, listed against their balances: imported, nothing posted from it.
    await upload(f, csv('2026-09-02,Acmeprov Holdings A2,-20.00,970.00', '2026-09-02,Acmeprov Holdings A1,-10.00,990.00',
      '2026-09-02,Acmeprov Holdings A3,-30.00,940.00'));
    expect((await lines(f)).filter((l) => l.endsWith('untouched'))).toHaveLength(3);
    await upload(f, csv('2026-09-10,Acmeprov Holdings B1,-40.00,900.00', '2026-09-11,Acmeprov Holdings B2,-50.00,850.00'));
    // B1 is the oldest line of a file with no opening balance: nothing stands before it, so a person posts it.
    expect(await lines(f)).toEqual([
      'Acmeprov Holdings A1: untouched', 'Acmeprov Holdings A2: untouched', 'Acmeprov Holdings A3: untouched',
      'Acmeprov Holdings B1: untouched', 'Acmeprov Holdings B2: posted',
    ]);
  });

  it.each([['RPFEE', 'posting'], ['RPHINT', 'suggestion'], ['RPMOVE', 'transfer']])(
    'leaves the oldest line of a file with no opening balance alone: %s (%s rule)', async (oldest) => {
      const f = await company();
      const others = ['RPFEE', 'RPHINT', 'RPMOVE'].filter((name) => name !== oldest);
      await upload(f, csv(`2026-09-10,${oldest} D,-10.00,990.00`, `2026-09-11,${others[0]} D,-20.00,970.00`, `2026-09-12,${others[1]} D,-30.00,940.00`));
      expect(await lines(f)).toEqual(sorted([`${oldest} D: untouched`], done('D').filter((l) => !l.startsWith(oldest))));
    });

  it('skips a stored line when a file lists it with extra cells after the description', async () => {
    const f = await company();
    // The line already stored with the description column only.
    await pool.query("INSERT INTO bank_transactions(company_id,bank_account_id,transaction_date,amount,description) VALUES($1,$2,'2026-09-02',-20.00,'Shop')",
      [f.c, f.bank]);
    await upload(f, ['Date,Amount,Balance,Description', '2026-09-02,-20.00,980.00,Shop,Cape Town', '2026-09-03,-5.00,975.00,Other'].join('\n'));
    const { rows } = await pool.query('SELECT description FROM bank_transactions WHERE company_id = $1 ORDER BY transaction_date', [f.c]);
    expect((rows as { description: string }[]).map((r) => r.description)).toEqual(['Shop', 'Other']);
  });

  it.each(['Description', 'Transaction Description', 'Narration', 'Transaction Type'])(
    'skips a stored line of an FNB file with %s second and a column after the reference', async (second) => {
      const f = await company();
      // The line already stored with the second column only.
      await pool.query("INSERT INTO bank_transactions(company_id,bank_account_id,transaction_date,amount,description) VALUES($1,$2,'2026-09-02',-10.00,'RPFEE B')",
        [f.c, f.bank]);
      await upload(f, [`"Date","${second}","Amount","Balance","Reference","Details"`, '2026/09/02,RPFEE B,-10.00,990.00,r1,yy',
        '2026/09/03,Other,-5.00,985.00,r2,zz'].join('\n'), 'csv', 'fnb');
      const { rows } = await pool.query('SELECT description FROM bank_transactions WHERE company_id = $1 ORDER BY transaction_date', [f.c]);
      expect((rows as { description: string }[]).map((r) => r.description)).toEqual(['RPFEE B', 'Other']);
    });

  it('runs over a QIF upload\'s own lines, as before', async () => {
    const f = await company();
    await upload(f, '!Type:Bank\nD05/09/2026\nT-12.00\nPRPFEE Q\n^\n', 'qif');
    expect(await lines(f)).toEqual(['RPFEE Q: posted']);
    await upload(f, checked('B'));
    expect(await lines(f)).toEqual(sorted(['RPFEE Q: posted'], done('B')));
  });

  it('runs over a checked file whose batch is stored as unverified', async () => {
    const f = await company();
    const batch = await upload(f, csv('2026-09-09,Opening balance,,1000.00', '2026-09-10,RPFEE C,-10.00,990.00'));
    const { rows } = await pool.query('SELECT balance_source FROM bank_import_batches WHERE id = $1 AND company_id = $2', [batch, f.c]);
    expect(rows).toEqual([{ balance_source: 'unverified' }]);
    expect(await lines(f)).toEqual(['RPFEE C: posted']);
  });
});
