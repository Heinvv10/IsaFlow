/**
 * The subscription cron's rule for an error: one that belongs to one subscription is reported and the run
 * goes on; every other error stops the run (the route answers 500).
 */

import { log } from '@/lib/logger';

export interface SubscriptionFailure {
  subscriptionId: string;
  chargeId?: string;
  stage: 'plan' | 'queue' | 'debit' | 'verify';
  /** SQLSTATE or a fixed code. Never the message: a database error's text can carry row data. */
  code: string;
}

/** A value on the subscription's own row that the cron cannot work with. */
export class SubscriptionDataError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/**
 * SQLSTATEs that can only be about the rows a statement touched: class 22 (bad value), class 23
 * (constraint), P0001 (raised by a trigger), and a row held or deadlocked by another transaction.
 * Deliberately a list of what may be passed over, not of what is fatal: a lost connection, a broken
 * query, a missing grant or anything with no code is re-thrown.
 */
const ONE_ROW_SQLSTATE = /^(22...|23...|P0001|55P03|40001|40P01)$/;

export function isOneSubscriptionError(err: unknown): boolean {
  if (err instanceof SubscriptionDataError) return true;
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && ONE_ROW_SQLSTATE.test(code);
}

/** Re-throws what is not one subscription's error; otherwise logs one line and records it. */
export function reportSubscriptionFailure(
  failures: SubscriptionFailure[],
  err: unknown,
  at: Omit<SubscriptionFailure, 'code'>,
): void {
  if (!isOneSubscriptionError(err)) throw err;
  const failure: SubscriptionFailure = { ...at, code: (err as { code: string }).code };
  failures.push(failure);
  log.error('Subscription charge run: one subscription failed',
    { key: 'billing.charge_run_subscription_failed', ...failure }, 'BillingCron');
}
