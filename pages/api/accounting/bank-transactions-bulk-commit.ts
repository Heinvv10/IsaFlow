/**
 * Bulk Bank Statement Import — COMMIT (per-file)
 *
 * POST /api/accounting/bank-transactions-bulk-commit
 *
 * Per-file commit endpoint. The client orchestrates a bulk import by
 * calling this endpoint once per file, passing the same `bulkImportId`
 * (a client-generated UUID) on every call so all the resulting
 * `bank_import_batches` rows share the bulk grouping. We do this
 * per-file rather than one giant batch because a single 250 MB upload
 * would never fit through Next.js's body parser.
 *
 * Behaviour:
 *   - Hard-blocks PDFs whose extracted account number doesn't match
 *     the chosen bank account (403 — same gate as the legacy
 *     single-file flow).
 *   - Dedupes against existing `bank_transactions` in the same date
 *     window before inserting.
 *   - Charges PAYG `bank.import` once per successful file. If the
 *     wallet is short, returns 402 and the file is reported as
 *     failed in the client's summary.
 *   - Returns one result row; the client aggregates across files into
 *     the bulk-import summary card.
 *
 * Body:
 *   {
 *     bankAccountId: string;
 *     bulkImportId: string;          // UUID minted client-side
 *     bulkSequence: number;          // 1-based position in the bulk
 *     filename: string;
 *     fileType: 'pdf' | 'csv' | 'ofx' | 'qif' | 'mt940';
 *     statementDate: string;         // YYYY-MM-DD; client derives from preview's dateRange.to
 *     sourceFileSizeBytes: number;
 *     pdfBase64?: string;
 *     csvContent?: string;
 *     bankFormat?: BankFormat;
 *     applyBankRules?: boolean;
 *   }
 */

import type { NextApiRequest, NextApiResponse } from 'next';
import { z } from 'zod';
import { withErrorHandler } from '@/lib/api-error-handler';
import { apiResponse } from '@/lib/apiResponse';
import { mayApprove } from '@/modules/accounting/services/core/approvePermission';
import { withAuth, type CompanyAuthedRequest, withWriteAccess } from '@/lib/auth';
import { withCsrf } from '@/lib/auth/withCsrf';
import { UUID } from '@/lib/schemas/common';
import { checkRateLimit } from '@/lib/rateLimit';
import { getCompanyPlan } from '@/lib/billing/getCompanyPlan';
import {
  deductFlows,
  refundFlows,
  triggerAutoTopup,
  recalculateNudge,
  InsufficientFlowsError,
} from '@/modules/billing/services/flowWalletService';
import { getFlowCost } from '@/modules/billing/services/flowOperationCatalog';
import { log } from '@/lib/logger';
import { runAfterCommit } from '@/lib/afterCommit';
import { sql } from '@/lib/neon';
import { importParsedTransactions, uploadProvenance } from '@/modules/accounting/services/bank/bankImportService';
import { assertBankAccountInCompany, isBankAccountGuardRefusal } from '@/modules/accounting/services/bank/bankAccountGuard';
import { applyRulesAfterBulkFile } from '@/modules/accounting/services/bank/bankBulkCommitRules';
import {
  parseStatement,
  type StatementFileType,
} from '@/modules/accounting/services/bank/bankStatementParseService';
import { compareBankAccountNumbers } from '@/modules/accounting/utils/bankAccountNumberMatch';
import { existingStatementHashes, statementLineHash } from '@/modules/accounting/services/bank/bankStatementDedupe';
import { dateRangeOf } from '@/modules/accounting/services/bank/bankStatementDateRange';
import { lockBankAccountIngest } from '@/modules/accounting/services/bank/bankIngestLock';
import { StatementNotImportableError } from '@/modules/accounting/services/bank/bankStatementImportErrors';
import type { BankCsvParseResult } from '@/modules/accounting/types/bank.types';

export const config = {
  api: { bodyParser: { sizeLimit: '30mb' } },
};

