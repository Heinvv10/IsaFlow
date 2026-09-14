/**
 * R-087 — markReconciled must recompute the variance under the row lock and
 * refuse the write when it is non-zero (or a mismatch count is nonzero),
 * BEFORE any write. Previously it stamped `status = 'reconciled'`
 * unconditionally; only the UI's `canReconcile` flag stopped the button.
 *
 * sql is a single mock function, called in call order: [0] SELECT ... FOR
 * UPDATE, [1] the UPDATE that marks reconciled (only reached when admitted).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { sqlMock } = vi.hoisted(() => ({ sqlMock: vi.fn() }));

vi.mock('@/lib/neon', () => ({ sql: sqlMock }));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/modules/accounting/services/ap/apAgingService', () => ({
  getAPAgingDetail: vi.fn(),
}));

import { getAPAgingDetail } from '@/modules/accounting/services/ap/apAgingService';
import {
  markReconciled,
  ReconciliationVarianceError,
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

beforeEach(() => {
  vi.clearAllMocks();
});

describe('markReconciled — R-087 variance gate', () => {
  it('refuses and writes nothing when the stored variance is stale-clean but the recomputed one is not', async () => {
    // Stored variance is 0 (as struck at creation/rematch), but a bill posted
    // since then means our side now owes 300 more than the supplier claims.
    sqlMock.mockResolvedValueOnce([headerRow({ variance: 0 })]);
    vi.mocked(getAPAgingDetail).mockResolvedValueOnce(agedAt(700)); // supplierBalance 1000 - 700 = 300 variance

    await expect(markReconciled(COMPANY_ID, RECON_ID, USER_ID))
      .rejects.toBeInstanceOf(ReconciliationVarianceError);

    // Only the SELECT ... FOR UPDATE ran; the UPDATE that marks reconciled must not.
    expect(sqlMock).toHaveBeenCalledTimes(1);
  });

  it('refuses the exact R-059 round-8 case: a variance of 300 stored at creation', async () => {
    sqlMock.mockResolvedValueOnce([headerRow({ variance: 300, supplier_balance: 1000 })]);
    vi.mocked(getAPAgingDetail).mockResolvedValueOnce(agedAt(700));

    await expect(markReconciled(COMPANY_ID, RECON_ID, USER_ID))
      .rejects.toThrow(/variance/i);
    expect(sqlMock).toHaveBeenCalledTimes(1);
  });

  it('refuses when the recomputed variance is nil but a line is still missing in IsaFlow', async () => {
    sqlMock.mockResolvedValueOnce([headerRow({ variance: 0, missing_in_isaflow_count: 1 })]);
    vi.mocked(getAPAgingDetail).mockResolvedValueOnce(agedAt(1000));

    await expect(markReconciled(COMPANY_ID, RECON_ID, USER_ID))
      .rejects.toBeInstanceOf(ReconciliationVarianceError);
    expect(sqlMock).toHaveBeenCalledTimes(1);
  });

  it('refuses when the recomputed variance is nil but an amount-diff line remains', async () => {
    sqlMock.mockResolvedValueOnce([headerRow({ variance: 0, amount_diff_count: 1 })]);
    vi.mocked(getAPAgingDetail).mockResolvedValueOnce(agedAt(1000));

    await expect(markReconciled(COMPANY_ID, RECON_ID, USER_ID))
      .rejects.toBeInstanceOf(ReconciliationVarianceError);
    expect(sqlMock).toHaveBeenCalledTimes(1);
  });

  it('admits and writes when the recomputed variance is nil and no mismatches remain', async () => {
    sqlMock.mockResolvedValueOnce([headerRow({ variance: 0 })]);
    vi.mocked(getAPAgingDetail).mockResolvedValueOnce(agedAt(1000)); // ties exactly
    sqlMock.mockResolvedValueOnce([{ id: RECON_ID }]); // the UPDATE

    await expect(markReconciled(COMPANY_ID, RECON_ID, USER_ID)).resolves.toBeUndefined();

    expect(sqlMock).toHaveBeenCalledTimes(2);
  });

  it('admits within the R0.01 rounding tolerance', async () => {
    sqlMock.mockResolvedValueOnce([headerRow({ variance: 0, supplier_balance: 1000.01 })]);
    vi.mocked(getAPAgingDetail).mockResolvedValueOnce(agedAt(1000));
    sqlMock.mockResolvedValueOnce([{ id: RECON_ID }]);

    await expect(markReconciled(COMPANY_ID, RECON_ID, USER_ID)).resolves.toBeUndefined();
  });

  it('recomputes against the header row, not a caller-supplied variance', async () => {
    // Regression guard: even a header row lying at a fresh 0 must be re-measured
    // against getAPAgingDetail — the recompute must be the deciding value.
    sqlMock.mockResolvedValueOnce([headerRow({ variance: 0, supplier_balance: 500 })]);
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
