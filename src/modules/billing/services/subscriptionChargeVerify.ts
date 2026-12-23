/**
 * Stale-submission resolver for recurring debits.
 *
 * A charge moves to 'submitted' once Paystack accepts the request, and only a
 * webhook moves it on. If that webhook never arrives — dropped delivery, a
 * signature failure, a response that stayed 'pending' — the charge sits in
 * 'submitted' forever: the retry query ignores it, the close-out defers to it,
 * and the customer is neither billed again nor cancelled. This asks Paystack
 * what actually happened and writes the answer.
 *
 * Its writes to subscription_charges run on the migration_admin pool (S-07e,
 * migration 945), one statement per transaction, never across the Paystack call.
 */

import { sql } from '@/lib/neon';
import { log } from '@/lib/logger';
import { migrationAdminSqlTx } from '@/lib/auth/migrationAdminPool';
import { verifyTransaction } from './paystackClient';
import { isTransactionNotFound } from './paystackRefusal';
import { STALE_SUBMITTED_HOURS, markPastDueIfExhausted, settleSubscriptionCharge } from './subscriptionPeriod';
import { reportSubscriptionFailure, type SubscriptionFailure } from './subscriptionRunErrors';

/** How long one resolver run owns a charge before another may retry it. */
const VERIFY_CLAIM_MINUTES = 10;

/**
 * A live charge that names no subscription cannot be settled — migration 624's
 * CHECK rejects it, and that rejection would land after Paystack had taken the
 * money. `runQueuedCharges` and the resolver both skip such rows; this says so
 * out loud, because the customer is silently not being billed until someone
 * attributes them. 'submitted' is included deliberately: that is the one state
 * where the money has already moved.
 */
export async function warnUnattributedLiveCharges(): Promise<number> {
  const rows = await sql<{ count: number }>`
    SELECT count(*)::int AS count
    FROM subscription_charges
    WHERE gateway = 'paystack'
      AND subscription_id IS NULL
      AND status IN ('queued','submitted','failed')
  `;
  const count = rows[0]?.count ?? 0;
  if (count > 0) {
    log.warn(
      'Live charges name no subscription and will not be debited — attribute them (migration 624)',
      { count },
      'BillingCron',
    );
  }
  return count;
}

export interface ResolveStaleResult {
  settled: number;
  failed: number;
  /** Paystack still has no answer, or a settlement landed mid-verify. */
  pending: number;
  /** Another cron run claimed the charge first. Healthy contention. */
  contended: number;
  /** The verify call itself threw — an integration problem, not a charge one. */
  errored: number;
}

export async function resolveStaleSubmittedCharges(
  now = new Date(),
): Promise<ResolveStaleResult> {
  const cutoff = new Date(now.getTime() - STALE_SUBMITTED_HOURS * 3600_000);

  // A claim whose answer was never recorded (the run died, or the database was lost mid-debit): the
  // debit may have gone through, so it joins the unanswered submissions and Paystack is asked.
  const unanswered = (await migrationAdminSqlTx('subscription_unanswered_claims', (tx) => tx`
    UPDATE subscription_charges
    SET status = 'submitted',
        updated_at = now()
    WHERE gateway = 'paystack'
      AND status = 'queued'
      AND attempt_count > 0
      AND subscription_id IS NOT NULL
      AND last_attempt_at < ${cutoff.toISOString()}
    RETURNING id
  `)) as Array<{ id: string }>;
  if (unanswered.length > 0) {
    log.error('Subscription debits with no recorded answer: not retried, to be verified with Paystack',
      { key: 'billing.debit_outcome_unknown', chargeIds: unanswered.map((c) => c.id) }, 'BillingCron');
  }

  const stale = await sql<{
    id: string;
    company_id: string;
    subscription_id: string;
    paystack_reference: string | null;
    external_reference: string;
  }>`
    SELECT id, company_id, subscription_id, paystack_reference, external_reference
    FROM subscription_charges
    WHERE gateway = 'paystack'
      AND status = 'submitted'
      AND subscription_id IS NOT NULL
      AND last_attempt_at IS NOT NULL
      AND last_attempt_at < ${cutoff.toISOString()}
      AND (verifying_at IS NULL
           OR verifying_at < now() - ${`${VERIFY_CLAIM_MINUTES} minutes`}::interval)
    LIMIT 100
  `;

  let settled = 0;
  let failed = 0;
  let pending = 0;
  let contended = 0;
  let errored = 0;
  const failures: SubscriptionFailure[] = [];

  for (const c of stale) {
    // Claim it by stamping verifying_at, which the SELECT above filters on, so
    // a run starting moments later does not pick the same charge up at all.
    let claimed: Array<{ id: string }>;
    try {
      claimed = (await migrationAdminSqlTx('subscription_verify_claim', (tx) => tx`
        UPDATE subscription_charges
        SET verifying_at = now(),
            updated_at = now()
        WHERE id = ${c.id}
          AND company_id = ${c.company_id}
          AND status = 'submitted'
          AND (verifying_at IS NULL
               OR verifying_at < now() - ${`${VERIFY_CLAIM_MINUTES} minutes`}::interval)
        RETURNING id
      `)) as Array<{ id: string }>;
    } catch (err) {
      reportSubscriptionFailure(failures, err, { subscriptionId: c.subscription_id, chargeId: c.id, stage: 'verify' });
      errored++;
      continue;
    }
    if (!claimed[0]) {
      contended++;
      continue;
    }

    const reference = c.paystack_reference ?? c.external_reference;
    try {
      const answer = await verifyTransaction(reference).then((r) => r.status, (err: unknown) => {
        if (!isTransactionNotFound(err)) throw err;
        return 'transaction_not_found' as const;
      });

      if (answer === 'success') {
        await settleSubscriptionCharge(c.id, c.company_id);
        settled++;
        continue;
      }
      if (answer === 'pending') {
        pending++;
        continue;
      }

      // Status-predicated: if the missing webhook arrived while we were asking
      // Paystack, the row is already 'settled' and must not be overwritten.
      const marked = (await migrationAdminSqlTx('subscription_verify_failed', (tx) => tx`
        UPDATE subscription_charges
        SET status = CASE WHEN EXISTS (
              SELECT 1 FROM subscriptions s JOIN companies co ON co.id = s.company_id
              WHERE s.id = subscription_charges.subscription_id AND s.company_id = subscription_charges.company_id
                AND (s.current_period_end IS NULL
                     OR subscription_charges.period_start >= (s.current_period_end AT TIME ZONE 'UTC')::date)
                AND (s.status = 'cancelled' OR co.status = 'deleted')) THEN 'cancelled' ELSE 'failed' END,
            failure_reason = ${`paystack_${answer}`},
            updated_at = now()
        WHERE id = ${c.id}
          AND company_id = ${c.company_id}
          AND status = 'submitted'
        RETURNING id, attempt_count
      `)) as Array<{ id: string; attempt_count: number }>;
      if (!marked[0]) {
        // The missing webhook arrived while we were asking. Leave it settled.
        pending++;
        continue;
      }
      await markPastDueIfExhausted(c.id, c.company_id, marked[0].attempt_count);
      failed++;
    } catch (err) {
      errored++;
      log.error(
        'Could not verify a stale subscription debit',
        { chargeId: c.id, companyId: c.company_id, reference,
          msg: err instanceof Error ? err.message : String(err) },
        'BillingCron',
      );
    }
  }

  return { settled, failed, pending, contended, errored };
}
