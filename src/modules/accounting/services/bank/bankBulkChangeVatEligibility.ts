/**
 * Bank bulk "Change VAT" (docs/design/bank-bulk-change-vat.md): which posted statement lines may have their VAT code
 * changed, and why the others are skipped. PURE: every fact is read by bankBulkChangeVatFacts, so the dry run (preview)
 * and the live call decide on the same function. The reallocation it hands a line to (bankReallocationService, mode
 * 'allocated') re-checks the shape under the line's lock, so a fact that moved after the read is refused there.
 *
 * Hein's decisions (2026-12-13): a line in a filed or VAT-locked period is skipped with the period named, never rolled
 * forward; after the change the line keeps its allocation but loses its review stamp (back to New). A RECONCILED line
 * is skipped: clearing its stamp would leave a completed reconciliation holding an unreviewed line (migration 980:
 * completion requires every line reviewed), and a reconciled line never shows on the New tab (bankTxTabCond), so the
 * re-check the cleared stamp asks for could not happen.
 */
import { canonicalSubtype } from '../gl/accountSubtypes';
import { VAT_TAX_SUBTYPES } from '../reports/vatBoxBasis';
import { SPLIT_ALLOCATION_NAME } from './splitJournalDocuments';
import { ALLOCATION_VAT_CODES } from './bankVatCodes';

/** The four codes a bank allocation can post (bankVatCodes.ALLOCATION_VAT_CODES). */
export type ChangeVatCode = (typeof ALLOCATION_VAT_CODES)[number];

/** At most this many lines per call: each changed line posts two journals under the journal-number lock. */
export const BULK_CHANGE_VAT_MAX_LINES = 25;

export interface ChangeVatJournalLine {
  lineId: string; glAccountId: string; subtype: string | null; vatType: string | null;
  cc1Id: string | null; cc2Id: string | null; buId: string | null;
}

export interface ChangeVatLineFacts {
  id: string;
  status: string | null;
  feedState: string | null;
  allocationType: string | null;
  allocatedEntityName: string | null;
  provisionalJeId: string | null;
  counterpartyAccountId: string | null;
  transferJournalEntryId: string | null;
  reconciliationId: string | null;
  matchedLineId: string | null;
  transactionDate: string;
  amount: number;
  journal: {
    id: string; entryDate: string; description: string | null; status: string;
    /** A live supplier/customer payment or payment batch is booked on it: the line settles documents. */
    hasDocuments: boolean;
    lines: ChangeVatJournalLine[];
  } | null;
}

export interface ChangeVatContext {
  vatLocks: Array<{ periodStart: string; periodEnd: string }>;
  /** getPeriodStatusForDate per transaction date: 'open', 'closed', 'locked' or 'no_period'. */
  periodStatus: Map<string, string>;
}

export type ChangeVatDecision =
  | { outcome: 'skip'; reason: string }
  | { outcome: 'no_change'; reason: string; currentCode: ChangeVatCode }
  | { outcome: 'change'; currentCode: ChangeVatCode; journalId: string; contra: ChangeVatJournalLine };

export const VAT_CODE_LABEL: Readonly<Record<ChangeVatCode, string>> = {
  none: 'No VAT', standard: 'Standard 15%', zero_rated: 'Zero-Rated', exempt: 'Exempt',
};

export function isChangeVatCode(v: unknown): v is ChangeVatCode {
  return typeof v === 'string' && (ALLOCATION_VAT_CODES as readonly string[]).includes(v);
}

/** A posted base leg's code as the allocation wrote it: no vat_type (or anything else) is No VAT. */
export function normaliseVatCode(v: string | null | undefined): ChangeVatCode {
  return v === 'standard' || v === 'zero_rated' || v === 'exempt' ? v : 'none';
}

const isVatTaxLine = (l: ChangeVatJournalLine): boolean =>
  (VAT_TAX_SUBTYPES as readonly string[]).includes(canonicalSubtype(l.subtype) ?? '');

