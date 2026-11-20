/**
 * The company roles: the one list the app (Settings → User Access, invitations)
 * and the admin portal (admin.isaflow.co.za) both grant and show (#1656, Hein
 * 2026-11-19: the app model wins). Per-module read/write/delete/export/approve
 * permissions refine a role; they are not roles (src/lib/auth/permissionService.ts).
 *
 * No imports, so pages can use it without pulling server code into the bundle.
 * The database enforces the same list (migrations 883/886/908b guards, rewritten
 * by 1010). tests/unit/auth/companyRoleCensus.test.ts fails on any other role
 * list in src/ or pages/.
 */
export const COMPANY_ROLES = ['owner', 'admin', 'manager', 'viewer'] as const;

export type CompanyRole = (typeof COMPANY_ROLES)[number];

export function isCompanyRole(value: unknown): value is CompanyRole {
  return typeof value === 'string' && (COMPANY_ROLES as readonly string[]).includes(value);
}

/** What each role may do before any per-module override. Shown beside the role pickers. */
export const COMPANY_ROLE_SUMMARY: Record<CompanyRole, string> = {
  owner: 'Full access, including owners and billing',
  admin: 'Full access; manages users',
  manager: 'Read, write, export and approve; per-module limits apply',
  viewer: 'Read and export only',
};
