/**
 * R-087 — markReconciled must recompute the variance AND the mismatch counts
 * under the row lock, and refuse the write BEFORE any write when either is
 * non-zero. Previously it stamped `status = 'reconciled'` unconditionally;
 * only the UI's `canReconcile` flag stopped the button.
 *
 * Round 1 review (rev-r087a) found the round-1 fix still trusted the STORED
 * `missing_in_isaflow_count` / `amount_diff_count` (finding M1) and let a
 * second call re-mark an already-reconciled statement, rewriting the variance
 * it was reconciled at (finding L3). Both are covered here.
 *
 * sql is a single mock function. `loadSupplierInvoices` (the DB layer) is
 * mocked directly so the fresh-match tests can drive it with plain
 * `InvoiceRecord[]` fixtures instead of faking its own SQL shape — the same
 * approach `supplierStatementReconOrchestration.test.ts` uses. `matchLine` /
 * `buildInserts` (pure) run for REAL, so a fresh match genuinely has to tie
 * for the gate to admit.
 *
 * Call order through sqlMock for a path that reaches the recompute:
 *   [0] SELECT ... FOR UPDATE (header)
 *   [1] SELECT supplier_statement_lines (existing lines, inside buildFreshLineInserts)
 *   [2] the UPDATE that marks reconciled (only reached when admitted)
 * An already-reconciled header short-circuits after [0] — no line read, no
 * ageing call, no write.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { sqlMock } = vi.hoisted(() => ({ sqlMock: vi.fn() }));

vi.mock('@/lib/neon', () => ({ sql: sqlMock }));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/modules/accounting/services/ap/apAgingService', () => ({
  getAPAgingDetail: vi.fn(),
}));
vi.mock('@/modules/accounting/services/capture/supplierStatementReconDb', () => ({
  loadSupplierInvoices: vi.fn(),
  persistLinesAndUpdateCounts: vi.fn(),
  fetchFullReconciliation: vi.fn(),
}));

import { getAPAgingDetail } from '@/modules/accounting/services/ap/apAgingService';
import { loadSupplierInvoices } from '@/modules/accounting/services/capture/supplierStatementReconDb';
import {
  markReconciled,
  ReconciliationVarianceError,
  ReconciliationAlreadyReconciledError,
} from '@/modules/accounting/services/capture/supplierStatementReconService';

const COMPANY_ID = 'cccccccc-0000-0000-0000-000000000001';
const SUPPLIER_ID = 'dddddddd-0000-0000-0000-000000000002';
const RECON_ID = 'ffffffff-0000-0000-0000-000000000004';
const USER_ID = 'aaaaaaaa-0000-0000-0000-000000000005';

function headerRow(overrides: Record<string, unknown> = {}) {
  return {
    id: RECON_ID,
    company_id: COMPANY_ID,
    supplier_id: SUPPLIER_ID,
    statement_date: '2026-04-20',
    supplier_balance: 1000,
    isaflow_balance: 1000,
    variance: 0,
    status: 'unreconciled',
    missing_in_isaflow_count: 0,
    amount_diff_count: 0,
    ...overrides,
  };
}

/** An AP ageing drill-down whose open invoices carry these balances. */
function agedAt(...balances: number[]) {
  return {
    supplier: { id: SUPPLIER_ID, name: 'Acme Supplies' },
    invoices: balances.map((balance, i) => ({
      id: `inv-${i}`, entityId: SUPPLIER_ID, entityName: 'Acme Supplies', dueDate: '2026-04-30',
      totalAmount: balance, amountPaid: 0, balance,
    })),
    buckets: null,
  };
}

/** One existing (persisted) statement line row, as `supplier_statement_lines` returns it. */
function lineRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'line-1', reconciliation_id: RECON_ID, line_date: '2026-04-01',
    reference: 'INV-001', description: 'April invoice', debit: 100, credit: 0,
    running_balance: 100, matched_supplier_invoice_id: 'inv-a',
    match_confidence: 1.0, mismatch_reason: null,
    ...overrides,
  };
}

/**
 * Queue the header SELECT and (unless the header is already 'reconciled',
 * which short-circuits before it) the existing-lines SELECT that
 * `buildFreshLineInserts` issues.
 */
