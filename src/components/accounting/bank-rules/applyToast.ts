/**
 * Helpers for the post-apply toast on the bank-rules page. Extracted so
 * useBankRules.ts stays under the 300-line cap. Uses the project-wide
 * `notify` utility (dark-theme styled, Lucide icons) for consistency with
 * the rest of the app.
 */
import { notify } from '@/utils/toast';

export interface ApplyResultParts {
  applied?: number;
  skipped?: number;
  autoPostRulesSkippedNoBankGl?: number;
  autoPostSkippedClosedPeriod?: number;
  autoPostSkippedNoPeriod?: number;
  autoPostSkippedVatLocked?: number;
  autoPostSkippedHeaderAccount?: number;
  autoPostSkippedRefundCeiling?: number;
  autoPostSkippedControlAccount?: number;
  autoPostSkippedUnknownVatCode?: number;
  autoPostRulesSkippedForeignContact?: number;
  autoPostSkippedRaced?: number;
  autoPostSkippedLocked?: number;
  autoPostTruncatedRules?: number;
  autoPostLeftForNextRun?: number;
  autoPostSkippedOwnBankContra?: number;
  autoPostSkippedDuplicateTransfer?: number;
  autoPostSkippedApprovalRequired?: number;
  autoPostSkippedSupplierMerged?: number;
  autoPostSupplierMergedRules?: Array<{ ruleName: string; supplierName: string; merged: boolean; survivorName: string | null; lines: number }>;
}

/** The banner's heading for those skips, by cause: merged into another supplier, deleted, or some of each (#1882 L-d). */
export function mergedRuleHeading(rules: ApplyResultParts['autoPostSupplierMergedRules'], skipped: number): string {
  const list = rules ?? [];
  // By merged_into_id (r.merged), never by whether the survivor's name could be read (fix-verify L2).
  const merged = list.some((r) => r.merged);
  const deleted = list.some((r) => !r.merged);
  const cause = merged && deleted ? 'names a supplier that was merged into another or deleted'
    : deleted ? 'names a supplier that was deleted' : 'names a supplier that was merged into another';
  return `${skipped} transaction${skipped > 1 ? 's were' : ' was'} skipped — the rule ${cause}.`;
}

/** One sentence per supplier rule that names a merged-away supplier: which rule, which supplier, where to re-point it (#1882 M1). */
export function mergedRuleSentences(rules: ApplyResultParts['autoPostSupplierMergedRules']): string[] {
  return (rules ?? []).map((r) => {
    const lines = `${r.lines} skipped`;
    if (!r.merged) return `${lines} (rule "${r.ruleName}" names ${r.supplierName}, which was deleted — edit the rule to name a live supplier)`;
    return r.survivorName
      ? `${lines} (rule "${r.ruleName}" names ${r.supplierName}, which was merged into ${r.survivorName} — edit the rule to name ${r.survivorName})`
      : `${lines} (rule "${r.ruleName}" names ${r.supplierName}, which was merged into another supplier — edit the rule to name that supplier)`;
  });
}

export interface ApplyToast {
  kind: 'success' | 'warn';
  message: string;
}

/**
 * Build the toast text for a "Run rules" / "auto-apply on create" outcome.
 * Centralised so create- and apply-paths emit consistent wording.
 *
 * Tone is `warn` when something silently dropped (auto-post rules skipped
 * because the bank account isn't GL-linked, or zero applied with non-zero
 * skips — races included) — surfacing only `applied` would mislead the user.
 * Otherwise `success` is used.
 */
