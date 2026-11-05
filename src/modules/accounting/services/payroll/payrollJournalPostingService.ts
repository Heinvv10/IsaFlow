/**
 * Payroll Journal Posting Service
 * Posts (and reverses) a balanced GL journal entry for an approved payroll run.
 *
 * The journal ITSELF is built by `payrollJournalBuilder#buildPayrollJournalPlan`,
 * which this service and `post_payroll_journal`'s dry run share. That split is
 * load-bearing: a preview that derived the journal separately would be free to
 * disagree with what actually posts, and a dry run that greenlights a call the
 * live path refuses is worse than no dry run (docs/mcp/CONTRACTS.md §5, §6).
 * Read the builder for the balance formula and for why a deactivated target
 * account is reported rather than filtered.
 */

import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { log } from '@/lib/logger';
import { createJournalEntry } from '@/modules/accounting/services/gl/journalEntryCrudService';
import { postJournalEntry, reverseJournalEntry } from '@/modules/accounting/services/gl/journalEntryPostingService';
import type { JournalEntryCreateInput, JournalLineInput } from '@/modules/accounting/types/gl.types';
import { buildPayrollJournalPlan, type PayrollJournalPlan } from './payrollJournalBuilder';
import { assertPayRunApproved } from './payRunApprovalControl';
import { matchesApprovedPlanHash } from './payrollApprovalHash';
import { lockCompanyPayrollApprovals, lockPayrollRunHeader } from './payrollRunLock';

type Row = DbRow;

/** Blockers the poster answers with its own historical message, for callers that match on it. */
const BLOCKER_MESSAGES: Record<string, (detail: string) => string> = {
  missing_gl_accounts: (d) => d,
  missing_other_deductions_account: (d) => d,
  run_not_approved: (d) => d,
  unbalanced: (d) => d,
};

// ── postPayrollRunJournal ────────────────────────────────────────────────────

/**
 * Posts the payroll journal for an approved run and stamps the run header with
 * the entry id. Idempotent: a run that already carries a journal returns that
 * id without writing.
 *
 * `opts.postingAgent` travels through to `createJournalEntry` so an MCP posting
 * is stamped `mcp:<tool>:v1` rather than falling back to `defaultHumanMeta`,
 * which would label agent work as human and hide it from `list_agent_postings`.
 * Omitted by the UI caller, which keeps human attribution.
 *
 * `opts.plan` is the plan to post instead of building one. approvePayrollRun
 * passes the plan its gate judged and its caller's hash described: a plan
 * rebuilt here could differ (a cost-centre mapping committed in between), and
 * would be posted under a hash that never described it (W3-01 breaker D).
 * post_payroll_journal passes the plan its preview reported. Either way the
 * plan — supplied or built here — is checked under the same locks approval
 * takes and must hash to the run's approved plan hash, so a mapping, account,
 * bank-role or cost-centre change since approval refuses rather than posting a
 * journal no one approved (lockedApprovedPlan). `opts.replacesJournalId` is the
 * journal approval unlinked, which its hash names; it does not loosen the lines.
 */
export async function postPayrollRunJournal(
  companyId: string,
  runId: string,
  userId: string,
  opts?: { postingAgent?: string; plan?: PayrollJournalPlan; replacesJournalId?: string | null },
): Promise<string> {
  // The run's header, locked FOR UPDATE (5s wait, then a retryable PayrollLoanLockTimeoutError, nothing written)
  // BEFORE the plan is read or the link judged: the idempotency lock of an MCP call covers one key only, so two
  // posts under different keys, or a post beside an approval, each saw a run with no journal and each posted one.
  // approvePayrollRun already holds these locks (same transaction, so this returns at once). Lock order: the
  // company approval lock, then the header (level 2 of payrollRunLock's order); no cycle is added.
  // Shared by UI approval, MCP recovery posting and every future payroll finaliser.
  const approved = await lockedApprovedPlan(companyId, runId, opts?.plan ?? null, opts?.replacesJournalId ?? null);
  if (!approved) throw new Error(`Payroll run ${runId} not found`);
  const { plan, header: locked } = approved;

  // Re-checked under the lock: a link the plan did not see (a plan built before the lock, or handed in by a caller
  // that did not hold it) means a peer posted first. Refused before anything is written.
  const linked = locked.journal_entry_id == null ? null : String(locked.journal_entry_id);
  if (linked !== null && linked !== plan.alreadyPostedJournalId) {
    throw new Error(`Payroll run ${runId} already carries journal ${linked} — it was posted by another request`);
  }

  // Already posted is not an error — the approval path re-runs on retry and
  // relies on this being a no-op.
  if (plan.alreadyPostedJournalId) {
    log.warn(
      'Payroll journal already posted — skipping duplicate',
      { runId, journalId: plan.alreadyPostedJournalId },
      'payrollJournal',
    );
    return plan.alreadyPostedJournalId;
  }

  const blocker = plan.blockers[0];
  if (blocker) {
    const render = BLOCKER_MESSAGES[blocker.code];
    throw new Error(render ? render(blocker.detail) : blocker.detail);
  }

  for (const advisory of plan.advisories) {
    log.warn('Payroll journal advisory', { runId, ...advisory }, 'payrollJournal');
  }

  const lines: JournalLineInput[] = plan.lines.map((l) => ({
    glAccountId: l.glAccountId as string,
    debit: l.debit,
    credit: l.credit,
    description: l.description,
    // The labour lines' cost centre (budgets by CC1 read it). Absent, not null, on the rest: JournalLineInput.cc1Id is optional.
    ...(l.cc1Id ? { cc1Id: l.cc1Id } : {}),
  }));

  // sourceDocumentId is the FK to captured_documents (OCR source). A payroll
  // run isn't a captured document — the reverse link is payroll_run_headers
  // .journal_entry_id, which we set below. Passing runId here violates the
  // gl_journal_entries → captured_documents FK on every approve.
  const input: JournalEntryCreateInput = {
    entryDate: plan.entryDate,
    description: plan.description,
    source: 'auto_payroll',
    lines,
  };

  // JournalEntryMeta.postingAgent is required, so build the meta only when a
  // caller supplied one; omitting it keeps createJournalEntry's human fallback.
  const entry = opts?.postingAgent
    ? await createJournalEntry(companyId, input, userId, { postingAgent: opts.postingAgent })
    : await createJournalEntry(companyId, input, userId);
  await postJournalEntry(companyId, entry.id, userId);

  // Only onto a run with no journal. The lock above makes a miss impossible under a request transaction; for a
  // caller with none (a script) the lock lapsed with its own statement, and this stops a second journal from
  // overwriting the first's link. Thrown, so a request rolls the journal just posted back.
  const stamped = (await sql`
    UPDATE payroll_run_headers
    SET journal_entry_id = ${entry.id}::uuid,
        updated_at       = NOW()
    WHERE id = ${runId}::uuid AND company_id = ${companyId}::uuid
      AND journal_entry_id IS NULL
    RETURNING id
  `) as Row[];
  if (!stamped[0]) {
    throw new Error(`Payroll run ${runId} already carries a journal — journal ${entry.id} was not linked to it`);
  }

  log.info(
    'Payroll journal posted',
    { companyId, runId, journalId: entry.id, entryDate: plan.entryDate, reference: plan.reference },
    'payrollJournal',
  );
  return entry.id;
}

