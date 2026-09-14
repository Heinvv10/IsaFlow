/**
 * Supplier Statement Reconciliation Service
 *
 * Orchestrates: fetch PDF bytes → VLM extraction → match lines → persist.
 *
 * DB queries:   supplierStatementReconDb.ts
 * Match logic:  supplierStatementMatchHelper.ts
 */

import { sql } from '@/lib/neon';
import { log } from '@/lib/logger';
import { asAtTodayStr } from '@/modules/accounting/services/shared/softDeleteLedgerPresence';
import { getAPAgingDetail } from '@/modules/accounting/services/ap/apAgingService';
import { fetchRawBytes } from '@/lib/documentStorage';
import { extractSupplierStatementWithVlm } from '@/modules/accounting/services/bank/vlmSupplierStatementService';
import {
  buildInserts,
  toDateStr,
  toNum,
  toStr,
  type MismatchReason,
} from './supplierStatementMatchHelper';
import {
  fetchFullReconciliation,
  loadSupplierInvoices,
  persistLinesAndUpdateCounts,
} from './supplierStatementReconDb';
import { canMarkReconciled } from './supplierStatementReconGate';

// ---------------------------------------------------------------------------
// Public types (re-imported by supplierStatementReconDb.ts to avoid circular)
// ---------------------------------------------------------------------------

export interface ReconciliationLine {
  id: string;
  reconciliationId: string;
  lineDate: string | null;
  reference: string | null;
  description: string | null;
  debit: number;
  credit: number;
  runningBalance: number | null;
  matchedSupplierInvoiceId: string | null;
  matchedInvoiceNumber: string | null;
  matchConfidence: number | null;
  mismatchReason: MismatchReason;
}

export interface MissingInvoice {
  invoiceId: string;
  invoiceNumber: string;
  invoiceDate: string;
  totalAmount: number;
}

export interface SupplierStatementReconciliation {
  id: string;
  companyId: string;
  supplierId: string;
  supplierName: string;
  sourceDocumentId: string;
  statementDate: string;
  periodStart: string | null;
  periodEnd: string | null;
  supplierBalance: number;
  isaflowBalance: number;
  variance: number;
  status: 'unreconciled' | 'reconciled' | 'disputed' | 'archived';
  missingInIsaflowCount: number;
  missingInStatementCount: number;
  amountDiffCount: number;
  lines: ReconciliationLine[];
  missingInvoices: MissingInvoice[];
  createdAt: string;
  reconciledAt: string | null;
}

type DbRow = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * The fresh line match Rematch would produce, RIGHT NOW, without persisting it.
 * Reads the statement's own lines (excluding the synthetic `missing_in_statement`
 * ones, which have no statement-side reference to re-match) and rebuilds them
 * against the CURRENT supplier_invoices population — the same
 * `loadSupplierInvoices` + `buildInserts` pair Rematch persists.
 *
 * Both Rematch (which persists the result) and markReconciled (which only
 * reads the counts off it, R-087 review round 1 M1) call this ONE function,
 * so a statement's mismatch counts can never be computed two different ways.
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

/**
 * Our side of the variance: what we owed this supplier ON THE STATEMENT DATE —
 * the date the supplier's closing balance is struck at — from the AP ageing's
 * own rewind (R-059). It used to be today's si.balance over every non-paid,
 * non-cancelled bill, drafts included: a payment made after the statement date
 * showed as a variance the supplier could never explain, and a bill raised
 * after it was compared against a statement that predates it.
 *
 * The ONE place this is computed. Creation and Rematch both call it, because a
 * variance struck once and then kept while the lines are re-matched against
 * today's bills is a figure from a different moment than the counts beside it
 * (R-059 round 10).
 */
async function measureOurSide(
  companyId: string,
  supplierId: string,
  statementDate: string,
  supplierBalance: number,
): Promise<{ isaflowBalance: number; variance: number }> {
  const aged = await getAPAgingDetail(companyId, supplierId, statementDate);
  const isaflowBalance = Math.round(aged.invoices.reduce((s, inv) => s + inv.balance, 0) * 100) / 100;
  const variance = Math.round((supplierBalance - isaflowBalance) * 100) / 100;
  return { isaflowBalance, variance };
}

