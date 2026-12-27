/**
 * The bulk statement commit's optional rule pass (`applyBankRules`), moved out of
 * pages/api/accounting/bank-transactions-bulk-commit.ts for its line cap, unchanged.
 */
import { log } from '@/lib/logger';
import { withSavepoint } from '@/lib/neon';
import { applyRules as applyBankRulesService } from './bankRulesService';

/**
 * The rule pass after one file's lines are imported, over the lines of that file's batch only, less those the amount
 * check marked `noAutoPost`: it posts without anyone
 * choosing a line, so lines of other imports wait for a rules run a person starts. A batch's stored balance does not
 * tell which files the amount check passed, so it cannot pick them. A failure is logged and swallowed: the import lands.
 */
export async function applyRulesAfterBulkFile(
  companyId: string, bankAccountId: string, userId: string, filename: string, batchId: string, except: string[] = [],
): Promise<{ applied: number; skippedLocked: number; notes: string[] }> {
  try {
    // In a savepoint: this catch swallows a rule-pass failure so the import still lands, and withAuth COMMITs
    // the 200 — without it the lines the pass posted before it failed were committed behind `appliedRules: 0`.
    // A line held by a peer (e.g. the journal number lock past its 5 s bound) is not a failure: applyRules skips
    // it and counts it in `autoPostSkippedLocked`, which reaches the response below.
    const ruleResult = await withSavepoint('bulk_commit_rules', () => applyBankRulesService(
      companyId,
      bankAccountId,
      userId,
      undefined,
      { batchId, except },
    ));
    const left = ruleResult.autoPostLeftForNextRun ?? 0;
    return {
      applied: ruleResult.applied, skippedLocked: ruleResult.autoPostSkippedLocked ?? 0,
      notes: left > 0 ? [`${ruleResult.applied} categorised by the bank rules, ${left} left: run the rules again on this account.`] : [],
    };
  } catch (err) {
    log.warn('Failed to apply bank rules after bulk commit file', {
      error: err, filename,
    }, 'accounting-api');
    return { applied: 0, skippedLocked: 0, notes: [] };
  }
}
