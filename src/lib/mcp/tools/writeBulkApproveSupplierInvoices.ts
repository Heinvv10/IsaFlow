/**
 * MCP write tool: approve and POST a whole set of supplier invoices (bills).
 *
 * `bulk_create_supplier_invoices` reloads a payables subledger 100 drafts at a
 * time; until now the only way to get those drafts into the ledger was one
 * `approve_supplier_invoice` call each. Velocity's ~2,200-bill rebuild is 22
 * create calls and was 2,200 approve calls.
 *
 * Every element posts DR Expense (per line) + DR VAT Input / CR Accounts
 * Payable and is irreversible except by a reversing entry, so this carries
 * `requiresPost`. The refuse/skip/throw contract, the per-element savepoint and
 * the pre-write partition all live in `bulkApproveRunner.ts` — read that first.
 *
 * Free to call: `approve_supplier_invoice` is `null` in TOOL_FLOW_OPERATIONS
 * ("already paid for at draft time"), and N x 0 is 0. If the single tool ever
 * gains a price this must become a per-element debit, not a flat one.
 */
import type { McpTool } from '../types';
import { sql, type DbRow } from '@/lib/neon';
import { approveSupplierInvoice } from '@/modules/accounting/services/ap/supplierInvoiceWorkflowService';
import { validateSystemAccounts } from '@/modules/accounting/services/gl/systemAccountResolver';
import { invoiceVatRefusals } from '@/modules/accounting/services/capture/capturedVatEvidence';
import { billHeaderRefusals } from '@/modules/accounting/services/ap/billHeaderAdds';
import { supplierInvoiceLineAccountRefusals } from '@/modules/accounting/services/ap/billLineAccountGuard';
import { mcpPostingOpts } from '../mcpActor';
import { SUPPLIER_INVOICE_APPROVE_REFUSED, mayApproveSupplierInvoices } from '@/modules/accounting/services/ap/billApprovePermission';
import { ApprovalRequiredError } from '@/modules/accounting/services/gl/approvalGate';
import { agentApprovalRefusals } from '@/modules/accounting/services/gl/approvalUnattended';
import { openBudgetGate, recordBudgetRefusal } from '@/modules/accounting/services/budgets/budgetCheck';
import { billBudgetDryRun } from '@/modules/accounting/services/ap/supplierInvoiceBudgetDryRun';
import { mayReadBudgetFigures } from './budgetFigures';
import { BudgetExceededError, type BudgetGate } from '@/modules/accounting/services/budgets/budgetCheckTypes';
import { SupplierPaymentRefusal } from '@/modules/accounting/services/ap/supplierPaymentRefusal';
import {
  type BulkApproveAdapter, type DocumentState, partitionDocuments, postPartitionedDocuments,
} from './bulkApproveRunner';
import {
  MAX_DOCUMENTS,
  nothingToApproveText,
  parseDocumentIds,
} from './bulkApproveArgs';
import { ok, toolError } from './toolHelpers';

const TOOL = 'bulk_approve_supplier_invoices';

/** Mirrors approveSupplierInvoice's own guard. */
const APPROVABLE = ['draft', 'pending_approval'] as const;

interface ApprovedRow {
  index: number;
  id: string;
  invoice_number: string;
  status: string;
  total_amount: number;
  gl_journal_entry_id: string | null;
  /** Budgets P5-2 (warn policy): the over-budget lines this bill was approved against. */
  budget_warnings?: string[];
}

/**
 * `approveSupplierInvoice` refuses a document whose status moved on with
 * `Cannot approve invoice with status: <status>`. Matched on the wording rather
 * than by class because the service throws a bare Error — and the refusal is
 * raised from a READ taken under the row lock, before anything is posted, so an
 * element that hits it wrote nothing and is a skip rather than a batch failure.
 *
 * Anchored on both halves so it cannot swallow an unrelated message, and the
 * STATUS is captured: reporting every race as "already approved" would tell an
 * agent its cancelled bill had been posted.
 */
const STATUS_REFUSAL = /Cannot approve invoice with status: (\S+)/;