export function buildApplyToast(parts: ApplyResultParts): ApplyToast {
  const applied = parts.applied ?? 0;
  const skippedClosed = parts.autoPostSkippedClosedPeriod ?? 0;
  const skippedNoPeriod = parts.autoPostSkippedNoPeriod ?? 0;
  const skippedVatLocked = parts.autoPostSkippedVatLocked ?? 0;
  const skippedHeader = parts.autoPostSkippedHeaderAccount ?? 0;
  const skippedRefund = parts.autoPostSkippedRefundCeiling ?? 0;
  const skippedControl = parts.autoPostSkippedControlAccount ?? 0;
  const skippedVatCode = parts.autoPostSkippedUnknownVatCode ?? 0;
  const noBankGl = parts.autoPostRulesSkippedNoBankGl ?? 0;
  const foreign = parts.autoPostRulesSkippedForeignContact ?? 0;
  const raced = parts.autoPostSkippedRaced ?? 0;
  const locked = parts.autoPostSkippedLocked ?? 0;
  const truncated = parts.autoPostTruncatedRules ?? 0;
  const left = parts.autoPostLeftForNextRun ?? 0;
  const ownBank = parts.autoPostSkippedOwnBankContra ?? 0;
  const duplicate = parts.autoPostSkippedDuplicateTransfer ?? 0;
  const approval = parts.autoPostSkippedApprovalRequired ?? 0;
  const supplierMerged = parts.autoPostSkippedSupplierMerged ?? 0;
  const bits: string[] = [`${applied} categorised`];
  if (skippedClosed > 0) bits.push(`${skippedClosed} skipped (closed period)`);
  if (skippedNoPeriod > 0) bits.push(`${skippedNoPeriod} skipped (no fiscal period)`);
  if (skippedVatLocked > 0) bits.push(`${skippedVatLocked} skipped (locked VAT period)`);
  if (skippedHeader > 0) bits.push(`${skippedHeader} skipped (the rule's account is a header with sub-accounts — point the rule at one of them)`);
  if (skippedControl > 0) bits.push(`${skippedControl} skipped (the rule's account is AP/AR control — set the rule's supplier or customer instead)`);
  if (skippedVatCode > 0) bits.push(`${skippedVatCode} skipped (the rule's VAT code is not one IsaFlow knows — edit the rule's VAT code)`);
  if (skippedRefund > 0) bits.push(`${skippedRefund} skipped (a refund larger than the contact's credit — allocate it by hand)`);
  if (noBankGl > 0) bits.push(`${noBankGl} auto-post rule${noBankGl > 1 ? 's' : ''} skipped (bank not GL-linked)`);
  if (foreign > 0) bits.push(`${foreign} auto-post rule${foreign > 1 ? 's' : ''} skipped (its supplier or customer is not in this company — set it again)`);
  if (raced > 0) bits.push(`${raced} skipped — allocated by another request`);
  if (locked > 0) bits.push(`${locked} skipped — locked by another request, retry`);
  if (ownBank > 0) bits.push(`${ownBank} skipped (the rule's account is this bank account itself — point it at the other bank)`);
  if (duplicate > 0) bits.push(`${duplicate} skipped (the transfer is already in the ledger — match the line to it)`);
  if (approval > 0) bits.push(`${approval} skipped (an approval rule holds it, or you imported the statement — allocate it by hand or have another member run the rules)`);
  if (supplierMerged > 0) bits.push(...mergedRuleSentences(parts.autoPostSupplierMergedRules));
  if (truncated > 0) bits.push(`${truncated} rule${truncated > 1 ? 's' : ''} hit the 500-transaction cap — run again`);
  if (left > 0) bits.push(`${left} line${left > 1 ? 's' : ''} left — run the rules again`);
  const message = bits.join(' · ');
  // Warn when something silently dropped: bank-not-GL-linked is always silent;
  // a no-op apply with any collateral skip (closed, no-period, no-bank-gl,
  // raced) is misleading without a louder cue. `no_period` is treated like
  // `closed_period` here — both are actionable but non-blocking, as is a race,
  // which simply means someone else got to the transaction first.
  const hasCollateral = skippedClosed > 0 || skippedNoPeriod > 0 || skippedVatLocked > 0 || skippedHeader > 0 || skippedRefund > 0 || skippedControl > 0 || skippedVatCode > 0
    || noBankGl > 0 || foreign > 0
    || raced > 0 || locked > 0 || truncated > 0 || left > 0 || ownBank > 0 || duplicate > 0 || approval > 0 || supplierMerged > 0;
  // A header, control-account, VAT-code, own-bank, foreign-contact or approval-held skip recurs on every run until it is dealt with: never a quiet success.
  const kind = noBankGl > 0 || skippedHeader > 0 || skippedControl > 0 || skippedVatCode > 0 || foreign > 0 || ownBank > 0 || approval > 0 || supplierMerged > 0
    || (applied === 0 && hasCollateral) ? 'warn' : 'success';
  return { kind, message };
}

