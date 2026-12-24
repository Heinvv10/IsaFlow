/**
 * PRD-11 §4 — the writing half of `bulk_allocate_bank_transactions`.
 *
 * Split out of the tool because everything in here is a WRITE, and the rules on
 * this side of the boundary are the opposite of the pre-write ones: a fault
 * here must reach the registry's savepoint (the only thing that unwinds the
 * journals already posted), so it is RETHROWN rather than returned.
 */
import { preLockSupplierPayments } from '@/modules/accounting/services/bank/supplierPaymentPrelock';
import { withSavepoint } from '@/lib/neon';
import { BulkAllocationLineError } from '../bulkAllocationLineError';
import type { ResolvedLine } from './bulkAllocationPrepare';
import { reasonForStatus, type SkippedLine } from './bulkAllocationSkip';
import { prefetchAllocationVatFacts, type VatCoercionReason } from './allocationVatGuard';
import { postAllocationLine } from './allocationLine';
import { isLineSkipRefusal } from '@/modules/accounting/services/bank/bankAllocationPeriod';
import { isRetryableContention } from '@/modules/accounting/services/core/retryableContention';
import { isLockNotAvailable } from '@/modules/accounting/services/core/lockContention';
import { preLockSweepTransfers } from '@/modules/accounting/services/bank/transferSweepPrelock';
import { DuplicateTransferError } from '@/modules/accounting/services/bank/transferDuplicateGuard';
import { BankAllocationRefusal } from '@/modules/accounting/services/bank/bankAllocationRefusal';
import type { McpToolContext } from '../types';

export interface PostedLine {
  transaction_id: string;
  journal_entry_id: string;
  /** Present only when a guard changed this line's VAT code before posting. */
  vat_coerced?: { from: string; to: string; reason: VatCoercionReason };
  /** The mode this line ran under. Absent when it could settle nothing. */
  auto_apply?: string;
  /** The documents this line's cash closed, in the order it closed them. */
  applications?: { document_id: string; document_number: string; amount: number }[];
  /** The remainder left on the contact's account. */
  on_account?: number;
}

/** One line whose VAT claim a guard dropped before it posted. */
export interface CoercedVatLine {
  index: number;
  transaction_id: string;
  from: string;
  to: string;
  /**
   * `input_tax_denied` = s17(2)(a) entertainment. `no_supply` = no supply can
   * arise on the account. `settlement` = the line settles a bill or an invoice
   * that already accounted for the VAT. Aliased, not restated, so a new reason
   * cannot be added to the guard and forgotten here.
   */
  reason: VatCoercionReason;
}

export interface PostedBatch {
  lines: PostedLine[];
  /** Rows that became unallocatable AFTER the pre-check — a lost race. */
  raced: SkippedLine[];
  /**
   * Lines that POSTED, but gross: a guard refused the VAT claim. Reported per
   * batch because a caller reading only the summary would otherwise miss that
   * 40 of its 500 lines did not do what it asked.
   */
  vatCoerced: CoercedVatLine[];
}

/**
 * `allocateTransaction` refuses a row whose status moved on, with a message
 * built from that status: `Transaction already reconciled — cannot allocate`.
 *
 * Matched here rather than by class because the check has to survive the
 * service's own error shape changing under it, and because `pages/api/
 * accounting/ar/receipt-match/confirm.ts` already treats this exact wording as
 * the contract. Anchored on both halves so it cannot swallow an unrelated
 * message that happens to contain the word "already".
 *
 * The STATUS is captured, not discarded. It is the only thing that tells the
 * skip apart, and reporting every race as "already allocated" would tell an
 * agent its excluded transaction had been booked — so it goes through the same
 * `reasonForStatus` mapping the pre-check uses.
 */
const ALREADY_REFUSAL = /Transaction already (\S+) — cannot allocate/;

function racedStatus(err: unknown): string | null {
  if (!(err instanceof Error)) return null;
  return ALREADY_REFUSAL.exec(err.message)?.[1] ?? null;
}

/**
 * How much of a failure's own message may reach the agent.
 *
 * The registry's `.claude.md` invariant is that a handler error surfaces NO SQL
 * and no internals; `BulkAllocationLineError` is the one exception to
 * GENERIC_FAILURE, and it would smuggle the whole class back in if it passed
 * `err.message` through verbatim. A pg error's message names the table, column
 * and constraint that failed (`insert or update on table "gl_journal_lines"
 * violates foreign key constraint "…"`), which is schema disclosure to a
 * tenant-scoped API.
 *
 * So: anything that came from the DRIVER is reduced to its SQLSTATE — an agent
 * (and the human reading its transcript) can still tell a constraint violation
 * from a deadlock, and the server log keeps the full text. Everything else is
 * a message the SERVICES wrote for exactly this audience ("Fiscal period …",
 * "VAT Input system account not found"), and is passed through, capped.
 */
