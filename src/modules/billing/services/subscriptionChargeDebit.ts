/**
 * One charge's debit: claim the attempt, ask Paystack, record the answer.
 *
 * The claim leaves the row 'queued' with attempt_count above 0, and every path below moves it off
 * 'queued'. A row found in that state later is a debit whose answer was never recorded: it is not
 * selected again (selectChargeableCharges), and resolveStaleSubmittedCharges asks Paystack about it.
 */

import { log } from '@/lib/logger';
import { chargeAuthorization } from './paystackClient';
import { noMoneyMoved } from './paystackRefusal';
import { recordChargePaymentRequest } from './subscriptionChargeRequest';
import { recordChargeFailed, recordChargeSubmitted } from './subscriptionChargeOutcome';
import type { ChargeableCharge } from './subscriptionChargePlan';
import { advancePeriodForSettledCharge, claimChargeAttempt, markPastDueIfExhausted } from './subscriptionPeriod';

export type DebitOutcome = 'submitted' | 'refundNeeded' | 'failed' | 'skipped' | 'unknown';

export async function debitCharge(c: ChargeableCharge): Promise<DebitOutcome> {
  // Hard stop: never debit more than the payer authorised. Checked before the
  // claim, so no attempt is spent and the subscription is not made past_due.
  // Compared in Postgres (exact bigint); unknown (NULL) fails closed.
  if (c.above_mandate_ceiling !== false) {
    log.error(
      'Subscription charge above the mandate ceiling: not sent to Paystack',
      {
        key: 'billing.charge_above_mandate_ceiling',
        chargeId: c.id, companyId: c.company_id, mandateId: c.mandate_id,
        amountCents: Number(c.amount_cents), maxAmountCents: c.mandate_max_amount_cents,
      },
      'BillingCron',
    );
    return 'skipped';
  }

  // Claim the attempt before spending it, so a concurrent run that read the
  // same snapshot cannot also charge this card.
  // 'failed' is only written when no money moved, so its retry is a new transaction under a new reference.
  const retryReference = c.status === 'failed' ? `${c.external_reference}_r${c.attempt_count + 1}` : null;
  const attemptCount = await claimChargeAttempt(c.id, c.company_id, c.status, c.attempt_count, retryReference);
  if (attemptCount === null) return 'skipped';

  const refused = async (reason: string): Promise<void> => {
    await recordChargeFailed(c.id, c.company_id, reason);
    await markPastDueIfExhausted(c.id, c.company_id, attemptCount);
  };

  if (c.mandate_status !== 'active' || !c.paystack_authorization_code || !c.user_email) {
    await refused('mandate_not_active_or_missing_authorization');
    return 'skipped';
  }

  const reference = retryReference ?? c.paystack_reference ?? c.external_reference;

  let result: Awaited<ReturnType<typeof chargeAuthorization>>;
  try {
    result = await chargeAuthorization({
      authorizationCode: c.paystack_authorization_code,
      email: c.user_email,
      amountCents: Number(c.amount_cents),
      reference,
      metadata: {
        purpose: 'subscription_charge',
        company_id: c.company_id,
        subscription_charge_id: c.id,
        period_start: String(c.period_start).slice(0, 10),
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (noMoneyMoved(err)) {
      await refused(msg);
      log.error('Subscription debit failed', { chargeId: c.id, companyId: c.company_id, msg }, 'BillingCron');
      return 'failed';
    }
    // The card may have been debited: 'submitted' is never retried, and the resolver asks Paystack.
    log.error('Subscription debit outcome unknown: not retried, to be verified with Paystack',
      { key: 'billing.debit_outcome_unknown', subscriptionId: c.subscription_id, chargeId: c.id, msg }, 'BillingCron');
    await recordChargeSubmitted(c.id, c.company_id, 'submitted', reference);
    return 'unknown';
  }

  // The provider has answered, so nothing from here on may mark the charge failed: that would debit it again.
  let requestError: unknown;
  await recordChargePaymentRequest(c.company_id, c.id, result.reference, Number(c.amount_cents), result.status === 'success')
    .catch((err: unknown) => { requestError = err; });

  // Optimistically reflect immediate success — the webhook is still
  // authoritative and will overwrite if the bank reverses.
  const localStatus = result.status === 'success' ? 'settled' : 'submitted';
  const recorded = await recordChargeSubmitted(c.id, c.company_id, localStatus, result.reference);
  if (recorded && localStatus === 'settled') {
    await advancePeriodForSettledCharge(c.id, c.company_id);
  }
  if (requestError) throw requestError;
  return recorded ? 'submitted' : 'refundNeeded';
}