/** A bill that vanished between the partition and the post — same shape. */
const NOT_FOUND_REFUSAL = /^Supplier invoice \S+ not found$/;

/**
 * Exported for `bulkApproveRaceReasonDrift.test.ts`, which asserts it against
 * the message the REAL service throws rather than against a second copy of the
 * literal. The regex below matches text owned by another module; a test that
 * hardcoded the same string would restate the drift rather than catch it.
 */
export function racedReason(err: unknown): string | null {
  // R-035: the gate refuses under the row lock, before any write — a skip.
  if (err instanceof ApprovalRequiredError) return `approval_required: ${err.message}`;
  // Budgets P5-2 (block policy): refused before any write, inside the element's savepoint — a skip, so one
  // over-budget bill never unwinds the batch (census finding 5). The handler records its refused event.
  if (err instanceof BudgetExceededError) return `budget_exceeded: ${err.message}`;
  if (err instanceof SupplierPaymentRefusal) return `payment_refused: ${err.message}`; // e.g. its slip's provisional already settles another bill
  if (!(err instanceof Error)) return null;
  const status = STATUS_REFUSAL.exec(err.message)?.[1];
  if (status) return `status became ${status} before it could be approved`;
  return NOT_FOUND_REFUSAL.test(err.message) ? 'not found' : null;
}

const adapter: BulkApproveAdapter<ApprovedRow> = {
  toolName: TOOL,
  // `bulk_appr_si_99` — 15 characters at the widest index. withSavepoint THROWS
  // above 31, which would fail the batch before it posted anything.
  savepointPrefix: 'bulk_appr_si_',
  approvableStatuses: APPROVABLE,
  async readStates(companyId, ids) {
    // ONE query for the batch. `invoice_date` is what createJournalEntry uses
    // as the entry date, so it is what the fiscal-period verdict must be read
    // for — not today's date, and not due_date.
    const rows = (await sql`
      SELECT id, status, invoice_date, total_amount
      FROM supplier_invoices
      WHERE company_id = ${companyId}::UUID AND id = ANY(${[...ids]}::UUID[])
    `) as DbRow[];
    return new Map<string, DocumentState>(rows.map((r) => [
      String(r.id),
      {
        id: String(r.id),
        status: String(r.status),
        entryDate: r.invoice_date as string | Date,
        totalAmount: Number(r.total_amount),
      },
    ]));
  },
  postOne() {
    // The live call posts through `liveAdapter`, which carries the budget gate opened before its loop
    // (P5-2). Posting without it would take the company budget lock per element: the deadlock of census finding 6.
    throw new Error('bulk_approve_supplier_invoices posts only through its gated adapter');
  },
};

/** One element: approve under the gate the handler opened before the loop (`held`). */
async function postWithGate(ctx: Parameters<BulkApproveAdapter<ApprovedRow>['postOne']>[0], id: string, gate: BudgetGate): Promise<ApprovedRow> {
  const updated = await approveSupplierInvoice(ctx.companyId, id, ctx.userId, {
    ...mcpPostingOpts(ctx, TOOL),
    budget: { channel: 'mcp', lock: 'held', gate, figures: mayReadBudgetFigures(ctx) },
  });
  return {
    // Filled in by the caller, which knows the agent's own index.
    index: -1,
    id: updated.id,
    invoice_number: updated.invoiceNumber,
    status: updated.status,
    total_amount: updated.totalAmount,
    gl_journal_entry_id: updated.glJournalEntryId ?? null,
    ...(updated.warnings ? { warnings: updated.warnings } : {}),
    ...(updated.budgetWarnings ? { budget_warnings: updated.budgetWarnings } : {}),
  };
}

