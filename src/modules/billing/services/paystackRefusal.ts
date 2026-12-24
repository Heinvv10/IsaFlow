/**
 * Did a failed Paystack call leave the money where it was? Only two answers are proof: Paystack refused
 * the request (PaystackRefusal, thrown by paystackFetch), or the request never left this machine.
 * Anything else (a dropped connection, a timeout, a 5xx) proves nothing about a debit.
 */

import { NEVER_SENT } from '@/lib/quotaUse';

export class PaystackRefusal extends Error {
  override name = 'PaystackRefusal';
  constructor(message: string, readonly status?: number, readonly code?: string) {
    super(message);
  }
}

/**
 * Paystack's definite "no transaction under this reference", so no debit exists. Status AND code: any other
 * 4xx (a bad key, a rate limit) says nothing about the transaction. If Paystack words it differently this
 * never matches, and the charge stays 'submitted'.
 */
export function isTransactionNotFound(err: unknown): boolean {
  return err instanceof PaystackRefusal
    && (err.status === 400 || err.status === 404) && err.code === 'transaction_not_found';
}

export function noMoneyMoved(err: unknown): boolean {
  if (err instanceof PaystackRefusal) return true;
  const e = (err ?? {}) as { code?: unknown; cause?: { code?: unknown } | null };
  return [e.code, e.cause?.code].some((code) => typeof code === 'string' && NEVER_SENT.has(code));
}
