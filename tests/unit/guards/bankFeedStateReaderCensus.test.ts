/**
 * Bank sync v1 — feed_state reader census, mechanised.
 *
 * THIS IS A RATCHET (a source-text census), NOT A BEHAVIOUR TEST. It proves
 * nothing about what a query actually returns — only that every file whose
 * SQL reads `bank_transactions` (a `FROM bank_transactions` or
 * `JOIN bank_transactions`, anywhere in the file, multi-line included) has
 * been LOOKED AT and classified, once, in the map below. A new reader file
 * that nobody classified fails this test. It does not fail if someone
 * classifies a real gap as "exempt" for a bad reason — that is caught by
 * review, not by this mechanism. The behavioural proof that pending rows stay
 * hidden from totals and removed rows stay hidden from the queue lives in
 * tests/integration/bank-feed-pending-readers.int.test.ts.
 *
 * Classification values:
 *   'filtered'          — the file's bank_transactions reads that feed a
 *                          total/count/KPI/report scope by feed_state
 *                          ('posted' for totals, '<> removed' for the review
 *                          queue and queue-shaped lookups).
 *   'exempt: <reason>'  — reviewed and deliberately left unfiltered. Common
 *                          reasons: a writer path already gated by Task 2/3
 *                          (`assertFeedPosted` / the DB trigger from
 *                          migration 675), a column that only a posted row
 *                          can ever carry (`matched_journal_line_id`,
 *                          `reconciliation_id`, `provisional_je_id`,
 *                          `auto_post_run_id`), or a genuine non-financial
 *                          use (an FK/usage guard, an ownership check, a raw
 *                          data export, a row-count/size estimate).
 *
 * When this test fails on a new file: read what it does, add ONE line below,
 * classified honestly. Do not add '*' or a blanket reason — every entry
 * documents a specific file.
 *
 * EXTRA_FILES: a small allowlist of files classified explicitly even though
 * their SQL text does not literally match FROM/JOIN bank_transactions (e.g.
 * a table name that only appears in a runtime-built or LLM-generated query).
 * Round 2 finding C added the first one, nl-query.ts.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(__dirname, '../../..');

/** Every tracked .ts/.tsx file under src/ and pages/, excluding tests. */
function sourceFiles(): string[] {
  return execFileSync('git', ['ls-files', '--', 'src', 'pages'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .filter((f) => /\.tsx?$/.test(f))
    .filter((f) => !/\.test\.tsx?$/.test(f) && !f.startsWith('tests/'));
}

/** A file "reads" bank_transactions if its SQL text contains FROM/JOIN bank_transactions. */
const READS_BANK_TRANSACTIONS = /\b(FROM|JOIN)\s+bank_transactions\b/;

/**
 * Files classified explicitly even though the regex above does not match
 * them — e.g. dynamic/LLM-generated SQL where "bank_transactions" never
 * appears literally as a FROM/JOIN target in this file's own source text.
 * Round 2 finding C: nl-query.ts hands the LLM a schema hint naming the
 * table, and the actual SQL text is generated at request time, not present
 * here to grep. Listed here so it still gets a REAL classification instead
 * of silently falling outside the ratchet's reach.
 */
const EXTRA_FILES: readonly string[] = ['pages/api/accounting/nl-query.ts'];

/**
 * The classification map. One entry per file that reads bank_transactions —
 * see the header for what each value means. Built by reading every file in
 * Task 4 fix round 1 (findings item 6).
 */
const CLASSIFICATION: Readonly<Record<string, string>> = {
  'src/modules/accounting/services/core/anomalyScanService.ts': 'filtered',
  'src/modules/accounting/services/capture/pop/popListService.ts': "filtered (list_proofs_of_payment: the line a POP's document is linked to (bankLineDocumentSql linkedCapturedDocSql) counts as attached_manually only when not feed_state 'removed'; a status, not a total)",
  'src/modules/accounting/services/core/missingDocumentsQuery.ts': "filtered (list_missing_documents: bank SPEND lines, feed_state = 'posted', not excluded, not a transfer)",
  'src/modules/accounting/services/core/bankLineDocumentRouting.ts': 'exempt: ownership check and same-file probe of ONE named bank line before attaching or listing its documents, not a total',
  'pages/api/accounting/bank-accounts.ts': 'exempt: group-promotion usage guard, not a financial total',
  'pages/api/accounting/bank-match-confirm.ts': 'exempt: writer (Task 3) — read-before-write plan phase',
  'pages/api/accounting/bank-reconciliation-report.ts': 'filtered',
  'pages/api/accounting/bank-rules-preview.ts': 'filtered',
  'pages/api/accounting/bank-tx-attachments.ts': 'exempt: attachment CRUD ownership check, not a financial total',
  'src/modules/accounting/services/bank/bankTxAttachmentExtraction.ts': 'exempt: tenant fence of the extraction UPDATE on one named attachment (moved out of the bank-tx-attachments route), not a total',
  'pages/api/accounting/dashboard-stats.ts': 'filtered',
  'pages/api/accounting/dashboard-todos.ts': 'filtered',
  'pages/api/accounting/nl-query.ts': "filtered (final review A-15: bank lines are exposed to the LLM only as the bank_transactions_posted view from migration 675; the base table is off nlQueryValidationService's ALLOWED_TABLES, so generated SQL cannot read a pending/removed row)",
  'pages/api/accounting/provisional/outstanding.ts': "exempt: non-posted rows cannot carry provisional_je_id (trigger 675)",
  'pages/api/accounting/reports/cash-movement.ts': 'filtered',
  'src/modules/accounting/services/core/externalRefService.ts': "filtered (find_by_external_ref / idempotent creates: a feed_state = 'removed' line is never the live match, only listed as superseded); a lookup by the company's own external ref, not a total or queue",
  'src/modules/accounting/services/core/setupProgressService.ts': 'exempt: onboarding checklist presence flag (moved from pages/api/accounting/setup-guide.ts), not a financial total',
  'pages/api/accounting/smart-categorize.ts': 'exempt: writer (Task 3) — read-before-write plan phase',

  'src/lib/landing/landingStats.ts': "filtered (the landing-page aggregate moved here from pages/api/landing-stats.ts, 2026-10-20)",
  'src/modules/accounting/services/ap/supplierBankPaymentService.ts': 'exempt: writer (Task 3) — read-before-write plan phase',
  'src/modules/accounting/services/ap/bankLinePaymentGate.ts': "exempt: reads one line's provenance (feed connection / import batch) by id for the R-035 payment gate; no total or queue scope",
  'src/modules/accounting/services/bank/bankBulkAcceptPreview.ts': "filtered (bulk accept preview: only feed_state = 'posted' lines are listed, via feedStateOf; a queue, not a total)",
  'src/modules/accounting/services/bank/bankBulkChangeVatFacts.ts': "exempt: bulk Change VAT reads at most 25 named lines by id (the caller's selection) with their journals; decideChangeVat refuses any line whose feed_state is not 'posted', and the reallocation re-checks each under its row lock; no total or queue scope",
  'src/modules/accounting/services/bank/bankBulkAcceptService.ts': "exempt: reads one named line's updated_at version under its row lock to compare with the preview token (feed state is refused via feedStateOf before it)",
  'src/modules/accounting/services/bank/bankLineHandKeyedSkips.ts': "exempt: reads the named lines' provenance (feed connection / import batch) by id for the MCP bulk classifier's hand-keyed gates (account and customer refund); no total or queue scope",
  'src/modules/accounting/services/bank/bankLineImporterGate.ts': "exempt: reads the named lines' provenance (feed connection / import batch and its importer) by id for the step-2 importer gate; no total or queue scope",
  'src/modules/accounting/services/bank/bankTransferLinkImporterHold.ts': "exempt: reads the named line's provenance (feed connection / extension batch and its importer) by id to hold the transfer auto-link; no total or queue scope",
  'src/modules/accounting/services/bank/bankReversalGate.ts': "exempt: reads the named lines' amount and auto-post run by id for the step-2 reversal gate (MCP pre-check); no total or queue scope",
  'src/modules/accounting/services/ap/provisionalSettlementVoid.ts': "exempt: reads the settled provisional's own line by provisional_je_id, which a non-posted row cannot carry (trigger 675); no total or queue scope",
  'src/modules/accounting/services/comments/commentRecords.ts': "exempt: one bank line by id - the record check (company-scoped 404) and its description for a comment mention's label (M14); not a total or the review queue",
  'src/modules/accounting/services/capture/captureSlipReplan.ts': "exempt: reads the bank account of the ONE provisional the slip attach just linked (by provisional_je_id), to read that journal's own lines' dimensions; no total or queue scope",
  'src/modules/accounting/services/ap/supplierInvoiceBudgetProvisional.ts': "exempt: the budget preview joins on provisional_je_id as the claim does (a non-posted row cannot carry it, trigger 675) to read that one provisional's lines; no total or queue scope",
  'src/modules/accounting/services/ap/provisionalSettlementClaim.ts': "exempt: the claim joins on provisional_je_id, which a non-posted row cannot carry (trigger 675), and reads that line's provenance for the R-035 payment gate; no total or queue scope",
  'src/modules/accounting/services/ar/customerMergeService.ts': "exempt: lock-only read (SELECT id … FOR UPDATE ORDER BY id) of the merge source's suggested lines before re-pointing suggested_client_id — a suggestion, not a total/count/KPI; every feed_state moves with its customer (K-061)",
  'src/modules/accounting/services/bank/autoPostGateService.ts': 'exempt: writer (Task 3) — the auto-post gate itself',
  'src/modules/accounting/services/bank/autoPostHandCorrection.ts': "exempt: the only read is the run-close check `WHERE auto_post_run_id = …`. Trigger 675 refuses an UPDATE that tags a non-posted row and no writer INSERTs one with a run id (the 675 CHECK bank_tx_nonposted_unlinked omits that column — registered); if one ever existed the run would merely stay open. The line itself is read through the row lock (bankTxLock) — writer (Task 3)",
  'src/modules/accounting/services/bank/autoPostHandOffset.ts': "exempt: both reads look for another line OWNING a journal, keyed on provisional_je_id / matched_journal_line_id, which a non-posted row cannot carry (trigger 675); no total or queue scope",
  'src/modules/accounting/services/bank/autoPostUndoService.ts': "exempt: non-posted rows cannot carry auto_post_run_id (trigger 675)",
  'src/modules/accounting/services/bank/bankAccountStatusService.ts': 'filtered',
  'src/modules/accounting/services/bank/bankAllocationBatchService.ts': "exempt: non-posted rows cannot carry matched_journal_line_id (trigger 675); writer-plan support",
  'src/modules/accounting/services/bank/bankAllocationRangeService.ts': "exempt: non-posted rows cannot carry matched_journal_line_id (trigger 675)",
  'src/modules/accounting/services/bank/bankAllocationService.ts': 'exempt: writer (Task 3) — write + post-write re-read',
  'src/modules/accounting/services/bank/bankSplitAllocate.ts': 'exempt: writer (Task 3) — split allocate, moved out of bankAllocationService: write + post-write re-read',
  'src/modules/accounting/services/bank/transferDuplicateGuard.ts': 'exempt: writer pre-check (Task 3) — transfer_journal_entry_id and allocated/matched/reconciled exist only on posted rows',
  'src/modules/accounting/services/reports/unusualJournalsService.ts': 'filtered',
  'src/modules/accounting/services/bank/bankSplitDimensions.ts': "exempt: writer pre-check — reads one row's bank_account_id by id to resolve card default dimensions for a split allocation; the post itself goes through splitAllocateTransaction (Task 3 gate)",
  'src/modules/accounting/services/bank/bankAutoMatchService.ts': 'exempt: writer (Task 3)',
  'src/modules/accounting/services/bank/codingDecisionLog.ts': "exempt: writer (learning loop) — joins bank_transactions only to confirm the line is this company's and still 'imported' before opening a decision row; no total or queue scope",
  'src/modules/accounting/services/bank/codingMetricsService.ts': "filtered (coded-line headline counts feed_state = 'posted' only); exempt: the first-30-days fallback reads MIN(created_at) when a company has no import batch — a date, not a total",
  'src/modules/accounting/services/sharedPool/sharedPoolJob.ts': "filtered (feed_state = 'posted'): the shared-pool aggregation reads the descriptions of decided lines; a removed feed row contributes nothing",
  'src/modules/accounting/services/bank/bankCoverageDirections.ts': 'filtered',
  'src/modules/accounting/services/bank/bankCoverageQueries.ts': 'filtered',
  'src/modules/accounting/services/bank/bankFeedStateGuard.ts': 'exempt: writer (Task 3) — the feed_state guard primitive itself',
  'src/modules/accounting/services/bank/bankImportBatchQueryService.ts': "filtered (round 2: changed to feed_state <> 'removed' — a pending row is still linked to its import batch)",
  'src/modules/accounting/services/bank/bankImportService.ts': 'exempt: writer (Task 3) — import-time auto-post sweep candidate selection',
  'src/modules/accounting/services/bank/bankProvisionalHeldJournals.ts': "exempt: reads only provisional_je_id (which a non-posted row cannot carry, trigger 675) to find the journals a provisional holds; no total or queue scope",
  'src/modules/accounting/services/bank/bankReconcilableGlLines.ts': "exempt: the read only excludes GL lines already matched (matched_journal_line_id), which a non-posted row cannot carry (trigger 675); no total or queue scope",
  'src/modules/accounting/services/intercompany/paymentSuggestions.ts': 'filtered',
  'src/modules/accounting/services/bank/bankMatchDbQueries.ts': "exempt: writer (Task 3) plan-phase reads; matched_journal_line_id exclusion cannot carry it on a non-posted row (trigger 675)",
  'src/modules/accounting/services/bank/bankReconciliationCancelService.ts': "exempt: non-posted rows cannot carry reconciliation_id (trigger 675)",
  'src/modules/accounting/services/bank/bankReconciliationClaim.ts': 'filtered',
  'src/modules/accounting/services/bank/bankReconciliationCommit.ts': "filtered (feed_state = 'posted' on the unreviewed gate and the reconcile UPDATE)",
  'src/modules/accounting/services/bank/bankReconciliationReopenService.ts': "exempt: dry-run count of rows by reconciliation_id + status 'reconciled'; non-posted rows cannot carry reconciliation_id (trigger 675)",
  'src/modules/accounting/services/bank/bankReconciliationService.ts': 'filtered',
  'src/modules/accounting/services/bank/bankRulesMatchingHelpers.ts': 'exempt: writer (Task 3)',
  'src/modules/accounting/services/bank/bankRulesMatchingService.ts': 'filtered',
  'src/modules/accounting/services/bank/bankRulesSuggestionPass.ts': 'exempt: writer (Task 3)',
  'src/modules/accounting/services/bank/bankStatementDedupHelpers.ts': "filtered (final gate fix item 4: the fingerprint index excludes feed_state = 'removed', same rule as bulk-commit/bulk-preview); exempt: writer (Task 3) — dedup pre-check inside the import writer",
  'src/modules/accounting/services/bank/bankStatementDedupe.ts': "filtered (WP2-2: the statement imports' shared dedup read — bulk-commit, the agent import, import-classified — moved here; excludes feed_state = 'removed' as final review A-16 / final gate fix item 4 required of each copy; pending rows still dedupe)",
  'src/modules/accounting/services/bank/bankStatementImportService.ts': "exempt: undo's status read is id-keyed on the rows its batch wrote (its dedup read moved to bankStatementDedupe.ts, WP2-2)",
  'src/modules/accounting/services/bank/bankTransactionAllocationState.ts': 'exempt: moved from bankTransactionLookupService (WP7 split) — reads the rows a caller named by id and RETURNS their feed_state for the caller to refuse a non-posted one (bulk partition, MCP allocate); not a total',
  'src/modules/accounting/services/bank/bankTransactionLookupService.ts': "filtered (round 2: reference resolution excludes feed_state = 'removed' so a removed row cannot make a posted replacement look ambiguous; still a writer (Task 3) plan-phase lookup otherwise)",
  'src/modules/accounting/services/bank/bankTransactionQueryService.ts': 'filtered',
  'src/modules/accounting/services/bank/bankTransferAutoLink.ts': 'exempt: writer (Task 3)',
  'src/modules/accounting/services/bank/bankContraLineSkips.ts': 'exempt: reads the bank, amount and date of lines a bulk batch is about to allocate, for its own-bank / duplicate-transfer pre-skip (WP2 row 5) — not a total; the partition already skipped non-posted rows and allocateTransaction refuses one',
  'src/modules/accounting/services/bank/transferCounterpartLines.ts': 'exempt: reads the live lines matched to a transfer journal the gate undo is reversing, to free them with it (WP2 row 5) — not a total; they were allocated through allocateTransaction\'s feed gate',
  'src/modules/accounting/services/bank/reversalCounterparts.ts': 'exempt: reads the other live lines of the journals an MCP batch / range reversal is about to reverse, to judge and lock them first (#1494 follow-ups) — not a total; they were allocated or matched through the feed-gated writers',
  'src/modules/accounting/services/bank/transferSweepPrelock.ts': 'exempt: reads the bank account of lines a batch is about to allocate, to pre-lock their transfer pairs (WP2 row 5) — not a total; allocateTransaction refuses a non-posted line',
  'src/modules/accounting/services/bank/bankContraTransfer.ts': 'exempt: pairedTransferSkip reads ONE allocated line\'s transfer journal number for a sweep skip message (WP2 row 5) — not a total; the line was allocated by allocateTransaction\'s feed gate',
  'src/modules/accounting/services/bank/liveBankLineReversal.ts': 'exempt: reads the live lines matched to a journal chain a reversal is about to take out, to refuse it or reset them with it (2026-11-16, WP2 row 10) — not a total; those lines were allocated or matched through the feed-gated writers',
  'src/modules/accounting/services/bank/purchaseOrderOutstanding.ts': 'exempt: sums only lines carrying `linked_po_id`, set by confirmPurchaseOrderMatch after allocateTransaction\'s feed gate (allocated/reconciled rows only)',
  'src/modules/accounting/services/bank/bankTransferLinkService.ts': 'exempt: writer (Task 3)',
  'src/modules/accounting/services/bank/bankTxAnnotations.ts': 'exempt: writer of one line\'s notes and dimensions (mig 980 lock), not a financial total',
  'src/modules/accounting/services/bank/bankTransferLinkUndo.ts': "exempt: writer (migration 978): the undo's UPDATE self-joins bank_transactions by id only to read the line as the link left it for the audit row; it restores lines the link wrote, which were posted rows",
  'src/modules/accounting/services/bank/bankTransferLinkLog.ts': "exempt: display only (migration 978): the transfer link log joins bank_transactions by id to the lines a link wrote, which were imported, posted rows (the link's UPDATE requires feed_state = 'posted'); not a financial total or a queue",
  'src/modules/accounting/services/bank/bankTxAttachmentService.ts': 'exempt: attachment CRUD ownership check, not a financial total',
  'src/modules/accounting/services/bank/bankLineShaDuplicate.ts': 'exempt: duplicate probe of ONE named bank line\'s own attachments (same sha256) before an upload attaches, not a total',
  'src/modules/accounting/services/bank/bankAllocationPeriod.ts': "exempt: the MCP period pre-flight reads one line's transaction_date by id (the line the caller already named); no total or queue scope",
  'src/modules/accounting/services/bank/bankReallocationWrites.ts': "exempt: writer (reallocate_bank_transaction) — the one read is the line being reallocated, by id under its row lock, joined on its matched_journal_line_id (a column only a posted row can carry); no total or queue scope",
  'src/modules/accounting/services/bank/bankChainLineReversal.ts': "exempt: the one read is the peek of the line being reversed keyed on its matched_journal_line_id, which a non-posted row cannot carry (CHECK bank_tx_nonposted_unlinked, migration 675); writer (bank reversal) under the row lock",
  'src/modules/accounting/services/bank/bankTxLock.ts': 'exempt: writer (Task 3) — row lock taken before a write',
  'src/modules/accounting/services/bank/reconciledCash.ts': "exempt: writer gate (D12) — the only read finds the statement lines matched to a journal's lines (`matched_journal_line_id`, a column only a posted row can carry) so a reversal can lock them and refuse a completed reconciliation's cash",
  'src/modules/accounting/services/bank/bankTransferLinkPasses.ts': "exempt: writer (D12 round 4) — the only read is the apply UPDATE's anti-join on `matched_journal_line_id` (a column only a posted row can carry); the lines it writes are the imported, posted ones its pass chose (`feed_state = 'posted'` in the UPDATE's WHERE)",
  'src/modules/accounting/services/bank/reconciliationSessionLock.ts': "exempt: writer (D12) — the only read is the stamp peek `SELECT bt.reconciliation_id … WHERE bt.id = ANY(the lines about to be row-locked)`, inside bankTxLock's lock helper; it reads one column of rows the caller already named, only to lock their session before the line (the caller's own writer gate decides on the locked row)",
  'src/modules/accounting/services/bank/bankAccountSummarySql.ts': "filtered (WP1 bank card summary: counts posted lines only via LINE_BUCKET_SQL / feed_state = 'posted', pending_at_bank counts feed_state = 'pending', batch line counts feed_state <> 'removed')",
  'src/modules/accounting/services/bank/bankTxSummaryService.ts': "filtered (the MCP list summary selects FROM bank_transactions WHERE bankTxScopeWhere, the list's own predicate, feed_state <> 'removed')",
  'src/modules/accounting/services/bank/bankTxQueryFragments.ts': 'exempt: shared SELECT fragment with no WHERE of its own; every caller (bankTransactionQueryService.ts, bankTxExportAll.ts) filters',
  'src/modules/accounting/services/bank/bankTxStatusMutations.ts': "exempt: non-posted rows cannot carry matched_journal_line_id (trigger 675); writer (Task 3)",
  'src/modules/accounting/services/bank/chainBankLines.ts': "exempt: reads only bank rows matched to a journal of a payment journal's reversal chain (matched_journal_line_id), which a non-posted row cannot carry (CHECK bank_tx_nonposted_unlinked, migration 675)",
  'src/modules/accounting/services/bank/feed/bankIngestionPersistence.ts': "exempt: the feed writer (Task 6) — the provider-id read is id-keyed and FOR UPDATE, and must see every state to apply the lifecycle; the content-hash read is the dedup set across all states by design (a pending/removed row still occupies its hash)",
  'src/modules/accounting/services/bank/llmCategorizationPass.ts': 'exempt: writer (Task 3) — categorization pipeline reads/writes',
  'src/modules/accounting/services/bank/provisionalDismissService.ts': "exempt: the peek is keyed on provisional_je_id, which a non-posted row cannot carry (trigger 675); it locks lines before a write, no total or queue scope",
  'src/modules/accounting/services/capture/bankTxQueryReplyService.ts': 'exempt: writer (Task 3) — ownership preflight before a write',
  'src/modules/accounting/services/capture/bankTxQueryService.ts': 'exempt: writer (Task 3) send path; listing is an audit trail of already-created queries, not a financial total',
  'src/modules/accounting/services/capture/bankAttachClaimConflict.ts': 'exempt: one bank line by id — the journals behind it, for the attach VAT guard; not a total or the review queue',
  'src/modules/accounting/services/capture/captureBankTxAttachService.ts': 'exempt: writer (Task 3) — ownership preflight before a write',
  'src/modules/accounting/services/capture/capturedAttachmentLinks.ts': 'exempt: one bank line by id — its attachment list, the unlink and the bytes-route ownership gate; not a total or the review queue',
  'src/modules/accounting/services/capture/evidenceAttachmentService.ts': "exempt: non-posted rows cannot carry provisional_je_id (trigger 675)",
  'src/modules/accounting/services/capture/provisionalEvidenceAttach.ts': "exempt: the peek is keyed on provisional_je_id, which a non-posted row cannot carry (trigger 675); it locks lines, no total or queue scope",
  'src/modules/accounting/services/capture/provisionalPostingService.ts': 'exempt: writer (Task 3)',
  'src/modules/accounting/services/capture/pop/popMatchSweep.ts': 'filtered',
  'src/modules/accounting/services/core/businessUnitUsage.ts': 'exempt: FK/usage guard before delete — must see every feed_state to prevent orphaned refs',
  'src/modules/accounting/services/core/costCentreUsageGuard.ts': 'exempt: FK/usage guard before delete/merge — must see every feed_state',
  'src/modules/accounting/services/core/unsupportedTransactionsQuery.ts': 'filtered',
  'src/modules/accounting/services/bank/settledDocumentSql.ts': 'exempt: settled-document evidence of a line reached through matched_journal_line_id / provisional_je_id (columns only a posted row carries) in a settling status; a per-line evidence fragment, not a total or the review queue',
  'src/modules/accounting/services/bank/bankLineInvoiceService.ts': 'exempt: one named bank line\'s paid invoices (id + company), through the settledDocumentSql chain (a matched / provisional leg only a posted row carries, settling status); not a total',
  'src/modules/accounting/services/bank/settledDocumentService.ts': 'exempt: one named bank line\'s settled-document evidence (id + company) and the captured-file gate, through the settledDocumentSql chain; not a total',
  'src/modules/accounting/services/bank/supplierPaymentPrelock.ts': 'filtered',
  'src/modules/accounting/services/core/bankAttachmentSummaryService.ts': 'exempt: MCP list_documents summary — counts the same documents-on-bank-lines set as bankAttachmentQuery (it reads bank_transactions only for the line\'s transaction_date), not a total or the review queue',
  'src/modules/accounting/services/core/bankAttachmentQuery.ts': 'exempt: MCP list_documents — documents on bank lines by date (an evidence listing moved unchanged out of documentQueryService), not a total or the review queue',
  'src/modules/accounting/services/core/globalSearchRecords.ts': 'filtered',
  'src/modules/accounting/services/ap/settlementKind.ts': "exempt: classifies one supplier payment (find_double_settlements, void_payment undo_share) — the statement-line test keys on matched_journal_line_id, which a non-posted row cannot carry (trigger 675); the money-account test is an EXISTS on bank_account_id asking whether the account holds statement lines at all, where a pending row is evidence too; no total or queue scope",
  'src/modules/accounting/services/core/paymentVoidReads.ts': "exempt: status IN ('allocated','matched','reconciled') is only reachable via a posted row (Task 2/3 invariant)",
  'src/modules/accounting/services/core/smartCategorizationLearningService.ts': 'exempt: writer (Task 3) — learning pass write path',
  'src/modules/accounting/services/core/smartCategorizationMatchingService.ts': "exempt: non-posted rows cannot carry matched_journal_line_id (trigger 675)",
  'src/modules/accounting/services/core/smartCategorizationService.ts': 'exempt: writer (Task 3) — categorization apply write path',
  'src/modules/accounting/services/dashboard/workbenchService.ts': 'filtered',
  'src/modules/accounting/services/gl/accountMergeGuards.ts': 'exempt: FK/usage guard before merge — must see every feed_state',
  'src/modules/accounting/services/gl/accountReclassifyService.ts': 'exempt: FK/usage guard before reclassify — must see every feed_state',
  'src/modules/accounting/services/gl/chartOfAccountsService.ts': "filtered (round 2: soft-delete guard excludes feed_state = 'removed' — a removed feed row can no longer block deletion forever; pending rows still block, deliberately)",
  'src/modules/accounting/services/gl/closeReadinessChecks/bankReconciledCheck.ts': 'filtered',
  'src/modules/accounting/services/gl/continuousCloseQueryService.ts': 'filtered',
  'src/modules/accounting/services/gl/dimensions/dimensionBankSync.ts': "exempt: copies a journal's CC1/CC2/BU onto the bank row allocated to it — keyed on matched_journal_line_id, which a non-posted row cannot carry (trigger 675); dimension columns only, no total or queue scope",
  'src/modules/accounting/services/gl/integrityChecks/bankChecks.ts':
    "filtered (duplicateBankReferences; staleSuggestedTransactions as of round 2 — its suggestion columns are NOT trigger-guarded, round 1 wrongly assumed they were); exempt: journalDateDiffersFromBankDate keys off matched_journal_line_id (trigger 675)",
  'src/modules/accounting/services/gl/integrityChecks/dimensionChecks.ts': "filtered (projectFnoMismatch: feed_state <> 'removed' and un-allocated only; pending rows stay in — their CC1/CC2 selection is what allocation stamps on the journal)",
  'src/modules/accounting/services/gl/integrityChecks/vatChecks.ts': "exempt: non-posted rows cannot carry matched_journal_line_id (trigger 675)",
  'src/modules/accounting/services/items/assetDeleteService.ts': "exempt: counts the bank lines carrying linked_asset_id for one asset, whatever their feed state, to REFUSE a delete that would silently unlink them (FK ON DELETE SET NULL); an ownership/usage guard, no total or queue scope",
  'src/modules/accounting/services/items/assetBankLinksService.ts': "exempt: reads only lines carrying an asset / fleet link (mig 853), and setBankLineLink writes a link only on a posted line, which never leaves posted (trigger 675); an annotation list, no total or queue scope",
  'src/modules/accounting/services/items/fleetRecordsService.ts': "exempt: counts the lines linked to a fleet record (the delete refusal and bankLinkCount) — a link is written only on a posted line (setBankLineLink), which never leaves posted (trigger 675); no total or queue scope",
  'src/modules/accounting/services/reports/cashFlowForecastDataService.ts': 'filtered',
  'src/modules/accounting/services/reports/consolidatedReportingService.ts': 'filtered',
  'src/modules/accounting/services/reports/customReportFieldDefs.ts': "filtered (the FROM clause text lives here in getBaseQuery; the predicate is applied by the sibling customReportRunner.ts's whereParts)",
  'src/modules/accounting/services/reports/kpiChartsService.ts': 'filtered',
  'src/modules/accounting/services/reports/glLineExportService.ts': "exempt: joins only on matched_journal_line_id to label a journal's bank reference/payee, which non-posted rows cannot carry (trigger 675); no total is computed from bank_transactions",
  'src/modules/accounting/services/reports/kpiDashboardService.ts': 'filtered',
  'src/modules/accounting/services/reports/vatAllocationMismatchService.ts': "exempt: non-posted rows cannot carry matched_journal_line_id (trigger 675)",
  'src/modules/accounting/services/reports/vatInputSupportQuery.ts': "exempt: joins only on matched_journal_line_id, which non-posted rows cannot carry (trigger 675) — the bank_transactions read moved here when vatInputSupport.ts split into query + classification (2026-09-25)",
  'src/modules/accounting/services/workbench/monthEndWorkbenchService.ts': 'filtered',
  'src/modules/accounting/services/workbench/monthEndLedgerCards.ts': 'filtered',
  'src/modules/admin/services/analyticsService.ts': 'exempt: platform-admin DB-size estimate, not a financial total',
  'src/modules/admin/services/dataExportService.ts': 'exempt: full company data export must include every row regardless of feed_state (completeness)',
  'src/modules/bureau/services/bureauWorkAggregatorService.ts': 'filtered',
};

describe('bank feed_state reader census (ratchet)', () => {
  it('classifies every file whose SQL reads bank_transactions', () => {
    const actual = sourceFiles().filter((f) => {
      const src = readFileSync(resolve(ROOT, f), 'utf8');
      return READS_BANK_TRANSACTIONS.test(src);
    });

    const expected = Object.keys(CLASSIFICATION);

    const unclassified = actual.filter((f) => !expected.includes(f));
    // A file in EXTRA_FILES is expected to be ABSENT from `actual` — that is
    // the whole reason it needed an explicit entry — so it must not count as
    // stale.
    const stale = expected.filter((f) => !actual.includes(f) && !EXTRA_FILES.includes(f));

    expect({ unclassified, stale }).toEqual({ unclassified: [], stale: [] });

    // Every EXTRA_FILES entry must actually be classified — otherwise the
    // tolerance above silently hides a typo'd or removed extra file.
    for (const f of EXTRA_FILES) {
      expect(expected, `EXTRA_FILES entry ${f} has no CLASSIFICATION`).toContain(f);
    }

    // Every classification is either exactly 'filtered' or starts with 'exempt: '
    // (or is the one mixed filtered+exempt entry, prefixed 'filtered').
    for (const [file, verdict] of Object.entries(CLASSIFICATION)) {
      const valid = verdict === 'filtered' || verdict.startsWith('filtered (') || verdict.startsWith('exempt: ');
      expect(valid, `${file}: "${verdict}" is not a valid classification`).toBe(true);
    }
  });
});
