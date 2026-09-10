# Admin historical import HTTP reproduction

Exact source baseline: `600de7e4b`. Author: admin_import_red.
Worktree: `.worktrees/mcp-admin-import-red-20260910`.
Scope: two new test files and this evidence document only. No production changes.

## Fixtures and actual boundary

`tests/integration/controls/adminHistoricalImportFixture.ts` validates the explicit
forensic target before connecting: local `127.0.0.1:33149/isaflow_schema_fixture`.
It derives a separate middleware connection URL with PostgreSQL startup role
`platform_admin`, checks actual `current_user` and `rolbypassrls`, and never creates
or changes shared database roles. The synthetic administrator is a new active
`users.role=super_admin` person with **no company membership**. The fixture creates
owned customer/supplier, seven system accounts and a closed November 2023 period.

A real Node HTTP listener uses Next apiResolver and the actual default
`pages/api/admin/migration/sage-commit.ts` export, including withAdmin,
withPlatformAdmin, the database role gate, admin custom-header check and withCsrf.
Requests use locally signed synthetic GoTrue-format cookies. No auth middleware,
SQL, accounting service, transaction or approval implementation is mocked.
This is local actual middleware HTTP proof, not production or interactive GoTrue
sign-in proof. The database login is the synthetic fixture owner with a startup
SET ROLE; this does not prove deployed platform_admin login credentials.

## Commands and results

Runtime: Node22.23.1; existing isolated node_modules symlink.
Command after sourcing only the synthetic fixture environment:

```
bunx vitest run --config vitest.integration.config.ts tests/integration/controls/adminHistoricalImport.int.test.ts
```

- First run handle32639, exit1: 1pass, 2 genuine capability failures, 3 fixture
  failures. The fixture incorrectly joined supplier_invoice_items.invoice_id;
  actual schema/service uses supplier_invoice_id. Corrected only that fixture.
- Second run handle81093, exit1: **4passed, 2failed**, 1.25 seconds total.
  Logs: sibling artifacts/admin-import-red-first.log and admin-import-red-second.log.
- Both runs terminal; fixture pools and local listener closed; heavy lease released.

Passing evidence: active global admin reaches the actual route without fabricated
membership; ordinary member, missing X-Admin-Request and bad CSRF each return403;
AR and AP per-record failures leave owned invoices, invoice items, journals,
journal lines and operation effects unchanged.

Confirmed capability failures (HTTP200 summary, created0/failed1):

- AR original 2023-11-14 invoice, net1000/VAT150/gross1150: `Historical import
  requires an explicit persisted import authorization`.
- AP same original date/material: `Authenticated control transaction required`.

These two positive RED assertions preserve the missing successful workflow.
**They are not a proposal to trust arbitrary pulled JSON.** Current API cannot
represent retained source, a target-bound issued admin authority or independent
approval. The tests explicitly identify their request as pending the saved-authority
adapter. Once root freezes that contract, replace their legacy request with the
real source/preparation/independent-review/execution sequence before claiming a
positive accounting acceptance pass. Existing safe historical boolean rejection
must remain. No persisted source or valid independent approval is claimed here.

## Source-only adjacent finding

At baseline, sageMigrationCommitService bank processing wraps500 rows in one
savepoint, catches each SQL error inside it, and increments summary.created
before RELEASE SAVEPOINT. A later SQL error can abort/roll back that chunk while
preserving incremented JavaScript counts. Its duplicate query also lacks explicit
company_id. Neither is reproduced by these tests; no confirmed runtime defect or
fix is claimed for banking.

## Next actions and unverified requirements

Root must freeze unforgeable target-bound admin authority, current admin/target
standing locks and saved-source/approval contracts. Then implement successful
closed-original-date AR/AP import with exact monetary assertions and immutable
history, current-authority retry and concurrency. Still required: target standing,
revocation races, self-approval via second token, stale material, cross-tenant
source/evidence, missing settlement evidence, bank chunk rollback counts and
actual final UI workflow. Dedicated TypeScript/lint and independent named-commit
review remain pending; this RED-only test slice is not a green implementation PR.
