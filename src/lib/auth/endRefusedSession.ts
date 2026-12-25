/**
 * Ends the GoTrue session a request opened (or was handed) and is about to refuse, before it answers: the sign-in
 * routes that prove a password or a code and then still refuse (account status, a second factor still owed, an
 * identity mismatch, a QA login on the wrong server). Scope `local`: only the session `accessToken` names; the
 * person's other sessions, on other devices, are never touched, whether the account is active or not.
 *
 * A failure is logged and swallowed: the refusal stands (the caller answers as it would have), and a retry would
 * only open another session. The log names the failure's kind only, never its message, which can carry a token or
 * GoTrue's reply. A session already gone (403 session_not_found) is the outcome wanted, not a failure.
 */
import { log } from '@/lib/logger';
import { logout } from './gotrue';
import { GoTrueLogoutError, isSessionAlreadyGone } from './gotrueErrors';
import { AuthUpstreamUnavailableError } from './authUpstream';
import { isInstance, once } from '@/lib/thrownValue';

function failureKind(err: unknown): string {
  const verdict = once(() => (err instanceof GoTrueLogoutError ? `gotrue ${err.status}${err.errorCode ? ` ${err.errorCode}` : ''}` : null));
  if (typeof verdict === 'string') return verdict;
  if (isInstance(err, AuthUpstreamUnavailableError)) return 'auth upstream unavailable';
  const name = once(() => (err instanceof Error ? err.name : null));
  return typeof name === 'string' ? name : typeof err;
}

export async function endRefusedSession(accessToken: string, where: string, fields: Record<string, unknown>): Promise<void> {
  try {
    await logout(accessToken, 'local');
  } catch (err) {
    if (isSessionAlreadyGone(err)) return; // already ended: nothing left to revoke
    log.warn(`${where}: ending the refused session failed`, { ...fields, failure: failureKind(err) }, 'Auth');
  }
}
