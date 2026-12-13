/**
 * MCP write tool: change the VAT code of up to 25 ALREADY-POSTED bank lines (bank/bankBulkChangeVatService, the
 * same service the Bank Transactions "Change VAT" button calls). Each eligible line's journal is reversed and
 * reposted on the ORIGINAL date with the same contra account and the new VAT code; the bank side is unchanged and the
 * line goes back to New for a person to review. Lines that cannot be changed are skipped with a reason; the rest stand.
 *
 * This path is unattended, so each line's code goes through the MCP VAT guard (allocationVatGuard.resolveLineVatCode:
 * input-tax-denied and no-supply accounts are coerced and reported), as reallocate_bank_transaction does. The screen
 * posts as asked, like every attended allocation.
 *
 * The dry run runs the identical service call inside an always-rolled-back savepoint (the service's own dryRun), so
 * it meets every guard the live call meets, and answers `wroteNothing` so the key stays free for the live call. A
 * live call that changed nothing answers `wroteNothing` too. Errors other than per-line refusals are thrown to the
 * registry's savepoint, which rolls them back.
 */
import type { McpTool, McpToolResult } from '../types';
import { UUID_RE } from '@/lib/validation';
import { bulkChangeVat, type BulkChangeVatResult } from '@/modules/accounting/services/bank/bankBulkChangeVatService';
import {
  BULK_CHANGE_VAT_MAX_LINES, isChangeVatCode,
} from '@/modules/accounting/services/bank/bankBulkChangeVatEligibility';
import { VAT_CODES } from './allocationLine';
import { resolveLineVatCode } from './allocationVatGuard';
import { mcpPostingOpts } from '../mcpActor';
import { ok, toolError } from './toolHelpers';

const NAME = 'bulk_change_bank_vat';

function answer(r: BulkChangeVatResult): Record<string, unknown> {
  return {
    dry_run: r.dryRun, vat_type: r.toVatCode,
    changed: r.changed.map((c) => ({
      transaction_id: c.id, from_vat_type: c.fromVatCode, to_vat_type: c.toVatCode, entry_date: c.entryDate,
      amount: c.amount, vat_delta: c.vatDelta, original_journal_entry_id: c.originalJournalEntryId,
      new_journal_entry_id: c.newJournalEntryId, reversal_journal_entry_id: c.reversalJournalEntryId,
      ...(c.vatCoerced ? { vat_coerced: c.vatCoerced } : {}),
    })),
    unchanged: r.unchanged.map((u) => ({ transaction_id: u.id, reason: u.reason })),
    skipped: r.skipped.map((s) => ({ transaction_id: s.id, reason: s.reason })),
    totals: { output_vat_delta: r.totals.outputVatDelta, input_vat_delta: r.totals.inputVatDelta },
  };
}

function wroteNothing(data: Record<string, unknown>): McpToolResult {
  const res = ok(data);
  res.wroteNothing = true;
  res.billable = false;
  return res;
}

export const bulkChangeBankVatTool: McpTool = {
  name: NAME,
  approveModule: 'banking', // #1656: moduleFence asks this Approve before the handler
  description:
    `Change the VAT code of up to ${BULK_CHANGE_VAT_MAX_LINES} ALREADY-POSTED bank transactions at once (the bank `
    + 'screen\'s "Change VAT"). For each ALLOCATED line booked to one GL account, the old journal is reversed and a new '
    + 'one posted, BOTH on the original entry date, with the same account, description and dimensions and the new VAT '
    + 'code. The bank side is unchanged; the line keeps its allocation but loses its review stamp, so a person '
    + 're-checks it on the New tab. Each line is changed or skipped on its own: one skipped line does not undo the '
    + 'others. SKIPPED with a reason: reconciled lines (reopen the reconciliation first), lines in a reconciliation '
    + 'session, Sage-reconciled lines, lines in a VAT period locked because its VAT201 was filed (the period is named; '
    + 'the change is never rolled into a later period), a closed or missing fiscal period, transfers, splits, '
    + 'supplier or customer allocations (VAT belongs on the invoice or bill), matched, provisional, unposted, excluded '
    + 'and pending feed lines, journals with reversal history or dated off the statement date, and money-out lines '
    + 'the approval controls stop you reversing. A line already on the code is reported unchanged. A standard code on '
    + 'an account where input tax is denied or no supply can arise is coerced and reported in vat_coerced. dry_run is '
    + 'required: true runs the whole change and rolls it back (every journal id it returns does not exist afterwards); '
    + 'false does it. Requires the write:post permission.',
  scope: 'write:bank-tx',
  write: true,
  requiresPost: true,
  inputSchema: {
    type: 'object',
    properties: {
      transaction_ids: {
        type: 'array', items: { type: 'string' }, minItems: 1, maxItems: BULK_CHANGE_VAT_MAX_LINES,
        description: `Bank transaction UUIDs, at most ${BULK_CHANGE_VAT_MAX_LINES}.`,
      },
      vat_type: { type: 'string', enum: [...VAT_CODES], description: 'The VAT code to post the lines with.' },
      dry_run: { type: 'boolean', description: 'Required. true: run it and roll it back; false: change the VAT.' },
      idempotency_key: { type: 'string' },
    },
    required: ['transaction_ids', 'vat_type', 'dry_run', 'idempotency_key'],
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const ids = args.transaction_ids;
    if (!Array.isArray(ids) || ids.length === 0) return toolError('transaction_ids is required: at least one bank transaction UUID');
    if (ids.length > BULK_CHANGE_VAT_MAX_LINES) {
      return toolError(`transaction_ids holds ${ids.length}; at most ${BULK_CHANGE_VAT_MAX_LINES} per call. Send them in batches.`);
    }
    const bad = ids.find((id) => typeof id !== 'string' || !UUID_RE.test(id.trim()));
    if (bad !== undefined) return toolError(`invalid transaction_ids entry: ${JSON.stringify(bad)} is not a UUID`);
    if (!isChangeVatCode(args.vat_type)) return toolError(`vat_type must be one of: ${VAT_CODES.join(', ')}`);
    if (typeof args.dry_run !== 'boolean') {
      return toolError('dry_run is required: true runs the change and rolls it back, false changes the VAT');
    }
    const dryRun = args.dry_run;
    // No try/catch: a fault must reach the registry's savepoint. Per-line refusals come back as `skipped`.
    const result = await bulkChangeVat(ctx.companyId, ctx.userId, (ids as string[]).map((id) => id.trim()), args.vat_type, {
      ...mcpPostingOpts(ctx, NAME), dryRun,
      vatCodeFor: async (txId, glAccountId, code) => {
        const r = await resolveLineVatCode(ctx.companyId, txId, { allocType: 'account', contraAccountId: glAccountId, vatCode: code }, NAME);
        return { code: r.effectiveVatCode ?? code, ...(r.vatCoerced ? { coerced: r.vatCoerced } : {}) };
      },
    });
    if (dryRun || result.changed.length === 0) return wroteNothing(answer(result));
    return ok(answer(result));
  },
};