export const SKIP = {
  pendingFeed: 'This is a pending bank feed row; it is not posted yet.',
  notPosted: 'This line is not allocated yet, so there is no posted VAT to change. Set the VAT on the row and allocate it.',
  excluded: 'This line is excluded, so there is no posted VAT to change.',
  sage: 'This line was reconciled in the Sage import (no reconciliation in this app holds it), so it cannot be changed here.',
  reconciled: 'This line is on a completed bank reconciliation. Changing its VAT clears its review stamp, but a completed '
    + 'reconciliation may only hold reviewed lines and a reconciled line never returns to New Transactions. Reopen the '
    + 'reconciliation first, then change the VAT.',
  session: 'This line is in a bank reconciliation session. Unmatch it on the reconciliation screen (or cancel the session) first.',
  provisional: 'This line is tied to a provisional journal; it cannot be changed here.',
  matched: 'This line is matched to an existing journal, not allocated by one; changing it would reverse that journal.',
  transfer: 'This line is a transfer between bank accounts; transfers carry no VAT.',
  split: 'This line is a split allocation; change the VAT on a split by undoing it and splitting it again.',
  settlement: 'This line settles supplier or customer documents (a payment or receipt); VAT belongs on the invoice or bill, not the payment.',
  noJournal: 'This line has no posted journal behind it. Contact support.',
  notSingleAccount: 'This line\'s journal is not a single-account allocation, so its VAT cannot be changed in bulk.',
} as const;

/** The decision for one line. Pure. */
export function decideChangeVat(f: ChangeVatLineFacts, toCode: ChangeVatCode, ctx: ChangeVatContext): ChangeVatDecision {
  const skip = (reason: string): ChangeVatDecision => ({ outcome: 'skip', reason });
  if (f.feedState !== 'posted') return skip(SKIP.pendingFeed);
  const status = f.status ?? '';
  if (status === 'reconciled') return skip(f.reconciliationId ? SKIP.reconciled : SKIP.sage);
  if (status === 'provisional' || f.provisionalJeId) return skip(SKIP.provisional);
  if (status === 'excluded') return skip(SKIP.excluded);
  if (status === 'matched') return skip(SKIP.matched);
  if (status !== 'allocated') return skip(SKIP.notPosted);
  if (f.reconciliationId) return skip(SKIP.session);
  if (f.allocationType === 'transfer' || f.counterpartyAccountId || f.transferJournalEntryId) return skip(SKIP.transfer);
  if (f.allocatedEntityName === SPLIT_ALLOCATION_NAME) return skip(SKIP.split);
  if (f.allocationType === 'supplier' || f.allocationType === 'customer') return skip(SKIP.settlement);
  if (!f.allocationType) return skip(SKIP.matched);
  const j = f.journal;
  if (!j || j.status !== 'posted' || !f.matchedLineId) return skip(SKIP.noJournal);
  if (j.hasDocuments) return skip(SKIP.settlement);
  const contras = j.lines.filter((l) => l.lineId !== f.matchedLineId && !isVatTaxLine(l));
  if (contras.length !== 1) return skip(SKIP.notSingleAccount);
  const contra = contras[0]!;
  const currentCode = normaliseVatCode(contra.vatType);
  if (currentCode === toCode) {
    return { outcome: 'no_change', reason: `Already ${VAT_CODE_LABEL[toCode]}.`, currentCode };
  }
  if (j.entryDate !== f.transactionDate) {
    return skip(`This line's journal is dated ${j.entryDate} but the statement line ${f.transactionDate}; the change `
      + 'could not keep the original date.');
  }
  const period = ctx.periodStatus.get(f.transactionDate) ?? 'no_period';
  if (period !== 'open') {
    return skip(`The fiscal period covering ${f.transactionDate} is ${period === 'no_period' ? 'missing' : 'closed or locked'}. `
      + 'The change keeps the original date and never moves it: reopen the period first.');
  }
  const lock = ctx.vatLocks.find((l) => l.periodStart <= f.transactionDate && l.periodEnd >= f.transactionDate);
  if (lock) {
    return skip(`This line is in the VAT period ${lock.periodStart} to ${lock.periodEnd}, which is locked because its `
      + 'VAT201 has been filed. The change is never rolled into a later period: an owner or admin can unlock the period '
      + 'if the return is being amended.');
  }
  return { outcome: 'change', currentCode, journalId: j.id, contra };
}

/** The VAT the change raises (+) or removes (-) on one line: 15/115 of the gross for Standard, nothing otherwise. */
export function vatDeltaOf(amount: number, from: ChangeVatCode, to: ChangeVatCode): number {
  const vat = (code: ChangeVatCode) => (code === 'standard' ? Math.abs(amount) * 15 / 115 : 0);
  return Math.round((vat(to) - vat(from)) * 100) / 100;
}
