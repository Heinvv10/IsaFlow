## Plan: role mapping before build (isa-unify-roles-1656)

### Root cause (evidence, master 4534e9e62d)
- The admin portal grants company roles from `ALLOWED_COMPANY_ROLES = ['admin','accountant','bookkeeper','viewer']` (`adminUserActionsService.ts:159`). Its link form defaults to **`bookkeeper`** (`UserCompaniesTable.tsx:49`). Migrations 883 and 908b enforce the same list for `platform_admin`.
- The app knows only owner/admin/manager/viewer:
  - `withWriteAccess` lets only `owner/admin/manager` write (`writeRoles.ts:6`), so every POST/PUT/DELETE by an `accountant` or `bookkeeper` is a 403.
  - `permissionService.roleDefault` returns `false` for every module and action for those roles.
  - The Settings → Users role select has no option for them, so it shows the wrong value.
- **Result:** a user the portal adds can sign in but can't do any work ("never got access"). The membership row is real; the role is dead. I could not reproduce the word "pending" from code: the app uses it only for unaccepted invitations. Unverified.
- Per-module permissions (`company_user_permissions`) are **enforced by no API**. `withModulePermission` has zero callers. "No approve" on Suppliers changes nothing today, and a manager approves supplier invoices regardless.

### One role type
New `src/lib/auth/companyRoles.ts`: `COMPANY_ROLES = ['owner','admin','manager','viewer']`, `CompanyRole`, `isCompanyRole`. Every list that uses it today:
- `userAccessService.VALID_ROLES`, `userInvitationService.VALID_ROLES` and `user-access.tsx ROLES` import it.
- So do the portal's `ALLOWED_COMPANY_ROLES`, `UserCompaniesTable` and `/api/invitations` (which also accepts storeman/technician today).

A census test scans `src/` and `pages/` and fails on any new role list outside an explicit allowlist. The allowlist holds:
- platform roles (`AuthRole`/`ROLE_HIERARCHY`: super_admin, system);
- the approval-rule rank ladder (`APPROVER_RANK`: rule thresholds, not memberships);
- bureau practice roles (see below).

### Mapping of existing `company_users.role` and unaccepted `company_invitations.role`
| Old value | New value | Why (no one loses access) |
|---|---|---|
| owner / admin / manager / viewer | unchanged | already the app model |
| `accountant` | **manager** | Today it can't write (403) and has no module defaults. The portal granted it to give working access, and manager is the app role that writes. Approval-rule rank goes 3 → 4: up, never down. |
| `bookkeeper` | **manager** | same as accountant |
| `storeman`, `technician` (invitation-only values) | **viewer** | Today they're read-only in the app (not write roles), and viewer is exactly that. |
| case or whitespace variants of the four (`'Owner '`) | `lower(btrim())` | 908b already counts them that way |
| anything else | **viewer** | Today it can't write. Each one is listed in the backup table and in a NOTICE. |

The migration is additive (`1010_unify_company_roles.sql`):
1. Create the backup table `company_user_roles_backup_1656 (company_users id, user_id, company_id, old_role, new_role, migrated_at)` and fill it **before** any UPDATE. Do the same for invitations.
2. Update `company_users` and the unaccepted invitations by the table above.
3. Replace the 883/908b/886 guard functions so that `platform_admin` and `app_user` judge against the four roles. The portal may now grant `owner`, per your ruling that admin edits exactly the four. The last-owner rules are unchanged.
4. Add a `CHECK (role IN (...))` on both tables, `NOT VALID` then `VALIDATE`.

It touches only columns created on master (user_id, company_id, role, accepted_at, expires_at), no dev-only columns. Before release, the auto-release DB backup plus the table above are the backup. Read-only census for prod, for whoever is allowed to run it:
`SELECT role, count(*) FROM company_users GROUP BY role; SELECT role, count(*) FROM company_invitations WHERE accepted_at IS NULL GROUP BY role;`
Dev today has owner 88 / admin 21 / manager 2 in company_users, no legacy values, and no pending invitations.

### Approve permission becomes real
- Supplier-invoice approve (single route, bulk route, both MCP tools) checks `suppliers:approve` through `checkPermission`. Owner and admin always pass.
- To keep anyone from losing access silently, the **manager default for approve becomes ON**. That matches today, when every manager can approve.
- A manager an owner explicitly sets to "no approve" on Suppliers is refused (403). Test: a manager with `can_approve=false` gets 403, and the mutation (check removed) goes red.
- System and recurring approvals (`recurringTransactionInvoices`) are not user actions and stay unchecked.

### Admin portal shows the app model
- The company-link role select offers owner/admin/manager/viewer, defaulting to **viewer**.
- Each linked company gets the same per-module grid as Settings → Users. New admin API `GET/PUT /api/admin/users/[id]/permissions?company_id=`, using the same `permissionService`.
- The global `users.role` edit (admin/manager/storeman/technician/viewer) is removed. The app reads `users.role` only to recognise `super_admin`, so editing it never changed company access. The profile shows "Platform admin: yes/no". The values stay in place (no data change).
- Bureau practice roles (`bureau_users`: owner/accountant/viewer) are a separate table for practice membership and grant no company access. They're out of scope, labelled "Practice role" in admin.

### Invite
- Owners and admins can invite in the app; a test proves it, and a test proves a manager or viewer is refused.
- Portal "add" already writes a real `company_users` row. With the mapping it is now a working role.

### Rollback
Code: `scripts/rollback-deploy.sh`. Data:
`UPDATE company_users cu SET role = b.old_role FROM company_user_roles_backup_1656 b WHERE b.id = cu.id;`
That runs only after dropping the CHECK constraint and restoring the old guard functions. Both statements go in the migration header.
