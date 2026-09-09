/**
 * AP sub-ledger to GL control account close-readiness check.
 *
 * Compares open supplier invoice balances (sub-ledger) against the posted
 * payable GL control account balance.
 *
 * BOTH SIDES ARE AS AT period end. The GL side always was (`je.entry_date <=
 * endDate`); the sub-ledger side used to read `si.status` and the GENERATED
 * `si.balance` (total_amount - CURRENT amount_paid), so an invoice raised
 * inside the period and paid after it left the sub-ledger sum while its GL
 * credit stayed inside the window. The rewind is the same one the aging
 * reports and the AP subledger use (services/shared/agingRewind.ts).
 *
 * The status set is therefore no longer the OPEN set: 'paid' is excluded only
 * by today's settlement, which is exactly what is being rewound, and
 * 'disputed' is still owed. What is left out is what never reached the GL
 * ('draft', 'pending_approval') and what the GL has had reversed ('cancelled').
 *
 * account_subtype = 'payable' is the canonical seeded value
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

export async function apSubLedgerCheck(
  companyId: string,
  period: { endDate: string },
): Promise<ChecklistItem> {
  // Both bounds of the rewind window come from the SAME clock, never
  // CURRENT_DATE — see the AR check for why.
  const todayStr = fmtDate(new Date());
  const paid = effectivePaidExpr('ap');

  // AP sub-ledger: supplier invoice balances AS AT period end.
  const invRows = (await sql`
    SELECT COALESCE(SUM(si.total_amount - ${sql.unsafe(paid)}), 0) AS ap_total
    FROM supplier_invoices si
    LEFT JOIN LATERAL (
      ${rewindAmount({ companyId, asAtStr: period.endDate, todayStr, side: 'ap' })}
    ) unpaid ON TRUE
    WHERE si.company_id = ${companyId}::UUID
      AND si.status NOT IN ('draft', 'pending_approval', 'cancelled')
      AND si.invoice_date <= ${period.endDate}::date
  `) as Row[];

  // GL control account: net credit balance from posted payable lines.
  // account_subtype = 'payable' is canonical (migrations 204 + 254).
  const glRows = (await sql`
    SELECT COALESCE(SUM(jl.credit - jl.debit), 0) AS gl_balance
    FROM gl_journal_lines jl
    JOIN gl_journal_entries je ON je.id = jl.journal_entry_id
    JOIN gl_accounts ga ON ga.id = jl.gl_account_id
    WHERE je.company_id = ${companyId}::UUID
      AND jl.company_id = ${companyId}::UUID
      AND ga.company_id = ${companyId}::UUID
      AND je.status = 'posted'
      AND ga.account_subtype = 'payable'
      AND je.entry_date <= ${period.endDate}::date
  `) as Row[];

  const apTotal = Number(invRows[0]?.ap_total ?? 0);
  const glBalance = Number(glRows[0]?.gl_balance ?? 0);
  const diff = Math.abs(apTotal - glBalance);

  if (diff <= SUB_LEDGER_TOLERANCE) {
    return {
      key: 'ap_ties',
      label: 'AP sub-ledger ties to GL',
      status: 'pass',
      reason: `AP sub-ledger as at period end (R${apTotal.toFixed(2)}) matches GL payable control account.`,
      fixHref: '/accounting/supplier-invoices',
    };
  }

  return {
    key: 'ap_ties',
    label: 'AP sub-ledger ties to GL',
    status: diff > SUB_LEDGER_FAIL_THRESHOLD ? 'fail' : 'warn',
    reason: `AP sub-ledger as at period end R${apTotal.toFixed(2)} vs GL payable R${glBalance.toFixed(2)} — difference R${diff.toFixed(2)}.`,
    fixHref: '/accounting/supplier-invoices',
  };
}
