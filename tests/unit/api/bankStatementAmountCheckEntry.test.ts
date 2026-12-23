/**
 * The CSV amount check on every way in (bulk preview, bulk commit, MCP import and its dry run): a refused file is
 * not written, charged or posted; a file with no verdict is imported and nothing is posted from it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';

vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/auth', () => ({ withAuth: (h: unknown) => h, withWriteAccess: (h: unknown) => h }));
vi.mock('@/lib/auth/withCsrf', () => ({ withCsrf: (h: unknown) => h }));
vi.mock('@/lib/api-error-handler', () => ({ withErrorHandler: (h: unknown) => h }));
vi.mock('@/lib/rateLimit', () => ({ checkRateLimit: vi.fn(async () => true) }));
vi.mock('@/lib/afterCommit', () => ({ runAfterCommit: vi.fn(), runAfterRollback: vi.fn() }));
vi.mock('@/lib/neon', () => ({ sql: vi.fn(async () => []), withSavepoint: vi.fn(async (_n: string, f: () => unknown) => f()), withTransaction: vi.fn() }));
vi.mock('@/lib/billing/getCompanyPlan', () => ({ getCompanyPlan: vi.fn(async () => ({ planCode: 'payg' })) }));
vi.mock('@/modules/billing/services/flowWalletService', () => ({
  deductFlows: vi.fn(), refundFlows: vi.fn(), triggerAutoTopup: vi.fn(), recalculateNudge: vi.fn(async () => undefined), InsufficientFlowsError: class extends Error {},
}));
vi.mock('@/modules/accounting/services/bank/bankAccountGuard', () => ({
  assertBankAccountInCompany: vi.fn(async () => ({ bankAccountNumber: '123', accountName: 'Bank' })), isBankAccountGuardRefusal: () => false,
}));
vi.mock('@/modules/accounting/services/bank/bankStatementDedupe', () => ({ existingStatementHashes: vi.fn(async () => new Set()), statementLineHash: vi.fn(() => 'h') }));
vi.mock('@/modules/accounting/services/bank/bankIngestLock', () => ({ lockBankAccountIngest: vi.fn(async () => undefined) }));
vi.mock('@/modules/accounting/services/bank/bankImportService', () => ({
  importParsedTransactions: vi.fn(async () => ({ batchId: 'b1', transactionCount: 2, errors: [] })), uploadProvenance: vi.fn(() => ({})),
}));
vi.mock('@/modules/accounting/services/bank/bankBulkCommitRules', () => ({ applyRulesAfterBulkFile: vi.fn(async () => ({ applied: 1, skippedLocked: 0 })) }));
vi.mock('@/modules/accounting/services/core/approvePermission', async (orig) => ({ ...(await orig<object>()), mayApprove: vi.fn(async () => true) }));
vi.mock('@/lib/mcp/audit', () => ({ hashArgs: vi.fn(() => 'hash'), recordToolCall: vi.fn(), acquireIdempotencyLock: vi.fn(), findIdempotentReplay: vi.fn(async () => ({ status: 'none' })) }));
vi.mock('@/lib/mcp/moduleFence', async (orig) => ({ ...(await orig<object>()), moduleFenceRefusal: vi.fn(async () => null) }));
vi.mock('@/lib/mcp/flowMetering', () => ({ debitForTool: vi.fn(async () => ({ ok: true, handle: { code: 'bank.import', cost: 1 } })), refundForTool: vi.fn() }));

import { sql } from '@/lib/neon';
import { existingStatementHashes, statementLineHash } from '@/modules/accounting/services/bank/bankStatementDedupe';
import { deductFlows } from '@/modules/billing/services/flowWalletService';
import { lockBankAccountIngest } from '@/modules/accounting/services/bank/bankIngestLock';
import { importParsedTransactions } from '@/modules/accounting/services/bank/bankImportService';
import { applyRulesAfterBulkFile } from '@/modules/accounting/services/bank/bankBulkCommitRules';
import { McpRegistry } from '@/lib/mcp/registry';
import { refundForTool } from '@/lib/mcp/flowMetering';
import { importBankStatementTool } from '@/lib/mcp/tools/writeBankImport';
import type { McpToolContext } from '@/lib/mcp/types';
import commit from '../../../pages/api/accounting/bank-transactions-bulk-commit';
import preview from '../../../pages/api/accounting/bank-transactions-bulk-preview';

const C = '11111111-1111-4111-8111-111111111111';
const A = '22222222-2222-4222-8222-222222222222';
const B = '33333333-3333-4333-8333-333333333333';
const G = 'Date,Description,Amount,Balance';
const BAD = `${G}\n2026-12-01,A,-10.00,990.00\n2026-12-02,B,-10.00,500.00`;
const GOOD = `${G}\n2026-12-01,A,-10.00,990.00\n2026-12-02,B,-10.00,980.00`;
const UNCHECKED = `${G}\n2026-12-01,A,-10.00,\n2026-12-02,B,-10.00,`;
const NOTE = 'Line 2 could not be checked, because the file has no opening balance. This import does not post it automatically.';
const NOTE_BEFORE = 'Line 2 could not be checked, because the file has no opening balance. This import will not post it automatically.';
const NOT_POSTED = 'The amounts could not be checked against balances, so nothing was posted automatically.';
const WILL_NOT_POST = 'The amounts could not be checked against balances, so nothing will be posted automatically.';
type Answer = { statusCode: number; sent: { data: Record<string, never>; error: { message: string } } };

async function post(handler: (req: NextApiRequest, res: NextApiResponse) => unknown, body: Record<string, unknown>): Promise<Answer> {
  const req = { method: 'POST', query: {}, headers: {}, companyId: C, user: { id: 'u-1' }, body: { bankAccountId: A, filename: 's.csv', fileType: 'csv', ...body } };
  const res = { statusCode: 0, sent: undefined as never, setHeader() { return this; }, status(c: number) { this.statusCode = c; return this; }, json(p: never) { this.sent = p; return this; } };
  await handler(req as unknown as NextApiRequest, res as unknown as NextApiResponse);
  return res;
}
const commitFile = (csvContent: string) => post(commit, { bulkImportId: B, bulkSequence: 1, statementDate: '2026-12-31', csvContent, applyBankRules: true });

async function agentImport(content: string, dryRun = false, extra: Record<string, unknown> = {}) {
  const registry = new McpRegistry();
  registry.register(importBankStatementTool);
  const ctx = { userId: 'u-1', companyId: C, companyRole: 'owner', scopes: ['write:bank-tx'], tokenJti: 't', oauthAppId: null } as McpToolContext;
  const res = await registry.call('import_bank_statement',
    { bank_account_id: A, file_type: 'csv', content, statement_date: '2026-12-31', bank_format: 'generic', idempotency_key: 'k', dry_run: dryRun, ...extra }, ctx);
  const text = res.content[0]!.text;
  return { isError: res.isError === true, text, body: res.isError ? null : JSON.parse(text) as { warnings?: string[]; notes?: string[]; imported: number; unchecked_file?: object } };
}

function nothingWritten() {
  expect(lockBankAccountIngest).not.toHaveBeenCalled();
  expect(deductFlows).not.toHaveBeenCalled();
  expect(importParsedTransactions).not.toHaveBeenCalled();
  expect(applyRulesAfterBulkFile).not.toHaveBeenCalled();
}
const options = () => vi.mocked(importParsedTransactions).mock.calls[0]![4] as { skipAutoPost?: boolean };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(existingStatementHashes).mockReset().mockResolvedValue(new Set()); // a test's stored lines do not carry over
  vi.mocked(statementLineHash).mockReset().mockReturnValue('h');
});

describe('a refused file', () => {
  const MESSAGE = /do not add up at line 3\..*Export the full statement from the bank again.*OFX file/;
  it('bulk preview shows the message and writes nothing', async () => {
    const res = await post(preview, { csvContent: BAD });
    expect(res.sent.data).toMatchObject({ accountMatch: 'parse_error', totalParsed: 0, mismatchReason: expect.stringMatching(MESSAGE) });
    expect(sql).not.toHaveBeenCalled();
    nothingWritten();
  });
  it('bulk commit, with no preview, refuses with the message before the lock, the charge and the write', async () => {
    const res = await commitFile(BAD);
    expect([res.statusCode, res.sent.error.message]).toEqual([400, expect.stringMatching(MESSAGE)]);
    nothingWritten();
  });
  it.each([false, true])('MCP import (dry run %s) refuses with the message, refunds the debit and writes nothing', async (dryRun) => {
    const res = await agentImport(BAD, dryRun);
    expect([res.isError, res.text]).toEqual([true, expect.stringMatching(MESSAGE)]);
    expect(refundForTool).toHaveBeenCalledOnce();
    nothingWritten();
  });
});

describe('a file with no verdict', () => {
  it('bulk commit imports it, posts nothing and runs no bank rules', async () => {
    const res = await commitFile(UNCHECKED);
    expect(res.sent.data).toMatchObject({ status: 'imported', appliedRules: 0, warnings: [], notes: [NOT_POSTED] });
    expect(options().skipAutoPost).toBe(true);
    expect(applyRulesAfterBulkFile).not.toHaveBeenCalled();
  });
  it('MCP imports it with auto-posting skipped', async () => {
    expect((await agentImport(UNCHECKED, false, { confirm_unchecked: true })).body!.imported).toBe(2);
    expect(options().skipAutoPost).toBe(true);
  });
});

describe('the note in the preview and in MCP for a file with no verdict', () => {
  it('bulk preview says nothing is posted automatically', async () => {
    const res = await post(preview, { csvContent: UNCHECKED });
    expect(res.sent.data).toMatchObject({ warnings: [], notes: [WILL_NOT_POST] });
  });
  it.each([false, true])('MCP (dry run %s) says so in notes', async (dryRun) => {
    expect((await agentImport(UNCHECKED, dryRun, { confirm_unchecked: true })).body!.notes).toEqual([dryRun ? WILL_NOT_POST : NOT_POSTED]);
  });
});

describe('a checked file with no opening balance', () => {
  it('bulk commit posts as before and says the first line was not checked, as a note and not a warning', async () => {
    const res = await commitFile(GOOD);
    expect(res.sent.data).toMatchObject({ status: 'imported', appliedRules: 1, warnings: [], notes: [NOTE] });
    expect(options().skipAutoPost).toBe(false);
  });
  it('runs the rules pass over the lines of its own batch', async () => {
    await commitFile(GOOD);
    expect(applyRulesAfterBulkFile).toHaveBeenCalledWith(C, A, 'u-1', 's.csv', 'b1', undefined);
  });
  it('marks the oldest line for the import and hands its id to the rules pass', async () => {
    vi.mocked(importParsedTransactions).mockResolvedValueOnce({ batchId: 'b1', transactionCount: 2, errors: [], heldIds: ['held'] });
    await commitFile(GOOD);
    const parsed = vi.mocked(importParsedTransactions).mock.calls[0]![1];
    expect(parsed.transactions.map((t) => t.noAutoPost)).toEqual([true, undefined]);
    expect(applyRulesAfterBulkFile).toHaveBeenCalledWith(C, A, 'u-1', 's.csv', 'b1', ['held']);
  });
  it('runs no rules pass when no batch was written', async () => {
    vi.mocked(importParsedTransactions).mockResolvedValueOnce({ batchId: '', transactionCount: 0, errors: [] });
    await commitFile(GOOD);
    expect(applyRulesAfterBulkFile).not.toHaveBeenCalled();
  });
  it.each([false, true])('MCP (dry run %s) says so in notes, with no warning', async (dryRun) => {
    const res = await agentImport(GOOD, dryRun);
    expect(res.body!.notes).toEqual([dryRun ? NOTE_BEFORE : NOTE]);
    expect(res.body!.warnings).toBeUndefined();
    if (!dryRun) expect(options().skipAutoPost).toBeFalsy();
  });
});

const MIXED = `${G}\n2026-12-01,A,0.10,\n2026-12-02,B,0.20,\n2026-12-03,C,-10.10,`;
const FIGURES = /3 new lines, 0\.30 in and 10\.10 out/;
const TWO = 'Date,Description,Amount\n2026-12-01,Deposit,100.00\n2026-12-02,Fee,-20.00';
/** The account already holds the lines with these descriptions. */
const stored = (...descriptions: string[]) => {
  vi.mocked(statementLineHash).mockImplementation((line) => line.description ?? '');
  vi.mocked(existingStatementHashes).mockResolvedValue(new Set(descriptions));
};

