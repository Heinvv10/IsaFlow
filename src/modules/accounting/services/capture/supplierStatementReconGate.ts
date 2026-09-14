/**
 * The ONE rule for whether a supplier statement reconciliation may be marked
 * reconciled. Zero imports on purpose: `supplierStatementReconService.ts`
 * (server, recomputes the variance under a row lock) and the detail page
 * (`pages/accounting/ap/supplier-statements/[id].tsx`, client bundle) both
 * call this function so the two checks cannot drift (R-087) — previously the
 * UI alone disabled the button and the service wrote the status unconditionally,
 * so a direct POST to /mark-reconciled bypassed the check entirely.
 */
export interface ReconciliationGateInput {
  variance: number;
  missingInIsaflowCount: number;
  amountDiffCount: number;
}

export function canMarkReconciled(recon: ReconciliationGateInput): boolean {
  return (
    Math.abs(recon.variance) <= 0.01 &&
    recon.missingInIsaflowCount === 0 &&
    recon.amountDiffCount === 0
  );
}