/** Emit the toast using the project-standard notify util. */
export function emitApplyToast(headline: string, parts: ApplyResultParts): void {
  const t = buildApplyToast(parts);
  if (t.kind === 'success') notify.success(headline, t.message);
  else notify.warning(headline, t.message);
}

/**
 * A rule save the server HELD for approval (forensic-controls step 2: the
 * `bank_rule` switch) answers { status: 'pending_approval', changeId } —
 * nothing changed yet, so it must never read as "saved".
 */
export const isHeldForApproval = (data: unknown): boolean =>
  (data as { status?: unknown } | null)?.status === 'pending_approval';

export function notifyHeld(what: string): void {
  notify.warning('Held for approval — another member must approve it',
    `${what} takes effect once another member approves it under Pending changes on the Bank rules page.`);
}

/**
 * The toast for a rule created (not held) by POST /api/accounting/bank-rules,
 * which may have run the new rule at once. Returns the run's counts for the
 * page's banner when it categorised anything, else null.
 */
export function reportCreated(headline: string, data: Record<string, unknown> | undefined)
  : (ApplyResultParts & { applied: number; skipped: number }) | null {
  const n = (k: keyof ApplyResultParts) => Number(data?.[k] ?? 0);
  const parts = {
    applied: n('applied'), autoPostSkippedClosedPeriod: n('autoPostSkippedClosedPeriod'),
    autoPostSkippedNoPeriod: n('autoPostSkippedNoPeriod'), autoPostSkippedVatLocked: n('autoPostSkippedVatLocked'),
    autoPostRulesSkippedNoBankGl: n('autoPostRulesSkippedNoBankGl'), autoPostSkippedRaced: n('autoPostSkippedRaced'),
    autoPostSkippedLocked: n('autoPostSkippedLocked'), autoPostTruncatedRules: n('autoPostTruncatedRules'),
    autoPostLeftForNextRun: n('autoPostLeftForNextRun'),
    autoPostSkippedHeaderAccount: n('autoPostSkippedHeaderAccount'),
    autoPostSkippedRefundCeiling: n('autoPostSkippedRefundCeiling'),
    autoPostSkippedControlAccount: n('autoPostSkippedControlAccount'),
    autoPostRulesSkippedForeignContact: n('autoPostRulesSkippedForeignContact'),
    autoPostSkippedOwnBankContra: n('autoPostSkippedOwnBankContra'),
    autoPostSkippedDuplicateTransfer: n('autoPostSkippedDuplicateTransfer'),
    autoPostSkippedApprovalRequired: n('autoPostSkippedApprovalRequired'),
    autoPostSkippedSupplierMerged: n('autoPostSkippedSupplierMerged'),
  };
  const anythingToReport = Object.values(parts).reduce((sum, v) => sum + v, 0);
  const mergedRules = data?.autoPostSupplierMergedRules as ApplyResultParts['autoPostSupplierMergedRules'];
  if (anythingToReport > 0) emitApplyToast(headline, { ...parts, autoPostSupplierMergedRules: mergedRules });
  else notify.success(headline);
  return parts.applied > 0 ? { ...parts, autoPostSupplierMergedRules: mergedRules, skipped: 0 } : null;
}