/**
 * The plan to post: the company approval lock and the header lock first
 * (approvePayrollRun's order, re-entrant when approval already holds them),
 * then the clearance and the plan — the caller's, or one built under them. A
 * non-grandfathered run's plan must be the one its approval hashed; the plan
 * validated is the plan returned and posted.
 */
async function lockedApprovedPlan(
  companyId: string,
  runId: string,
  supplied: PayrollJournalPlan | null,
  replacesJournalId: string | null,
): Promise<{ plan: PayrollJournalPlan; header: Row } | null> {
  await lockCompanyPayrollApprovals(runId, companyId);
  const header = await lockPayrollRunHeader(runId, companyId);
  if (!header) return null;
  const plan = supplied ?? await buildPayrollJournalPlan(companyId, runId);
  if (!plan) return null;
  // A plan blocked for a reason of its own (a loan above pay, a run to
  // recalculate) is refused with that reason by the caller, before any write:
  // approval would not clear it, so "not approved" would send a person the wrong way.
  if (!plan.alreadyPostedJournalId && plan.blockers.some((b) => b.code !== 'run_not_approved')) return { plan, header };
  const clearance = await assertPayRunApproved(companyId, runId);
  if (clearance.grandfathered || plan.alreadyPostedJournalId) return { plan, header };
  const revision = header.approval_revision == null ? null : String(header.approval_revision);
  if (!clearance.planHash || !matchesApprovedPlanHash(plan, revision, clearance.planHash, replacesJournalId)) {
    throw new Error('This payroll run no longer matches the journal plan that was approved. Reopen and re-approve it before posting.');
  }
  return { plan, header };
}

// ── reversePayrollRunJournal ─────────────────────────────────────────────────

/**
 * Reverses the run's journal and clears the link. reverseJournalEntry's
 * payroll guard applies (payrollJournalReversalGuard): the run must have been
 * reopened — an approved or paid run's journal is refused. Clearing the link
 * is no longer what makes the run approvable again (approval judges the
 * journal by the ledger and replaces one that is out); it is kept so the
 * header does not point at a reversed journal.
 */

export async function reversePayrollRunJournal(
  companyId: string,
  runId: string,
  userId: string,
): Promise<string> {
  const headerRows = (await sql`
    SELECT id, status, journal_entry_id FROM payroll_run_headers
    WHERE id = ${runId}::uuid AND company_id = ${companyId}::uuid
  `) as Row[];

  if (headerRows.length === 0 || !headerRows[0]) {
    throw new Error(`Payroll run ${runId} not found`);
  }
  const hdr = headerRows[0];

  if (hdr.journal_entry_id == null) {
    log.warn('No journal entry to reverse for payroll run', { runId }, 'payrollJournal');
    return '';
  }

  const journalId = String(hdr.journal_entry_id);
  const reversalEntry = await reverseJournalEntry(companyId, journalId, userId);

  // Clear the journal_entry_id so the run can be re-posted after correction
  await sql`
    UPDATE payroll_run_headers
    SET journal_entry_id = NULL,
        updated_at       = NOW()
    WHERE id = ${runId}::uuid AND company_id = ${companyId}::uuid
  `;

  log.info('Payroll journal reversed', { companyId, runId, originalJournalId: journalId, reversalId: reversalEntry.id }, 'payrollJournal');
  return reversalEntry.id;
}