describe('the totals of an unchecked file in the bulk preview', () => {
  it('returns the number of lines, the total in and the total out', async () => {
    expect((await post(preview, { csvContent: MIXED })).sent.data).toMatchObject({ uncheckedFile: { newLines: 3, totalIn: 0.3, totalOut: 10.1 } });
  });
  it('returns none for a checked file', async () => {
    expect((await post(preview, { csvContent: GOOD })).sent.data).not.toHaveProperty('uncheckedFile');
  });
});

describe('MCP import of an unchecked file needs an explicit confirmation', () => {
  it.each([['no flag', {}], ['a text flag', { confirm_unchecked: 'true' }]])(
    'MCP refuses %s with the file totals, asks for the user, refunds and writes nothing', async (_n, extra) => {
      const res = await agentImport(MIXED, false, extra);
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(FIGURES);
      expect(res.text).toMatch(/nothing was imported.*Show the user.*confirm_unchecked: true/i);
      expect(refundForTool).toHaveBeenCalledOnce();
      nothingWritten();
    });
  it('MCP dry run gives the totals and says what to do', async () => {
    const res = await agentImport(MIXED, true);
    expect(res.body!.unchecked_file).toEqual({ new_lines: 3, total_in: 0.3, total_out: 10.1, next_step: expect.stringMatching(/Show the user.*confirm_unchecked: true/) });
    expect(res.body!.notes).toEqual([WILL_NOT_POST]);
    nothingWritten();
  });
  it('MCP dry run with the flag gives the totals without the request', async () => {
    expect((await agentImport(MIXED, true, { confirm_unchecked: true })).body!.unchecked_file).toEqual({ new_lines: 3, total_in: 0.3, total_out: 10.1 });
  });
  it('a confirmed MCP import returns the same totals', async () => {
    expect((await agentImport(MIXED, false, { confirm_unchecked: true })).body!.unchecked_file).toEqual({ new_lines: 3, total_in: 0.3, total_out: 10.1 });
  });
  it('MCP dry run of a checked file has no unchecked_file', async () => {
    expect((await agentImport(GOOD, true)).body!.unchecked_file).toBeUndefined();
  });
  it('MCP describes the argument', () => {
    expect(importBankStatementTool.inputSchema.properties).toMatchObject({ confirm_unchecked: { type: 'boolean' } });
    expect(importBankStatementTool.description).toMatch(/confirm_unchecked/);
    expect(importBankStatementTool.inputSchema.required).not.toContain('confirm_unchecked');
  });
});

