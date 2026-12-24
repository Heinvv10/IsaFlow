// src/lib/auth/deferredEnd.ts
/**
 * The deferred response flush shared by the four wrappers that own a request transaction:
 * withAuth, the Bearer pipeline, withExtensionToken and withPlatformAdmin.
 *
 * The handler calls res.json/res.end INSIDE the open transaction. Next's res.json and res.send
 * both funnel through res.end, so swapping res.end for a buffer holds back the one final end()
 * until the wrapper has COMMITted or rolled back; the wrapper then replays it through realEnd.
 *
 * R-159: a handler that THROWS never returns to the replay. The wrappers used to roll back and
 * rethrow with res.end still swapped, so every later answer (an outer withErrorHandler, Next's
 * own 500) landed in the buffer and the client hung. answerThrow puts the real end back and
 * answers the throw itself, exactly as withErrorHandler would. replayEnd sends the buffer after
 * the transaction is final and never throws, so nothing past COMMIT reaches the wrapper's catch.
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import * as Sentry from '@sentry/nextjs';
import { log } from '@/lib/logger';
import { codeOf, once } from '@/lib/thrownValue';
import { respondToUnhandledError } from '@/lib/api-error-handler';
import { sanitizeRoute } from '@/lib/sentry/tags';

export interface DeferredEnd {
  /** The response's own end, as it was before the swap. */
  readonly realEnd: (...args: unknown[]) => unknown;
  /** True once the handler has called end. */
  readonly ended: boolean;
  /** The arguments of that one end call; null until then. */
  readonly args: unknown[] | null;
}

const held = new WeakMap<NextApiResponse, { ended: boolean; args: unknown[] | null }>();

/** Swaps res.end for a buffer that keeps the first call and ignores the rest. */
export function deferEnd(res: NextApiResponse): DeferredEnd {
  const state = { realEnd: res.end.bind(res) as (...args: unknown[]) => unknown, ended: false, args: null as unknown[] | null };
  held.set(res, state);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (res as any).end = (...args: unknown[]) => {
    if (state.ended) return res; // double-end guard — flush exactly once
    state.ended = true;
    state.args = args;
    return res;
  };
  return state;
}

/**
 * Drops the held end, so that the next one counts: for a step that fails after the handler has answered, whose error
 * answer must replace that answer and not follow it. With nothing held it does nothing.
 */
export function forgetEnd(res: NextApiResponse): void {
  const state = held.get(res);
  if (state) Object.assign(state, { ended: false, args: null });
}

export interface ThrowContext {
  /** The wrapper, for the log line. */
  source: string;
  companyId?: string;
  userId?: string;
  /** Wrapper-specific fields for the log line, e.g. the extension's connectionId. */
  extra?: Record<string, unknown>;
  /** answerThrow only: whether the caller's ROLLBACK succeeded. */
  rolledBack?: boolean;
}

/** An error's text for a log line; an error whose message cannot be read must not escape. */
function describe(err: unknown): { message: string; stack?: string } {
  try {
    return err instanceof Error ? { message: err.message, stack: err.stack } : { message: String(err) };
  } catch {
    return { message: '[unprintable error]' };
  }
}

/**
 * Ends a response whose status line is already on the wire and whose transaction did not
 * commit. Closing it cleanly would hand the client a complete-looking 2xx for a rolled-back
 * write, so the connection is aborted instead.
 */
export function abortResponse(res: NextApiResponse): void {
  res.destroy();
}

/**
 * Reports a transaction that could not be finalised after the handler responded: a COMMIT that
 * failed, or (handlerFailed) the ROLLBACK of a request the handler had already answered 5xx.
 * One log line with the request and its tenant, under the message alerts watch, and a Sentry
 * capture. It never throws: the caller still has a response to send.
 */
export function reportFinalizeFailure(
  req: NextApiRequest,
  res: NextApiResponse,
  err: unknown,
  ctx: ThrowContext & { handlerFailed: boolean; connectionDestroyed: boolean; component?: string },
): void {
  // The path only: some routes carry a secret in the query string.
  const route = sanitizeRoute(req.url);
  log.error(`${ctx.source}: transaction finalize failed after handler responded`, {
    url: route,
    status: res.statusCode,
    handlerFailed: ctx.handlerFailed, // distinguishes a failed COMMIT (2xx) from a failed ROLLBACK (5xx)
    connectionDestroyed: ctx.connectionDestroyed,
    companyId: ctx.companyId,
    userId: ctx.userId,
    ...ctx.extra,
    message: describe(err).message,
    sentryCaptured: true, // captured below; the log bridge must not send it twice
  }, ctx.component ?? 'Auth');
  if (process.env.SENTRY_ENABLED !== 'true') return;
  try {
    Sentry.captureException(err, {
      tags: { ...(ctx.companyId && { company_id: ctx.companyId }), ...(route && { route }) },
      ...(ctx.userId && { user: { id: ctx.userId } }),
    });
  } catch (sentryErr) {
    log.warn(`${ctx.source}: Sentry capture failed`, describe(sentryErr), 'Auth');
  }
}

