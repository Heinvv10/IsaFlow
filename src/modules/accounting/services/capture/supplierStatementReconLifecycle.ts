/**
 * Supplier Statement Reconciliation — status transitions.
 *
 * Split out of supplierStatementReconService.ts (R-087 review round 2, L4:
 * that file was 398 lines against the 300-line limit) along the seam between
 * "create/read a reconciliation" (still there) and "move it between states"
 * (here): Rematch and Mark Reconciled.
 *
 * Both transitions share `buildFreshLineInserts` (the current match, computed
 * fresh) and `measureOurSide` (the current variance) so the two can never
 * disagree about what "fresh" means. `measureOurSide` also backs
 * `createReconciliation`, so it stays exported from the service module and is
 * imported here rather than duplicated.
 */

import { sql } from '@/lib/neon';
import { measureOurSide } from './supplierStatementReconService';
import type { SupplierStatementReconciliation } from './supplierStatementReconService';
import {
  buildInserts,
  toDateStr,
  toNum,
  toStr,
} from './supplierStatementMatchHelper';
import {
  fetchFullReconciliation,
  loadSupplierInvoices,
  persistLinesAndUpdateCounts,
} from './supplierStatementReconDb';
import { canMarkReconciled } from './supplierStatementReconGate';

type DbRow = Record<string, unknown>;

/**
 * The fresh line match Rematch would produce, RIGHT NOW, without persisting it.
 * Reads the statement's own lines (excluding the synthetic `missing_in_statement`
 * ones, which have no statement-side reference to re-match) and rebuilds them
 * against the CURRENT supplier_invoices population — the same
 * `loadSupplierInvoices` + `buildInserts` pair Rematch persists.
 *
 * Both Rematch (which persists the result) and markReconciled (which, since
 * R-087 review round 2 M1, ALSO persists it before closing the row — see
 * markReconciled below) call this ONE function, so a statement's mismatch
 * counts and lines can never be computed two different ways.
 */
async function buildFreshLineInserts(
  companyId: string,
  reconciliationId: string,
  supplierId: string,
  periodStart: string | null,
  periodEnd: string | null,
) {
  const existingLines = (await sql`
    SELECT * FROM supplier_statement_lines
    WHERE reconciliation_id = ${reconciliationId}::uuid
      AND mismatch_reason IS DISTINCT FROM 'missing_in_statement'
    ORDER BY line_date ASC NULLS FIRST, created_at ASC
  `) as DbRow[];

  const invoices = await loadSupplierInvoices(companyId, supplierId, periodStart, periodEnd);

  const syntheticLines = existingLines.map((r) => ({
    date: toDateStr(r.line_date) ?? undefined,
    reference: toStr(r.reference) ?? undefined,
    description: toStr(r.description) ?? undefined,
    debit: toNum(r.debit) || undefined,
    credit: toNum(r.credit) || undefined,
    runningBalance: r.running_balance != null ? toNum(r.running_balance) : undefined,
  }));

  return buildInserts(reconciliationId, syntheticLines, invoices).inserts;
}

/** Rematch of a reconciled statement. Thrown before any write, so the route may answer 409. */
export class ReconciliationClosedError extends Error {
  readonly code = 'RECONCILIATION_CLOSED';
  constructor(readonly reconciliationId: string) {
    super('This statement is already marked reconciled; Rematch would overwrite the variance it was reconciled at.');
    this.name = 'ReconciliationClosedError';
  }
}

export async function rematchLines(
  companyId: string,
  reconciliationId: string,
): Promise<SupplierStatementReconciliation> {
  // FOR UPDATE: the status check and the writes below are check-then-act.
  const [header] = (await sql`
    SELECT * FROM supplier_statement_reconciliations
    WHERE id = ${reconciliationId}::uuid AND company_id = ${companyId}
    FOR UPDATE
  `) as DbRow[];
  if (!header) throw new Error(`Reconciliation ${reconciliationId} not found`);
  // Closed: Rematch re-measures the variance, which would overwrite the one it
  // was reconciled at (stored nowhere else). Refused rather than re-matched
  // without the variance write, which would split counts from variance (R-059 r11).
  if (String(header.status) === 'reconciled') throw new ReconciliationClosedError(reconciliationId);

  const inserts = await buildFreshLineInserts(
    companyId,
    reconciliationId,
    header.supplier_id as string,
    toDateStr(header.period_start),
    toDateStr(header.period_end),
  );
  await persistLinesAndUpdateCounts(reconciliationId, inserts);

  // Re-measure our side too. Rematch re-reads the bills, so the counts move —
  // approving a draft turns its "missing in IsaFlow" line into a match — and a
  // variance left as it was struck at creation then belongs to a different set
  // of bills than those counts. That let a statement reconcile at a stale
  // variance of 0 while we owed twice what the supplier claimed, and kept a
  // phantom variance on one that now ties (R-059 round 10).
  const statementDate = toDateStr(header.statement_date);
  if (!statementDate) throw new Error(`Reconciliation ${reconciliationId} has no statement date`);
  const { isaflowBalance, variance } = await measureOurSide(
    companyId, header.supplier_id as string, statementDate, toNum(header.supplier_balance),
  );
  await sql`
    UPDATE supplier_statement_reconciliations
    SET isaflow_balance = ${isaflowBalance}, variance = ${variance}, updated_at = NOW()
    WHERE id = ${reconciliationId}::uuid AND company_id = ${companyId}
  `;

  const result = await fetchFullReconciliation(companyId, reconciliationId);
  if (!result) throw new Error('Failed to retrieve rematch result');
  return result;
}

