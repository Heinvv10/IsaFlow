// eslint-disable no-console -- This module is the logging fallback path; using
// console is intentional when structured logging is unavailable.
import type { NextApiHandler, NextApiRequest, NextApiResponse } from 'next';
import * as Sentry from '@sentry/nextjs';
import { apiLogger } from '@/lib/logger';
import { runWithRequestContext, generateRequestId } from '@/lib/observability/requestContext';
import { logRequestCompleted } from '@/lib/observability/requestLogger';
import { setTenantTags, sanitizeRoute } from '@/lib/sentry/tags';
import { safeCorsOrigin } from '@/lib/cors';
import { redactShareToken, redactTokenParams } from '@/lib/observability/redactShareToken';
import { respondIfLockTimeout } from '@/lib/apiDocumentLock';
import { respondIfReconciliationCompleted } from '@/lib/apiReconciliationCompleted';
import { respondIfBillSupplierDeleted } from '@/lib/apiBillSupplierDeleted';
import { respondIfPspComponentRefused, respondIfRunKindUnsupported } from '@/lib/apiRunKindUnsupported';
import { respondIfPayrollRunRoleRefused } from '@/lib/apiPayrollRunRoleRefused';
import { respondIfImpersonationForbidden } from '@/lib/auth/impersonationGuard';
import { loggableRequestBody, loggableUrl, maskedKeySet, sanitizeRequestBody } from '@/lib/sanitizeRequestBody';

/**
 * Standard API error response
 */
export interface ApiErrorResponse {
  success: false;
  data: null;
  message: string;
  code?: string;
  details?: Record<string, unknown>;
}

/**
 * Standard API success response
 */
export interface ApiSuccessResponse<T = unknown> {
  success: true;
  data: T;
  message?: string;
}

export type ApiResponse<T = unknown> = ApiSuccessResponse<T> | ApiErrorResponse;

export interface WithErrorHandlerOptions {
  /** The body fields the request log may hold, for a route whose body is credentials: nothing else is logged. */
  logBodyFields?: readonly string[];
  /** Body keys this route's request log must not show, at any depth: pay under a key too common to mask everywhere. */
  maskBodyKeys?: readonly string[];
}

/**
 * Wraps an API handler with error handling.
 *
 * Generic R extends NextApiRequest to support AuthenticatedNextApiRequest,
 * CompanyAuthedRequest, or plain NextApiRequest without requiring `as any` casts.
 * The handler's res parameter is typed as NextApiResponse<any> so callers that
 * declare `res: NextApiResponse` (without a type argument) are assignable.
 */
 
export function withErrorHandler(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler: (req: any, res: NextApiResponse<any>) => unknown,
  options: WithErrorHandlerOptions = {},
): NextApiHandler {
  const maskedKeys = maskedKeySet(options.maskBodyKeys);
  return async (req: NextApiRequest, res: NextApiResponse) => {
    const requestId = generateRequestId();
    const startTime = Date.now();
    res.setHeader('X-Request-Id', requestId);

    // Defensive isolation: nest a fresh scope so setTenantTags never writes to
    // the global hub even if withAuth is absent or the wrap order is reversed.
    const runScoped = async () => {
      if (process.env.SENTRY_ENABLED === 'true') {
        setTenantTags({ requestId, route: sanitizeRoute(req.url) });
      }

      await runWithRequestContext(requestId, async () => {
      const safeUrl = loggableUrl(redactShareToken(req.url ?? ''), maskedKeys);
      try {
        // CORS — single source of truth in src/lib/cors.ts (pentest M11).
        const origin = safeCorsOrigin(req.headers.origin);
        if (origin) {
          res.setHeader('Access-Control-Allow-Origin', origin);
          res.setHeader('Vary', 'Origin');
          res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
          res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        }

        // Handle OPTIONS request for CORS
        if (req.method === 'OPTIONS') {
          return res.status(200).end();
        }

        // Log incoming request
        apiLogger.info({
          type: 'request',
          method: req.method,
          url: safeUrl,
          query: redactTokenParams(sanitizeRequestBody(req.query, 0, maskedKeys) as typeof req.query),
          body: req.method !== 'GET' ? loggableRequestBody(req, options.logBodyFields, maskedKeys) : undefined,
        }, `API Request: ${req.method} ${safeUrl}`);

        // Execute the actual handler
        await handler(req, res);

        // Log successful response
        const duration = Date.now() - startTime;
        apiLogger.info({
          type: 'response',
          method: req.method,
          url: safeUrl,
          statusCode: res.statusCode,
          duration: `${duration}ms`,
        }, `API Response: ${req.method} ${safeUrl} - ${res.statusCode} (${duration}ms)`);

      } catch (error) {
        const duration = Date.now() - startTime;

        // Log error with context
        apiLogger.error({
          type: 'error',
          method: req.method,
          url: safeUrl,
          error: error instanceof Error ? error.message : 'Unknown error',
          stack: error instanceof Error ? error.stack : undefined,
          duration: `${duration}ms`,
          sentryCaptured: error instanceof Error, // captured just below; the log bridge must not send it twice
        }, error instanceof Error ? undefined : 'API handler threw a non-Error value');

        if (process.env.SENTRY_ENABLED === 'true' && error instanceof Error) {
          Sentry.captureException(error);
        }

        // Check if headers were already sent
        if (res.headersSent) {
          apiLogger.warn({ method: req.method, url: safeUrl }, 'Headers already sent, cannot send error response');
          // R-159: the status line is on the wire, so it cannot become a 500. If the response
          // was never ended (always so under withAuth / Bearer / extension, whose end is
          // buffered), mark the failure so the wrapper rolls back instead of COMMITting, and
          // abort it rather than leave it open. A response the handler already ended is left
          // alone: destroying it could cut its body off mid-flush.
          if (!res.writableEnded) {
            res.statusCode = 500;
            res.destroy();
          }
          return;
        }

        respondToUnhandledError(res, error);
      } finally {
        // Standard-shape request-completion log line. Reads userId/companyId
        // off req if withAuth populated them; otherwise null.
        const anyReq = req as unknown as {
          user?: { id?: string };
          companyId?: string;
        };
        logRequestCompleted({
          req,
          res,
          startMs: startTime,
          userId: anyReq.user?.id ?? null,
          companyId: anyReq.companyId ?? null,
        });
      }
    });
    }; // end runScoped

    if (process.env.SENTRY_ENABLED === 'true') {
      await Sentry.withIsolationScope(runScoped);
    } else {
      await runScoped();
    }
  };
}

