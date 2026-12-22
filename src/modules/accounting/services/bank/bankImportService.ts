/**
 * PRD-060: FibreFlow Accounting Module — Phase 4
 * Bank Import Service — statement import and persistence
 */

import { sql, withTransaction, withSavepoint, assertTxUsable } from '@/lib/neon';
import { log } from '@/lib/logger';
import { sweep, type SweepWarning } from './autoPostGateService';
import { withLedgerDays } from './bankStatementLedgerDays';
import { batchBalanceColumns } from './bankStatementBalances';
import type { BankCsvParseResult } from '../../types/bank.types';
import { autoLinkImportedBatchTransfers, relinkTransferCounterparts } from './bankTransferLinkService';
import { newLinkBatchId } from './bankTransferLinkLog';
import type { ImportProvenance } from './importProvenance';

// A statement upload's provenance, for importParsedTransactions' upload caller (bank-transactions-bulk-commit).
export { uploadProvenance } from './importProvenance';

/**
 * Per-call suffix for the auto-post savepoint. `SAVEPOINT x` with a name that is
 * already live SHADOWS the outer one rather than erroring, so the inner RELEASE
 * would release its parent's — the same idiom `withTransaction` uses in
 * `src/lib/neon/transaction.ts`. Sequential calls in one request are safe today; a re-entrant one
 * would not be, and the failure would be silent.
 */
let autoPostSeq = 0;

export interface BulkImportContext {
  bulkImportId: string;
  bulkSequence: number;
  sourceFilename: string;
  sourceFileSizeBytes: number;
}

/**
 * Persist an already-parsed set of transactions (e.g. from a PDF import).
 *
 * Writes a `bank_import_batches` row + N `bank_transactions` rows in one
 * DB transaction. The batch row carries audit metadata (filename, format,
 * statement date, optional bulk-import grouping); the transaction rows
 * point back via `import_batch_id`.
 *
 * Optional `bulkContext` ties this batch into a bulk-import session so
 * the UI can later list/rollback all files imported together.
 */
