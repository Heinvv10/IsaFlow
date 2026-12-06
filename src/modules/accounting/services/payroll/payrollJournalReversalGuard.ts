/**
 * What the generic journal reversal must refuse about a PAY RUN's journal.
 *
 * reverseJournalEntry (journal-entries-action, MCP reverse_journal_entry, any
 * service) knew nothing about pay runs, so it could (W3-01 round 5):
 *   · reverse the journal of an APPROVED run — the run stayed approved with
 *     nothing of it in the ledger;
 *   · reverse the REVERSAL of a run's journal — re-booking the old amounts
 *     beside the fresh journal an approval had since posted, the month twice.
 *
 * The rule, by what is in the ledger (payrollJournalChain):
 *   · the chain nets to zero → reversing its last journal would put the run's
 *     amounts back. Refused: to re-book a run, approve it again.
 *   · the chain is in force and the run that links it is approved or paid →
 *     refused: reopen the pay run first (a paid run cannot be reopened).
 *   · otherwise allowed — taking a reopened run's journal out, or taking out
 *     amounts that an older un-reversal put back.
 *
 * Under the run-header lock, then the chain's locks, in approval's order, so
 * the two cannot interleave: a reversal either finished before approval
 * judged the chain or waits until approval has committed and is judged here
 * against what approval left.
 *
 * Scope: journals posted by a pay run, and one rule for a SARS directive paid
 * outside payroll (applyTaxDirective, also source 'auto_payroll'): once its
 * chain nets to zero the payment is undone (cancel and re-apply follow from
 * that, taxDirectivePaidGuard), so reversing the reversal is refused rather
 * than re-booking a payment the directive no longer records (recognised by its
 * narrative). UIF-declaration journals are not judged. A salary bank file's creditor journal (wave 7 GC2: it clears
 * the garnishee payable when the file is confirmed) is refused outright: a confirmed file is final, so the payment it
 * records is too.
 */
import { RUN_KEYED_JOURNAL } from './payrollJournalDescription';
import { runOrderKeySql } from './payrollRunOrder';
import { sql } from '@/lib/neon';
import type { DbRow, TxSql } from '@/lib/neon';
import { MAX_CHAIN_JOURNALS, findChainRoot, lockJournalChain, readJournalChain } from './payrollJournalChain';
import { lockCompanyPayrollApprovals, lockPayrollRunHeader, withBoundedLockWait } from './payrollRunLock';
import { PayrollLoanLockTimeoutError } from './payrollRunLoanApplication';
import { GRANDFATHERED_PLAN_HASH } from './payRunApprovalAudit';
import { laterEtiJournalRefusal } from './etiPeriodGuard';

/** Raised before the reversal writes anything; its message is for the caller. */
export class PayrollJournalReversalRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PayrollJournalReversalRefusedError';
  }
}

/**
 * The guard's 5s wait for the run header or the journal's reversal chain ran
 * out: another request (an approve, a reopen, a calculation, another reversal)
 * is changing the run. Raised before anything is written; retryable. Its own
 * class — the loan-lock error it replaced said "being calculated" whoever held
 * the run (W3-01 round 6).
 */
export class PayrollRunBusyError extends Error {
  readonly code = 'PAYROLL_RUN_LOCK_TIMEOUT';
  constructor(runId: string) {
    super(`Payroll run ${runId} is being changed by another request — retry in a moment.`);
    this.name = 'PayrollRunBusyError';
  }
}

/** The description applyTaxDirective gives its journal ("SARS directive <number>"; journals posted before round 7 of #1656 also carry " — <employee>"). */
const DIRECTIVE_JOURNAL = /^SARS directive /;

/** The refusal for reversing a reversed directive payment's chain back into force, or null. */
async function directiveRevival(companyId: string, rootId: string, description: string, db: TxSql): Promise<string | null> {
  // By narrative, as a run's journal is (RUN_JOURNAL): the payment row may be gone (released when the
  // directive was paid again, taxDirectivePaidGuard).
  if (!DIRECTIVE_JOURNAL.test(description)) return null;
  const chain = await readJournalChain(companyId, rootId, db);
  if (!chain || chain.state !== 'out') return null;
  return `Journal ${chain.journals[0]!.entryNumber} paid a SARS directive outside payroll and has been reversed `
    + `(${chain.journals.map((j) => j.entryNumber).join(', ')} net to zero), so the payment is undone. Reversing its reversal is refused: `
    + 'to pay the directive again, apply it again.';
}