const MAX_DETAIL_CHARS = 200;

/** Message shapes only a database produces, for an error that carries no code. */
const DB_TEXT = /\b(relation|constraint|column|syntax error|duplicate key)\b/i;

export function safeLineDetail(err: unknown): string {
  const code = typeof err === 'object' && err !== null
    ? (err as { code?: unknown }).code
    : undefined;
  // A pg error always carries a 5-character SQLSTATE. Application errors in
  // this codebase carry either no code or a named one (BANK_TX_LOCK_TIMEOUT),
  // so the shape check is what separates them.
  if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
    return `database error ${code}`;
  }
  const message = err instanceof Error ? err.message : String(err);
  if (DB_TEXT.test(message)) {
    return typeof code === 'string' ? `database error ${code}` : 'database error';
  }
  return message.length > MAX_DETAIL_CHARS
    ? `${message.slice(0, MAX_DETAIL_CHARS)}…`
    : message;
}

/**
 * Posts every prepared line, in the order given (the caller sorts by
 * transaction id — see the deadlock note in writeBankBulkAllocate.ts).
 *
 * Each line runs in its OWN savepoint, the pattern `applyRules` already uses.
 * Without one, a service throw leaves the request transaction aborted (25P02)
 * and the batch cannot continue even for a fault it is entitled to skip — the
 * race path below depends on being able to carry on after a throw.
 *
 * Three outcomes for a throw, and the difference is the whole point:
 *
 *   - the row was allocated between the pre-check and this post (another
 *     request won the row lock). `allocateTransaction` re-read the settled
 *     status under its own FOR UPDATE and refused, so NOTHING was written for
 *     this line and the batch is entitled to treat it exactly like a pre-check
 *     skip: counted, reported, and the batch continues.
 *   - a peer HELD a row this line needed and it was never acquired — the whole
 *     `isRetryableContention` union, not the bank lock alone. `postAllocationLine`
 *     reaches `allocateTransaction`, which reaches `recordSupplierBankPayment` /
 *     `autoApplyCustomerReceipt` and through them the payment lock and the two
 *     retryable plan refusals, so classifying on BANK_TX_LOCK_TIMEOUT alone
 *     failed the whole batch for three of the four members. Every one of them is
 *     write-free for the call that raised it, and the per-line savepoint has
 *     rolled back anyway, so it is the same class of outcome as the race:
 *     skipped, reported as retryable, batch continues. Failing 499 good lines
 *     because one row was briefly busy is the opposite of what a bulk tool is
 *     for.
 *   - a refusal about THIS line or its date that the service raises before it writes
 *     (`isLineSkipRefusal`): a date no open fiscal period covers or can cover, a period that
 *     closed or went busy after the partition's probe, the ledger-date window, or any other
 *     `BankAllocationRefusal` the line itself earns (not an imported-status row, a
 *     sign or refund-ceiling refusal, ...). The line's savepoint has rolled back, so it
 *     is skipped with the refusal's own text, as the pre-check would have reported it.
 *   - anything else — a missing contra account, a constraint, an inactive account —
 *     is fatal. It is rethrown as BulkAllocationLineError so the registry's
 *     savepoint unwinds the whole batch AND the agent is told which line did
 *     it. A batch endpoint must never answer a per-line cause with an
 *     unlocatable generic failure.
 */