function mockHeaderAndLines(header: Record<string, unknown>, existingLines: Record<string, unknown>[] = []) {
  sqlMock.mockResolvedValueOnce([header]);
  if (String(header.status) !== 'reconciled') sqlMock.mockResolvedValueOnce(existingLines);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadSupplierInvoices).mockResolvedValue([]);
});

describe('markReconciled — R-087 variance gate', () => {
  it('refuses and writes nothing when the stored variance is stale-clean but the recomputed one is not', async () => {
    // Stored variance is 0 (as struck at creation/rematch), but a bill posted
    // since then means our side now owes 300 more than the supplier claims.
    mockHeaderAndLines(headerRow({ variance: 0 }));
    vi.mocked(getAPAgingDetail).mockResolvedValueOnce(agedAt(700)); // supplierBalance 1000 - 700 = 300 variance

    await expect(markReconciled(COMPANY_ID, RECON_ID, USER_ID))
      .rejects.toBeInstanceOf(ReconciliationVarianceError);

    // header + existing-lines SELECTs ran; the UPDATE that marks reconciled must not.
    expect(sqlMock).toHaveBeenCalledTimes(2);
  });

  it('refuses the exact R-059 round-8 case: a variance of 300 stored at creation', async () => {
    mockHeaderAndLines(headerRow({ variance: 300, supplier_balance: 1000 }));
    vi.mocked(getAPAgingDetail).mockResolvedValueOnce(agedAt(700));

    await expect(markReconciled(COMPANY_ID, RECON_ID, USER_ID))
      .rejects.toThrow(/variance/i);
    expect(sqlMock).toHaveBeenCalledTimes(2);
  });

  it('admits and writes when the recomputed variance is nil and no mismatches remain', async () => {
    mockHeaderAndLines(headerRow({ variance: 0 }));
    vi.mocked(getAPAgingDetail).mockResolvedValueOnce(agedAt(1000)); // ties exactly
    sqlMock.mockResolvedValueOnce([{ id: RECON_ID }]); // the UPDATE

    await expect(markReconciled(COMPANY_ID, RECON_ID, USER_ID)).resolves.toBeUndefined();

    expect(sqlMock).toHaveBeenCalledTimes(3);
  });

  it('admits within the R0.01 rounding tolerance', async () => {
    mockHeaderAndLines(headerRow({ variance: 0, supplier_balance: 1000.01 }));
    vi.mocked(getAPAgingDetail).mockResolvedValueOnce(agedAt(1000));
    sqlMock.mockResolvedValueOnce([{ id: RECON_ID }]);

    await expect(markReconciled(COMPANY_ID, RECON_ID, USER_ID)).resolves.toBeUndefined();
  });

  it('recomputes against the header row, not a caller-supplied variance', async () => {
    // Regression guard: even a header row lying at a fresh 0 must be re-measured
    // against getAPAgingDetail — the recompute must be the deciding value.
    mockHeaderAndLines(headerRow({ variance: 0, supplier_balance: 500 }));
    vi.mocked(getAPAgingDetail).mockResolvedValueOnce(agedAt(200)); // 500 - 200 = 300

    await expect(markReconciled(COMPANY_ID, RECON_ID, USER_ID))
      .rejects.toBeInstanceOf(ReconciliationVarianceError);
  });

  it('throws not-found and writes nothing when the row does not exist for this company', async () => {
    sqlMock.mockResolvedValueOnce([]);

    await expect(markReconciled(COMPANY_ID, RECON_ID, USER_ID)).rejects.toThrow(/not found/i);
    expect(sqlMock).toHaveBeenCalledTimes(1);
    expect(getAPAgingDetail).not.toHaveBeenCalled();
  });
});