export async function createReconciliation(
  companyId: string,
  supplierId: string,
  capturedDocumentId: string,
  userId: string,
): Promise<SupplierStatementReconciliation> {
  const raw = await fetchRawBytes(capturedDocumentId, companyId);
  if (!raw) throw new Error(`Captured document ${capturedDocumentId} not found or has no stored bytes`);

  const base64 = raw.buffer.toString('base64');
  const mimeType = raw.fileType === 'pdf' ? 'application/pdf' : `image/${raw.fileType}`;
  const extraction = await extractSupplierStatementWithVlm(base64, mimeType);

  if (extraction.warnings.length > 0) {
    log.warn('Supplier statement extraction warnings', { warnings: extraction.warnings }, 'recon-service');
  }

  const statementDate = extraction.statementDate ?? asAtTodayStr();
  const supplierBalance = extraction.closingBalance ?? 0;

  const { isaflowBalance, variance } = await measureOurSide(companyId, supplierId, statementDate, supplierBalance);

  const [headerRow] = (await sql`
    INSERT INTO supplier_statement_reconciliations
      (company_id, supplier_id, source_document_id, statement_date,
       period_start, period_end, supplier_balance, isaflow_balance, variance,
       status, created_by)
    VALUES (
      ${companyId}, ${supplierId}::uuid, ${capturedDocumentId}::uuid, ${statementDate}::date,
      ${extraction.periodStart ?? null}::date, ${extraction.periodEnd ?? null}::date,
      ${supplierBalance}, ${isaflowBalance}, ${variance},
      'unreconciled', ${userId}::uuid
    )
    RETURNING id
  `) as DbRow[];
  if (!headerRow) throw new Error('Failed to insert reconciliation header');
  const reconId = headerRow.id as string;

  const invoices = await loadSupplierInvoices(
    companyId, supplierId, extraction.periodStart ?? null, extraction.periodEnd ?? null,
  );
  const { inserts, confidences } = buildInserts(reconId, extraction.lines, invoices);
  await persistLinesAndUpdateCounts(reconId, inserts);

  const exact = confidences.filter((c) => c === 1.0).length;
  const fuzzy = confidences.filter((c) => c === 0.85).length;
  log.info('Supplier statement match confidence distribution', {
    reconId, total: inserts.length, exact, fuzzy, unmatched: inserts.length - exact - fuzzy,
  }, 'recon-service');

  const result = await fetchFullReconciliation(companyId, reconId);
  if (!result) throw new Error('Failed to retrieve created reconciliation');
  return result;
}

export async function getReconciliation(
  companyId: string,
  reconciliationId: string,
): Promise<SupplierStatementReconciliation | null> {
  return fetchFullReconciliation(companyId, reconciliationId);
}

/**
 * List view: single JOIN query, no per-reconciliation round-trips.
 * `lines` and `missingInvoices` are returned empty — the list UI only renders
 * header fields + counts. Callers that need per-line data must call
 * getReconciliation(id) on click-through.
 */
export async function listReconciliations(
  companyId: string,
  supplierId?: string,
): Promise<SupplierStatementReconciliation[]> {
  const rows = (await sql`
    SELECT ssr.*, s.name AS supplier_name
    FROM supplier_statement_reconciliations ssr
    JOIN suppliers s ON s.id = ssr.supplier_id
    WHERE ssr.company_id = ${companyId}
      AND (${supplierId ?? null}::uuid IS NULL OR ssr.supplier_id = ${supplierId ?? null}::uuid)
    ORDER BY ssr.statement_date DESC, ssr.created_at DESC
    LIMIT 200
  `) as DbRow[];

  return rows.map((r): SupplierStatementReconciliation => ({
    id: r.id as string,
    companyId: r.company_id as string,
    supplierId: r.supplier_id as string,
    supplierName: String(r.supplier_name ?? ''),
    sourceDocumentId: r.source_document_id as string,
    statementDate: toDateStr(r.statement_date) ?? '',
    periodStart: toDateStr(r.period_start),
    periodEnd: toDateStr(r.period_end),
    supplierBalance: toNum(r.supplier_balance),
    isaflowBalance: toNum(r.isaflow_balance),
    variance: toNum(r.variance),
    status: (r.status as SupplierStatementReconciliation['status']) ?? 'unreconciled',
    missingInIsaflowCount: toNum(r.missing_in_isaflow_count),
    missingInStatementCount: toNum(r.missing_in_statement_count),
    amountDiffCount: toNum(r.amount_diff_count),
    lines: [],
    missingInvoices: [],
    createdAt: String(r.created_at ?? ''),
    reconciledAt: r.reconciled_at ? String(r.reconciled_at) : null,
  }));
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
  // fix already stopped trusting. Rematch, then cancel a matched bill and
  // capture a new one of the same total: the stored counts stay 0 and the
  // stored variance stays nil while a fresh match shows a line missing in
  // IsaFlow. Gating on stale counts beside a fresh variance is the same
  // split-moment bug R-059 round 10 removed from Rematch itself.
  const freshInserts = await buildFreshLineInserts(
    companyId, reconciliationId, header.supplier_id as string,
    toDateStr(header.period_start), toDateStr(header.period_end),
  );
  const missingInIsaflowCount = freshInserts.filter((l) => l.mismatchReason === 'missing_in_isaflow').length;
  const amountDiffCount = freshInserts.filter((l) => l.mismatchReason === 'amount_diff').length;

  if (!canMarkReconciled({ variance, missingInIsaflowCount, amountDiffCount })) {
    throw new ReconciliationVarianceError(reconciliationId, variance);
  }

  const [row] = (await sql`
    UPDATE supplier_statement_reconciliations
    SET status = 'reconciled', reconciled_at = NOW(),
        reconciled_by = ${userId}::uuid, updated_at = NOW(),
        isaflow_balance = ${isaflowBalance}, variance = ${variance},
        missing_in_isaflow_count = ${missingInIsaflowCount}, amount_diff_count = ${amountDiffCount}
    WHERE id = ${reconciliationId}::uuid AND company_id = ${companyId}
    RETURNING id
  `) as DbRow[];
  if (!row) throw new Error(`Reconciliation ${reconciliationId} not found`);
}