/** GC2: the journal is the creditor journal of a confirmed salary bank file (payroll_bank_files.creditor_journal_id). */
async function bankFileCreditorRefusal(companyId: string, rootId: string, db: TxSql): Promise<string | null> {
  const rows = (await db`
    SELECT f.action_date::text AS action_date FROM payroll_bank_files f
     WHERE f.company_id = ${companyId}::uuid AND f.creditor_journal_id = ${rootId}::uuid
  `) as DbRow[];
  if (!rows[0]) return null;
  return `This journal records the payment of garnishee creditors by a salary bank file the bank accepted (action date ${String(rows[0].action_date)}). `
    + 'A confirmed bank file is final, so its payment is not reversed here: correct a wrong payment with a manual journal.';
}

/** The reference a month's ETI journal carries (etiBooking.etiJournalReference): ETI-YYYY-MM. */
const ETI_REFERENCE = /^ETI-(\d{4})-(\d{2})$/;

/** Review round 5 ruling (adv M1+M2): an ETI journal is never reversed by hand; the rebook keeps it as declared. */
export const ETI_JOURNAL_REVERSAL_REFUSED =
  'ETI journals are rebooked automatically; to write off an ETI amount SARS won\'t pay, post a manual journal';

/**
 * An ETI journal (reference ETI-YYYY-MM) is refused outright (review round 5 ruling: the rebook would only post it
 * again). Hein ruling R-A (wave 5 ET): a directive payment's journal feeds its month's ETI carry, so it is not reversed
 * while a LATER month of the same ETI period has a run journal in force (etiPeriodGuard). Null otherwise.
 */
async function etiPeriodReversalRefusal(
  companyId: string, root: { description: string; entryDate: string; reference?: string | null },
): Promise<string | null> {
  if (ETI_REFERENCE.test(root.reference ?? '')) return ETI_JOURNAL_REVERSAL_REFUSED;
  if (!DIRECTIVE_JOURNAL.test(root.description)) return null;
  return laterEtiJournalRefusal(companyId, { year: Number(root.entryDate.slice(0, 4)), month: Number(root.entryDate.slice(5, 7)) });
}

/** The description a monthly regular run's journal carries (payrollJournalDescription). */
const RUN_JOURNAL = /^Payroll run (\d{4})-(\d{2})$/;

interface RunRef { id: string; status: string; linksRoot: boolean; planHash: string | null }

/**
 * The run this journal belongs to: the one linking it, else the run its description names (payrollJournalDescription):
 *  - "Payroll run 2026-05": the month's monthly regular run, never another run of that month (wave 6 FQb1);
 *  - "Payroll run 2026-05 <kind>, paid <date>" (wave 6 FQc, carried from review #1507 item 2): the run of that month of
 *    that kind (a weekly or fortnightly regular run, or an off-cycle bonus or termination run) paid on that date
 *    (run_date, else period_end). Two such runs on one pay date are both that description: the one first in pay order
 *    is judged (named limit; both are the same kind on the same day).
 */
async function payRunOf(companyId: string, rootId: string, description: string, db: TxSql): Promise<RunRef | null> {
  const period = RUN_JOURNAL.exec(description);
  const keyed = RUN_KEYED_JOURNAL.exec(description);
  const year = period ? Number(period[1]) : keyed ? Number(keyed[1]) : -1;
  const month = period ? Number(period[2]) : keyed ? Number(keyed[2]) : -1;
  const kind = keyed ? keyed[3]! : null;
  const rows = (await db`
    SELECT id, status, (journal_entry_id = ${rootId}::uuid) AS links_root, approved_plan_hash
      FROM payroll_run_headers h
     WHERE company_id = ${companyId}::uuid
       AND (journal_entry_id = ${rootId}::uuid
            OR (period_year = ${year} AND period_month = ${month}
                AND (CASE WHEN ${kind}::text IS NULL THEN run_kind = 'regular' AND pay_frequency = 'monthly'
                          ELSE COALESCE(run_date, period_end) = ${keyed ? keyed[4]! : null}::date
                           AND (CASE WHEN run_kind = 'off_cycle' THEN off_cycle_reason ELSE pay_frequency END) = ${kind}::text
                           AND NOT (run_kind = 'regular' AND pay_frequency = 'monthly') END)))
     ORDER BY (journal_entry_id = ${rootId}::uuid) DESC NULLS LAST, ${runOrderKeySql('h')}
     LIMIT 1
  `) as DbRow[];
  return rows[0] ? {
    id: String(rows[0].id), status: String(rows[0].status), linksRoot: rows[0].links_root === true,
    planHash: rows[0].approved_plan_hash == null ? GRANDFATHERED_PLAN_HASH : String(rows[0].approved_plan_hash),
  } : null;
}