export const bulkApproveSupplierInvoicesTool: McpTool = {
  name: TOOL,
  approveModule: 'suppliers', // #1656: moduleFence asks this Approve before the handler
  description:
    'Approve and POST up to 100 DRAFT supplier invoices (bills) in ONE call — each posts DR Expense (per line) + DR VAT Input / CR Accounts Payable. Irreversible except by a reversing entry. Requires the write:post permission. '
    + 'Identify each bill by its invoice_id (from list_supplier_invoices or bulk_create_supplier_invoices). '
    + 'A bill that cannot be approved is SKIPPED, not a failure: not found, already approved, cancelled, or dated in a CLOSED fiscal period — each is listed in "skipped" with its reason and the rest of the batch still posts. '
    + 'Budget check: under the company\'s block policy a bill over its remaining budget, or with a line outside every budgeted slice of a budgeted account, is skipped as "budget_exceeded" (an agent cannot override; a person can, on the bill in the app); under warn it posts and those lines come back as budget_warnings. '
    + 'ALL OR NOTHING for real faults: if a bill genuinely fails to post, the whole batch is rolled back, nothing is posted, and the error names the element. '
    + 'A repeated invoice_id is REFUSED (not skipped) — each bill may appear once. '
    + 'Every posting is attributed to the agent and visible in list_agent_postings. Use dry_run to see what would post and what would be skipped.',
  scope: 'write:invoices',
  write: true,
  requiresPost: true,
  inputSchema: {
    type: 'object',
    properties: {
      invoice_ids: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_DOCUMENTS,
        items: { type: 'string', description: 'Supplier invoice UUID' },
        description: `The bills to approve — at most ${MAX_DOCUMENTS}, each named once.`,
      },
      dry_run: {
        type: 'boolean',
        description: 'Report what would post and what would be skipped, and write nothing.',
      },
      idempotency_key: { type: 'string' },
    },
    required: ['invoice_ids', 'idempotency_key'],
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const ids = parseDocumentIds(args.invoice_ids, 'invoice_ids');
    if (typeof ids === 'string') return toolError(ids);
    if (!(await mayApproveSupplierInvoices(ctx.companyId, ctx.userId))) return toolError(SUPPLIER_INVOICE_APPROVE_REFUSED); // #1656, before any read

    // A chart missing one of these roles fails EVERY element, so it is a
    // refusal about the request's preconditions rather than 100 identical
    // skips. Pre-write, and it names the subtypes to create — left to throw it
    // would reach the agent as a batch failure inviting a retry that cannot
    // succeed, the chart being identical on the second call.
    const NEEDED = ['payable', 'vat_input', 'default_expense'];
    const missing = (await validateSystemAccounts(ctx.companyId)).filter((k) => NEEDED.includes(k));
    if (missing.length > 0) {
      return toolError(
        `Cannot approve: this company has no GL account with subtype ${missing.join(', ')}. `
        + 'Create one with create_gl_account (needs the write:accounts permission), then retry.',
      );
    }

    const partitioned = await partitionDocuments(ctx.companyId, ids, adapter);
    const { states } = partitioned;
    // K-072 r30–r36: a bill carrying a VAT its captured document never showed, or a meals
    // merchant's VAT, is SKIPPED — read, not written, so the dry run and the live call decide it alike.
    // So is a bill whose stored line names an account a bill line may not
    // (billLineAccountGuard.ts): approve would throw, and unwind the batch.
    const candidateIds = partitioned.postable.map((p) => p.id);
    const refusals = new Map([
      ...await supplierInvoiceLineAccountRefusals(ctx.companyId, candidateIds),
      ...await invoiceVatRefusals(ctx.companyId, candidateIds),
      ...await billHeaderRefusals(ctx.companyId, candidateIds),
      // R-035 (Q6): gated by an enforced approval rule — skipped, never submitted.
      ...await agentApprovalRefusals(ctx.companyId, 'supplier_invoice', candidateIds),
    ]);
    const postable = partitioned.postable.filter((p) => !refusals.has(p.id));
    const skipped = [...partitioned.skipped, ...partitioned.postable.filter((p) => refusals.has(p.id))
      .map((p) => ({ index: p.index, document_id: p.id, reason: refusals.get(p.id)! }))]
      .sort((a, b) => a.index - b.index);

    if (args.dry_run === true) {
      // Budgets P5-2: judged in the live loop's order (by id), each bill against what the earlier ones consume and claim.
      const budget = await billBudgetDryRun(ctx.companyId, postable.map((p) => p.id).sort(), 'mcp', { figures: mayReadBudgetFigures(ctx) });
      const refused = (id: string) => budget.get(id)?.skip !== undefined;
      const wouldPost = postable.filter((p) => !refused(p.id));
      const warned = wouldPost.filter((p) => budget.get(p.id)?.warnings)
        .map((p) => ({ index: p.index, document_id: p.id, warnings: budget.get(p.id)!.warnings! }));
      const preview = ok({
        dry_run: true,
        posted: 0,
        would_post: wouldPost.length,
        would_post_ids: wouldPost.map((p) => p.id),
        skipped: [...skipped, ...postable.filter((p) => refused(p.id))
          .map((p) => ({ index: p.index, document_id: p.id, reason: budget.get(p.id)!.skip! }))]
          .sort((a, b) => a.index - b.index),
        ...(warned.length > 0 ? { budget_warnings: warned } : {}),
      });
      // Wrote nothing, so it must not occupy the idempotency key: the real call
      // carries the same intent and would otherwise be served this preview
      // forever.
      preview.wroteNothing = true;
      preview.billable = false;
      return preview;
    }

    if (postable.length === 0) {
      // Pre-write refusal, so a toolError is the right shape — nothing to
      // unwind, and the registry audits it with a NULL key, leaving the key
      // usable once the agent has fixed its list.
      return toolError(nothingToApproveText(skipped));
    }

    // ── Everything below WRITES. No try/catch: a throw must reach the
    // registry's savepoint, the only thing that unwinds the journals already
    // posted. Catching here would commit a half-approved batch.
    //
    // Sorted by invoice id, NOT the agent's order: each element takes a row
    // lock held to the end of the request, so two overlapping batches in
    // opposite orders would deadlock (40P01).
    const ordered = [...postable]
      // The date rides along so the posting loop can tell a failed fiscal-period
      // creation (a skip) from a genuine fault (which unwinds the batch).
      .map((p) => ({ ...p, entryDate: states.get(p.id)?.entryDate }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    //
    // Budgets P5-2 (spec §3c, census 6): the company budget lock (block) is taken ONCE, before the loop and outside every
    // element savepoint (per element it would follow earlier journal-number locks: deadlock). Held → a typed retryable
    // refusal before any write. A BUDGET_EXCEEDED element is a skip; its event is recorded after the loop.
    const gate = await openBudgetGate(ctx.companyId, 'take');
    const liveAdapter: BulkApproveAdapter<ApprovedRow> = { ...adapter, postOne: (c, id) => postWithGate(c, id, gate) };
    const budgetRefusals: BudgetExceededError[] = [];
    const reasonOf = (err: unknown): string | null => {
      if (err instanceof BudgetExceededError) budgetRefusals.push(err);
      return racedReason(err);
    };
    const { posted, raced } = await postPartitionedDocuments(ctx, ordered, liveAdapter, reasonOf);
    for (const refusal of budgetRefusals) await recordBudgetRefusal(refusal);

    // Back into the agent's own order, carrying its indexes — a human reads
    // this against the list they sent.
    const byId = new Map(ordered.map((o) => [o.id, o.index]));
    const rows = posted
      .map((r) => ({ ...r, index: byId.get(r.id) ?? -1 }))
      .sort((a, b) => a.index - b.index);
    const allSkipped = [...skipped, ...raced].sort((a, b) => a.index - b.index);

    if (rows.length === 0) {
      // Nothing posted: the key is left free, as for the dry run and as the single tool's refusal leaves it, so the
      // same call posts once the state changes (a budget raised). Refused events stay committed; the 60 s dedupe bounds retries.
      const nothing = ok({ posted: 0, invoices: [], skipped: allSkipped });
      nothing.wroteNothing = true;
      nothing.billable = false;
      return nothing;
    }

    return ok({
      posted: rows.length,
      skipped_count: allSkipped.length,
      journal_entry_ids: rows.map((r) => r.gl_journal_entry_id).filter(Boolean),
      invoices: rows,
      skipped: allSkipped,
    });
  },
};