/**
 * withErrorHandler's answer to an error it caught: a lock timeout is 503, a refused Login-as
 * session is 403, anything else is 500 with the message masked in production. Exported so the
 * auth wrappers answer a throw that escapes their handler the same way (R-159).
 */
export function respondToUnhandledError(res: NextApiResponse, error: unknown): void {
  // Contention on a document number, a claimed document or a time-entry
  // row is transient and the caller should retry — it is not a bug, and
  // the generic 500 below masks its message in production, so the user
  // could not tell the two apart. 503 (not 4xx) because 55P03 leaves the
  // transaction aborted and withAuth must ROLLBACK; see apiDocumentLock.
  if (respondIfLockTimeout(res, error)) {
    return;
  }
  // R-032 L5: a Login-as session refused by an approving service — raised
  // before that service reads or writes anything.
  if (respondIfImpersonationForbidden(res, error)) {
    return;
  }
  // D12: a write refused because it would change a COMPLETED bank reconciliation — 409, raised before any write.
  if (respondIfReconciliationCompleted(res, error)) {
    return;
  }
  // Wave 6 FQa: a pay run this release cannot handle — 409, raised before any write (payrollRunKindGuard).
  if (respondIfRunKindUnsupported(res, error)) {
    return;
  }
  // Wave 6 PSP: a component a personal service provider cannot carry — 409, raised before any write (pspComponentGuard).
  if (respondIfPspComponentRefused(res, error)) {
    return;
  }
  // Wave 7 AD1: a pay run status definer refused the caller's role (1063 PR002) — 403; the request's writes are undone.
  if (respondIfPayrollRunRoleRefused(res, error)) {
    return;
  }
  // A bill written onto a supplier merged into another or deleted (1021's supplier-live trigger), or a live bill onto a cancelled
  // goods received note (its grn-live trigger) — 409, typed.
  if (respondIfBillSupplierDeleted(res, error)) {
    return;
  }

  // Send error response — mask internal details in production
  const errorMessage =
    process.env.NODE_ENV === 'production'
      ? 'An unexpected error occurred'
      : error instanceof Error ? error.message : 'An unexpected error occurred';

  res.status(500).json({
    success: false,
    data: null,
    message: errorMessage,
    code: 'INTERNAL_SERVER_ERROR',
    ...(process.env.NODE_ENV === 'development' && {
      details: error instanceof Error ? {
        message: error.message,
        stack: error.stack,
      } as Record<string, unknown> : { error: String(error) },
    }),
  });
}

/**
 * Creates a standard success response
 */
export function successResponse<T>(data: T, message?: string): ApiSuccessResponse<T> {
  return {
    success: true,
    data,
    ...(message && { message }),
  };
}

/**
 * Creates a standard error response
 */
export function errorResponse(
  message: string,
  code?: string,
  details?: Record<string, unknown>
): ApiErrorResponse {
  return {
    success: false,
    data: null,
    message,
    ...(code && { code }),
    ...(details && process.env.NODE_ENV === 'development' && { details }),
  };
}

/**
 * Common HTTP error responses
 */
export const HttpErrors = {
  BadRequest: (message = 'Bad Request') =>
    errorResponse(message, 'BAD_REQUEST'),

  Unauthorized: (message = 'Unauthorized') =>
    errorResponse(message, 'UNAUTHORIZED'),

  Forbidden: (message = 'Forbidden') =>
    errorResponse(message, 'FORBIDDEN'),

  NotFound: (message = 'Not Found') =>
    errorResponse(message, 'NOT_FOUND'),

  MethodNotAllowed: (method: string) =>
    errorResponse(`Method ${method} not allowed`, 'METHOD_NOT_ALLOWED'),

  InternalServerError: (message = 'Internal Server Error') =>
    errorResponse(message, 'INTERNAL_SERVER_ERROR'),

  DatabaseError: (message = 'Database operation failed') =>
    errorResponse(message, 'DATABASE_ERROR'),

  ValidationError: (message = 'Validation failed', details?: Record<string, unknown>) =>
    errorResponse(message, 'VALIDATION_ERROR', details),
};
