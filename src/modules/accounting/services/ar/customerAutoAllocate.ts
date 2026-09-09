/**
 * The AR twin of `ap/supplierAutoAllocate`: applying a bank RECEIPT to the
 * customer's open invoices when the customer's `auto_allocate_strategy` says
 * to.
 *
 * Only half the AP problem exists on this side. `allocateTransaction` with
 * `allocType='customer'` already inserts a `customer_payments` row, so the cash
 * has a document and `list_unapplied_receipts` can find it — that is why the
 * unapplied receipts balance is a KNOWN, growing number rather than an
 * invisible one. What was missing is the same as on AP: the customer's stated
 * instruction to apply it was written to a column nothing read.
 *
 * NO JOURNAL POSTS HERE. `allocateTransaction` posted DR Bank / CR Accounts
 * Receivable for the whole line; this moves the subledger into agreement with
 * it. Nothing is caught — see the header of the AP twin for why a caught error
 * after a write is worse than a rollback.
 */

import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { log } from '@/lib/logger';
import {
  planReceiptApplication,
  applyReceiptPlan,
} from './receiptApplicationService';
import { journalIsInAPeriod } from '../shared/journalPeriodVisibility';
import { resolveUserUuid } from '../gl/journalEntryCrudService';
import {
  EPS,
  parseAutoAllocateStrategy,
  planGreedyAllocations,
  round2,
  strategyOrdersOldestFirst,
  type AutoAllocateStrategy,
  type OpenDocument,
} from '../shared/autoAllocateStrategy';

/** Statuses that cannot take a receipt — the set `receiptAllocationLines` refuses on, plus the terminal ones. */
const UNALLOCATABLE_STATUSES = ['draft', 'pending_approval', 'cancelled', 'paid', 'written_off'];

export interface CustomerReceiptApplication {
  appliedLines: { invoiceId: string; invoiceNumber: string; amount: number }[];
  unappliedRemainder: number;
  strategy: AutoAllocateStrategy;
}

/** The customer's instruction, or 'off' when the customer row has gone. */
export async function resolveCustomerAutoAllocateStrategy(
  companyId: string,
  customerId: string,
): Promise<AutoAllocateStrategy> {
  const rows = (await sql`
    SELECT auto_allocate_strategy FROM customers
    WHERE id = ${customerId}::UUID AND company_id = ${companyId}::UUID
  `) as DbRow[];
  return parseAutoAllocateStrategy(rows[0]?.auto_allocate_strategy) ?? 'off';
}

/**
 * The customer's open invoices in the strategy's order.
 *
 * `COALESCE(ci.client_id, ci.customer_id)` because both columns exist and
 * either can carry the customer — matching on one alone silently misses half
 * the ledger.
 */
export async function fetchOpenCustomerInvoices(
  companyId: string,
  customerId: string,
  oldestFirst: boolean,
): Promise<OpenDocument[]> {
  const rows = (oldestFirst
    ? await sql`
        SELECT ci.id, (ci.total_amount - COALESCE(ci.amount_paid, 0)) AS outstanding
        FROM customer_invoices ci
        WHERE ci.company_id = ${companyId}::UUID
          AND COALESCE(ci.client_id, ci.customer_id) = ${customerId}::UUID
          AND ci.status <> ALL(${UNALLOCATABLE_STATUSES}::TEXT[])
          AND (ci.total_amount - COALESCE(ci.amount_paid, 0)) > ${EPS}
        ORDER BY ci.invoice_date ASC, ci.created_at ASC, ci.id ASC`
    : await sql`
        SELECT ci.id, (ci.total_amount - COALESCE(ci.amount_paid, 0)) AS outstanding
        FROM customer_invoices ci
        WHERE ci.company_id = ${companyId}::UUID
          AND COALESCE(ci.client_id, ci.customer_id) = ${customerId}::UUID
          AND ci.status <> ALL(${UNALLOCATABLE_STATUSES}::TEXT[])
          AND (ci.total_amount - COALESCE(ci.amount_paid, 0)) > ${EPS}
        ORDER BY ci.invoice_date DESC, ci.created_at DESC, ci.id DESC`) as DbRow[];
  return rows.map((r) => ({ invoiceId: String(r.id), outstanding: Number(r.outstanding) }));
}

/**
 * Apply a receipt that is already in the ledger, if the customer asked for it.
 * A no-op returning an empty application when the strategy is 'off' or nothing
 * is open — the receipt then stays unapplied, which is what
 * `list_unapplied_receipts` reports.
 */