export async function postPreparedLines(
  // ctx, not companyId + userId — see postAllocationLine: the token identity
  // is part of what every posted line must record.
  ctx: McpToolContext,
  ordered: readonly ResolvedLine[],
  toolName: string,
): Promise<PostedBatch> {
  // Two queries for the whole batch instead of two per line. Unbatched, a
  // 500-line run of standard-coded account lines does up to 1,000 sequential
  // SELECTs inside the savepoint loop below — and a salary batch is exactly
  // that shape, so the worst case is the case this guard exists for.
  const vatFacts = await prefetchAllocationVatFacts(
    ctx.companyId, ordered.map(({ line }) => line.contraAccountId),
  );
  const lines: PostedLine[] = [];
  const raced: SkippedLine[] = [];
  // Per batch, not per line: a run that quietly dropped a claim on 40 of 500
  // lines is exactly the thing a caller reading only the summary would miss.
  const vatCoerced: CoercedVatLine[] = [];
  // WP2 row 5: an account line onto another bank account posts as a TRANSFER (allocateTransaction). The batch's
  // transfer lines (id order), then their pairs (sorted), are taken before its first journal — the single path's
  // line -> pair -> number order (transferSweepPrelock); a line whose line or pair another request holds is skipped.
  const { transfers, contended } = await preLockSweepTransfers(ctx.companyId, ordered
    .filter(({ line }) => line.allocType === 'account').map(({ txId, line }) => ({ id: txId, contra: line.contraAccountId })));
  // The supplier lines' bills, before the batch's first journal (supplierPaymentPrelock).
  await preLockSupplierPayments(ctx.companyId, ordered
    .filter(({ line }) => line.allocType === 'supplier' && line.entityId && !line.invoiceId)
    .map(({ txId, line }) => ({ id: txId, supplierId: line.entityId, autoApply: line.autoApply })));
  // The VAT prefetch's bank-subtype read, keyed case-insensitively (an agent's UUID may arrive upper-case — rev 5).
  const bankContras = new Set([...vatFacts.isBank].filter(([, bank]) => bank).map(([id]) => id.toLowerCase()));

  for (const { index, txId, line } of ordered) {
    if (contended.has(txId)) {
      raced.push({ index, transaction_id: txId, reason: 'locked by another request — retry' });
      continue;
    }
    // Sequential, not Promise.all: these share one pg connection, and
    // concurrent statements on it interleave (and corrupt the savepoint stack —
    // postgresql-gotchas §36).
    try {
      const result = await withSavepoint(
        // ≤31 chars for every index up to 499 — withSavepoint THROWS on a
        // longer name, which would fail the batch before it posted anything.
        `bulk_alloc_line_${index}`,
        () => postAllocationLine(ctx, txId, line, toolName, vatFacts),
      );
      lines.push({
        transaction_id: result.transactionId,
        journal_entry_id: result.journalEntryId,
        ...(result.vatCoerced ? { vat_coerced: result.vatCoerced } : {}),
        // The same three fields the dry run reports, so a caller can compare
        // its preview against what actually posted without reshaping either.
        ...(result.application
          ? {
            auto_apply: result.application.autoApply,
            applications: result.application.applications.map((a) => ({
              document_id: a.documentId,
              document_number: a.documentNumber,
              amount: a.amount,
            })),
            on_account: result.application.onAccount,
          }
          : {}),
      });
      if (result.vatCoerced) vatCoerced.push({ index, transaction_id: txId, ...result.vatCoerced });
    } catch (err) {
      // The movement is already in the ledger (the other bank's leg, or a typed transfer): a state of this line,
      // write-free, reported — match it to the existing journal.
      if (err instanceof DuplicateTransferError) {
        raced.push({ index, transaction_id: txId, reason: err.message });
        continue;
      }
      // A race first, whatever the arm: the line's status the refusal names, through the one mapping (#1494 rev 5 —
      // a rerouted transfer line's "Transaction already allocated" read as its own reason, not "already allocated").
      const status = racedStatus(err);
      if (status !== null) {
        raced.push({ index, transaction_id: txId, reason: reasonForStatus(status) });
        continue;
      }
      // The transfer arm's own pre-write refusals (a bank contra rerouted there): a fact of this line, its savepoint
      // rolled back — skipped and named, never the whole batch.
      if (err instanceof BankAllocationRefusal && (transfers.has(txId) || bankContras.has(line.contraAccountId.toLowerCase()))) {
        raced.push({ index, transaction_id: txId, reason: err.message });
        continue;
      }
      // A raw 55P03 is a lock wait that hit its bound — since migration 858 usually the company+year NUMBER lock a
      // peer holds past 5 s. The line's savepoint has rolled back, so it is the same retryable skip as a held row,
      // never `database error 55P03` naming the agent's line as the fault.
      if (isRetryableContention(err) || isLockNotAvailable(err)) {
        raced.push({
          index, transaction_id: txId, reason: 'locked by another request — retry',
        });
        continue;
      }
      // WP2 row 12: a period that closed (or went busy) between the partition's probe and this post is the same fact
      // the probe reports for a line it sees closed: a skip, with the refusal's own text. The line's savepoint has
      // rolled back anything it wrote.
      if (isLineSkipRefusal(err)) {
        raced.push({ index, transaction_id: txId, reason: err.message });
        continue;
      }
      // NEVER err.message verbatim: the registry renders this text, and a pg
      // error's message names tables, columns and constraints.
      throw new BulkAllocationLineError(index, txId, safeLineDetail(err));
    }
  }

  return { lines, raced, vatCoerced };
}