describe('the totals count only the lines an import would store', () => {
  const ONE_NEW = { total_in: 0, total_out: 20, new_lines: 1 };
  it('bulk preview: the stored line is left out', async () => {
    stored('Deposit');
    expect((await post(preview, { csvContent: TWO })).sent.data).toMatchObject({ duplicatesVsDb: 1, uncheckedFile: { newLines: 1, totalIn: 0, totalOut: 20 } });
  });
  it('MCP refusal, dry run and confirmed import: the same', async () => {
    stored('Deposit');
    expect((await agentImport(TWO)).text).toMatch(/1 new line, 0\.00 in and 20\.00 out/);
    expect((await agentImport(TWO, true)).body!.unchecked_file).toMatchObject(ONE_NEW);
    expect((await agentImport(TWO, false, { confirm_unchecked: true })).body!.unchecked_file).toEqual(ONE_NEW);
  });
  it('bulk preview: no new lines', async () => {
    stored('Deposit', 'Fee');
    expect((await post(preview, { csvContent: TWO })).sent.data).toMatchObject({ uncheckedFile: { newLines: 0, totalIn: 0, totalOut: 0 } });
  });
  it('MCP refusal with no new lines says they are all imported and asks for nothing', async () => {
    stored('Deposit', 'Fee');
    const res = await agentImport(TWO);
    expect([res.isError, res.text]).toEqual([true, expect.stringMatching(/All lines in this file are already imported/)]);
    expect(res.text).not.toMatch(/compare|confirm/i);
    nothingWritten();
  });
  it('MCP dry run with no new lines asks for nothing either', async () => {
    stored('Deposit', 'Fee');
    expect((await agentImport(TWO, true)).body!.unchecked_file)
      .toEqual({ new_lines: 0, total_in: 0, total_out: 0, next_step: expect.stringMatching(/already imported/) });
  });
});