export async function autoApplyCustomerReceipt(args: {
  companyId: string;
  customerId: string;
  paymentId: string;
  /** The journal this receipt posted on — checked for a fiscal period. */
  journalEntryId: string;
  amount: number;
  userId: string;
}): Promise<CustomerReceiptApplication> {
  const { companyId, customerId, paymentId, journalEntryId, amount, userId } = args;

  // Instruction first, journal second — the same ordering and the same reason
  // as the AP twin: the period read only has to answer for cash that is about
  // to be applied.
  //
  // See journalPeriodVisibility: an invoice must not be marked paid off a
  // journal that appears in no period-scoped report.
  const requested = await resolveCustomerAutoAllocateStrategy(companyId, customerId);
  const strategy = requested !== 'off' && await journalIsInAPeriod(companyId, journalEntryId)
    ? requested
    : 'off';
  if (strategy === 'off') {
    return { appliedLines: [], unappliedRemainder: round2(amount), strategy };
  }

  const open = await fetchOpenCustomerInvoices(
    companyId, customerId, strategyOrdersOldestFirst(strategy),
  );
  const allocations = planGreedyAllocations(amount, open);
  if (allocations.length === 0) {
    log.info('Customer receipt recorded, no open invoice to apply to', {
      customerId, paymentId, amount, strategy,
    }, 'accounting');
    return { appliedLines: [], unappliedRemainder: round2(amount), strategy };
  }

  const plan = await planReceiptApplication(companyId, paymentId, allocations);
  await applyReceiptPlan(companyId, plan, userId);

  log.info('Customer receipt auto-applied', {
    customerId, paymentId, strategy,
    lines: plan.lines.length,
    applied: round2(plan.allocatedAfter - plan.allocatedBefore),
    unappliedRemainder: plan.unappliedAfter,
  }, 'accounting');

  return {
    appliedLines: plan.lines.map((l) => ({
      invoiceId: l.invoiceId, invoiceNumber: l.invoiceNumber, amount: l.amount,
    })),
    unappliedRemainder: plan.unappliedAfter,
    strategy,
  };
}

/**
 * Create the receipt document for a customer bank line, and apply it when the
 * customer says to.
 *
 * The AR twin of `recordSupplierBankPayment`, and needed for the same reason.
 * `allocateTransaction` inserts the `customer_payments` row itself, so the
 * ATTENDED path has always had one — but `autoPostRuleLine` posts its OWN
 * journal and never called in here, so an unattended rule sweep credited
 * Accounts Receivable with no receipt behind any of it: cash on the control
 * account that no statement, no `list_unapplied_receipts` and no apply tool can
 * reach, while the customer still reads as owing the full invoice.
 *
 * `journalEntryId` is the journal the caller has ALREADY posted for this line —
 * the receipt carries it so the pair can be reversed together. NO JOURNAL POSTS
 * HERE, and nothing is caught: see this file's header.
 */
export async function recordCustomerBankReceipt(args: {
  companyId: string;
  customerId: string;
  bankTxId: string;
  bankAccountId: string;
  journalEntryId: string;
  /** The absolute value of the bank line. */
  amount: number;
  paymentDate: string;
  description: string;
  userId: string;
}): Promise<CustomerReceiptApplication & { paymentId: string }> {
  const {
    companyId, customerId, bankTxId, bankAccountId, journalEntryId,
    amount, paymentDate, description, userId,
  } = args;

  // `created_by` is uuid-typed and NOT NULL, and a GoTrue user id is not always
  // uuid-shaped — the same resolution the AP twin does.
  const createdBy = await resolveUserUuid(userId);

  // `confirmed`, matching the attended path: the journal has posted, so the
  // cash is in the ledger and a `draft` receipt would be refused by
  // `planReceiptApplication` as having no journal behind it.
  const paymentRows = (await sql`
    INSERT INTO customer_payments (
      company_id, client_id, payment_date, total_amount, payment_method,
      bank_reference, bank_account_id, description, status,
      gl_journal_entry_id, created_by, confirmed_by, confirmed_at
    ) VALUES (
      ${companyId}::UUID, ${customerId}::UUID, ${paymentDate}::DATE,
      ${amount}, 'eft',
      ${bankTxId}, ${bankAccountId}::UUID, ${description}, 'confirmed',
      ${journalEntryId}::UUID, ${createdBy}::UUID, ${createdBy}::UUID, NOW()
    )
    RETURNING id
  `) as DbRow[];
  const paymentId = String(paymentRows[0]!.id);

  const applied = await autoApplyCustomerReceipt({
    companyId, customerId, paymentId, journalEntryId, amount, userId,
  });
  if (applied.strategy === 'off') {
    log.info('Customer bank receipt recorded, left unapplied', {
      bankTxId, customerId, paymentId, amount,
    }, 'accounting');
  }
  return { ...applied, paymentId };
}
