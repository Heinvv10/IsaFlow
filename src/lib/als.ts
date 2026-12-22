// src/lib/als.ts
import { AsyncLocalStorage } from 'node:async_hooks';
import { log } from '@/lib/logger';
import { messageOf, once, UNREADABLE } from '@/lib/thrownValue';
import type { PoolClient } from 'pg';

/** The usage quotas a request can be given back: AI calls and emails. */
export type QuotaKind = 'ai' | 'send';

export interface RequestContext {
  client: PoolClient;
  userId: string;
  /** Absent for platform-admin requests (admin is global, not tenant-scoped). */
  companyId?: string;
  claims: Record<string, unknown>;
  /**
   * Set by auditService.logAdminAction when a CRITICAL_ACTIONS audit write
   * fails. The platform-admin middleware (withPlatformAdmin) checks this before
   * COMMIT and forces a ROLLBACK, so a privileged action can never persist
   * without its audit row — even if a route-level catch swallows the thrown
   * CriticalAuditError. (Pentest M6.)
   */
  criticalAuditFailed?: boolean;
  /**
   * A migration_admin transaction opened beside this one (S-07e): the Paystack
   * webhook's. migrationAdminTx joins it in a savepoint instead of committing on
   * its own, so a throw anywhere in the event rolls back both.
   */
  migrationAdminClient?: PoolClient;
  /**
   * Set by the owner that will COMMIT or ROLL BACK a migrationAdminClient it
   * has not opened yet: the first migrationAdminTx opens it (BEGIN) and stores
   * it above, so an event that writes no billing row never takes a connection.
   */
  migrationAdminOnDemand?: boolean;
  /** True while a migrationAdminTx is running on this context's migration_admin client (they must be sequenced). */
  migrationAdminBusy?: boolean;
  /**
   * Set by withSavepoint when its ROLLBACK TO SAVEPOINT itself fails, carrying
   * the ORIGINAL error's message. The connection is aborted at that point, so
   * every later query on it would raise a bare 25P02 ("current transaction is
   * aborted") and lose the real cause. assertTxUsable reads this and throws
   * with the cause named instead. Same shape as criticalAuditFailed above:
   * a flag on the context that a later step is obliged to check.
   */
  txUnusable?: string;
  /**
   * Set (with the reason) when the request must ROLL BACK whatever status it answers — withAuth, bearerPipeline and
   * withPlatformAdmin check it at finalise, and answer a <5xx as the commit-failed 500. lib/apiJournalDate sets it
   * when it hands back an answer a call gave on a transaction that call had itself aborted: without that savepoint
   * nothing in the request could commit, so nothing may now.
   */
  rollbackOnly?: string;
  /**
   * Set by runOwnedContext once the owner's callback has settled. From then on
   * the owner COMMITs or ROLLs BACK and releases `client` to its pool, where the
   * next request is handed the same connection. A query that outlived the
   * request (an un-awaited promise) would otherwise run inside that stranger's
   * transaction, under its claims, or autocommit as the pool's role (R-075).
   * assertTxUsable refuses instead.
   */
  finished?: boolean;
  /**
   * Work to start only after this transaction COMMITs (see `@/lib/afterCommit`).
   * Present only when the owner drains it; a context without it refuses
   * registration rather than dropping the work.
   */
  afterCommit?: Array<{ label: string; fn: () => Promise<unknown> }>;
  /**
   * Work to start only if this transaction does NOT commit (see `@/lib/afterCommit`):
   * the undo of something that committed on its own connection (S-07e: a Flows debit).
   */
  afterRollback?: Array<{ label: string; fn: () => Promise<unknown> }>;
  /**
   * Usage-quota units this request charged and has used so far (the daily AI
   * and email-send buckets; see `@/lib/quotaUse`). When the request ends the
   * owner gives back `charged - used` (`@/lib/rateLimitQuota`). Present only
   * when the owner does that; without it a charge simply stands.
   */
  quotaCharges?: Array<{ kind: QuotaKind; key: string; charged: number; used: number; windowStart: string | null }>;
}

export const als = new AsyncLocalStorage<RequestContext>();

export function requireCtx(): RequestContext {
  const ctx = als.getStore();
  if (!ctx) {
    throw new Error(
      'als: no request context — handler called outside withAuth/withPlatformAdmin or background job called sql without wrapping?'
    );
  }
  return ctx;
}

/**
 * Record that the request transaction is unusable, and why.
 *
 * Best-effort by design: if there is no ALS store there is no shared
 * transaction to poison, and this must never itself throw from inside an error
 * handler.
 */
export function markTxUnusable(original: unknown, rollbackErr: unknown): void {
  try {
    const store = als.getStore();
    if (!store) return;
    // Each error read once, never throwing (#1967): an unreadable one still marks the tx. The text and the log come from that one
    // read: the text as its String(), the log as the value itself (as master logged it).
    const cause = messageOf(original);
    const why = messageOf(rollbackErr);
    const text = (v: unknown): string => once(() => String(v)) ?? UNREADABLE;
    store.txUnusable = `${text(cause)} (and ROLLBACK TO SAVEPOINT then failed: ${text(why)})`;
    log.error(
      'ROLLBACK TO SAVEPOINT failed — request transaction marked unusable',
      { cause, rollbackError: why },
      'DB',
    );
  } catch {
    // Never let bookkeeping mask the original failure.
  }
}

/**
 * Throw if the request transaction has been poisoned by a failed rollback.
 *
 * Called before routing a query through the request-scoped client, so a
 * catch-and-continue caller is told the ORIGINAL cause rather than the bare
 * 25P02 Postgres would answer with.
 */
export function assertTxUsable(): void {
  const store = als.getStore();
  if (store?.finished) {
    throw new Error(
      'Request transaction has already finished and its connection was released — '
      + 'work that outlives the request must be registered with runAfterCommit (@/lib/afterCommit)',
    );
  }
  if (store?.txUnusable) {
    throw new Error(
      `Request transaction is unusable — a savepoint rollback failed earlier: ${store.txUnusable}`,
    );
  }
}
