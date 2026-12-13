/**
 * Bank bulk "Change VAT" (docs/design/bank-bulk-change-vat.md): change the VAT code of up to 25 ALREADY-POSTED
 * statement lines. Callers: pages/api/accounting/bank-transactions-change-vat.ts and MCP bulk_change_bank_vat.
 *
 * Per line: decideChangeVat (pure, bankBulkChangeVatEligibility) says change / no change / skip(reason) from facts
 * read up front; a line to change goes to reallocateReconciledTransaction in mode 'allocated', which locks the line,
 * re-checks its shape, runs the step-2 reversal controls (agentReversalRefusal, assertMayReverse), posts the new
 * journal (same contra account, description and dimensions, the new VAT code) and reverses the old one, BOTH on the
 * original entry date (refused, never rolled), keeps the bank leg identical, clears the review stamp so the line
 * returns to New, and writes the reallocation audit row (plus auditedReversal under enforcement).
 *
 * PER-LINE ISOLATION (decided): each line runs in its own savepoint. A refused or failed line is rolled back alone and
 * reported as skipped with its reason; the lines before and after it stand. Lines run in id order (the canonical lock
 * order); a held line waits at most the flow lock budget and is then skipped as busy.
 *
 * DRY RUN: the identical call inside an always-rolled-back savepoint (inRolledBackSavepoint), so the preview meets
 * every check the live call meets and keeps nothing.
 */
import { withSavepoint } from '@/lib/neon';
import { log } from '@/lib/logger';
import type { PostingActorOpts } from '../gl/journalEntryMeta';
import { logAuditOrThrow } from '../core/auditTrailService';
import { inRolledBackSavepoint } from '../core/rolledBackSavepoint';
import { BankRequestRefusal } from './bankRequestRefusal';
import { BankReallocationRefusal } from './bankReallocationGuards';
import { BankControlError } from './bankControlRefusal';
import { reallocateReconciledTransaction } from './bankReallocationService';
import { isTypedRefusal, refusalReason } from './bankBulkAcceptRefusals';
import { loadChangeVatContext, loadChangeVatFacts } from './bankBulkChangeVatFacts';
import {
  BULK_CHANGE_VAT_MAX_LINES, decideChangeVat, isChangeVatCode, vatDeltaOf, type ChangeVatCode,
} from './bankBulkChangeVatEligibility';

export interface ChangedLine {
  id: string; fromVatCode: ChangeVatCode; toVatCode: ChangeVatCode; entryDate: string; amount: number;
  /** Output VAT (money in) or input VAT (money out) raised (+) or removed (-). */
  vatDelta: number;
  originalJournalEntryId: string; newJournalEntryId: string | null; reversalJournalEntryId: string | null;
  /** Set when the caller's VAT guard (MCP) changed the code asked for. */
  vatCoerced?: { from: string; to: string; reason: string };
}

export interface BulkChangeVatResult {
  dryRun: boolean;
  toVatCode: ChangeVatCode;
  changed: ChangedLine[];
  unchanged: Array<{ id: string; reason: string }>;
  skipped: Array<{ id: string; reason: string }>;
  totals: { outputVatDelta: number; inputVatDelta: number };
}

export interface BulkChangeVatOpts extends PostingActorOpts {
  dryRun?: boolean;
  /** The journal each line was previewed on (id -> journal id): a line on another journal now is skipped as changed. */
  expectedJournals?: Record<string, string>;
  /** MCP only: the unattended VAT guard (allocationVatGuard.resolveLineVatCode). The screen posts as asked. */
  vatCodeFor?: (txId: string, glAccountId: string, code: ChangeVatCode) => Promise<{ code: string; coerced?: ChangedLine['vatCoerced'] }>;
}

const LINE_SAVEPOINT = 'bank_change_vat_line';
const CHANGED_SINCE_PREVIEW = 'This line changed since the preview (it is on another journal now). Preview again.';

/** A per-line refusal, as the person should read it; an untyped error is the generic fault (logged at error level). */
function reasonOf(companyId: string, txId: string, err: unknown): string {
  if (err instanceof BankReallocationRefusal || err instanceof BankControlError) return err.message;
  if (!isTypedRefusal(err)) log.error('Bulk Change VAT could not change a line', { companyId, txId, error: err }, 'bank-change-vat');
  return refusalReason(err);
}

/** Refused before anything is read or written: the cap, an empty or malformed list, an unknown code. */
function assertRequest(ids: readonly string[], toVatCode: unknown): asserts toVatCode is ChangeVatCode {
  if (!isChangeVatCode(toVatCode)) {
    throw new BankRequestRefusal('Unknown VAT code: use one of none, standard, zero_rated or exempt. Nothing was changed.');
  }
  if (ids.length === 0) throw new BankRequestRefusal('Select at least one transaction.');
  if (ids.length > BULK_CHANGE_VAT_MAX_LINES) {
    throw new BankRequestRefusal(`At most ${BULK_CHANGE_VAT_MAX_LINES} transactions per request (got ${ids.length}). `
      + 'Send them in batches. Nothing was changed.');
  }
}

export async function bulkChangeVat(
  companyId: string, userId: string, ids: readonly string[], toVatCode: unknown, opts: BulkChangeVatOpts = {},
): Promise<BulkChangeVatResult> {
  const unique = [...new Set(ids.map((id) => id.toLowerCase()))].sort();
  assertRequest(unique, toVatCode);
  if (!opts.dryRun) return run(companyId, userId, unique, toVatCode, opts);
  let preview: BulkChangeVatResult | null = null;
  await inRolledBackSavepoint('bank_change_vat_dry_run', async () => {
    preview = await run(companyId, userId, unique, toVatCode, opts);
  });
  if (preview === null) throw new Error('bulk Change VAT dry run produced no result');
  return preview;
}