describe('MCP says when to compare, and what the totals of a partly imported file cover', () => {
  const texts = async () => [(await agentImport(TWO)).text, (await agentImport(TWO, true)).body!.unchecked_file as { next_step: string }] as const;
  it('a wholly new file: compare with the statement before importing', async () => {
    const [refusal, dry] = await texts();
    for (const say of [refusal, dry.next_step]) {
      expect(say).toContain('ask them, before you import, to compare these totals with their statement.');
      expect(say).not.toContain('only.');
    }
  });
  it('a partly imported file: the new lines only', async () => {
    stored('Deposit');
    const [refusal, dry] = await texts();
    for (const say of [refusal, dry.next_step]) {
      expect(say).toContain('These totals cover the new line only: ask them, before you import, to compare them with the line on their statement not imported yet.');
    }
  });
  it.each([[[], '1 line could not be read. Show the user the number of new lines, the total in, the total out and the number of lines that could not be read.'], [['Deposit', 'Fee'], 'The 2 lines that could be read are already imported. 1 line could not be read.']])(
    'gives the count of unread lines, with %j stored', async (names, said) => {
      stored(...(names as string[]));
      const file = `${TWO}\n,Stray words,12x,`;
      const dry = (await agentImport(file, true)).body!.unchecked_file as { next_step: string };
      for (const say of [(await agentImport(file)).text, dry.next_step]) { expect(say).toContain(said); expect(say).not.toContain('All lines'); }
    });
});

