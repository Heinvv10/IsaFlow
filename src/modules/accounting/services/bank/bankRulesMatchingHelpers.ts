/**
 * Bank Rules Matching Helpers — pure helpers used by bankRulesMatchingService.
 * Kept separate to keep the main service file under the 300-line cap.
 */

import { sql } from '@/lib/neon';
import { getSystemAccountId } from '../gl/systemAccountResolver';
import type { JournalLineInput } from '../../types/gl.types';

export type RuleAllocType = 'account' | 'supplier' | 'customer';

// PeriodStatus and getPeriodStatusForDate encode a GL rule, so they live in
// the GL module. Re-exported here because the bank-rules call sites (and their
// tests) have always imported them from this file.
export type { PeriodStatus } from '../gl/periodStatusService';
export { getPeriodStatusForDate } from '../gl/periodStatusService';

/**
 * Escape the LIKE metacharacters a rule's own pattern may contain.
 *
 * `match_pattern` is a literal the operator typed, not a pattern language they
 * were offered. Unescaped, `_` is ILIKE's single-character wildcard, so a rule
 * keyed on `SALARY_JAN` also claims `SALARYXJAN` and `exact` is not exact; `%`
 * matches any run of characters, so `50% OFF` claims `50ANYTHING OFF`.
 * `applyRules` auto-posts a journal for every row the match returns, so an
 * over-match is a posted misallocation rather than a display glitch.
 *
 * Backslash is ILIKE's default escape character, so escaping it first (before
 * the two wildcards) is what makes a literal backslash in the pattern stay one.
 */
function escapeLikeLiteral(matchPattern: string): string {
  return matchPattern.replace(/[\\%_]/g, ch => `\\${ch}`);
}

/** Convert rule match type to SQL ILIKE pattern. */
export function toSqlPattern(matchType: string, matchPattern: string): string {
  const lit = escapeLikeLiteral(matchPattern);
  switch (matchType) {
    case 'contains':    return `%${lit}%`;
    case 'starts_with': return `${lit}%`;
    case 'ends_with':   return `%${lit}`;
    case 'exact':       return lit;
    default:            return `%${lit}%`;
  }
}

/**
 * How many candidates one rule may process in a single run.
 *
 * Each candidate takes a row lock that is held to the end of the request, so an
 * unbounded match set means an unbounded number of locked rows in one
 * transaction — a rule matching every line of a large import would block the
 * whole account for the duration. Capped, the run does 500 and reports that it
 * stopped; a re-run picks up the rest.
 */
export const MAX_RULE_CANDIDATES = 500;

/** The lines of one upload, without those the amount check marked `noAutoPost`. */
export interface BatchScope { batchId: string; except: string[] }

/**
 * Find still-imported bank transactions that match a rule's pattern.
 *
 * Fetches one row past the cap so the caller can tell "exactly 500 matched"
 * from "500 processed, more waiting" — `applyRules` trims and reports it.
 */
export async function findMatchingTxs(
  companyId: string,
  bankAccountId: string,
  field: string,
  pattern: string,
  onlyBatch: BatchScope | null = null, // the pass after an upload takes that upload's lines only (bankBulkCommitRules)
): Promise<Record<string, unknown>[]> {
  const batchId = onlyBatch?.batchId ?? null;
  const except = onlyBatch?.except ?? [];
  if (field === 'description') {
    return (await sql`
      SELECT id, amount, transaction_date, description, reference
      FROM bank_transactions
      WHERE bank_account_id = ${bankAccountId}::UUID
        AND company_id = ${companyId}::UUID
        AND status = 'imported'
        AND feed_state = 'posted'
        AND matched_journal_line_id IS NULL
        AND (${batchId}::UUID IS NULL OR import_batch_id = ${batchId}::UUID)
        AND id <> ALL(${except}::UUID[])
        AND description ILIKE ${pattern}
      ORDER BY transaction_date
      LIMIT ${MAX_RULE_CANDIDATES + 1}
    `) as Record<string, unknown>[];
  }
  if (field === 'reference') {
    return (await sql`
      SELECT id, amount, transaction_date, description, reference
      FROM bank_transactions
      WHERE bank_account_id = ${bankAccountId}::UUID
        AND company_id = ${companyId}::UUID
        AND status = 'imported'
        AND feed_state = 'posted'
        AND matched_journal_line_id IS NULL
        AND (${batchId}::UUID IS NULL OR import_batch_id = ${batchId}::UUID)
        AND id <> ALL(${except}::UUID[])
        AND reference ILIKE ${pattern}
      ORDER BY transaction_date
      LIMIT ${MAX_RULE_CANDIDATES + 1}
    `) as Record<string, unknown>[];
  }
  return (await sql`
    SELECT id, amount, transaction_date, description, reference
    FROM bank_transactions
    WHERE bank_account_id = ${bankAccountId}::UUID
      AND company_id = ${companyId}::UUID
      AND status = 'imported'
      AND feed_state = 'posted'
      AND matched_journal_line_id IS NULL
      AND (${batchId}::UUID IS NULL OR import_batch_id = ${batchId}::UUID)
      AND id <> ALL(${except}::UUID[])
      AND (description ILIKE ${pattern} OR reference ILIKE ${pattern})
    ORDER BY transaction_date
    LIMIT ${MAX_RULE_CANDIDATES + 1}
  `) as Record<string, unknown>[];
}

