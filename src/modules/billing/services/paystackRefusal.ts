/**
 * Did a failed Paystack call leave the money where it was? Only two answers are proof: Paystack refused
 * the request (PaystackRefusal, thrown by paystackFetch), or the request never left this machine.
 * Anything else (a dropped connection, a timeout, a 5xx) proves nothing about a debit.
 */

import { NEVER_SENT } from '@/lib/quotaUse';

export class PaystackRefusal extends Error {
  override name = 'PaystackRefusal';
}

export function noMoneyMoved(err: unknown): boolean {
  if (err instanceof PaystackRefusal) return true;
  const e = (err ?? {}) as { code?: unknown; cause?: { code?: unknown } | null };
  return [e.code, e.cause?.code].some((code) => typeof code === 'string' && NEVER_SENT.has(code));
}