const BulkCommitSchema = z.object({
  bankAccountId: UUID,
  bulkImportId: UUID,
  bulkSequence: z.number().int().min(1),
  filename: z.string().min(1).max(500),
  fileType: z.enum(['pdf', 'csv', 'ofx', 'qif', 'mt940']).optional(),
  statementDate: z.string().min(8).max(30),
  sourceFileSizeBytes: z.number().int().nonnegative().optional(),
  pdfBase64: z.string().optional(),
  csvContent: z.string().optional(),
  bankFormat: z.enum(['fnb', 'standard_bank', 'nedbank', 'absa', 'capitec', 'generic', 'ofx', 'qif', 'mt940', 'unknown']).optional(),
  applyBankRules: z.boolean().optional(),
}).strict();

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return apiResponse.methodNotAllowed(res, req.method || 'UNKNOWN', ['POST']);
  }

  const authReq = req as CompanyAuthedRequest;
  const { companyId } = authReq;
  const parsed = BulkCommitSchema.safeParse(req.body);
  if (!parsed.success) {
    return apiResponse.validationError(res, parsed.error.flatten().fieldErrors);
  }
  const {
    bankAccountId, bulkImportId, bulkSequence, filename, fileType,
    statementDate, sourceFileSizeBytes, pdfBase64, csvContent, bankFormat, applyBankRules,
  } = parsed.data;

  // Pentest M16: cap decoded base64 size before decoding.
  if (pdfBase64 && Buffer.byteLength(pdfBase64, 'base64') > 15 * 1024 * 1024) {
    return apiResponse.badRequest(res, 'PDF file exceeds 15MB limit');
  }
  // Pentest M22: rate-limit the commit to bound DB write pressure.
  if (!(await checkRateLimit(`bank-bulk-commit:${companyId}`, { max: 60, windowSecs: 3600 }))) {
    return apiResponse.tooManyRequests(res);
  }

  // 1. The chosen bank account: an active bank account of this company (bank/bankAccountGuard).
  let storedAccountNumber: string | null;
  try {
    storedAccountNumber = (await assertBankAccountInCompany(companyId, bankAccountId)).bankAccountNumber;
  } catch (err) {
    if (isBankAccountGuardRefusal(err)) return apiResponse.badRequest(res, err.message);
    throw err;
  }

  const resolvedFileType: StatementFileType = fileType ?? (pdfBase64 ? 'pdf' : 'csv');

  // 2. Parse via the shared service.
  let parseResult: BankCsvParseResult;
  try {
    parseResult = await parseStatement({
      fileType: resolvedFileType,
      pdfBase64,
      csvContent,
      bankFormat,
    });
  } catch (err) {
    log.warn('Bulk commit parse failed', { error: err, filename }, 'accounting-api');
    if (err instanceof StatementNotImportableError) return apiResponse.badRequest(res, err.message); // says what to do
    return apiResponse.badRequestFromError(res, err, 'Failed to parse statement');
  }

  if (parseResult.errors.length > 0 && parseResult.transactions.length === 0) {
    return apiResponse.badRequest(res, parseResult.errors[0]!.error);
  }

  // 3. Hard-block on account-number mismatch (PDFs only — CSV/OFX/QIF
  //    have no account number in the file).
  if (resolvedFileType === 'pdf' && parseResult.accountNumber) {
    const match = compareBankAccountNumbers(parseResult.accountNumber, storedAccountNumber);
    if (match === 'mismatch') {
      log.warn('Bulk commit blocked: account number mismatch', {
        bankAccountId, companyId, filename,
        statementAccountNumber: parseResult.accountNumber,
      }, 'accounting-api');
      return apiResponse.forbidden(
        res,
        `${filename} belongs to a different bank account than the one you selected.`,
      );
    }
  }

  // 4. Dedupe against the DB — under the account's ingest lock, taken BEFORE the read (WP2-2): a concurrent import of
  //    the same statement (another upload, the agent, the feed) waits here for this one to commit, then reads its lines.
  //    A held lock past 5 s is BankImportLockTimeoutError: 503 + Retry-After via withErrorHandler, nothing written.
  await lockBankAccountIngest(companyId, bankAccountId);
  const range = dateRangeOf(parseResult.transactions);
  const seen = range ? await existingStatementHashes(companyId, bankAccountId, range) : new Set<string>();
  const dedupedTxs = parseResult.transactions.filter((tx) => !seen.has(statementLineHash(tx)));
  const duplicateCount = parseResult.transactions.length - dedupedTxs.length;

  if (dedupedTxs.length === 0) {
    log.info('Bulk commit: all rows duplicates, nothing inserted', {
      bankAccountId, companyId, filename, totalParsed: parseResult.transactions.length,
    }, 'accounting-api');
    return apiResponse.success(res, {
      filename,
      status: 'skipped' as const,
      bulkImportId,
      bulkSequence,
      transactionCount: 0,
      duplicateCount,
      totalParsed: parseResult.transactions.length,
      appliedRules: 0,
      reason: 'all_duplicates',
    });
  }

  // 5. PAYG metering — debit one `bank.import` charge per successful
  //    file. We do this manually instead of via withFlowMeter because
  //    withFlowMeter's cost is fixed at construction time and we
  //    need per-file charges with refund-on-failure semantics.
  const flowCost = getFlowCost('bank.import');
  const plan = await getCompanyPlan(companyId);
  const isPayg = plan?.planCode === 'payg';
  let didDebit = false;

  if (isPayg) {
    try {
      await deductFlows(companyId, flowCost, 'bank.import', bulkImportId);
      didDebit = true;
    } catch (err) {
      if (err instanceof InsufficientFlowsError) {
        const topup = await triggerAutoTopup(companyId);
        if (topup.success) {
          await deductFlows(companyId, flowCost, 'bank.import', bulkImportId);
          didDebit = true;
        } else {
          return apiResponse.paymentRequired(res, {
            balance: err.balance,
            required: err.required,
            operationCode: 'bank.import',
          });
        }
      } else {
        throw err;
      }
    }
  }

  // 6. Insert. On failure, refund the PAYG debit so the user isn't
  //    charged for a no-op.
  try {
    const filteredResult: BankCsvParseResult = {
      ...parseResult,
      transactions: dedupedTxs,
    };

    // #1656 (round 3): the import's outflow auto-post and the optional rule pass post journals: they run only for a person with
    // Banking Approve; the import itself (the lines, the transfer links) lands either way.
    const mayPost = await mayApprove(companyId, authReq.user.id, 'banking');
    // census-exempt(importParsedTransactions, posting): the import lands for anyone who may write; its auto-post sweep is skipped (skipAutoPost) without Banking Approve. bankBulkCommitAutoPost.test
    const result = await importParsedTransactions(
      companyId,
      filteredResult,
      bankAccountId,
      statementDate,
      {
        sourceFilename: filename,
        skipAutoPost: !mayPost || parseResult.unchecked === true, // nor from a file the amount check gave no verdict on
        ...uploadProvenance(authReq.user?.id, { pdfBase64, csvContent }), // who, channel upload, the uploaded bytes' hash
        bulkContext: {
          bulkImportId,
          bulkSequence: bulkSequence as number,
          sourceFilename: filename,
          sourceFileSizeBytes: Number(sourceFileSizeBytes ?? 0),
        },
      },
    );

    // The optional rule pass, in its own savepoint; a failure is logged and the import still lands (bankBulkCommitRules).
    const rules = applyBankRules === true && mayPost && !parseResult.unchecked
      ? await applyRulesAfterBulkFile(companyId, bankAccountId, authReq.user.id, filename)
      : { applied: 0, skippedLocked: 0 };
    const appliedRuleCount = rules.applied;
    const ruleLinesSkippedLocked = rules.skippedLocked;

    if (isPayg && didDebit) {
      runAfterCommit('recalculateNudge after bulk commit', () => recalculateNudge(companyId).catch((err: unknown) => {
        log.warn('recalculateNudge failed after bulk commit',
          err instanceof Error ? { message: err.message } : { err },
          'BILLING');
      }));
    }

    return apiResponse.success(res, {
      filename,
      status: 'imported' as const,
      bulkImportId,
      bulkSequence,
      batchId: result.batchId,
      transactionCount: result.transactionCount,
      duplicateCount,
      totalParsed: parseResult.transactions.length,
      appliedRules: appliedRuleCount,
      autoPostSkippedLocked: ruleLinesSkippedLocked,
      // Non-fatal problems the import swallowed (a failed transfer link or auto-post),
      // reported so the user is not told the import was clean.
      warnings: [...(parseResult.checkNote ? [parseResult.checkNote] : []), ...result.errors.map((e) => e.error)],
      autoPost: { warnings: result.autoPostWarnings ?? [] }, // dropped cost-centre picks, per bank line
    });
  } catch (insertErr) {
    if (isPayg && didDebit) {
      try {
        await refundFlows(companyId, flowCost, 'bank.import', bulkImportId);
      } catch (refundErr) {
        log.error('Bulk commit refund failed after insert error',
          refundErr instanceof Error
            ? { message: refundErr.message, companyId, filename }
            : { refundErr, companyId, filename },
          'BILLING');
      }
    }
    throw insertErr;
  }
}

export default withAuth(withErrorHandler(withCsrf(withWriteAccess(handler))));
