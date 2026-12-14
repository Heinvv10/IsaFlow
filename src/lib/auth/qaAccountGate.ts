/**
 * Test and QA logins belong to dev and CI. Until dev had its own GoTrue they were created in the auth service production
 * signs in against, so a test login worked on prod. The rule: a server whose databases are not all dev/CI databases
 * refuses these logins outright, whatever companies they hold. (Slot, W6 and rubric accounts own non-demo sandbox
 * companies, so a membership test would lock them out of dev; the Deploy Verification login is not one of these
 * addresses and is unaffected.) This is defence in depth on the app's own login route: the tenant boundary is still
 * membership in withAuth, and GoTrue's public /auth/v1 token endpoint does not pass through here.
 */
import { envNamesOnlyTestDatabases } from '@/lib/observability/testDatabase';

const QA_LOGIN = /^(golden-slot-\d+|golden-qa-w6|reporting-qa|reporting-qa-approver)@isaflow\.(co\.za|dev)$/i;

export const isQaLoginEmail = (email: string): boolean => QA_LOGIN.test(email.trim());

/** True when `email` is a QA login and this server is not a dev/CI one: it must not sign in. */
export function qaLoginRefused(email: string, env: Record<string, string | undefined> = process.env): boolean {
  return isQaLoginEmail(email) && !envNamesOnlyTestDatabases(env);
}

export const QA_LOGIN_REFUSED = { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' } as const;