async function run(
  companyId: string, userId: string, ids: string[], toVatCode: ChangeVatCode, opts: BulkChangeVatOpts,
): Promise<BulkChangeVatResult> {
  const facts = await loadChangeVatFacts(companyId, ids);
  const ctx = await loadChangeVatContext(companyId, [...facts.values()].map((f) => f.transactionDate));
  const result: BulkChangeVatResult = {
    dryRun: opts.dryRun === true, toVatCode, changed: [], unchanged: [], skipped: [],
    totals: { outputVatDelta: 0, inputVatDelta: 0 },
  };
  const actor: PostingActorOpts = {
    ...(opts.postingAgent === undefined ? {} : { postingAgent: opts.postingAgent }),
    ...(opts.actorType === undefined ? {} : { actorType: opts.actorType }),
    ...(opts.actorTokenJti === undefined ? {} : { actorTokenJti: opts.actorTokenJti }),
  };

  for (const id of ids) {
    const f = facts.get(id);
    if (!f) { result.skipped.push({ id, reason: 'Not found.' }); continue; }
    const decision = decideChangeVat(f, toVatCode, ctx);
    if (decision.outcome === 'skip') { result.skipped.push({ id: f.id, reason: decision.reason }); continue; }
    if (decision.outcome === 'no_change') { result.unchanged.push({ id: f.id, reason: decision.reason }); continue; }
    const expected = opts.expectedJournals?.[f.id] ?? opts.expectedJournals?.[id];
    if (expected && expected.toLowerCase() !== decision.journalId.toLowerCase()) {
      result.skipped.push({ id: f.id, reason: CHANGED_SINCE_PREVIEW });
      continue;
    }
    const { contra } = decision;
    try {
      const done = await withSavepoint(LINE_SAVEPOINT, async () => {
        const guarded = opts.vatCodeFor ? await opts.vatCodeFor(f.id, contra.glAccountId, toVatCode) : { code: toVatCode };
        const posted = isChangeVatCode(guarded.code) ? guarded.code : 'none';
        const r = await reallocateReconciledTransaction(companyId, f.id, userId,
          { kind: 'account', glAccountId: contra.glAccountId }, {
            ...actor, expectedJournalEntryId: decision.journalId, autoApply: 'none', vatType: posted,
            dims: {
              ...(contra.cc1Id ? { cc1Id: contra.cc1Id } : {}), ...(contra.cc2Id ? { cc2Id: contra.cc2Id } : {}),
              ...(contra.buId ? { buId: contra.buId } : {}),
            },
            mode: 'allocated', dryRun: opts.dryRun === true,
            ...(f.journal?.description ? { description: f.journal.description } : {}),
          });
        return { r, posted, coerced: guarded.coerced };
      });
      if (done.r.outcome === 'nothing_changed') {
        result.unchanged.push({ id: f.id, reason: 'Already on that VAT code after the VAT guard; nothing was posted.' });
        continue;
      }
      const vatDelta = vatDeltaOf(f.amount, decision.currentCode, done.posted);
      if (f.amount >= 0) result.totals.outputVatDelta += vatDelta;
      else result.totals.inputVatDelta += vatDelta;
      result.changed.push({
        id: f.id, fromVatCode: decision.currentCode, toVatCode: done.posted, entryDate: done.r.entryDate, amount: f.amount,
        vatDelta, originalJournalEntryId: done.r.originalJournalEntryId, newJournalEntryId: done.r.newJournalEntryId,
        reversalJournalEntryId: done.r.reversalJournalEntryId, ...(done.coerced ? { vatCoerced: done.coerced } : {}),
      });
    } catch (err) {
      result.skipped.push({ id: f.id, reason: reasonOf(companyId, f.id, err) });
    }
  }
  result.totals.outputVatDelta = Math.round(result.totals.outputVatDelta * 100) / 100;
  result.totals.inputVatDelta = Math.round(result.totals.inputVatDelta * 100) / 100;
  if (result.changed.length > 0) await auditBatch(companyId, userId, result);
  log.info(result.dryRun ? 'Bulk Change VAT dry run (rolled back)' : 'Bulk Change VAT', {
    companyId, toVatCode, changed: result.changed.length, unchanged: result.unchanged.length,
    skipped: result.skipped.length,
  }, 'bank-change-vat');
  return result;
}

/** One audit row per call naming the batch; each line has its own reallocation row too. */
async function auditBatch(companyId: string, userId: string, r: BulkChangeVatResult): Promise<void> {
  await logAuditOrThrow({
    companyId, userId, action: 'update', entityType: 'bank_transaction', entityId: r.changed[0]!.id,
    changes: {
      fields: [],
      metadata: {
        operation: 'bulk_change_vat', toVatCode: r.toVatCode, changed: r.changed.map((c) => c.id).join(','),
        changedCount: String(r.changed.length), unchangedCount: String(r.unchanged.length),
        skippedCount: String(r.skipped.length), skipped: r.skipped.map((s) => s.id).join(','),
        outputVatDelta: String(r.totals.outputVatDelta), inputVatDelta: String(r.totals.inputVatDelta),
      },
    },
  });
}