describe('a balance line is not reported as a line that could not be read', () => {
  const LINES = [G, '2026-11-01,Opening balance,,1000.00', '2026-11-02,A,-10.00,990.00', '2026-11-03,B,-10.00,980.00',
    '2026-11-04,C,-10.00,970.00', '2026-11-04,b/f,,', '2026-11-04,Closing balance,,970.00', ',Total,-30.00,'];
  const WITH_BALANCES = LINES.join('\n');
  const WITH_STRAY = [...LINES, ',Stray words,12x,'].join('\n');
  const STRAY = [expect.stringMatching(/Invalid date/)];
  // Transactions whose line holds a balance label outside the description: each must be listed.
  const LOST = ['Reference', 'Category'].flatMap((column) => [false, true].map((balance) => {
    const good = [990, 980, 970].map((left, i) => `2026-11-0${i + 2},A${i},x,-10.00${balance ? `,${left}.00` : ''}`);
    const bad = ['', '3 Desember 2026'].flatMap((date) => [`${date},Pay Supplier,Closing balance,-5000.00${balance ? ',' : ''}`, `${date},Pay Supplier,Closing balance`]).concat(',0821234567,Closing balance,,-5000.00');
    return [[`Date,Description,${column},Amount${balance ? ',Balance' : ''}`, ...good, ...bad].join('\n'), Array(5).fill(expect.any(String))] as const;
  }));
  const CASES = [[WITH_BALANCES, []], [WITH_STRAY, STRAY], ...LOST] as const;
  const passesErrorsOn = () => vi.mocked(importParsedTransactions).mockImplementationOnce(
    async (_c, parsed) => ({ batchId: 'b1', transactionCount: 3, errors: parsed.errors }));
  it.each(CASES)('bulk preview lists only the other unread lines', async (csvContent, warnings) => {
    expect((await post(preview, { csvContent })).sent.data).toMatchObject({ totalParsed: 3, warnings });
  });
  it.each(CASES)('bulk commit reports only the other unread lines', async (csv, warnings) => {
    passesErrorsOn();
    expect((await commitFile(csv)).sent.data).toMatchObject({ status: 'imported', warnings });
  });
  it('notes the total line, and hands the import every parser error, so what is stored is as before', async () => {
    const say = { notes: expect.arrayContaining(['This file has a total line whose figure was not checked.']) };
    expect((await post(preview, { csvContent: WITH_BALANCES })).sent.data).toMatchObject(say);
    expect((await agentImport(WITH_BALANCES, true)).body).toMatchObject(say);
    passesErrorsOn();
    expect((await commitFile(WITH_BALANCES)).sent.data).toMatchObject(say);
    expect(vi.mocked(importParsedTransactions).mock.calls[0]![1].errors.map((e) => e.row)).toContain(LINES.length);
  });
  it.each(CASES)('MCP parse_errors holds only the other unread lines', async (csv, errors) => {
    const body = (await agentImport(csv, true)).body as unknown as { parse_errors: Array<{ error: string }> };
    expect(body.parse_errors.map((e) => e.error)).toEqual(errors);
  });
});
