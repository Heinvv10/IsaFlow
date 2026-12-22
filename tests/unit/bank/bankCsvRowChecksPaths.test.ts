/**
 * Bank statement CSV with misaligned rows: each way in (bulk preview, bulk commit, the MCP import tool and its dry
 * run) refuses the whole file and writes nothing. Parsing is real; only the database and billing edges are mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';

vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/auth', () => ({ withAuth: (h: unknown) => h, withWriteAccess: (h: unknown) => h }));
vi.mock('@/lib/auth/withCsrf', () => ({ withCsrf: (h: unknown) => h }));
vi.mock('@/lib/api-error-handler', () => ({ withErrorHandler: (h: unknown) => h }));
vi.mock('@/lib/rateLimit', () => ({ checkRateLimit: vi.fn(async () => true) }));
vi.mock('@/lib/afterCommit', () => ({ runAfterCommit: vi.fn() }));
vi.mock('@/lib/neon', () => ({ sql: vi.fn(async () => []), transaction: vi.fn(), withTransaction: vi.fn() }));
vi.mock('@/lib/billing/getCompanyPlan', () => ({ getCompanyPlan: vi.fn(async () => ({ planCode: 'payg' })) }));
vi.mock('@/modules/billing/services/flowWalletService', () => ({
  deductFlows: vi.fn(), refundFlows: vi.fn(), triggerAutoTopup: vi.fn(), recalculateNudge: vi.fn(async () => undefined),
  InsufficientFlowsError: class extends Error {},
}));
vi.mock('@/modules/billing/services/flowOperationCatalog', () => ({ getFlowCost: vi.fn(() => 1) }));
vi.mock('@/modules/accounting/services/bank/bankAccountGuard', () => ({
  assertBankAccountInCompany: vi.fn(async () => ({ bankAccountNumber: null, accountName: 'Cheque' })),
  isBankAccountGuardRefusal: () => false,
}));
vi.mock('@/modules/accounting/services/bank/bankStatementDedupe', () => ({
  existingStatementHashes: vi.fn(async () => new Set()), statementLineHash: vi.fn(() => 'h'),
}));
vi.mock('@/modules/accounting/services/bank/bankIngestLock', () => ({ lockBankAccountIngest: vi.fn(async () => undefined) }));
vi.mock('@/modules/accounting/services/bank/bankTransactionQueryService', () => ({ deleteTransactions: vi.fn() }));
vi.mock('@/modules/accounting/services/bank/bankImportService', () => ({
  importParsedTransactions: vi.fn(async () => ({ batchId: 'b1', transactionCount: 1, errors: [] })),
  uploadProvenance: vi.fn(() => ({})),
}));
vi.mock('@/modules/accounting/services/bank/bankBulkCommitRules', () => ({ applyRulesAfterBulkFile: vi.fn() }));
vi.mock('@/modules/accounting/services/core/approvePermission', async (orig) => ({
  ...(await orig<object>()), mayApprove: vi.fn(async () => false),
}));

import { sql, transaction, withTransaction } from '@/lib/neon';
import { deductFlows } from '@/modules/billing/services/flowWalletService';
import { importParsedTransactions } from '@/modules/accounting/services/bank/bankImportService';
import { lockBankAccountIngest } from '@/modules/accounting/services/bank/bankIngestLock';
import { importBankStatementTool } from '@/lib/mcp/tools/writeBankImport';
import preview from '../../../pages/api/accounting/bank-transactions-bulk-preview';
import commit from '../../../pages/api/accounting/bank-transactions-bulk-commit';

const COMPANY = '11111111-1111-4111-8111-111111111111';
const ACCOUNT = '22222222-2222-4222-8222-222222222222';
const BULK = '33333333-3333-4333-8333-333333333333';

const HEADER = 'Date,Description,Debit,Credit,Balance';
const GOOD_ROW = '01/12/2026,Fee,5.00,,5005.00';
const BAD = [HEADER, GOOD_ROW, '02/12/2026,Rent,1,234.50,,3770.50'].join('\n');
const GOOD = [HEADER, GOOD_ROW, '02/12/2026,Rent,"1,234.50",,3770.50'].join('\n');

type Handler = (req: NextApiRequest, res: NextApiResponse) => unknown;
async function call(handler: unknown, body: Record<string, unknown>) {
  const req = { method: 'POST', query: {}, headers: {}, companyId: COMPANY, user: { id: 'u-1' }, body } as unknown as NextApiRequest;
  const res = {
    statusCode: 0, sent: undefined as unknown, setHeader() { return this; },
    status(c: number) { this.statusCode = c; return this; }, json(p: unknown) { this.sent = p; return this; },
  };
  await (handler as Handler)(req, res as unknown as NextApiResponse);
  return { status: res.statusCode, body: res.sent as { data?: Record<string, unknown>; error?: { message: string } } };
}

const previewBody = (csvContent: string) => ({ bankAccountId: ACCOUNT, filename: 's.csv', fileType: 'csv', csvContent });
const commitBody = (csvContent: string) => ({
  ...previewBody(csvContent), bulkImportId: BULK, bulkSequence: 1, statementDate: '2026-12-31',
});
const mcp = (content: string, extra: Record<string, unknown> = {}) => importBankStatementTool.handler(
  { bank_account_id: ACCOUNT, file_type: 'csv', content, statement_date: '2026-12-31', idempotency_key: 'k', ...extra },
  { companyId: COMPANY, userId: 'u-1' } as never,
);

const nothingWritten = () => {
  expect(importParsedTransactions).not.toHaveBeenCalled();
  expect(transaction).not.toHaveBeenCalled();
  expect(withTransaction).not.toHaveBeenCalled();
  expect(deductFlows).not.toHaveBeenCalled();
  expect(lockBankAccountIngest).not.toHaveBeenCalled();
  const statements = vi.mocked(sql).mock.calls.map((c) => String((c[0] as unknown as string[]).join(' ')));
  expect(statements.filter((s) => /\b(insert|update|delete)\b/i.test(s))).toEqual([]);
};

beforeEach(() => { vi.clearAllMocks(); });

describe('bulk preview', () => {
  it('shows the refusal for the file and counts no transactions', async () => {
    const res = await call(preview, previewBody(BAD));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ accountMatch: 'parse_error', totalParsed: 0, rowHashes: [] });
    expect(res.body.data!.mismatchReason).toMatch(/nothing was imported.*row 3\b/i);
    nothingWritten();
  });
});

describe('bulk commit', () => {
  it('refuses the file without a preview, with the rows in the message', async () => {
    const res = await call(commit, commitBody(BAD));
    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(res.body.error!.message).toMatch(/nothing was imported.*row 3\b/i);
    nothingWritten();
  });

  it('control: the corrected file is written', async () => {
    const res = await call(commit, commitBody(GOOD));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(importParsedTransactions).toHaveBeenCalledOnce();
  });
});

describe('import_bank_statement', () => {
  it.each([false, true])('refuses the file (dry_run %s)', async (dryRun) => {
    const out = await mcp(BAD, { dry_run: dryRun });
    expect(out.isError).toBe(true);
    expect(JSON.stringify(out.content)).toMatch(/nothing was imported.*row 3\b/i);
    nothingWritten();
  });

  it('refuses it under a bank_format hint too', async () => {
    const out = await mcp(BAD, { bank_format: 'capitec' });
    expect(out.isError).toBe(true);
    nothingWritten();
  });

  it('control: the corrected file is written', async () => {
    const out = await mcp(GOOD);
    expect(out.isError).toBeFalsy();
    expect(importParsedTransactions).toHaveBeenCalledOnce();
  });
});