/**
 * Refused before any write (R-087): the only thing that stopped a
 * reconciliation with an unexplained difference from being marked reconciled
 * used to be the UI's `canReconcile` flag — an API caller (or a future MCP
 * tool) could mark it regardless, and the stored `variance` column can go
 * stale between a Rematch and this call if a bill for the supplier changes
 * in between. `RECONCILIATION_VARIANCE` is a typed 4xx (withAuth commits
 * any 4xx, so this must throw before the UPDATE runs, like
 * ReconciliationClosedError above).
 */
export class ReconciliationVarianceError extends Error {
  readonly code = 'RECONCILIATION_VARIANCE';
  constructor(readonly reconciliationId: string, readonly variance: number) {
    super(
      `This statement cannot be marked reconciled: the variance, recomputed now, is ` +
      `${variance.toFixed(2)} (or a mismatched line remains). Rematch it first.`,
    );
    this.name = 'ReconciliationVarianceError';
  }
}

/**
 * Re-marking an already-reconciled statement (R-087 review round 1, L3): a
 * second call must not rewrite the variance/balance/reconciled_by it was
 * reconciled at, so it is refused BEFORE the recompute. The message does not
 * say "Rematch it first" — Rematch itself refuses a reconciled statement
 * (`ReconciliationClosedError`), so that would send the caller to a dead end.
 */
export class ReconciliationAlreadyReconciledError extends Error {
  readonly code = 'RECONCILIATION_ALREADY_RECONCILED';
  constructor(readonly reconciliationId: string) {
    super('This statement is already reconciled.');
    this.name = 'ReconciliationAlreadyReconciledError';
  }
}

export async function markReconciled(
  companyId: string,
  reconciliationId: string,
  userId: string,
): Promise<void> {
  // FOR UPDATE: the recompute below and the write must not straddle a
  // concurrent Rematch — same lock discipline as rematchLines above.
  const [header] = (await sql`
    SELECT * FROM supplier_statement_reconciliations
    WHERE id = ${reconciliationId}::uuid AND company_id = ${companyId}
    FOR UPDATE
  `) as DbRow[];
  if (!header) throw new Error(`Reconciliation ${reconciliationId} not found`);
  if (String(header.status) === 'reconciled') throw new ReconciliationAlreadyReconciledError(reconciliationId);

  const statementDate = toDateStr(header.statement_date);
  if (!statementDate) throw new Error(`Reconciliation ${reconciliationId} has no statement date`);

  // Recomputed now, under the lock — never the stored column, which is only
  // as fresh as the last Rematch (or the original creation).
  const { isaflowBalance, variance } = await measureOurSide(
    companyId, header.supplier_id as string, statementDate, toNum(header.supplier_balance),
  );

  // The mismatch counts are recomputed the same way (R-087 review round 1
  // M1): the STORED missing_in_isaflow_count/amount_diff_count are only as
  // fresh as the last Rematch, exactly like the stored variance the original
  // fix already stopped trusting.
  const freshInserts = await buildFreshLineInserts(
    companyId, reconciliationId, header.supplier_id as string,
    toDateStr(header.period_start), toDateStr(header.period_end),
  );
  const missingInIsaflowCount = freshInserts.filter((l) => l.mismatchReason === 'missing_in_isaflow').length;
  const amountDiffCount = freshInserts.filter((l) => l.mismatchReason === 'amount_diff').length;

  if (!canMarkReconciled({ variance, missingInIsaflowCount, amountDiffCount })) {
    throw new ReconciliationVarianceError(reconciliationId, variance);
  }

  // R-087 review round 2, M1: an admit used to write ONLY the header's
  // variance/counts and leave `supplier_statement_lines` (and
  // missing_in_statement_count) at whatever the last Rematch produced. Once
  // closed, Rematch refuses the row forever (ReconciliationClosedError
  // above), so that split — 0 missing_in_isaflow_count in the header beside a
  // line still marked missing_in_isaflow, naming a bill since cancelled — was
  // permanent. Persisting the SAME freshInserts the gate just checked, through
  // the SAME writer Rematch uses, makes the reconciled record exactly what
  // was judged: the split-moment class R-059 rounds 10-11 removed from
  // Rematch, now also removed from Mark Reconciled.
  await persistLinesAndUpdateCounts(reconciliationId, freshInserts);

  const [row] = (await sql`
    UPDATE supplier_statement_reconciliations
    SET status = 'reconciled', reconciled_at = NOW(),
        reconciled_by = ${userId}::uuid, updated_at = NOW(),
        isaflow_balance = ${isaflowBalance}, variance = ${variance}
    WHERE id = ${reconciliationId}::uuid AND company_id = ${companyId}
    RETURNING id
  `) as DbRow[];
  if (!row) throw new Error(`Reconciliation ${reconciliationId} not found`);
}
