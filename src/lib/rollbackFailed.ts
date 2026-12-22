// src/lib/rollbackFailed.ts
import { log } from '@/lib/logger';
import { cancelBackend } from '@/lib/cancelBackend';

/**
 * How long a ROLLBACK may take to answer. A healthy server answers in milliseconds. Five seconds
 * is far beyond a loaded one, and well inside the pools' 15 s checkout timeout, so a connection
 * that has stopped answering (a half-open socket, a query stuck ahead of it) gives its slot back
 * before the callers queued for it give up. No pool here sets a client-side query_timeout, so
 * without this bound the owner's `finally` would never run.
 */
export const ROLLBACK_TIMEOUT_MS = 5000;
let boundMs = ROLLBACK_TIMEOUT_MS;
let warnedNoCancel = false;

/**
 * Test seam: shortens the bound and returns the restore. It throws unless NODE_ENV is 'test'.
 * Next.js inlines NODE_ENV at build time, so in the server bundle this is an unconditional
 * throw; a script would have to be started with NODE_ENV=test to get past it.
 */
export function setRollbackBoundForTests(ms: number): () => void {
  if (process.env.NODE_ENV !== 'test') throw new Error('setRollbackBoundForTests works only in a test run (NODE_ENV=test)');
  boundMs = ms;
  return () => { boundMs = ROLLBACK_TIMEOUT_MS; };
}

interface Rollbackable { query(text: string): Promise<unknown> }

const UNREADABLE = 'ROLLBACK failed with a value whose message cannot be read';

/** A message for the log only: a string as it is, else its string form, or a marker when that throws. */
function logText(message: unknown): string {
  if (typeof message === 'string') return message;
  try { return String(message); } catch { return UNREADABLE; }
}

/**
 * A thrown value as [an Error to hand on, its message], never throwing: a value that cannot be read becomes a plain Error saying so.
 * An Error whose message reads but is not a string is handed on as it is (R38-6: its code and class kept); only its log text is coerced.
 */
function readable(value: unknown): [Error, string] {
  try {
    if (value instanceof Error) {
      const message: unknown = value.message;
      return [value, logText(message)];
    } else {
      const message = String(value);
      return [new Error(message), message];
    }
  } catch {
    // falls through: its prototype, message or string form cannot be read
  }
  return [new Error(UNREADABLE), UNREADABLE];
}

/**
 * Rolls a transaction back and returns `{ failed: error }` if that FAILED, else null (R-176). Never throws.
 *
 * The error is boxed, never returned bare (#1988): resolving a promise with a value reads its `then`, so an error whose `then` throws
 * would escape here, and one with a `then` of its own could hang the owner or answer null, a failed ROLLBACK read as a success.
 *
 * A ROLLBACK that has not answered within ROLLBACK_TIMEOUT_MS counts as failed and is abandoned.
 * Its promise stays handled, so a late rejection (the destroyed connection ends it with
 * "Connection terminated") cannot surface as an unhandled rejection.
 *
 * On a failure the caller is about to destroy the connection, which does not stop a statement
 * still running on the server, so the backend is asked to cancel it first (cancelBackend).
 */
export async function rollbackError(client: Rollbackable, source: string): Promise<{ failed: Error } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = boundMs;
  const noAnswer = new Error(`ROLLBACK did not answer within ${bound}ms`);
  // The rejection is boxed: resolving a promise with the value itself would read its `then` (a Proxy's trap may throw there).
  const outcome = await Promise.race([
    (async () => client.query('ROLLBACK'))().then(() => null, (err: unknown) => ({ failed: err ?? new Error('ROLLBACK rejected') })),
    new Promise<{ failed: Error }>((resolve) => {
      timer = setTimeout(() => resolve({ failed: noAnswer }), bound);
      timer.unref?.(); // must not keep a script alive
    }),
  ]);
  clearTimeout(timer);
  if (outcome === null) return null;
  const failure = outcome.failed;
  // Never throws, whatever the driver rejected with (round 37, B37-1): a value whose formatting, message or prototype read throws is
  // replaced by a plain Error saying so; a readable Error is returned as it is, so callers keep its code and class.
  const [error, message] = readable(failure);
  log.error(`${source}: ROLLBACK failed, destroying the connection`, { message }, 'DB');
  let cancelSent = false;
  try {
    cancelSent = cancelBackend(client);
  } catch (cancelErr) {
    log.error(`${source}: backend cancel failed`, { message: readable(cancelErr)[1] }, 'DB');
  }
  // A statement is still in flight when the ROLLBACK never answered, or when node-postgres's own
  // query_timeout gave up on it (client.js: 'Query read timeout').
  const inFlight = failure === noAnswer || message === 'Query read timeout';
  if (!cancelSent && inFlight && !warnedNoCancel) {
    // Nothing could be sent to stop it (not a connected pg client, or its key fields changed
    // type). Said once per process.
    warnedNoCancel = true;
    log.warn(`${source}: cannot cancel the backend of a connection that stopped answering; its statement runs on`, {}, 'DB');
  }
  return { failed: error };
}

/**
 * Rolls a transaction back and reports whether that FAILED (R-176). It never throws.
 *
 * A connection whose ROLLBACK did not complete may still be inside its transaction. Returned to
 * the pool, it hands that open (or aborted) transaction to the next caller, whose COMMIT then
 * lands the failed work. So every transaction owner passes this result to `client.release(...)`:
 * pg-pool destroys a client released with a truthy argument. A ROLLBACK that succeeds leaves a
 * reusable connection, and `false` keeps it.
 */
export async function rollbackFailed(client: Rollbackable, source: string): Promise<boolean> {
  return (await rollbackError(client, source)) !== null;
}