async function judge(companyId: string, rootId: string, db: TxSql): Promise<string | null> {
  const chain = await readJournalChain(companyId, rootId, db);
  const root = chain?.journals[0];
  if (!chain || !root) return null;
  // First, before any run lookup: a creditor journal's description ("..., payroll 2026-11") can match a run key, and the
  // run branch would then let it be reversed on a reopened run (the payable opens while the order's balance counts it).
  const creditor = await bankFileCreditorRefusal(companyId, rootId, db);
  if (creditor) return creditor;
  const run = await payRunOf(companyId, rootId, root.description, db);
  if (!run) {
    return (await directiveRevival(companyId, rootId, root.description, db))
      ?? etiPeriodReversalRefusal(companyId, root);
  }
  const numbers = chain.journals.map((j) => j.entryNumber).join(', ');
  if (chain.broken) return brokenChain(numbers);

  if (chain.state === 'out') {
    return `Journal ${root.entryNumber} is a pay run's journal that has been reversed (${numbers} net to zero). `
      + 'Reversing its reversal would put the run\'s amounts back in the ledger beside any journal the run has posted since. '
      + 'To book the run again, approve the pay run — approval posts a fresh journal.';
  }
  if (chain.state === 'in_force' && run.linksRoot && (run.status === 'approved' || run.status === 'paid')) {
    return run.status === 'paid'
      ? `Journal ${root.entryNumber} is the journal of a PAID pay run, which cannot be reopened — its journal cannot be reversed here.`
      : `Journal ${root.entryNumber} is the journal of an approved pay run. Reopen the pay run first, then reverse its journal — `
        + 'otherwise the run stays approved with nothing in the ledger.';
  }
  return null;
}

const brokenChain = (numbers: string): string =>
  `This payroll journal's reversal links do not form a chain that ends (${numbers}): they loop, or run past ${MAX_CHAIN_JOURNALS} journals. `
  + 'It cannot be reversed here — the links need correcting first.';

/**
 * The refusal for reversing `entry`, or null. Read-only (no locks) — for a dry
 * run. The live path is refuseReversalAgainstPayRun, which asks the same
 * question under the locks.
 */
export async function payrollReversalRefusal(companyId: string, entry: { id: string; source?: string }): Promise<string | null> {
  if (entry.source !== 'auto_payroll') return null;
  const rootId = await findChainRoot(companyId, entry.id);
  return rootId ? judge(companyId, rootId, sql) : brokenChain(entry.id);
}

/**
 * Called by reverseJournalEntry before it claims the entry. Takes the run
 * header, then the chain (LOCK ORDER: payrollJournalChain), with a 5s wait,
 * and judges inside them. Throws PayrollJournalReversalRefusedError, or
 * PayrollRunBusyError when the wait runs out.
 */
export async function refuseReversalAgainstPayRun(
  companyId: string,
  entry: { id: string; source?: string },
): Promise<{ runId: string; planHash: string | null } | null> {
  if (entry.source !== 'auto_payroll') return null;
  // LOCK ORDER 1 first (payrollRunLock.ts; wave 5 ET review round 3): the R-A guard below and the ETI this reversal
  // rebooks afterwards (directiveEtiJournal) read the whole ETI period, so they are judged under the company approval
  // lock that approve, reopen, recalculate and a directive payment take first. Before the claim, so never after a row lock.
  await lockCompanyPayrollApprovals(null, companyId);
  const rootId = await findChainRoot(companyId, entry.id);
  if (!rootId) throw new PayrollJournalReversalRefusedError(brokenChain(entry.id));
  const chain = await readJournalChain(companyId, rootId);
  const root = chain?.journals[0];
  if (!root) return null;
  // First, before any run lookup (see judge): a confirmed file's creditor journal is never reversed, whatever run its description names.
  const creditor = await bankFileCreditorRefusal(companyId, rootId, sql);
  if (creditor) throw new PayrollJournalReversalRefusedError(creditor);
  const run = await payRunOf(companyId, rootId, root.description, sql);
  if (!run) {
    // No run lock to take: a directive payment's chain only ever goes from in force to out.
    const refusal = (await directiveRevival(companyId, rootId, root.description, sql))
      ?? await etiPeriodReversalRefusal(companyId, root);
    if (refusal) throw new PayrollJournalReversalRefusedError(refusal);
    return null;
  }

  try {
    await lockPayrollRunHeader(run.id, companyId);
    await withBoundedLockWait(run.id, (tx) => lockJournalChain(tx, companyId, rootId));
  } catch (err) {
    if (err instanceof PayrollLoanLockTimeoutError) throw new PayrollRunBusyError(run.id);
    throw err;
  }
  const refusal = await judge(companyId, rootId, sql);
  if (refusal) throw new PayrollJournalReversalRefusedError(refusal);
  return { runId: run.id, planHash: run.planHash };
}
