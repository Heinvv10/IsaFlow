/**
 * The shared reconcile-gate rule (R-087). Server and UI both call
 * `canMarkReconciled` so the two cannot diverge — pin the boundary values.
 */
import { describe, it, expect } from 'vitest';
import { canMarkReconciled } from '@/modules/accounting/services/capture/supplierStatementReconGate';

const CLEAN = { variance: 0, missingInIsaflowCount: 0, amountDiffCount: 0 };

describe('canMarkReconciled', () => {
  it('admits a nil variance with no mismatches', () => {
    expect(canMarkReconciled(CLEAN)).toBe(true);
  });

  it('admits a variance within the R0.01 rounding tolerance', () => {
    expect(canMarkReconciled({ ...CLEAN, variance: 0.01 })).toBe(true);
    expect(canMarkReconciled({ ...CLEAN, variance: -0.01 })).toBe(true);
  });

  it('refuses a variance just outside the tolerance, either sign', () => {
    expect(canMarkReconciled({ ...CLEAN, variance: 0.02 })).toBe(false);
    expect(canMarkReconciled({ ...CLEAN, variance: -0.02 })).toBe(false);
  });

  it('refuses the R-059 round-8 case: variance of 300', () => {
    expect(canMarkReconciled({ ...CLEAN, variance: 300 })).toBe(false);
  });

  it('refuses a nil variance if a line is missing in IsaFlow', () => {
    expect(canMarkReconciled({ ...CLEAN, missingInIsaflowCount: 1 })).toBe(false);
  });

  it('refuses a nil variance if a line has an amount diff', () => {
    expect(canMarkReconciled({ ...CLEAN, amountDiffCount: 1 })).toBe(false);
  });
});
