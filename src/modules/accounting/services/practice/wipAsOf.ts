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
 * approved_at before R-059 (e5d0d49df, 2026-09-10), and its WHERE has no
 * practice filter. An entry with no approved_at is in force from its work date,
 * capped at today (`approvedOn`), when it is certain to have been approved:
 *
 *   approved   — it is approved now;
 *   billed     — markEntriesBilled takes only `status = 'approved'` (R-078 r2:
 *                without this, practice time approved by the old path left
 *                WIP on a DRAFT bill and a cancel stranded it — in no report
 *                and not re-billable).
 *
 * A legacy `invoiced` entry with no approved_at is NOT counted at any date,
 * decided deliberately: time-entries-invoice.ts invoices draft and submitted
 * entries too, so the column is no evidence the time was ever approved, and
 * WIP is approved work only. It is either never-approved time (correctly not
 * WIP) or time approved by the old path and then invoiced; the two are
 * indistinguishable, and counting both would put unapproved work in WIP. The
 * second group is counted by the impact SQL in R-078/fix.md.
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

/** The approval date, with the undated fallback for the statuses certain to have been approved. */
function approvedOn(todayStr: string) {
  return sql`(CASE WHEN te.status IN ('approved', 'billed')
    THEN COALESCE(te.approved_at::DATE, LEAST(te.entry_date, ${todayStr}::DATE))
    ELSE te.approved_at::DATE END)`;
}

/** A predicate over `time_entries te`: in WIP at the end of `asOfDate`. */
export function wipInForceAsOf(companyId: string, asOfDate: string, todayStr: string) {
  return sql`(
    (te.status = 'approved'
      AND ${approvedOn(todayStr)} <= ${asOfDate}::DATE
      AND (te.billed_at IS NULL OR te.billed_at::DATE > ${asOfDate}::DATE))
    OR (te.status IN ('billed', 'invoiced')
      AND ${approvedOn(todayStr)} <= ${asOfDate}::DATE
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

/**
 * Billable on the practice WIP → invoice path: approved and unbilled, or
 * released by a cancel — when it was approved: a `billed` entry always was
 * (see UNDATED APPROVAL); a legacy `invoiced` one only if approved_at says so.
 */
export function practiceBillable(companyId: string) {
  return sql`((te.status = 'approved' AND te.billed_at IS NULL)
    OR ((te.status = 'billed' OR te.approved_at IS NOT NULL) AND ${wipClaimReleased(companyId)}))`;
}

/** Billable on the legacy time-entries-invoice path: never invoiced, or released by a cancel. */
export function legacyBillable(companyId: string) {
  return sql`((te.invoiced = false AND te.billed_at IS NULL) OR ${wipClaimReleased(companyId)})`;
}
