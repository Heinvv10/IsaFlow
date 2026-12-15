/**
 * An expected refusal thrown inside `withTransaction` only to roll it back —
 * the caller answers it as a 4xx. It is not a failure, so the rollback is
 * logged at info; every other error still logs at error, exactly as before.
 */
import { log } from '@/lib/logger';
import { loggable, messageOf, once } from '@/lib/thrownValue';

export class TransactionRefusal extends Error {}

/** The one rollback log line `withTransaction` writes, at the level `err` deserves. */
export function logTransactionRollback(message: string, err: unknown): void {
  // Never throws on an unreadable err (a throwing message getter, a revoked Proxy): a throw here would
  // replace the caller's error with the formatting error (#1967).
  if (once(() => err instanceof TransactionRefusal) === true) {
    log.info(message, { refusal: messageOf(err) }, 'DB');
    return;
  }
  log.error(message, loggable(err), 'DB');
}
