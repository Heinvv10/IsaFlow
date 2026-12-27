/**
 * The golden API contexts' connection discipline and the evidence a dropped call leaves (#1984).
 *
 * `z14-weekly-run` failed twice on 14 Dec 2026 with `apiRequestContext.post: read ECONNRESET` on a call the dev server
 * never logged, ~6 s after the previous call on the same context, with no dev-server restart in the run. The suspect
 * is a pooled keep-alive socket the server closed (Node's default `keepAliveTimeout` is 5 s and `next dev` has no flag
 * to change it), which is reused after a long UI step. `Connection: close` makes every call open its own socket, so
 * there is nothing pooled to reuse. A dropped call still fails the test, loudly, with what is needed to tell this
 * theory from another (the call's idle gap, the call count, a fresh probe of the server); it is never re-sent.
 *
 * `route.fetch` shares that pool: go through `fetchRoute`. The header stops a call leaving its socket behind; it does
 * not stop it taking one that a call without the header (`page.request`) left.
 */

import type { Route } from '@playwright/test';

export const CLOSE_HEADERS = { Connection: 'close' } as const;

/**
 * `route.fetch` with CLOSE_HEADERS added to the headers it would send (the caller's, else the request's own). A reused
 * socket fails with `route.fetch: read ECONNRESET` when the server was too busy to answer before its keep-alive timer
 * fired. A dropped call still fails the test; it is never re-sent.
 */
export function fetchRoute(route: Route, options: NonNullable<Parameters<Route['fetch']>[0]> = {}): ReturnType<Route['fetch']> {
  return route.fetch({ ...options, headers: { ...(options.headers ?? route.request().headers()), ...CLOSE_HEADERS } });
}

const DROPPED = /\b(ECONNRESET|ECONNREFUSED|EPIPE)\b|socket hang up/;
/** A gap this long on a context is logged even when the call succeeds: the Node keep-alive default is 5 s. */
const NOTABLE_IDLE_MS = 4_000;

export interface CallLog { calls: number; inflight: number; lastEndedAt: number }

export function newCallLog(): CallLog {
  return { calls: 0, inflight: 0, lastEndedAt: Date.now() };
}

export class DroppedCallError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = 'DroppedCallError';
  }
}

/** One GET of `/api/health` on a fresh connection: is the server up right now, or did it restart? */
export function healthProbe(baseURL: string): () => Promise<string> {
  return async () => {
    try {
      const res = await fetch(new URL('/api/health', baseURL), { headers: CLOSE_HEADERS, signal: AbortSignal.timeout(3_000) });
      return `health ${res.status}`;
    } catch (err) {
      return `health unreachable (${err instanceof Error ? err.message : String(err)})`;
    }
  };
}

/** Run one API call; a dropped connection becomes a DroppedCallError carrying the evidence, anything else passes through. */
export async function trackCall<T>(
  log: CallLog, method: string, path: string, call: () => Promise<T>, probe: () => Promise<string>,
): Promise<T> {
  const started = Date.now();
  // Idle is only meaningful when nothing else is in flight on this context (a Promise.all would skew it).
  const idleMs = log.inflight === 0 ? started - log.lastEndedAt : 0;
  log.inflight += 1;
  log.calls += 1;
  const n = log.calls;
  if (idleMs >= NOTABLE_IDLE_MS) process.stderr.write(`[api-idle] ${method} ${path} call ${n} after ${idleMs} ms idle\n`);
  try {
    return await call();
  } catch (err) {
    const code = DROPPED.exec(String(err))?.[0];
    if (!code) throw err;
    const server = await probe();
    const line = `dropped connection (${code}) on ${method} ${path}: call ${n} on this context, idle ${idleMs} ms since the previous call ended, `
      + `failed after ${Date.now() - started} ms; server now: ${server}. Connection: close was sent, so no pooled socket was reused; `
      + 'the dev server log has no entry for this request if it never reached a handler. Not re-sent.';
    process.stderr.write(`[dropped-call] ${line}\n`);
    throw new DroppedCallError(line, err);
  } finally {
    log.inflight -= 1;
    log.lastEndedAt = Date.now();
  }
}