export async function importParsedTransactions(
  companyId: string,
  parsed: BankCsvParseResult,
  bankAccountId: string,
  statementDate: string,
  // importedBy / importChannel / fileSha256: the batch's provenance (importProvenance.ts), fixed once written.
  options: ImportProvenance & {
    sourceFilename?: string;
    bulkContext?: BulkImportContext;
    /**
     * Insert the batch and its rows, then stop — skip every post-insert side
     * effect below. Set by the agent import path, for two reasons:
     *
     * 1. sweep() attributes its postings to the system user, so an agent
     *    import would create journals that never appear in
     *    list_agent_postings and cannot be undone via the agent-activity
     *    surface. Agent postings arrive through allocate_bank_transaction.
     * 2. The two transfer auto-link passes are NOT batch-scoped — the second
     *    one matches on bank_account_id + status='imported' alone — so they
     *    flip PRE-EXISTING rows the import never created to 'allocated',
     *    stamping matched_journal_line_id from someone else's transfer
     *    journal. An agent later "freeing" such a row with
     *    reverse_bank_allocation would reverse a legitimate journal.
     *
     * The UI path leaves this unset and keeps all three behaviours.
     */
    skipPostImportEffects?: boolean;
    /**
     * Keep the import's outflow auto-post sweep (it posts journals) from running, leaving every line 'imported' (#1656,
     * round 3): set for a person without Banking Approve. The transfer links still run. Unset = the sweep runs as ever.
     */
    skipAutoPost?: boolean;
  } = {},
): Promise<{
  batchId: string; transactionCount: number; errors: Array<{ row: number; error: string }>;
  /** Ids of the lines marked `noAutoPost`, for the caller's rule pass. Absent when none. */
  heldIds?: string[];
  /** Cost-centre picks the auto-post sweep could not apply, per bank transaction. Absent when none. */
  autoPostWarnings?: SweepWarning[];
}> {
  try {
    const parseResult = await withLedgerDays(parsed); // the ledger window on the day Postgres reads (S5)
    if (parseResult.transactions.length === 0) {
      return { batchId: '', transactionCount: 0, errors: parseResult.errors };
    }

    const batchId = crypto.randomUUID();
    const sourceFilename = options.bulkContext?.sourceFilename ?? options.sourceFilename ?? null;
    const sourceFileSizeBytes = options.bulkContext?.sourceFileSizeBytes ?? null;
    const bulkImportId = options.bulkContext?.bulkImportId ?? null;
    const bulkSequence = options.bulkContext?.bulkSequence ?? null;
    const importedBy = options.importedBy ?? null;
    const bankFormat = parseResult.bankFormat ?? null;
    // The whole file's balances (parseStatement), stored only under the write rule in bankStatementBalances.ts.
    const balances = batchBalanceColumns(parseResult.statementBalances, statementDate);

    const heldIds: string[] = [];
    await withTransaction(async (tx) => {
      await tx`
        INSERT INTO bank_import_batches (
          id, company_id, bank_account_id, statement_date, bank_format,
          transaction_count, source_filename, imported_by,
          bulk_import_id, bulk_sequence, source_file_size_bytes, import_channel, file_sha256,
          opening_balance, closing_balance, balance_source
        ) VALUES (
          ${batchId}::UUID, ${companyId}::UUID, ${bankAccountId}::UUID,
          ${statementDate}::DATE, ${bankFormat},
          ${parseResult.transactions.length}, ${sourceFilename}, ${importedBy},
          ${bulkImportId}, ${bulkSequence}, ${sourceFileSizeBytes}, ${options.importChannel ?? null}, ${options.fileSha256 ?? null},
          ${balances.openingBalance}::NUMERIC, ${balances.closingBalance}::NUMERIC, ${balances.balanceSource}
        )
      `;
      for (const txRow of parseResult.transactions) {
        const inserted = (await tx`
          INSERT INTO bank_transactions (
            company_id, bank_account_id, transaction_date, value_date, amount,
            description, reference, import_batch_id
          ) VALUES (
            ${companyId}::UUID, ${bankAccountId}::UUID, ${txRow.transactionDate},
            ${txRow.valueDate || null}, ${txRow.amount}, ${txRow.description},
            ${txRow.reference || null}, ${batchId}::UUID
          )
          RETURNING id
        `) as Array<{ id: string }>;
        if (txRow.noAutoPost) heldIds.push(String(inserted[0]!.id));
      }
    });

    log.info('Imported parsed bank statement', {
      batchId,
      format: bankFormat,
      count: parseResult.transactions.length,
      statementDate,
      bulkImportId,
    }, 'accounting');

    // Everything below mutates rows or posts — see skipPostImportEffects.
    if (options.skipPostImportEffects) {
      return {
        batchId,
        transactionCount: parseResult.transactions.length,
        errors: parseResult.errors,
      };
    }

    // Auto-link newly imported transactions that are the opposite leg of an
    // existing transfer allocation on another bank account (same company).
    // The pass lives in bankTransferLinkService with the broader one below:
    // both must honour one-bank-line-per-GL-movement and both must run inside
    // a savepoint, and keeping two copies of that SQL here is what let this
    // one keep the defect the other had fixed.
    // One link batch for both passes: the import's links are one entry in the transfer link log (migration 978).
    const linkTrigger = { source: 'import' as const, linkBatchId: newLinkBatchId(), importBatchId: batchId };
    const batchLink = await autoLinkImportedBatchTransfers(companyId, batchId, linkTrigger);

    // Broader re-link pass: catches account-type allocations to bank GL accounts
    // (e.g. user allocated the other leg as 'Account' rather than 'Transfer')
    const accountLink = await relinkTransferCounterparts(companyId, bankAccountId, linkTrigger);

    // Both passes swallow their error to keep the import non-fatal. Reporting a
    // clean import when the transfer linking failed outright is what left the
    // failure visible only in a log line, so it joins the import's own errors.
    const linkErrors = batchLink.failed || accountLink.failed
      ? [{ row: 0, error: 'Transfer counterpart linking failed — transfers may still show as unallocated. Re-link from the bank transactions page.' }]
      : [];

    // Auto-provisional posting for outflows (best-effort). The savepoint is
    // what makes the swallowing catch safe, for the same reason the transfer
    // link passes carry one: inside a request the sweep runs on the request's
    // own client, so an error the catch alone "handles" leaves the transaction
    // aborted (25P02) and the COMMIT that follows is executed as a ROLLBACK —
    // discarding the import the caller was just told succeeded.
    let autoPostFailed = false;
    let autoPostWarnings: SweepWarning[] = [];
    try {
      autoPostSeq = (autoPostSeq + 1) % 1_000_000;
      await withSavepoint(`bank_import_autopost_${autoPostSeq}`, async () => {
        const outflowIds = (await sql`
          SELECT id FROM bank_transactions
          WHERE company_id = ${companyId}::UUID
            AND import_batch_id = ${batchId}::UUID
            AND amount < 0
            AND status = 'imported'
            AND id <> ALL(${heldIds}::UUID[])
        `) as { id: string }[];
        if (outflowIds.length > 0 && !options.skipAutoPost) {
          // Posted as the system user, as ever; run FOR the importer, whose own lines it skips under enforcement (step 2).
          const systemUser = '00000000-0000-0000-0000-000000000000';
          const swept = await sweep(companyId, outflowIds.map((r) => String(r.id)), 'import', systemUser, importedBy ?? systemUser);
          autoPostWarnings = swept.warnings ?? []; // reporting only: its absence must not fail (and roll back) the posts
        }
      });
    } catch (provErr) {
      // The savepoint makes the failure survivable only when the ROLLBACK TO
      // SAVEPOINT itself succeeded. When it did not, withSavepoint marks the
      // context and the request transaction really is aborted — degrading THAT
      // to a warning row would hand back the clean-looking import this fix
      // exists to prevent, because the COMMIT will still be a ROLLBACK.
      // assertTxUsable rethrows carrying the original cause.
      assertTxUsable();
      autoPostFailed = true;
      autoPostWarnings = []; // the journals they name went back with the savepoint
      log.warn('auto-post sweep failed after parsed import — non-fatal', { batchId, error: provErr }, 'accounting');
    }

    // Same reasoning as linkErrors: a swallowed failure that only reaches a log
    // line reads to the caller as a clean import.
    const autoPostErrors = autoPostFailed
      ? [{ row: 0, error: 'Auto-posting of imported outflows failed — the transactions were imported but are still unposted. Post them from the bank transactions page.' }]
      : [];

    return {
      batchId,
      transactionCount: parseResult.transactions.length,
      errors: [...parseResult.errors, ...linkErrors, ...autoPostErrors],
      ...(heldIds.length > 0 ? { heldIds } : {}),
      ...(autoPostWarnings.length > 0 ? { autoPostWarnings } : {}),
    };
  } catch (err) {
    log.error('Failed to import parsed bank transactions', { error: err }, 'accounting');
    throw err;
  }
}