/**
 * Answers a COMMIT that failed. The buffered 2xx must not go out: the write did not land, or its
 * outcome is unknown. 500 COMMIT_FAILED replaces it; a response whose status line is already on
 * the wire is aborted, because a clean close would read as success. A COMMIT that failed on a lock
 * (55P03 lock timeout, 40P01 deadlock, 40001 serialization: a deferred check waiting for another
 * request, migration 1018 round 13) rolled back whole, so a retry can pass: 503 COMMIT_RETRY.
 */
export function answerCommitFailed(res: NextApiResponse, deferred: DeferredEnd, err?: unknown): void {
  if (RETRYABLE_COMMIT_CODES.has(once(() => String(codeOf(err) ?? '')) ?? '')) {
    if (!res.headersSent) res.setHeader('Retry-After', '1');
    answerInstead(res, deferred, 503, { success: false, data: null, code: 'COMMIT_RETRY',
      message: 'Another request was changing the same records, so nothing was saved. Retry in a moment.' });
    return;
  }
  answerInstead(res, deferred, 500, { success: false, data: null, message: 'An unexpected error occurred', code: 'COMMIT_FAILED' });
}
const RETRYABLE_COMMIT_CODES = new Set(['55P03', '40P01', '40001']);

/** Sends `payload` as `status` in place of the buffered end; a response already on the wire is aborted. */
export function answerInstead(res: NextApiResponse, deferred: DeferredEnd, status: number, payload: unknown): void {
  if (res.headersSent) {
    abortResponse(res);
    return;
  }
  dropRouteAnswerHeaders(res);
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  deferred.realEnd(body);
}

/**
 * sec-numrace F1: a replaced answer must not carry what the route set for the answer it meant to give. Its
 * Set-Cookie (impersonate: the target's session) would land in the browser while the transaction, audit row
 * included, rolled back; its Location would redirect into work that did not happen; its Content-Disposition
 * (a PDF download) would save the JSON error as the file it named.
 */
function dropRouteAnswerHeaders(res: NextApiResponse): void {
  res.removeHeader('Set-Cookie');
  res.removeHeader('Location');
  res.removeHeader('Content-Disposition');
}

/**
 * Sends the buffered end once the transaction is final. It never throws: the transaction may
 * already have COMMITted, so a failure here (Node refuses `end({ id })`, for one) must not
 * reach the wrapper's catch, which would ROLLBACK a committed write and tell the client it
 * failed. It is logged and the response aborted. `rolledBack`: the handler's own 5xx is replayed
 * over a ROLLBACK, so it goes out without the route's Set-Cookie and Location — a rolled-back
 * request must not hand out a session.
 */
export function replayEnd(res: NextApiResponse, deferred: DeferredEnd, ctx: ThrowContext, rolledBack = false): void {
  if (!deferred.ended) return;
  try {
    if (rolledBack && !res.headersSent) dropRouteAnswerHeaders(res);
    deferred.realEnd(...(deferred.args ?? []));
  } catch (err) {
    log.error(`${ctx.source}: response replay failed after the transaction was finalised`, {
      companyId: ctx.companyId, userId: ctx.userId, ...ctx.extra, ...describe(err),
    }, 'Auth');
    abortResponse(res);
  }
}

/**
 * Answers a throw inside the request transaction (from the handler, or from the wrapper's own
 * steps such as BEGIN or the rate limiter), after the caller has tried to roll back. `deferred`
 * is null when the throw came before the swap. Never rethrows: the response is the only answer.
 */
export function answerThrow(
  req: NextApiRequest,
  res: NextApiResponse,
  deferred: DeferredEnd | null,
  err: unknown,
  ctx: ThrowContext,
): void {
  // The real end goes back first, so nothing below can leave the client on the dead buffer.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (deferred) (res as any).end = deferred.realEnd;
  const route = sanitizeRoute(req.url);
  log.error(`${ctx.source}: request threw inside its transaction`, {
    route,
    rolledBack: ctx.rolledBack,
    companyId: ctx.companyId,
    userId: ctx.userId,
    ...ctx.extra,
    ...describe(err),
    sentryCaptured: true, // captured below; the log bridge must not send it twice
  }, 'Auth');
  if (process.env.SENTRY_ENABLED === 'true') {
    try {
      Sentry.captureException(err, {
        tags: { ...(ctx.companyId && { company_id: ctx.companyId }), ...(route && { route }) },
        ...(ctx.userId && { user: { id: ctx.userId } }),
      });
    } catch (sentryErr) {
      log.warn(`${ctx.source}: Sentry capture failed`, describe(sentryErr), 'Auth');
    }
  }
  if (res.headersSent) {
    // A streaming route already sent its status line; it cannot become a 500. Abort it unless
    // it already ended through the real end, which must not be cut off mid-flush.
    if (!res.writableEnded) abortResponse(res);
    return;
  }
  dropRouteAnswerHeaders(res);
  try {
    respondToUnhandledError(res, err);
  } catch (respondErr) {
    // The responder read something off the error that threw. Answer with a fixed body.
    log.error(`${ctx.source}: error response failed`, describe(respondErr), 'Auth');
    const body = JSON.stringify({ success: false, data: null, message: 'An unexpected error occurred', code: 'INTERNAL_SERVER_ERROR' });
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(body);
  }
}
