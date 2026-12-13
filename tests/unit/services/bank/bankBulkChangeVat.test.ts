/**
 * bulkChangeVat (bankBulkChangeVatService.ts) with its collaborators stubbed the way bankReallocationService.test.ts
 * does: the facts loader, the reallocation (mode 'allocated'), withSavepoint and the rolled-back savepoint. The
 * eligibility decision (bankBulkChangeVatEligibility) and the refusal wording (bankBulkAcceptRefusals) are real.
 * The reallocation's own sequence (same date, bank leg kept, stamp cleared) is pinned in bankReallocationService.test.ts
 * and bankReallocationGuards.test.ts; the ledger effect belongs in tests/integration.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ savepoints: [] as string[], rolledBack: 0 }));

vi.mock('@/lib/neon', () => ({
  sql: vi.fn(),
  withSavepoint: vi.fn(async (name: string, fn: () => unknown) => { h.savepoints.push(name); return fn(); }),
}));
vi.mock('@/modules/accounting/services/core/rolledBackSavepoint', () => ({
  inRolledBackSavepoint: vi.fn(async (_n: string, fn: () => Promise<unknown>) => { await fn(); h.rolledBack += 1; }),
}));
vi.mock('@/modules/accounting/services/core/auditTrailService', () => ({ logAuditOrThrow: vi.fn() }));
vi.mock('@/modules/accounting/services/bank/bankReallocationService', () => ({ reallocateReconciledTransaction: vi.fn() }));
vi.mock('@/modules/accounting/services/bank/bankBulkChangeVatFacts', () => ({
  loadChangeVatFacts: vi.fn(), loadChangeVatContext: vi.fn(),
}));

import { bulkChangeVat } from '@/modules/accounting/services/bank/bankBulkChangeVatService';
import { reallocateReconciledTransaction } from '@/modules/accounting/services/bank/bankReallocationService';
import { loadChangeVatContext, loadChangeVatFacts } from '@/modules/accounting/services/bank/bankBulkChangeVatFacts';
import { BankReallocationRefusal } from '@/modules/accounting/services/bank/bankReallocationGuards';
import { BankControlError } from '@/modules/accounting/services/bank/bankControlRefusal';
import { BankRequestRefusal } from '@/modules/accounting/services/bank/bankRequestRefusal';
import { RowLockTimeoutError } from '@/modules/accounting/services/core/rowLockBudget';
import { VatAccountNotFoundError } from '@/modules/accounting/services/bank/bankVatAccountResolver';
import { logAuditOrThrow } from '@/modules/accounting/services/core/auditTrailService';
import { inRolledBackSavepoint } from '@/modules/accounting/services/core/rolledBackSavepoint';
import { SKIP, type ChangeVatLineFacts } from '@/modules/accounting/services/bank/bankBulkChangeVatEligibility';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const A = id(1), B = id(2), C = id(3);

function line(txId: string, over: Partial<ChangeVatLineFacts> = {}, journal: Partial<NonNullable<ChangeVatLineFacts['journal']>> = {}): ChangeVatLineFacts {
  return {
    id: txId, status: 'allocated', feedState: 'posted', allocationType: 'account', allocatedEntityName: 'Sales',
    provisionalJeId: null, counterpartyAccountId: null, transferJournalEntryId: null, reconciliationId: null,
    matchedLineId: `leg-${txId}`, transactionDate: '2026-06-10', amount: 1150,
    journal: {
      id: `je-${txId}`, entryDate: '2026-06-10', description: 'Client deposit', status: 'posted', hasDocuments: false,
      lines: [
        { lineId: `leg-${txId}`, glAccountId: 'bank', subtype: 'bank', vatType: null, cc1Id: null, cc2Id: null, buId: null },
        { lineId: `contra-${txId}`, glAccountId: 'revenue', subtype: 'revenue', vatType: null, cc1Id: 'cc1', cc2Id: null, buId: 'bu' },
      ],
      ...journal,
    },
    ...over,
  };
}

let facts: ChangeVatLineFacts[] = [];
let ctx = { vatLocks: [] as Array<{ periodStart: string; periodEnd: string }>, periodStatus: new Map<string, string>() };
const realloc = vi.mocked(reallocateReconciledTransaction);

beforeEach(() => {
  vi.clearAllMocks();
  h.savepoints.length = 0;
  h.rolledBack = 0;
  facts = [line(A)];
  ctx = { vatLocks: [], periodStatus: new Map([['2026-06-10', 'open']]) };
  vi.mocked(loadChangeVatFacts).mockImplementation(async () => new Map(facts.map((f) => [f.id.toLowerCase(), f])));
  vi.mocked(loadChangeVatContext).mockImplementation(async () => ctx);
  realloc.mockImplementation((async (_c: string, txId: string) => ({
    outcome: 'reallocated', transactionId: txId, reconciliationId: null, originalJournalEntryId: `je-${txId}`,
    reversalJournalEntryId: `rev-${txId}`, newJournalEntryId: `new-${txId}`, entryDate: '2026-06-10',
  })) as never);
});

const run = (ids: string[] = [A], code = 'standard', opts = {}) => bulkChangeVat('co', 'u', ids, code, opts);

describe('bulkChangeVat: an eligible line', () => {
  it('an allocated account-arm line moves No VAT to Standard through the reallocation in mode allocated, on its journal', async () => {
    const r = await run();
    expect(realloc).toHaveBeenCalledTimes(1);
    expect(realloc.mock.calls[0]!.slice(0, 4)).toEqual(['co', A, 'u', { kind: 'account', glAccountId: 'revenue' }]);
    expect(realloc.mock.calls[0]![4]).toMatchObject({
      mode: 'allocated', vatType: 'standard', expectedJournalEntryId: `je-${A}`, autoApply: 'none', dryRun: false });
    expect(r.changed).toEqual([expect.objectContaining({
      id: A, fromVatCode: 'none', toVatCode: 'standard', entryDate: '2026-06-10', vatDelta: 150,
      originalJournalEntryId: `je-${A}`, newJournalEntryId: `new-${A}`, reversalJournalEntryId: `rev-${A}` })]);
    expect(r.totals).toEqual({ outputVatDelta: 150, inputVatDelta: 0 });
  });

  it('the new journal carries the old contra account, description and dimensions; only the VAT code changes', async () => {
    await run();
    expect(realloc.mock.calls[0]![3]).toEqual({ kind: 'account', glAccountId: 'revenue' });
    expect(realloc.mock.calls[0]![4]).toMatchObject({ description: 'Client deposit', dims: { cc1Id: 'cc1', buId: 'bu' } });
    expect(realloc.mock.calls[0]![4]!.dims).not.toHaveProperty('cc2Id');
  });

  it('a money-out line removing Standard reports input VAT removed; the VAT line itself is not taken for the contra', async () => {
    facts = [line(A, { amount: -230 }, { lines: [
      { lineId: `leg-${A}`, glAccountId: 'bank', subtype: 'bank', vatType: null, cc1Id: null, cc2Id: null, buId: null },
      { lineId: 'vat', glAccountId: 'vat-in', subtype: 'vat_input', vatType: 'standard', cc1Id: null, cc2Id: null, buId: null },
      { lineId: 'exp', glAccountId: 'expense', subtype: 'expense', vatType: 'standard', cc1Id: null, cc2Id: null, buId: null },
    ] })];
    const r = await run([A], 'exempt');
    expect(realloc.mock.calls[0]![3]).toEqual({ kind: 'account', glAccountId: 'expense' });
    expect(r.changed[0]).toMatchObject({ fromVatCode: 'standard', toVatCode: 'exempt', vatDelta: -30 });
    expect(r.totals).toEqual({ outputVatDelta: 0, inputVatDelta: -30 });
  });

  it('a reconciled line on a COMPLETED reconciliation is skipped: clearing its review stamp would break mig 980', async () => {
    facts = [line(A, { status: 'reconciled', reconciliationId: 'rec-1' })];
    const r = await run();
    expect(r.skipped).toEqual([{ id: A, reason: SKIP.reconciled }]);
    expect(SKIP.reconciled).toMatch(/Reopen the reconciliation/);
    expect(realloc).not.toHaveBeenCalled();
  });

  it('a line already on the chosen code is reported unchanged and posts no journal', async () => {
    facts = [line(A, {}, { lines: [
      { lineId: `leg-${A}`, glAccountId: 'bank', subtype: 'bank', vatType: null, cc1Id: null, cc2Id: null, buId: null },
      { lineId: 'c', glAccountId: 'revenue', subtype: 'revenue', vatType: 'zero_rated', cc1Id: null, cc2Id: null, buId: null },
    ] })];
    const r = await run([A], 'zero_rated');
    expect(r.unchanged).toEqual([{ id: A, reason: 'Already Zero-Rated.' }]);
    expect(realloc).not.toHaveBeenCalled();
    expect(logAuditOrThrow).not.toHaveBeenCalled();
  });

  it('one batch audit row names the changed and skipped lines', async () => {
    facts = [line(A), line(B, { allocationType: 'transfer' })];
    await run([A, B]);
    expect(vi.mocked(logAuditOrThrow).mock.calls[0]![0]).toMatchObject({
      action: 'update', entityType: 'bank_transaction', entityId: A,
      changes: { metadata: { operation: 'bulk_change_vat', toVatCode: 'standard', changed: A, skipped: B, changedCount: '1', skippedCount: '1' } },
    });
  });
});

describe('bulkChangeVat: VAT lock and fiscal period', () => {
  it('a line dated inside an active VAT period lock is skipped with a reason naming the period, before any write', async () => {
    ctx.vatLocks = [{ periodStart: '2026-05-01', periodEnd: '2026-06-30' }];
    const r = await run();
    expect(r.skipped[0]!.reason).toMatch(/VAT period 2026-05-01 to 2026-06-30, which is locked because its VAT201 has been filed/);
    expect(r.skipped[0]!.reason).toMatch(/never rolled into a later period/);
    expect(realloc).not.toHaveBeenCalled();
  });

  it('the reversal is never rolled forward: a date the reallocation cannot keep is a skipped line, not a post on another date', async () => {
    realloc.mockRejectedValueOnce(new BankReallocationRefusal('The reversal could not keep the original date; nothing was written.'));
    const r = await run();
    expect(r.changed).toEqual([]);
    expect(r.skipped).toEqual([{ id: A, reason: 'The reversal could not keep the original date; nothing was written.' }]);
  });

  it('a journal dated off the statement date is skipped before the call', async () => {
    facts = [line(A, {}, { entryDate: '2026-06-11' })];
    const r = await run();
    expect(r.skipped[0]!.reason).toMatch(/dated 2026-06-11 but the statement line 2026-06-10/);
    expect(realloc).not.toHaveBeenCalled();
  });

  it.each([['closed', /closed or locked/], ['no_period', /missing/]])('a line in a %s fiscal period is skipped with a reason', async (status, pattern) => {
    ctx.periodStatus.set('2026-06-10', status);
    const r = await run();
    expect(r.skipped[0]!.reason).toMatch(pattern);
    expect(realloc).not.toHaveBeenCalled();
  });
});

describe('bulkChangeVat: ineligible shapes are skipped with a reason', () => {
  it.each<[string, Partial<ChangeVatLineFacts>, string]>([
    ['in a reconciliation session', { reconciliationId: 'rec-open' }, SKIP.session],
    ['Sage-reconciled (no session)', { status: 'reconciled', reconciliationId: null }, SKIP.sage],
    ['a transfer by type', { allocationType: 'transfer' }, SKIP.transfer],
    ['a transfer by counterparty', { counterpartyAccountId: 'bank-2' }, SKIP.transfer],
    ['a split allocation', { allocatedEntityName: 'Split allocation' }, SKIP.split],
    ['matched (no allocation_type)', { allocationType: null }, SKIP.matched],
    ['matched status', { status: 'matched' }, SKIP.matched],
    ['supplier-allocated', { allocationType: 'supplier' }, SKIP.settlement],
    ['customer-allocated', { allocationType: 'customer' }, SKIP.settlement],
    ['provisional status', { status: 'provisional' }, SKIP.provisional],
    ['tied to a provisional journal', { provisionalJeId: 'pje' }, SKIP.provisional],
    ['imported', { status: 'imported' }, SKIP.notPosted],
    ['excluded', { status: 'excluded' }, SKIP.excluded],
    ['a pending feed row', { feedState: 'pending' }, SKIP.pendingFeed],
  ])('%s is skipped before any write', async (_name, over, reason) => {
    facts = [line(A, over)];
    const r = await run();
    expect(r.skipped).toEqual([{ id: A, reason }]);
    expect(realloc).not.toHaveBeenCalled();
  });

  it('a journal that settles documents or has a second contra is skipped', async () => {
    facts = [line(A, {}, { hasDocuments: true }), line(B, {}, { lines: [] })];
    const r = await run([A, B]);
    expect(r.skipped).toEqual([{ id: A, reason: SKIP.settlement }, { id: B, reason: SKIP.notSingleAccount }]);
  });

  it('a payment-batch or reversal-history line refused by the reallocation is skipped with its refusal', async () => {
    realloc.mockRejectedValueOnce(new BankReallocationRefusal('This bank line pays a supplier payment batch; reverse the batch (Batch Payments page) instead.'));
    const r = await run();
    expect(r.skipped[0]!.reason).toMatch(/payment batch/);
  });

  it('an id that is not this company\'s line is skipped as not found (tenant scoping)', async () => {
    const r = await run([C]);
    expect(r.skipped).toEqual([{ id: C, reason: 'Not found.' }]);
    expect(vi.mocked(loadChangeVatFacts).mock.calls[0]![0]).toBe('co');
  });

  it('a money-out line the actor allocated, under approval enforcement, is skipped with the control refusal', async () => {
    realloc.mockRejectedValueOnce(new BankControlError('ALLOCATOR_MAY_NOT_REVERSE', 'You made this allocation, so ... Ask another member to reverse it.'));
    const r = await run();
    expect(r.skipped).toEqual([{ id: A, reason: 'You made this allocation, so ... Ask another member to reverse it.' }]);
  });

  it('a company with no VAT system account is skipped with the typed message, not the generic fault', async () => {
    realloc.mockRejectedValueOnce(new VatAccountNotFoundError('vat_output'));
    const r = await run();
    expect(r.skipped[0]!.reason).not.toBe('could not post (internal error)');
  });
});

describe('bulkChangeVat: per-line isolation and limits', () => {
  it('each line runs in its own savepoint: one refused line does not undo the lines before or after it', async () => {
    facts = [line(A), line(B), line(C)];
    realloc.mockImplementation((async (_c: string, txId: string) => {
      if (txId === B) throw new Error('boom');
      return { outcome: 'reallocated', transactionId: txId, originalJournalEntryId: 'o', reversalJournalEntryId: 'r', newJournalEntryId: 'n', entryDate: '2026-06-10' };
    }) as never);
    const r = await run([C, B, A]);
    expect(h.savepoints).toEqual(['bank_change_vat_line', 'bank_change_vat_line', 'bank_change_vat_line']);
    expect(r.changed.map((c) => c.id)).toEqual([A, C]);
    expect(r.skipped).toEqual([{ id: B, reason: 'could not post (internal error)' }]);
  });

  it('lines are processed in transaction id order (canonical lock order), duplicates once', async () => {
    facts = [line(A), line(B), line(C)];
    await run([C, A, B, A.toUpperCase()]);
    expect(realloc.mock.calls.map((c) => c[1])).toEqual([A, B, C]);
  });

  it('a held line is skipped as busy, never waited on past the lock budget', async () => {
    facts = [line(A), line(B)];
    realloc.mockRejectedValueOnce(new RowLockTimeoutError('Bank transaction'));
    const r = await run([A, B]);
    expect(r.skipped).toEqual([{ id: A, reason: 'busy - retry (another request holds this line)' }]);
    expect(r.changed.map((c) => c.id)).toEqual([B]);
  });

  it('more than 25 ids is refused before any read or write (BankRequestRefusal 400)', async () => {
    const ids = Array.from({ length: 26 }, (_v, i) => id(i + 10));
    await expect(run(ids)).rejects.toBeInstanceOf(BankRequestRefusal);
    await expect(run(ids)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/At most 25/) });
    expect(loadChangeVatFacts).not.toHaveBeenCalled();
    await expect(run(Array.from({ length: 25 }, (_v, i) => id(i + 10)))).resolves.toBeDefined();
  });

  it('an unknown VAT code (or an empty list) is refused before any write', async () => {
    await expect(run([A], 'STANDARD')).rejects.toBeInstanceOf(BankRequestRefusal);
    await expect(run([], 'standard')).rejects.toBeInstanceOf(BankRequestRefusal);
    expect(loadChangeVatFacts).not.toHaveBeenCalled();
  });

  it('a line changed since the preview (now on another journal) is refused, not posted stale', async () => {
    facts = [line(A), line(B)];
    const r = await run([A, B], 'standard', { expectedJournals: { [A]: 'je-other', [B]: `je-${B}` } });
    expect(r.skipped).toEqual([{ id: A, reason: expect.stringMatching(/changed since the preview/) }]);
    expect(r.changed.map((c) => c.id)).toEqual([B]);
  });

  it('dry run: the identical run inside a rolled-back savepoint, and the same change/skip outcome as the live call', async () => {
    facts = [line(A), line(B, { allocationType: 'supplier' })];
    const dry = await run([A, B], 'standard', { dryRun: true });
    expect(inRolledBackSavepoint).toHaveBeenCalledTimes(1);
    expect(h.rolledBack).toBe(1);
    expect(realloc.mock.calls[0]![4]).toMatchObject({ dryRun: true });
    const live = await run([A, B], 'standard');
    expect({ ...dry, dryRun: false }).toEqual(live);
    expect(dry.dryRun).toBe(true);
  });
});
