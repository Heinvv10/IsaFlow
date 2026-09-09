/**
 * AR sub-ledger to GL control account close-readiness check.
 *
 * Compares open customer invoice balances (sub-ledger) against the posted
 * receivable GL control account balance.
 *
 * BOTH SIDES ARE AS AT period end. The GL side always was (`je.entry_date <=
 * endDate`); the sub-ledger side used to read `ci.status` and `ci.amount_paid`
 * as they stand TODAY, so an invoice raised inside the period and settled after
 * it left the sub-ledger sum while its GL debit stayed inside the window — a
 * variance equal to every post-period receipt. The rewind is the same one the
 * aging reports and the AR subledger use (services/shared/agingRewind.ts), so
 * there is one answer to "what was owed on a date".
 *
 * The status set is therefore no longer the OPEN set: 'paid' is excluded only
 * by today's settlement, which is exactly what is being rewound. What is left
 * out is what never reached the GL ('draft', 'pending_approval') and what the
 * GL has had reversed ('cancelled').
 *
 * account_subtype = 'receivable' is the canonical seeded value
 * (see migrations 204, 254 and migrationValidationService.ts).
 */

import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { effectivePaidExpr, rewindAmount } from '../../shared/agingRewind';
import type { ChecklistItem } from '../periodCloseReadinessService';

type Row = DbRow;

/** Amounts within this tolerance (ZAR) are treated as equal. */
const SUB_LEDGER_TOLERANCE = 0.01;

/** Difference above this threshold (ZAR) escalates from warn to fail. */
export const SUB_LEDGER_FAIL_THRESHOLD = 100;

export async function arSubLedgerCheck(
  companyId: string,
  period: { endDate: string },
): Promise<ChecklistItem> {
  // Both bounds of the rewind window come from the SAME clock, never
  // CURRENT_DATE: the session is UTC and the business runs UTC+2, so for two
  // hours every night CURRENT_DATE is the previous day and settlement dated
  // today would silently drop out of the window.
  const todayStr = fmtDate(new Date());
  const paid = effectivePaidExpr('ar');

  // AR sub-ledger: customer invoice balances AS AT period end.
  const invRows = (await sql`
    SELECT COALESCE(SUM(ci.total_amount - ${sql.unsafe(paid)}), 0) AS ar_total
    FROM customer_invoices ci
    LEFT JOIN LATERAL (
      ${rewindAmount({ companyId, asAtStr: period.endDate, todayStr, side: 'ar' })}
    ) unpaid ON TRUE
    WHERE ci.company_id = ${companyId}::UUID
      AND ci.status NOT IN ('draft', 'pending_approval', 'cancelled')
      AND ci.invoice_date <= ${period.endDate}::date
  `) as Row[];

  // GL control account: net debit balance from posted receivable lines.
  // account_subtype = 'receivable' is canonical (migrations 204 + 254).
  const glRows = (await sql`
    SELECT COALESCE(SUM(jl.debit - jl.credit), 0) AS gl_balance
    FROM gl_journal_lines jl
    JOIN gl_journal_entries je ON je.id = jl.journal_entry_id
    JOIN gl_accounts ga ON ga.id = jl.gl_account_id
    WHERE je.company_id = ${companyId}::UUID
      AND jl.company_id = ${companyId}::UUID
      AND ga.company_id = ${companyId}::UUID
      AND je.status = 'posted'
      AND ga.account_subtype = 'receivable'
      AND je.entry_date <= ${period.endDate}::date
  `) as Row[];

  const arTotal = Number(invRows[0]?.ar_total ?? 0);
  const glBalance = Number(glRows[0]?.gl_balance ?? 0);
  const diff = Math.abs(arTotal - glBalance);

  if (diff <= SUB_LEDGER_TOLERANCE) {
    return {
      key: 'ar_ties',
      label: 'AR sub-ledger ties to GL',
      status: 'pass',
      reason: `AR sub-ledger as at period end (R${arTotal.toFixed(2)}) matches GL receivable control account.`,
      fixHref: '/accounting/customer-invoices',
    };
  }

  return {
    key: 'ar_ties',
    label: 'AR sub-ledger ties to GL',
    status: diff > SUB_LEDGER_FAIL_THRESHOLD ? 'fail' : 'warn',
    reason: `AR sub-ledger as at period end R${arTotal.toFixed(2)} vs GL receivable R${glBalance.toFixed(2)} — difference R${diff.toFixed(2)}.`,
    fixHref: '/accounting/customer-invoices',
  };
}