export interface BuildLinesArgs {
  allocType: RuleAllocType;
  totalAmount: number;
  netAmount: number;
  vatAmount: number;
  hasVat: boolean;
  vatAccountKey: 'vat_input' | 'vat_output';
  vatType: 'standard' | 'zero_rated' | 'exempt' | undefined;
  isDeposit: boolean;
  bankGlAccountId: string;
  ruleGlAccountId: string | null;
  apAccountId: string | null;
  arAccountId: string | null;
  entryDesc: string;
  companyId: string;
}

/** Build the journal lines for a single auto-create rule match. */
export async function buildAutoCreateLines(args: BuildLinesArgs): Promise<JournalLineInput[]> {
  const {
    allocType, totalAmount, netAmount, vatAmount, hasVat, vatAccountKey, vatType,
    isDeposit, bankGlAccountId, ruleGlAccountId, apAccountId, arAccountId, entryDesc, companyId,
  } = args;
  const vatLine = async () => {
    const id = await getSystemAccountId(vatAccountKey, companyId);
    return { glAccountId: id, debit: 0, credit: 0, description: 'VAT @ 15%', vatType: 'standard' as const };
  };
  // `isDeposit` reached this function and only the `account` arm below used it.
  // The supplier arm always emitted the PAYMENT direction and the customer arm
  // always the RECEIPT direction, so a refund posted as its own opposite and
  // the bank moved the wrong way by twice the line — the same defect
  // `allocateTransaction` carried, on the one path with no human in the loop.
  // `findMatchingTxs` filters on account, status and an ILIKE and has no sign
  // filter, so any rule that matches a name matches its refunds too.
  if (allocType === 'supplier') {
    const lines: JournalLineInput[] = isDeposit
      ? [
        { glAccountId: bankGlAccountId, debit: totalAmount, credit: 0, description: entryDesc },
        { glAccountId: apAccountId!, debit: 0, credit: netAmount, description: entryDesc, vatType },
      ]
      : [
        { glAccountId: apAccountId!, debit: netAmount, credit: 0, description: entryDesc, vatType },
        { glAccountId: bankGlAccountId, debit: 0, credit: totalAmount, description: entryDesc },
      ];
    if (hasVat) {
      // A refund REVERSES the input tax the purchase claimed, so the same
      // vat_input account is credited rather than debited. The key itself is
      // already alloc-type-derived upstream (bankRuleAutoPostLine).
      if (isDeposit) lines.push({ ...await vatLine(), credit: vatAmount });
      else lines.splice(1, 0, { ...await vatLine(), debit: vatAmount });
    }
    return lines;
  }
  if (allocType === 'customer') {
    const lines: JournalLineInput[] = isDeposit
      ? [
        { glAccountId: bankGlAccountId, debit: totalAmount, credit: 0, description: entryDesc },
        { glAccountId: arAccountId!, debit: 0, credit: netAmount, description: entryDesc, vatType },
      ]
      : [
        { glAccountId: arAccountId!, debit: netAmount, credit: 0, description: entryDesc, vatType },
        { glAccountId: bankGlAccountId, debit: 0, credit: totalAmount, description: entryDesc },
      ];
    if (hasVat) {
      if (isDeposit) lines.push({ ...await vatLine(), credit: vatAmount });
      else lines.splice(1, 0, { ...await vatLine(), debit: vatAmount });
    }
    return lines;
  }
  if (isDeposit) {
    const lines: JournalLineInput[] = [
      { glAccountId: bankGlAccountId, debit: totalAmount, credit: 0, description: entryDesc },
      { glAccountId: ruleGlAccountId!, debit: 0, credit: netAmount, description: entryDesc, vatType },
    ];
    if (hasVat) lines.splice(1, 0, { ...await vatLine(), credit: vatAmount });
    return lines;
  }
  const lines: JournalLineInput[] = [
    { glAccountId: ruleGlAccountId!, debit: netAmount, credit: 0, description: entryDesc, vatType },
    { glAccountId: bankGlAccountId, debit: 0, credit: totalAmount, description: entryDesc },
  ];
  if (hasVat) lines.splice(1, 0, { ...await vatLine(), debit: vatAmount });
  return lines;
}