describe('markReconciled — R-087 review round 1, M1: fresh mismatch counts, not stale header ones', () => {
  it('refuses when the header STORED missing_in_isaflow_count=0 but a fresh match finds a line missing in IsaFlow', async () => {
    // The exact shape the reviewer measured: Rematch struck 0 missing lines,
    // then the matched bill was cancelled and a same-total replacement
    // captured — the STORED count is stale-clean, a fresh match is not.
    mockHeaderAndLines(headerRow({ variance: 0, missing_in_isaflow_count: 0 }), [lineRow()]);
    vi.mocked(getAPAgingDetail).mockResolvedValueOnce(agedAt(1000)); // variance ties
    vi.mocked(loadSupplierInvoices).mockResolvedValueOnce([]); // INV-001 no longer open

    await expect(markReconciled(COMPANY_ID, RECON_ID, USER_ID))
      .rejects.toBeInstanceOf(ReconciliationVarianceError);
    // No UPDATE — refused before any write.
    expect(sqlMock).toHaveBeenCalledTimes(2);
  });

  it('refuses when the header STORED amount_diff_count=0 but a fresh match finds an amount diff', async () => {
    mockHeaderAndLines(headerRow({ variance: 0, amount_diff_count: 0 }), [lineRow({ reference: 'INV-001', debit: 100 })]);
    vi.mocked(getAPAgingDetail).mockResolvedValueOnce(agedAt(1000));
    // The bill's total changed to 150 since the line was matched at 100.
    vi.mocked(loadSupplierInvoices).mockResolvedValueOnce([
      { id: 'inv-a', invoiceNumber: 'INV-001', invoiceDate: '2026-04-01', totalAmount: 150 },
    ]);

    await expect(markReconciled(COMPANY_ID, RECON_ID, USER_ID))
      .rejects.toBeInstanceOf(ReconciliationVarianceError);
    expect(sqlMock).toHaveBeenCalledTimes(2);
  });

  it('admits when the fresh match also ties, and persists the fresh (zero) counts', async () => {
    mockHeaderAndLines(headerRow({ variance: 0 }), [lineRow({ reference: 'INV-001', debit: 100 })]);
    vi.mocked(getAPAgingDetail).mockResolvedValueOnce(agedAt(1000));
    vi.mocked(loadSupplierInvoices).mockResolvedValueOnce([
      { id: 'inv-a', invoiceNumber: 'INV-001', invoiceDate: '2026-04-01', totalAmount: 100 },
    ]);
    sqlMock.mockResolvedValueOnce([{ id: RECON_ID }]);

    await expect(markReconciled(COMPANY_ID, RECON_ID, USER_ID)).resolves.toBeUndefined();

    // sql`...${userId}::uuid, updated_at = NOW(), isaflow_balance = ${isaflowBalance},
    // variance = ${variance}, missing_in_isaflow_count = ${missingInIsaflowCount},
    // amount_diff_count = ${amountDiffCount}...` — tagged-template values land
    // after the strings array, in source order: [strings, userId, isaflowBalance,
    // variance, missingInIsaflowCount, amountDiffCount, reconciliationId, companyId].
    const updateArgs = sqlMock.mock.calls[2]!;
    expect(updateArgs[4]).toBe(0); // missingInIsaflowCount
    expect(updateArgs[5]).toBe(0); // amountDiffCount
  });
});

describe('markReconciled — R-087 review round 1, L3: an already-reconciled statement', () => {
  it('refuses before any recompute or write, and does not tell the caller to Rematch', async () => {
    mockHeaderAndLines(headerRow({ status: 'reconciled', variance: 0 }));

    await expect(markReconciled(COMPANY_ID, RECON_ID, USER_ID))
      .rejects.toBeInstanceOf(ReconciliationAlreadyReconciledError);

    // Only the header SELECT ran — no line read, no ageing call, no write.
    expect(sqlMock).toHaveBeenCalledTimes(1);
    expect(getAPAgingDetail).not.toHaveBeenCalled();
    expect(loadSupplierInvoices).not.toHaveBeenCalled();

    try {
      await markReconciled(COMPANY_ID, RECON_ID, USER_ID);
    } catch (err) {
      expect(String((err as Error).message)).not.toMatch(/rematch/i);
    }
  });

  it('does not rewrite the variance, balance or reconciled_by of an already-reconciled row', async () => {
    // A backdated bill added after reconciliation would move the recompute —
    // proving it is NEVER reached is the point, not that it would tie.
    mockHeaderAndLines(headerRow({
      status: 'reconciled', variance: 0, supplier_balance: 1000, isaflow_balance: 1000,
    }));
    // If the recompute ran, this would produce a large variance and a
    // different actor's mark would try to overwrite reconciled_by.
    vi.mocked(getAPAgingDetail).mockResolvedValueOnce(agedAt(1));

    await expect(markReconciled(COMPANY_ID, RECON_ID, 'a-different-user-id'))
      .rejects.toBeInstanceOf(ReconciliationAlreadyReconciledError);
    expect(getAPAgingDetail).not.toHaveBeenCalled();
  });
});
