/**
 * Unit tests for the /api/accounting/supplier-invoices-bulk-action handler.
 *
 * Verifies:
 *  - Zod schema rejects bad shapes (400)
 *  - per-id error isolation (one failure doesn't poison the rest)
 *  - per-id results are reported with succeeded/failed counts
 *  - method guard returns 405 for non-POST
 *  - the per-id SAVEPOINT nests correctly inside a service's own savepoint
 *  - a FAILED savepoint rollback is reported as a thrown error, never as success
 *
 * `@/lib/neon` is deliberately NOT mocked: the last two need the real
 * `withSavepoint`, driven against a stub pg client inside a real `als.run`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import type { PoolClient } from 'pg';

// #1656: the approver's module Approve is the subject of tests/unit/api/*ApprovePermission*; granted here.
vi.mock('@/modules/accounting/services/core/approvePermission', async (orig) => ({ ...(await orig<object>()), mayApprove: vi.fn(async () => true) }));
vi.mock('@/lib/logger', () => ({
  log: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

// The up-front bill locks need a real transaction: tests/integration/supplier-credit-note-bank-pairs.
vi.mock('@/modules/accounting/services/bank/supplierPaymentPrelock', () => ({ BILL_BUSY: 'busy', holdBillsOneByOne: vi.fn(async () => new Set<string>()) }));
vi.mock('@/lib/auth', () => ({
  withAuth: (fn: unknown) => fn,
  withWriteAccess: (fn: unknown) => fn,
}));

vi.mock('@/lib/auth/withCsrf', () => ({
  withCsrf: (fn: unknown) => fn,
}));

vi.mock('@/lib/api-error-handler', () => ({
  withErrorHandler: (fn: unknown) => fn,
}));

vi.mock('@/lib/apiResponse', () => ({
  apiResponse: {
    success: vi.fn((_res: unknown, data: unknown) => ({ success: true, data })),
    badRequest: vi.fn((_res: unknown, error: string) => ({ success: false, error })),
    methodNotAllowed: vi.fn((_res: unknown, _method: string) => ({ success: false, error: 'method not allowed' })),
    validationError: vi.fn((_res: unknown, errors: unknown) => ({ success: false, errors })),
    internalError: vi.fn(),
  },
}));

// vi.hoisted runs before vi.mock factories. Without it, mocks would close over
// the still-undefined const bindings declared further down.
const { lockPosMock } = vi.hoisted(() => ({ lockPosMock: vi.fn(async () => new Map()) }));
// PR #1703 breaker B5-6: a bulk cancel locks every bill's POs closed by billing first, sorted, before the first bill.
vi.mock('@/modules/accounting/services/ap/purchaseOrderBillingClose', () => ({ lockPosClosedByBilling: lockPosMock }));
const { approveMock, cancelMock, postGlMock, sqlMock } = vi.hoisted(() => ({
  approveMock: vi.fn(),
  cancelMock: vi.fn(),
  postGlMock: vi.fn(),
  sqlMock: vi.fn(),
}));

// Only `sql` (the bill-number lookup) is stubbed; withSavepoint stays real for the savepoint tests below.
vi.mock('@/lib/neon', async (orig) => ({ ...(await orig<typeof import('@/lib/neon')>()), sql: sqlMock }));

vi.mock('@/modules/accounting/services/ap/supplierInvoiceService', () => ({
  approveSupplierInvoice: approveMock,
  cancelSupplierInvoice: cancelMock,
}));

vi.mock('@/modules/accounting/services/ap/supplierInvoiceWorkflowService', () => ({
  postSupplierInvoiceToGL: postGlMock,
}));
// Budgets P5-2: the gate the route opens once before its loop (policy warn here: no lock). Its locking and the
// refused events are pinned on real PostgreSQL (budgets-p5-bill-check-paths / -race); stubbed so sqlMock counts only the route's own read.
const GATE = { policy: 'warn', locked: false, mode: 'take' } as const;
vi.mock('@/modules/accounting/services/budgets/budgetCheck', () => ({
  openBudgetGate: vi.fn(async () => GATE),
  recordBudgetRefusal: vi.fn(async () => undefined),
}));
const BUDGET = { channel: 'bulk', lock: 'held', gate: GATE, reason: null };
// The route is rate-limited per user, charged per id (P5-2 round 5; pinned in budgets-p5-bill-check-mcp); admitted here.
vi.mock('@/lib/rateLimit', () => ({ checkRateLimit: vi.fn(async () => true) }));
// The Login-as guard runs its own query; covered by its own suites. P5-2 R4: the route asks it before the gate.
const { impersonationMock } = vi.hoisted(() => ({ impersonationMock: vi.fn(async () => undefined) }));
vi.mock('@/lib/auth/impersonationGuard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/impersonationGuard')>()),
  assertNotImpersonating: impersonationMock,
}));

import handler from '../../../pages/api/accounting/supplier-invoices-bulk-action';
import { als } from '@/lib/als';
import { withSavepoint } from '@/lib/neon';
import { log } from '@/lib/logger';
import { openBudgetGate } from '@/modules/accounting/services/budgets/budgetCheck';
import { ImpersonationForbiddenError } from '@/lib/auth/impersonationGuard';

const COMPANY_ID = 'aaaaaaaa-0000-0000-0000-aaaaaaaaaaaa';
const USER_ID = 'bbbbbbbb-0000-0000-0000-bbbbbbbbbbbb';
// v4 UUIDs (the version nibble must be `4` for Zod's `.uuid()` to accept).
const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';
const ID_C = '33333333-3333-4333-8333-333333333333';

function req(method: string, body: unknown): NextApiRequest {
  return {
    method,
    body,
    companyId: COMPANY_ID,
    companyRole: 'owner', // #1656: an owner approves without a permission read
    user: { id: USER_ID },
  } as unknown as NextApiRequest;
}

function res(): NextApiResponse {
  return {} as NextApiResponse;
}

describe('supplier-invoices-bulk-action', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    approveMock.mockReset();
    cancelMock.mockReset();
    lockPosMock.mockClear();
    postGlMock.mockReset();
    sqlMock.mockReset();
    sqlMock.mockResolvedValue([
      { id: ID_A, invoice_number: 'INV-A' }, { id: ID_B, invoice_number: 'INV-B' }, { id: ID_C, invoice_number: 'INV-C' },
    ]);
  });

  it('a Login-as session is refused before the budget gate: no budget lock is taken or waited on (P5-2 R4)', async () => {
    impersonationMock.mockRejectedValueOnce(new ImpersonationForbiddenError());
    await expect((handler as (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>)(
      req('POST', { action: 'approve', invoiceIds: [ID_A] }), res(),
    )).rejects.toBeInstanceOf(ImpersonationForbiddenError);
    expect(openBudgetGate).not.toHaveBeenCalled();
    expect(approveMock).not.toHaveBeenCalled();
  });

  it('returns 405 for non-POST requests', async () => {
    const result = await (handler as (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>)(req('GET', {}), res());
    expect(result).toEqual({ success: false, error: 'method not allowed' });
  });

  it('rejects an empty invoiceIds array via validation error', async () => {
    const result = await (handler as (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>)(
      req('POST', { action: 'approve', invoiceIds: [] }),
      res(),
    );
    expect((result as { success: boolean }).success).toBe(false);
  });

  it('rejects invoiceIds longer than 200 via validation error', async () => {
    const ids = Array.from({ length: 201 }, () => ID_A);
    const result = await (handler as (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>)(
      req('POST', { action: 'approve', invoiceIds: ids }),
      res(),
    );
    expect((result as { success: boolean }).success).toBe(false);
  });

  it('rejects an unknown action via validation error', async () => {
    const result = await (handler as (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>)(
      req('POST', { action: 'demolish', invoiceIds: [ID_A] }),
      res(),
    );
    expect((result as { success: boolean }).success).toBe(false);
  });

  it('rejects non-UUID ids via validation error', async () => {
    const result = await (handler as (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>)(
      req('POST', { action: 'approve', invoiceIds: ['not-a-uuid'] }),
      res(),
    );
    expect((result as { success: boolean }).success).toBe(false);
  });

  it('approves all 3 ids when each call succeeds', async () => {
    approveMock.mockResolvedValue({});
    const result = await (handler as (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>)(
      req('POST', { action: 'approve', invoiceIds: [ID_A, ID_B, ID_C] }),
      res(),
    );
    expect(approveMock).toHaveBeenCalledTimes(3);
    // A person's bulk approve opts in to the s16(3) late claim (gl/vatLateClaimPlan).
    expect(approveMock).toHaveBeenNthCalledWith(1, COMPANY_ID, ID_A, USER_ID, { allowLateInputClaim: true, budget: BUDGET });
    expect((result as { data: { succeeded: number; failed: number } }).data).toEqual(
      expect.objectContaining({ action: 'approve', total: 3, succeeded: 3, failed: 0 }),
    );
  });

  it('isolates a single id failure — succeeded ids still complete', async () => {
    approveMock
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('row already approved'))
      .mockResolvedValueOnce({});
    const result = await (handler as (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>)(
      req('POST', { action: 'approve', invoiceIds: [ID_A, ID_B, ID_C] }),
      res(),
    );
    expect(approveMock).toHaveBeenCalledTimes(3);
    const data = (result as { data: { succeeded: number; failed: number; results: Array<{ invoiceId: string; ok: boolean; error?: string }> } }).data;
    expect(data.succeeded).toBe(2);
    expect(data.failed).toBe(1);
    expect(data.results[1]).toEqual({ invoiceId: ID_B, invoiceNumber: 'INV-B', ok: false, error: 'row already approved' });
    expect(data.results[0]?.ok).toBe(true);
    expect(data.results[2]?.ok).toBe(true);
  });

  it('names every result by its bill number, ok or failed, and null for an id that is not this company\'s', async () => {
    approveMock.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('row already approved')).mockResolvedValueOnce({});
    sqlMock.mockResolvedValue([{ id: ID_A, invoice_number: 'INV-A' }, { id: ID_B, invoice_number: 'INV-B' }]);
    const result = await (handler as (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>)(
      req('POST', { action: 'approve', invoiceIds: [ID_A, ID_B, ID_C] }), res());
    const { results } = (result as { data: { results: Array<{ invoiceId: string; invoiceNumber: string | null; ok: boolean }> } }).data;
    expect(results.map((r) => [r.invoiceId, r.invoiceNumber, r.ok])).toEqual([[ID_A, 'INV-A', true], [ID_B, 'INV-B', false], [ID_C, null, true]]);
  });

  it('reads the numbers in the caller\'s company only, in one query', async () => {
    approveMock.mockResolvedValue({});
    await (handler as (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>)(
      req('POST', { action: 'approve', invoiceIds: [ID_B, ID_A] }), res());
    expect(sqlMock).toHaveBeenCalledTimes(1);
    const [strings, ...values] = sqlMock.mock.calls[0] as [string[], ...unknown[]];
    expect(strings.join('?')).toMatch(/FROM supplier_invoices[\s\S]*WHERE company_id = \?::UUID/);
    expect(values).toEqual([COMPANY_ID, [ID_A, ID_B]]);
  });

  it('a bill-number lookup that fails cannot block the action: its own savepoint, logged, results unnamed', async () => {
    const statements: string[] = [];
    const client = { query: vi.fn(async (text: string) => { statements.push(text); return { rows: [] }; }) } as unknown as PoolClient;
    sqlMock.mockRejectedValue(new Error('lookup exploded'));
    approveMock.mockResolvedValue({ warnings: ['Line 1: cost centre OLD is inactive and was not applied — the line posts without it.'] });
    const result = await als.run({ client, userId: USER_ID, companyId: COMPANY_ID, claims: {} },
      () => (handler as (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>)(
        req('POST', { action: 'approve', invoiceIds: [ID_A, ID_B] }), res()));
    const data = (result as { data: { succeeded: number; failed: number; results: Array<{ invoiceNumber: string | null }> } }).data;
    expect([data.succeeded, data.failed]).toEqual([2, 0]);
    expect(data.results.map((r) => r.invoiceNumber)).toEqual([null, null]);
    expect(approveMock).toHaveBeenCalledTimes(2);
    // A caught SQL error poisons the transaction unless it was rolled back to a savepoint of its own.
    expect(statements.filter((t) => t.includes('SAVEPOINT')).slice(0, 2)).toEqual([
      'SAVEPOINT bulk_supplier_invoice_numbers', 'ROLLBACK TO SAVEPOINT bulk_supplier_invoice_numbers']);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('not read'), expect.anything(), 'accounting-api');
    // ...and the screen words the unnamed results by count.
    const { postingWarningsNotice } = await import('@/components/accounting/postingWarningsNotice');
    expect(postingWarningsNotice([['Line 1: cost centre OLD is inactive and was not applied — the line posts without it.'], ['Line 1: cost centre OLD is inactive and was not applied — the line posts without it.']],
      data.results.map((r) => r.invoiceNumber ?? undefined)).message).toBe('2 bills');
  });

  it('routes action=cancel to cancelSupplierInvoice, the POs of every bill locked first', async () => {
    cancelMock.mockResolvedValue({ reopenedPurchaseOrders: [], budgetWarnings: [] });
    await (handler as (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>)(
      req('POST', { action: 'cancel', invoiceIds: [ID_A] }),
      res(),
    );
    expect(cancelMock).toHaveBeenCalledTimes(1);
    // Review r14 M2: the very HeldPos the lock returned (only purchaseOrderBillingClose builds one), never a copy.
    expect(cancelMock).toHaveBeenCalledWith(COMPANY_ID, ID_A, USER_ID, { heldPos: await lockPosMock.mock.results[0]!.value });
    expect(cancelMock.mock.calls[0]![3].heldPos).toBe(await lockPosMock.mock.results[0]!.value);
    expect(lockPosMock).toHaveBeenCalledWith(COMPANY_ID, [ID_A]);
    expect(lockPosMock.mock.invocationCallOrder[0]).toBeLessThan(cancelMock.mock.invocationCallOrder[0]!);
    expect(approveMock).not.toHaveBeenCalled();
    expect(postGlMock).not.toHaveBeenCalled();
  });

  // PR #1703 breaker B5-6 / review r6 M1-M2: the ROUTE takes every bill's POs closed by billing in ONE call, with the ids sorted,
  // before the first cancel (the integration suite proves the lock primitive; this pins the route's call and its order).
  it('a bulk cancel locks the POs of every id, sorted, before the first cancel', async () => {
    cancelMock.mockResolvedValue({ reopenedPurchaseOrders: [], budgetWarnings: [] });
    const [lo, hi] = [ID_A, ID_B].sort();
    await (handler as (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>)(
      req('POST', { action: 'cancel', invoiceIds: [hi, lo] }),
      res(),
    );
    expect(lockPosMock).toHaveBeenCalledTimes(1);
    expect(lockPosMock).toHaveBeenCalledWith(COMPANY_ID, [lo, hi]);
    expect(lockPosMock.mock.invocationCallOrder[0]).toBeLessThan(Math.min(...cancelMock.mock.invocationCallOrder));
    expect(cancelMock.mock.calls.map((c) => c[1])).toEqual([lo, hi]);
  });

  // Codex gate review M1 + L13: the POs the route locked are handed to EVERY cancel (held, not locked again: no cache), and the
  // ids are lower-cased before the sort, so the lock order is the database's whatever case the client sent.
  it('hands the held PO set to each cancel; mixed-case ids are lower-cased before the sort, then de-duplicated', async () => {
    const held = new Map([['p1', 100], ['p2', 0]]);
    lockPosMock.mockResolvedValueOnce(held);
    cancelMock.mockResolvedValue({ reopenedPurchaseOrders: [], budgetWarnings: [] });
    const upper = 'AAAAAAAA-1111-4111-8111-111111111111';
    await (handler as (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>)(req('POST', { action: 'cancel', invoiceIds: [ID_B, upper, upper.toLowerCase()] }), res());
    expect(lockPosMock).toHaveBeenCalledWith(COMPANY_ID, [ID_B, upper.toLowerCase()]);
    expect(cancelMock.mock.calls.map((c) => c[1])).toEqual([ID_B, upper.toLowerCase()]);
    for (const c of cancelMock.mock.calls) expect(c[3].heldPos).toBe(held);
  });

  // Codex gate review M3: what each cancel reopened, and what it could not re-check, reach the results the bulk bar reads.
  it('passes reopenedPurchaseOrders and uncheckedPurchaseOrders through to each result', async () => {
    const reopened = [{ poId: 'p1', poNumber: 'PO-1', reopenedTo: 'approved' }];
    const unchecked = [{ poId: 'p2', poNumber: 'PO-2' }];
    cancelMock.mockResolvedValueOnce({ reopenedPurchaseOrders: reopened, uncheckedPurchaseOrders: unchecked, budgetWarnings: ['w'] })
      .mockResolvedValueOnce({ reopenedPurchaseOrders: [], uncheckedPurchaseOrders: [], budgetWarnings: [] });
    const result = await (handler as (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>)(req('POST', { action: 'cancel', invoiceIds: [ID_A, ID_B] }), res());
    const data = (result as { data: { results: Array<Record<string, unknown>> } }).data;
    expect(data.results[0]).toMatchObject({ invoiceId: ID_A, ok: true, reopenedPurchaseOrders: reopened, uncheckedPurchaseOrders: unchecked });
    expect(data.results[1]).not.toHaveProperty('reopenedPurchaseOrders');
    expect(data.results[1]).not.toHaveProperty('uncheckedPurchaseOrders');
  });

  // The route's per-id savepoint is the guarantee that one bad row cannot take
  // the batch, so it must survive a service that opens a savepoint of its own —
  // which cancelSupplierInvoice does. Nested SAVEPOINTs must be established and
  // released strictly LIFO, and the outer name must never coexist with itself
  // across two iterations.
  it('nests the per-id savepoint around a service savepoint in LIFO order', async () => {
    const statements: string[] = [];
    const client = {
      query: vi.fn(async (text: string) => {
        statements.push(text);
        return { rows: [] };
      }),
    } as unknown as PoolClient;
    cancelMock.mockImplementation(() =>
      withSavepoint('cancel_supplier_invoice', async () => ({ reopenedPurchaseOrders: [], budgetWarnings: [] })),
    );

    const result = await als.run(
      { client, userId: USER_ID, companyId: COMPANY_ID, claims: {} },
      () => (handler as (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>)(
        req('POST', { action: 'cancel', invoiceIds: [ID_A, ID_B] }),
        res(),
      ),
    );

    expect((result as { data: { succeeded: number } }).data.succeeded).toBe(2);
    expect(statements.filter((t) => t.includes('SAVEPOINT'))).toEqual([
      'SAVEPOINT bulk_supplier_invoice_numbers',
      'RELEASE SAVEPOINT bulk_supplier_invoice_numbers',
      'SAVEPOINT bulk_supplier_invoice_item',
      'SAVEPOINT cancel_supplier_invoice',
      'RELEASE SAVEPOINT cancel_supplier_invoice',
      'RELEASE SAVEPOINT bulk_supplier_invoice_item',
      'SAVEPOINT bulk_supplier_invoice_item',
      'SAVEPOINT cancel_supplier_invoice',
      'RELEASE SAVEPOINT cancel_supplier_invoice',
      'RELEASE SAVEPOINT bulk_supplier_invoice_item',
    ]);
  });

  // The one path where a regression reinstates the defect this route exists to
  // prevent: when ROLLBACK TO SAVEPOINT itself fails the connection is aborted,
  // nothing this request wrote can commit, and withAuth's COMMIT on a <500
  // response is executed as ROLLBACK without raising. Reporting the earlier id
  // as succeeded would be a lie the caller cannot detect, so the handler must
  // THROW and let withErrorHandler answer 5xx.
  it('throws instead of reporting success when a savepoint rollback fails', async () => {
    const client = {
      query: vi.fn(async (text: string) => {
        if (text.startsWith('ROLLBACK TO SAVEPOINT')) {
          throw new Error('connection aborted');
        }
        return { rows: [] };
      }),
    } as unknown as PoolClient;
    approveMock
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('lock timeout'));

    const store = { client, userId: USER_ID, companyId: COMPANY_ID, claims: {} };
    await expect(
      als.run(store, () => (handler as (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>)(
        req('POST', { action: 'approve', invoiceIds: [ID_A, ID_B] }),
        res(),
      )),
    ).rejects.toThrow(/transaction became unusable/);
    // And the reason is recorded, not invented by the route.
    expect(store).toHaveProperty('txUnusable');
  });

  it('routes action=post_gl to postSupplierInvoiceToGL with userId', async () => {
    postGlMock.mockResolvedValue({});
    await (handler as (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>)(
      req('POST', { action: 'post_gl', invoiceIds: [ID_A] }),
      res(),
    );
    expect(postGlMock).toHaveBeenCalledTimes(1);
    // Post to GL never claims late: its bill is already approved (gl/vatLateClaimPlan, review C2).
    expect(postGlMock).toHaveBeenCalledWith(COMPANY_ID, ID_A, USER_ID, { budget: BUDGET });
  });
});
