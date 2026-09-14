/**
 * Which time entries were unbilled WIP on a date, and when an entry's billing
 * counts as done: one definition for every WIP consumer — `getWipAging`,
 * `getRevenuePipeline`, the WIP board (`getWipByClient`, and through it the MCP
 * `wip_report`) and `getJobCostReport` (R-059, R-078).
 *
 * WIP is an approved, billable entry that has not left. It enters on approval
 * and leaves by one of two exits:
 *
 *   billed / invoiced   when the invoice it is billed to is ISSUED: in the AR
 *                       ageing's population on that date (R-078)
 *   written off         written_off_at
 *
 * ISSUED IS THE AGEING'S OWN TEST, ALL THREE LEGS OF IT — the status rule
 * (shared/documentPopulation: not draft, pending approval or cancelled), the
 * dated soft-delete leg (shared/softDeleteLedgerPresence) and
 * `COALESCE(invoice_date, created_at::date) <= D`. So an entry is in WIP at D
 * exactly when its invoice is not in the ageing at D: never in both, never in
 * neither. Before R-078 the exit was the invoice's date whatever its status,
 * and both invoicing paths create the invoice as a DRAFT — the work left WIP
 * the moment it was billed and entered AR only when someone approved the
 * invoice, so for as long as it stayed draft it was in no report of what the
 * practice is owed. Consequences, each the ageing's own:
 *
 *   - a draft or pending-approval invoice holds its entries in WIP;
 *   - a CANCELLED invoice is out of the ageing at every date, so its entries
 *     are WIP at every date — and billable again (`wipClaimReleased`);
 *   - a soft-deleted invoice leaves WIP's complement on the day its reversal
 *     reaches the ledger, so its entries return to WIP from that day;
 *   - an invoice dated in the future is not in today's ageing, so its entries
 *     are in today's WIP.
 *
 * AN EXIT THAT CANNOT BE DATED. `invoice_id` has no FK and `markAsInvoiced`
 * takes it from the request body, so it may not resolve to an invoice of this
 * company. Then a `billed` entry falls back to `billed_at`, and anything else
 * counts as having always left — as agingRewind treats undated settlement: past
 * WIP may be understated, never inflated by work that has since left.
 *
 * UNDATED APPROVAL. `timeTrackingService.approveEntries` did not set
 * approved_at before R-059. An entry that is `approved` now with no
 * approved_at is in force from its work date, capped at today. An entry that
 * has since left with no approved_at is not counted at any date:
 * time-entries-invoice.ts invoices drafts and submitted entries too, so there
 * is no evidence it was ever WIP.
 *
 * Dates are `::DATE` in the UTC session, as the bucket arithmetic in
 * getWipAging has always been. Fragments are over `time_entries te`.
 */

import { sql } from '@/lib/neon';
import { documentInPopulationExpr } from '../shared/documentPopulation';
import { documentInLedgerAsAtFragment } from '../shared/softDeleteLedgerPresence';

/** TRUE when the entry's billing exit has happened by the end of `asOfDate`. */
export function billingExitedAsOf(companyId: string, asOfDate: string) {
  return sql`(CASE
    WHEN EXISTS (SELECT 1 FROM customer_invoices ci
                 WHERE ci.id = te.invoice_id AND ci.company_id = ${companyId}::UUID)
      THEN EXISTS (
        SELECT 1 FROM customer_invoices ci
        WHERE ci.id = te.invoice_id AND ci.company_id = ${companyId}::UUID
          AND ${sql.unsafe(documentInPopulationExpr('ci'))}
          AND ${documentInLedgerAsAtFragment('ci', asOfDate, companyId)}
          AND COALESCE(ci.invoice_date, ci.created_at::DATE) <= ${asOfDate}::DATE)
    WHEN te.status = 'billed' THEN COALESCE(te.billed_at::DATE <= ${asOfDate}::DATE, TRUE)
    ELSE TRUE
  END)`;
}

/** A predicate over `time_entries te`: in WIP at the end of `asOfDate`. */
export function wipInForceAsOf(companyId: string, asOfDate: string, todayStr: string) {
  return sql`(
    (te.status = 'approved'
      AND COALESCE(te.approved_at::DATE, LEAST(te.entry_date, ${todayStr}::DATE)) <= ${asOfDate}::DATE
      AND (te.billed_at IS NULL OR te.billed_at::DATE > ${asOfDate}::DATE))
    OR (te.status IN ('billed', 'invoiced')
      AND te.approved_at::DATE <= ${asOfDate}::DATE
      AND NOT ${billingExitedAsOf(companyId, asOfDate)})
    OR (te.status = 'not_billable'
      AND te.approved_at::DATE <= ${asOfDate}::DATE
      AND te.written_off_at::DATE > ${asOfDate}::DATE)
  )`;
}

/**
 * TRUE when the entry is billed to an invoice that has been CANCELLED, which
 * releases it to be billed again. Cancel is terminal and irreversible, so a
 * second claim cannot collide with the first coming back. A soft-deleted
 * invoice does NOT release its entries: the delete can be undone at any time
 * (soft-delete.ts), and an undo after a re-bill would bill the work twice —
 * which is why softDelete refuses an invoice that carries billed time.
 */
export function wipClaimReleased(companyId: string) {
  return sql`(te.status IN ('billed', 'invoiced')
    AND EXISTS (SELECT 1 FROM customer_invoices ci
                WHERE ci.id = te.invoice_id AND ci.company_id = ${companyId}::UUID
                  AND ci.status = 'cancelled'))`;
}

/** Billable on the practice WIP → invoice path: approved and unbilled, or released by a cancel. */
export function practiceBillable(companyId: string) {
  return sql`((te.status = 'approved' AND te.billed_at IS NULL)
    OR (te.approved_at IS NOT NULL AND ${wipClaimReleased(companyId)}))`;
}

/** Billable on the legacy time-entries-invoice path: never invoiced, or released by a cancel. */
export function legacyBillable(companyId: string) {
  return sql`((te.invoiced = false AND te.billed_at IS NULL) OR ${wipClaimReleased(companyId)})`;
}
