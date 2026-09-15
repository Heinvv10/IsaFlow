/**
 * Supplier Statement Reconciliation Service
 *
 * Orchestrates: fetch PDF bytes → VLM extraction → match lines → persist.
 *
 * DB queries:       supplierStatementReconDb.ts
 * Match logic:      supplierStatementMatchHelper.ts
 * Status transitions (Rematch, Mark Reconciled): supplierStatementReconLifecycle.ts
 *   — split out at R-087 review round 2 (L4) to stay under the 300-line limit.
 *   `measureOurSide` stays here (createReconciliation needs it too) and is
 *   imported by the lifecycle module rather than duplicated.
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
  type MismatchReason,
} from './supplierStatementMatchHelper';
import {
  fetchFullReconciliation,
  loadSupplierInvoices,
  persistLinesAndUpdateCounts,
} from './supplierStatementReconDb';

// ---------------------------------------------------------------------------
// Public types (re-imported by supplierStatementReconDb.ts and
// supplierStatementReconLifecycle.ts to avoid circular imports)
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
 * Our side of the variance: what we owed this supplier ON THE STATEMENT DATE —
 * the date the supplier's closing balance is struck at — from the AP ageing's
 * own rewind (R-059). It used to be today's si.balance over every non-paid,
 * non-cancelled bill, drafts included: a payment made after the statement date
 * showed as a variance the supplier could never explain, and a bill raised
 * after it was compared against a statement that predates it.
 *
 * The ONE place this is computed. Creation, Rematch and Mark Reconciled all
 * call it (the latter two from supplierStatementReconLifecycle.ts), because a
 * variance struck once and then kept while the lines are re-matched against
 * today's bills is a figure from a different moment than the counts beside it
 * (R-059 round 10).
 */
export async function measureOurSide(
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

// Re-exported so every existing caller (routes, tests) keeps importing from
// this one module — the split above is internal, not a public API change.
export {
  rematchLines,
  markReconciled,
  ReconciliationClosedError,
  ReconciliationVarianceError,
  ReconciliationAlreadyReconciledError,
} from './supplierStatementReconLifecycle';
