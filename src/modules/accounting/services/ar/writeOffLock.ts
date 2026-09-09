/**
 * Row-lock helper for the write-off APPROVAL path.
 *
 * Approving a write-off is a check-then-act against the invoice it relieves:
 * read the balance, refuse if the write-off exceeds it, then post DR bad debt /
 * CR AR and move `customer_invoices.amount_paid`. `approveWriteOff` used to read
 * the invoice only for its VAT split and never compared anything, so two drafts
 * each claiming the full balance both approved and the receivable was relieved
 * twice (K-055). Locking the invoice as well as the write-off closes both the
 * sequential case and the concurrent one, because the second approval cannot
 * read a stale `amount_paid`.
 *
 * Mirrors `creditNoteLock.ts` and `core/paymentLock.ts` deliberately: same
 * defect class, same remedy, same `lock_timeout` discipline. Since PR #264 every
 * request runs inside one transaction on the AsyncLocalStorage-bound client, so
 * a `FOR UPDATE` taken here is held for the rest of the request.
 *
 * Write path ONLY — never call this from a list or report service.
 */

import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { als, assertTxUsable } from '@/lib/als';

/** Postgres `lock_not_available` — `lock_timeout` elapsed waiting for the row. */
const LOCK_NOT_AVAILABLE = '55P03';

/** Raised when another request holds the write-off or its invoice past the 5s budget. */
export class WriteOffLockTimeoutError extends Error {
  readonly code = 'WRITE_OFF_LOCK_TIMEOUT';
  constructor(writeOffId: string) {
    super(`Write-off ${writeOffId} is being approved by another request — retry in a moment.`);
    this.name = 'WriteOffLockTimeoutError';
  }
}

function isLockTimeout(err: unknown): boolean {
  return typeof err === 'object' && err !== null
    && (err as { code?: unknown }).code === LOCK_NOT_AVAILABLE;
}

/**
 * Read one write-off together with the invoice it relieves, holding a row lock
 * on BOTH until the end of the surrounding transaction.
 *
 * Returns `null` when the write-off does not exist or belongs to another tenant
 * — the caller keeps its own not-found wording, so a cross-tenant probe reads
 * identically to a genuine miss. `customer_write_offs.invoice_id` is NOT NULL
 * and carries the tenant, so the join is inner and `FOR UPDATE OF ci` is legal.
 *
 * `total_amount` and `amount_paid` are read INSIDE the lock on purpose: they are
 * the figures the balance check is made against, and reading them beforehand
 * would leave the window the lock exists to close.
 */
export async function lockWriteOffForApproval(
  companyId: string,
  writeOffId: string,
): Promise<DbRow | null> {
  const client = als.getStore()?.client;
  if (!client) {
    throw new Error(
      'lockWriteOffForApproval requires a request transaction (withAuth / als.run). '
      + 'Outside one, FOR UPDATE is released immediately and locks nothing.',
    );
  }
  assertTxUsable();
  await client.query("SET LOCAL lock_timeout = '5s'");
  try {
    const rows = (await sql`
      SELECT wo.*, ci.invoice_number, ci.total_amount AS invoice_total_amount,
             ci.tax_amount AS invoice_tax_amount, ci.amount_paid AS invoice_amount_paid
      FROM customer_write_offs wo
      JOIN customer_invoices ci
        ON ci.id = wo.invoice_id AND ci.company_id = wo.company_id
      WHERE wo.id = ${writeOffId}::UUID AND wo.company_id = ${companyId}::UUID
      FOR UPDATE OF wo, ci
    `) as DbRow[];
    // Restore the default on the SUCCESS path only. `SET LOCAL` lasts to the end
    // of the transaction, so without this the 5s budget silently governs every
    // lock taken afterwards in the same request. Deliberately NOT in a
    // `finally`: after a timeout the transaction is aborted and this statement
    // would itself throw 25P02, replacing the typed error with an opaque one.
    await client.query('SET LOCAL lock_timeout = DEFAULT');
    return rows[0] ?? null;
  } catch (err) {
    if (isLockTimeout(err)) throw new WriteOffLockTimeoutError(writeOffId);
    throw err;
  }
}
