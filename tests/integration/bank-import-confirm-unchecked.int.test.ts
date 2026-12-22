/**
 * Through the real MCP tool: a CSV whose amounts cannot be checked against balances writes nothing until the call
 * confirms it, also when every line is already stored. Confirming imports the lines and posts none of them.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import bulkPreview from '../../pages/api/accounting/bank-transactions-bulk-preview';
import { importBankStatementTool } from '../../src/lib/mcp/tools/writeBankImport';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { callRoute, createUser } from './r035-approval.helpers';
import { bankCompany, cleanupBankControlsA, mcpCaller, type BankCompany } from './bank-controls-a.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const companies: string[] = [];
const tokens: Record<string, string> = {};
const mcp = mcpCaller(pool, [importBankStatementTool]);
let user = '';

beforeAll(async () => { user = await createUser(pool, tokens); });
afterAll(async () => { await cleanupBankControlsA(pool, companies, [user]); });

const content = ['Date,Description,Amount', '2026-09-02,CUFEE ONE,-120.00', '2026-09-03,CUFEE TWO,450.00'].join('\n');
const agent = (f: BankCompany, key: string, extra: Record<string, unknown> = {}) => mcp(user, f.c, 'import_bank_statement', {
  bank_account_id: f.bank, file_type: 'csv', content, statement_date: '2026-09-30', bank_format: 'generic', idempotency_key: key, ...extra,
});
const stored = async (f: BankCompany) => (await pool.query(
  `SELECT (SELECT count(*)::INT FROM bank_transactions WHERE company_id = $1) AS lines,
          (SELECT count(*)::INT FROM bank_import_batches WHERE company_id = $1) AS batches,
          (SELECT count(*)::INT FROM gl_journal_entries WHERE company_id = $1) AS journals`, [f.c])).rows[0] as Record<string, number>;
const NOTHING = { lines: 0, batches: 0, journals: 0 };

describe('an unchecked file over MCP', () => {
  it('dry run and refusal give the totals and store nothing; the same key then imports with the flag', async () => {
    const f = await bankCompany(pool, [[user, 'admin']], companies);
    const key = `cu-${f.c}`;
    const dry = await agent(f, key, { dry_run: true });
    expect((JSON.parse(dry.content[0]!.text) as { unchecked_file: object }).unchecked_file)
      .toMatchObject({ new_lines: 2, total_in: 450, total_out: 120 });
    const refused = await agent(f, key);
    expect([refused.isError, refused.content[0]!.text]).toEqual([true, expect.stringMatching(/2 new lines, 450\.00 in and 120\.00 out/)]);
    expect(await stored(f)).toEqual(NOTHING);

    const done = await agent(f, key, { confirm_unchecked: true });
    expect(done.isError, done.content[0]!.text).toBeFalsy();
    expect((JSON.parse(done.content[0]!.text) as { imported: number }).imported).toBe(2);
    expect(await stored(f)).toEqual({ lines: 2, batches: 1, journals: 0 });
    const again = await agent(f, `${key}-again`); // every line is stored already: still refused
    expect([again.isError, again.content[0]!.text]).toEqual([true, expect.stringMatching(/already imported/)]);
  });

  it('counts only the line that is not stored yet, in the preview, the refusal, the dry run and the import', async () => {
    const f = await bankCompany(pool, [[user, 'admin']], companies);
    await pool.query("INSERT INTO bank_transactions(company_id,bank_account_id,transaction_date,amount,description) VALUES($1,$2,'2026-09-02',100.00,'Deposit 100.00')",
      [f.c, f.bank]);
    const file = ['Date,Description,Amount', '2026-09-02,Deposit 100.00,100.00', '2026-09-03,Fee -20.00,-20.00'].join('\n');
    const seen = await callRoute(bulkPreview as never, tokens[user]!, f.c, 'POST',
      { bankAccountId: f.bank, filename: 's.csv', fileType: 'csv', csvContent: file }, '/api/accounting/bank-transactions-bulk-preview');
    expect(seen.state.statusCode, JSON.stringify(seen.state.body)).toBe(200);
    expect((seen.state.body as { data: object }).data).toMatchObject({ duplicatesVsDb: 1, uncheckedFile: { newLines: 1, totalIn: 0, totalOut: 20 } });
    const refused = await agent(f, `n-${f.c}`, { content: file });
    expect(refused.content[0]!.text).toMatch(/1 new line, 0\.00 in and 20\.00 out/);
    const figures = { new_lines: 1, total_in: 0, total_out: 20 };
    for (const extra of [{ dry_run: true }, { confirm_unchecked: true }]) {
      const res = await agent(f, `n-${f.c}`, { content: file, ...extra });
      expect((JSON.parse(res.content[0]!.text) as { unchecked_file: object }).unchecked_file).toMatchObject(figures);
    }
    expect(await stored(f)).toEqual({ lines: 2, batches: 1, journals: 0 });
  });
});
