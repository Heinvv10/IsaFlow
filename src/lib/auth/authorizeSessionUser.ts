/**
 * The signed-in user of the /oauth/authorize consent page (pages/oauth/authorize.tsx, getServerSideProps).
 *
 * null: no session the page accepts (no access cookie, or a token verifyToken refuses), so the page sends the
 * browser to /login and back. A GoTrue outage is thrown, never read as signed out.
 *
 * `refusal`: an account a platform admin has switched off (users standing, requireActiveAccount, the rule
 * withUserAuth and /api/auth/login apply). The page shows that message and nothing of the account: no company
 * name, no consent form. A users row that does not exist yet (signed up, not provisioned) is not a refusal.
 */
import { IMPERSONATION_PROOF_COOKIE } from '@/lib/auth/impersonation-cookies';
import { ACCESS_COOKIE } from '@/lib/auth/cookies';
import { verifyToken } from '@/lib/auth/gotrue';
import { AuthUpstreamUnavailableError } from '@/lib/auth/authUpstream';
import { requireActiveAccount } from '@/lib/auth/requireActiveAccount';

export async function authorizeSessionUser(
  cookies: Record<string, string>,
): Promise<{ userId: string } | { refusal: string } | null> {
  const accessToken = cookies[ACCESS_COOKIE];
  if (!accessToken) return null;
  let userId: string;
  try {
    userId = (await verifyToken(accessToken, cookies[IMPERSONATION_PROOF_COOKIE])).sub;
  } catch (err) {
    if (err instanceof AuthUpstreamUnavailableError) throw err;
    return null; // a token the page does not accept: the login redirect
  }
  if (!userId) return null;
  const standing = await requireActiveAccount(userId);
  return standing ? { refusal: standing.message } : { userId };
}
