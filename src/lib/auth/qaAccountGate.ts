/**
 * Test and QA logins must never reach a real tenant. Until dev had its own GoTrue they were created in the auth service
 * production signs in against, so a test login worked on prod; it saw nothing only while it held no membership. This is
 * the standing rule behind that: a login that carries a QA address and is a member of any company that is not a demo
 * company is refused. (Slot, Deploy Verification and sandbox companies are all `is_demo`.)
 */
import { listLiveCompanyMemberships } from './liveCompanies';

const QA_LOGIN = /^(golden-slot-\d+|golden-qa-w6|reporting-qa|reporting-qa-approver)@isaflow\.(co\.za|dev)$/i;

export const isQaLoginEmail = (email: string): boolean => QA_LOGIN.test(email.trim());

/** True when `email` is a QA login that is a member of a real (non-demo) company: it must not sign in. */
export async function qaLoginHasRealMembership(userId: string, email: string): Promise<boolean> {
  if (!isQaLoginEmail(email)) return false;
  return (await listLiveCompanyMemberships(userId)).some((m) => !m.isDemo);
}

export const QA_LOGIN_REFUSED = { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' } as const;
