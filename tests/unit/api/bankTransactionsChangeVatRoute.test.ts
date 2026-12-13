/**
 * POST /api/accounting/bank-transactions-change-vat: the route's own half. zod validation (ids, the 25 cap, the code,
 * no stray keys), Banking Approve asked before the service (dry run included), the dry-run flag and expected journals
 * passed through, and the typed refusal of the request answered 400 while a fault is rethrown (500, rolled back).
 * The per-line decisions are in tests/unit/services/bank/bankBulkChangeVat.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/auth', () => ({ withAuth: (fn: unknown) => fn, withWriteAccess: (fn: unknown) => fn }));
vi.mock('@/lib/auth/withCsrf', () => ({ withCsrf: (fn: unknown) => fn }));
vi.mock('@/lib/api-error-handler', () => ({ withErrorHandler: (fn: unknown) => fn }));
vi.mock('@/lib/idempotency/withHttpIdempotency', () => ({ withHttpIdempotency: (_n: string, fn: unknown) => fn }));
vi.mock('@/lib/neon', () => ({ sql: vi.fn(async () => []), withSavepoint: (_n: string, fn: () => unknown) => fn() }));
vi.mock('@/modules/accounting/services/bank/bankBulkChangeVatService', () => ({ bulkChangeVat: vi.fn() }));
vi.mock('@/modules/accounting/services/core/approvePermissionResponse', () => ({ refuseWithoutApprove: vi.fn() }));
vi.mock('@/lib/apiResponse', async (orig) => ({
  ...(await orig<object>()),
  apiResponse: {
    success: vi.fn((_res: unknown, data: unknown) => ({ kind: 'success', data })),
    badRequest: vi.fn((_res: unknown, message: string) => ({ kind: 'badRequest', message })),
    notFound: vi.fn(() => ({ kind: 'notFound' })),
    conflict: vi.fn((_res: unknown, message: string) => ({ kind: 'conflict', message })),
    error: vi.fn(() => ({ kind: 'error' })),
    validationError: vi.fn((_res: unknown, errors: unknown) => ({ kind: 'validationError', errors })),
    methodNotAllowed: vi.fn(() => ({ kind: 'methodNotAllowed' })),
  },
}));

import handler from '../../../pages/api/accounting/bank-transactions-change-vat';
import { apiResponse } from '@/lib/apiResponse';
import { bulkChangeVat } from '@/modules/accounting/services/bank/bankBulkChangeVatService';
import { refuseWithoutApprove } from '@/modules/accounting/services/core/approvePermissionResponse';
import { BankRequestRefusal } from '@/modules/accounting/services/bank/bankRequestRefusal';

const CO = '00000000-0000-4000-8000-000000000001';
const USER = '00000000-0000-4000-8000-000000000002';
const TX = '00000000-0000-4000-8000-000000000003';
const JE = '00000000-0000-4000-8000-000000000004';
const req = (body: unknown, method = 'POST') => ({ method, companyId: CO, user: { id: USER }, body }) as never;
const res = {} as never;
const RESULT = { dryRun: false, toVatCode: 'standard', changed: [], unchanged: [], skipped: [], totals: { outputVatDelta: 0, inputVatDelta: 0 } };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(refuseWithoutApprove).mockResolvedValue(false);
  vi.mocked(bulkChangeVat).mockResolvedValue(RESULT as never);
});

describe('bank-transactions-change-vat', () => {
  it('POST only', async () => {
    await handler(req({}, 'GET'), res);
    expect(apiResponse.methodNotAllowed).toHaveBeenCalled();
    expect(bulkChangeVat).not.toHaveBeenCalled();
  });

  it.each([
    ['no ids', { transactionIds: [], vatCode: 'standard' }],
    ['26 ids (the cap is 25)', { transactionIds: Array.from({ length: 26 }, () => TX), vatCode: 'standard' }],
    ['a malformed id', { transactionIds: ['nope'], vatCode: 'standard' }],
    ['an unknown code', { transactionIds: [TX], vatCode: 'STANDARD' }],
    ['a stray key', { transactionIds: [TX], vatCode: 'standard', contraAccountId: TX }],
    ['a malformed expected journal', { transactionIds: [TX], vatCode: 'standard', expectedJournals: { [TX]: 'x' } }],
  ])('refuses %s before the permission check and the service', async (_n, body) => {
    await handler(req(body), res);
    expect(apiResponse.validationError).toHaveBeenCalled();
    expect(refuseWithoutApprove).not.toHaveBeenCalled();
    expect(bulkChangeVat).not.toHaveBeenCalled();
  });

  it('without Banking Approve: refused (dry run included), the service never runs', async () => {
    vi.mocked(refuseWithoutApprove).mockResolvedValue(true);
    await handler(req({ transactionIds: [TX], vatCode: 'standard', dryRun: true }), res);
    expect(refuseWithoutApprove).toHaveBeenCalledWith(res, CO, USER, 'banking', 'bank allocations');
    expect(bulkChangeVat).not.toHaveBeenCalled();
    expect(apiResponse.success).not.toHaveBeenCalled();
  });

  it('25 ids, a dry run and the preview journals reach the service with the tenant and user', async () => {
    const ids = Array.from({ length: 25 }, (_v, i) => `00000000-0000-4000-8000-${String(i + 10).padStart(12, '0')}`);
    await handler(req({ transactionIds: ids, vatCode: 'zero_rated', dryRun: true, expectedJournals: { [TX]: JE } }), res);
    expect(bulkChangeVat).toHaveBeenCalledWith(CO, USER, ids, 'zero_rated', { dryRun: true, expectedJournals: { [TX]: JE } });
    expect(apiResponse.success).toHaveBeenCalledWith(res, RESULT);
  });

  it('live: dryRun false by default', async () => {
    await handler(req({ transactionIds: [TX], vatCode: 'standard' }), res);
    expect(vi.mocked(bulkChangeVat).mock.calls[0]![4]).toEqual({ dryRun: false });
  });

  it('a typed refusal of the request is 400; an untyped fault is rethrown (500, rolled back)', async () => {
    vi.mocked(bulkChangeVat).mockRejectedValueOnce(new BankRequestRefusal('At most 25 transactions per request'));
    await handler(req({ transactionIds: [TX], vatCode: 'standard' }), res);
    expect(apiResponse.badRequest).toHaveBeenCalledWith(res, 'At most 25 transactions per request');
    const boom = new Error('boom');
    vi.mocked(bulkChangeVat).mockRejectedValueOnce(boom);
    await expect(handler(req({ transactionIds: [TX], vatCode: 'standard' }), res)).rejects.toBe(boom);
  });
});
