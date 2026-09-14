# R-073 + R-078 — practice parent fence; billed time stays in WIP until its invoice issues

**Branch** `fix/audit-r073-r078-practice-fence-wip` · from `origin/master` @ `7d708aac1`
**Migration** none · **Fixer** fix-r073a

This file covers both ids. R-073 is a tenant fence and R-078 is a WIP/AR population rule. They share one area (practice) and one branch.

---

## R-073 — a practice child row could name another company's parent

### Reproduction (fixture `isaflow_schema_fixture`, before the fix)

`tests/integration/r073-practice-parent-fence.int.test.ts` drives the real handlers through `withAuth`, CSRF and write-access, with two throwaway companies A and B. It feeds B's ids into A's calls. On the unfixed tree, **all nine writers stored B's id** (201/200), and a malformed `clientId` gave a **500**:

| Writer | Column | Before |
|---|---|---|
| `client-contacts` POST → `createClientContact` | `practice_client_contacts.client_id` | 201, row stored |
| `clients` POST → `createPracticeClient` | `practice_clients.client_group_id` | 201 |
| `clients/[id]` PUT → `updatePracticeClient` | `practice_clients.client_group_id` | 200 |
| `entry-templates` POST → `createEntryTemplate` | `practice_entry_templates.practice_client_id` | 201 |
| same | `.job_category_id` | 201 |
| same | `.work_item_id` | 201 |
| `entry-templates/[id]` PUT → `updateEntryTemplate` | `.practice_client_id`, `.work_item_id` | 200 |
| `jobs/[id]` PUT → `updateJob` | `practice_jobs.practice_client_id` | 200 |

The FKs are tenant-agnostic and an FK check runs outside RLS. Through the route, `updateJob`'s `RETURNING (SELECT legal_name …)` came back `null` for B's client: RLS hid the name. So under `withAuth` the effect is an **integrity breach** (A's row points at B's parent), not a disclosure. A non-RLS caller (cron, superuser path) would not have that cover.

### Root cause and fix

There was no shared fence for practice parents. Some creates checked (`createJob`, `createTask`, `createWorkItem`, `validateClientCategoryWorkItem`), but their siblings and every update did not. The new module `src/modules/accounting/services/practice/practiceParentFence.ts` adds `assertPracticeParentInCompany(companyId, table, id)`. `table` is a literal union over `practice_clients | practice_client_groups | practice_job_categories | practice_work_items`, never input. The function:

- asks only about the tenant, with no status/`is_active` filter, because an update may keep pointing at an archived client the company owns;
- treats an absent id as no refusal (the columns are nullable);
- reads inside a SAVEPOINT and maps 22P02 to the refusal, so a malformed id can't poison the request tx;
- raises `PracticeParentNotInCompanyError` (`code = 'PRACTICE_PARENT_NOT_FOUND'`, added to `REFUSAL_CODES`).

Every site calls it before its first write. The routes map the typed error to 400. `jobs/[id]` PUT already answered any caught error with 400.

### Census — by column (every FK into a `practice_*` table, from `information_schema` on the fixture)

| Column | Writers | Disposition |
|---|---|---|
| `practice_client_contacts.client_id` | `createClientContact` | **FIXED** |
| `practice_clients.client_group_id` | `createPracticeClient`, `updatePracticeClient`; `bulkImportClients` writes no group | **FIXED** (both) |
| `practice_entry_templates.practice_client_id / job_category_id / work_item_id` | `createEntryTemplate`, `updateEntryTemplate` | **FIXED**. `bulkCreateFromTemplate` already re-validates through `createPracticeEntry`, but the template row itself was planted |
| `practice_jobs.practice_client_id` | `createJob` (already fenced, active client), `updateJob` | `updateJob` **FIXED** |
| `practice_jobs.job_category_id` | `createJob`, `updateJob` | already fenced (company-scoped read) |
| `practice_client_rate_overrides.client_id` | `practiceClientRateOverrideService.createClientRateOverride` (route fences first); `update` scoped by `client_id + company_id`; deprecated unrouted `practiceStaffRateService.createClientRateOverride` | fence added in **both** services (service-level, so a caller that skips the route is covered) |
| `practice_tasks.job_id / parent_task_id` | `createTask`, `updateTask` (fenced); `generateNextRecurringInstance` copies from a company-scoped `getTask`; `stampParentLink` from a company-scoped sweep | already fenced / exempt (id produced by a scoped read) |
| `practice_work_items.category_id` | `createWorkItem` (fenced); `updateWorkItem` doesn't write it | already fenced |
| `time_entries.practice_client_id / job_category_id / work_item_id` | `createPracticeEntry`, `updatePracticeEntry`, `duplicatePracticeEntry` → `validateClientCategoryWorkItem` | already fenced |
| `time_entries.job_id` | no writer in `src`/`pages` | nothing to fence |

Not practice parents, noted only: `practice_clients.assigned_partner_id / assigned_manager_id`, `practice_jobs.partner_id / preparer_id` and `practice_tasks.assigned_to` are user ids written unchecked. That is an intra-platform user reference, not a practice parent, so it is out of scope here.

---

## R-078 — billed time was in neither WIP nor debtors

### Reproduction (before the fix)

`tests/integration/r078-wip-until-issued.int.test.ts` seeds eight shapes, one practice client and one customer each, all approved 100 days ago. It reconciles `getWipAging` against the real `getARAging` at seven dates. On the unfixed tree:

- the time billed to a **draft** invoice (R500) was **in neither** WIP nor AR from the invoice day onward, and the same held for pending, cancelled, legacy-draft and soft-deleted-draft;
- **today**, every WIP consumer reported **0** against an expected **738**: `getWipAging`, `getRevenuePipeline.totalApproved`, `getWipByClient` (board + MCP `wip_report`) and `getJobCostReport.unbilledValue`;
- `totalInvoicedLast30d` at D−30 reported **1018** against 307. It counted `billed_at` (drafts included) and had no upper bound at D.

### The rule (lead's decision, 2026-09-14)

An entry stays in WIP until the invoice it is billed to is **ISSUED**. "Issued" is the AR ageing's own population test, **all three legs**:

1. the status rule, `shared/documentPopulation.documentInPopulationExpr('ci')`, which excludes draft, pending_approval and cancelled (the fragment R-059/R-082 centralised, reused and not re-spelled);
2. the dated soft-delete leg, `shared/softDeleteLedgerPresence.documentInLedgerAsAtFragment`;
3. `COALESCE(invoice_date, created_at::date) <= D`.

So at every D the entry is in WIP exactly when its invoice is not in the ageing: **never both, never neither**. The proof is by outcome (below), not by argument. The consequences are the ageing's own:

- a draft or pending-approval invoice holds its time in WIP;
- a cancelled invoice is out of the ageing at every date, so its time is WIP at every date and billable again;
- a soft-deleted issued invoice leaves AR on its reversal date, so its time returns to WIP on that day;
- a future-dated issued invoice is not in today's ageing, so its time is in today's WIP.

**Today's WIP figure moves.** This is the intended behaviour change. The r059 test's TODAY case moves from 1415 to 1455, because its W9 is on an approved invoice dated +10 days.

"Issued after D" is measured by `invoice_date`, the ageing's cutoff, and **not** by `approved_at`. If the two used different clocks, an invoice approved after its own date would be in both on the days between.

### What changed

- `practice/wipAsOf.ts` holds one definition:
  - `billingExitedAsOf(companyId, D)` (the three legs; `billed` with no resolvable invoice falls back to `billed_at`; anything else undated counts as always exited, as before);
  - `wipInForceAsOf` (built on it);
  - `wipClaimReleased` (the invoice is `cancelled`);
  - `practiceBillable` and `legacyBillable` (the eligibility for re-billing).
- Consumers routed through it:
  - `getWipAging`, `getRevenuePipeline` (both halves; `totalInvoicedLast30d` is now "issued in [D−30, D]");
  - `getWipByClient` (board, and MCP `wip_report` through it). Entries carry `held` and `heldByInvoiceNumber`, and the board page shows a held entry with its invoice number and a disabled checkbox;
  - `getJobCostReport.unbilledValue` (billed/invoiced time on an unissued invoice is unbilled).
- Billing eligibility:
  - `lockEligibleWipEntries` and `markEntriesBilled` use `practiceBillable`;
  - `time-entries-invoice.ts` read and claim use `legacyBillable`;
  - `getUninvoicedEntries` (the legacy picker) admits released time.
- **Cancel is the way back.** Cancel is terminal (`APPROVABLE_STATUSES = draft|pending_approval`, and `send` refuses a cancelled invoice), so a released entry can be re-billed with no risk that the first invoice comes back.
- **Soft-delete refuses a live invoice that carries billed time** (`softDeleteInvoiceGuards.assertInvoiceDeletable`, a `SoftDeleteRefusalError` naming cancel). The undo is unbounded (`soft-delete.ts`: `purgeExpiredDeletes` has no caller), so a delete that released time would let a re-bill followed by an undo put the same hours on two live invoices. A cancelled invoice still deletes, and so does an invoice with no billed time. Invoices soft-deleted **before** this change keep their time in the WIP figure, consistently with the ageing, but not re-billable (see the impact SQL).
- MCP tool descriptions (`wip_report`, `job_cost_report`) now describe the rule.

### Census — every consumer of time-entry billing state (by table: every `FROM time_entries` reader)

| Reader | Question it answers | Disposition |
|---|---|---|
| `practiceReportsService.getWipAging` | WIP as at D | routed (`wipInForceAsOf`) |
| `practiceReportsService.getRevenuePipeline` | WIP as at D; issued in trailing 30d | both routed |
| `practiceWipService.getWipByClient` (+ `wip.ts`, MCP `wip_report`) | today's WIP board | routed; `held` flag |
| `jobCostService.getJobCostReport` (+ MCP `job_cost_report`) | unbilled effort | routed (`billingExitedAsOf` at today) |
| `practiceMonthlyReportService` | calls `getWipAging` | inherits |
| `wipEntryLock.lockEligibleWipEntries`, `practiceTimeEntryWorkflow.markEntriesBilled` | practice re-billing | routed (`practiceBillable`) |
| `time-entries-invoice.ts` read + claim | legacy re-billing | routed (`legacyBillable`) |
| `timeTrackingReportService.getUninvoicedEntries` | legacy picker | admits released time |
| `practiceReportsService.getClientProfitability` | "revenue" = `status='billed'` by entry date | **not changed; registered-worthy, see below** |
| `timeTrackingReportService.markAsInvoiced`, `practiceNotificationService`, `practiceJobService.deleteJob`, `timeTrackingService` CRUD, `timeEntryLock`, `softDeleteInvoiceGuards` | status gates / locks / existence | don't classify billed vs WIP |
| AFS / notes | none reads `time_entries` (`rg` over `services/afs`, `services/reports`) | n/a |

### Evidence by outcome — `r078-wip-until-issued.int.test.ts`

| Shape (amount) | WIP | AR |
|---|---|---|
| draft (500) | from APP, always | never |
| issued (300) | [APP, IVD) | from IVD |
| pending (70) | always | never |
| cancelled (90) | always | never |
| legacy draft (20) | always | never |
| future-dated issued (40) | always up to today | never (today < FUT) |
| soft-deleted draft (11) | always | never |
| soft-deleted issued, reversal on REV (7) | [APP, IVD) and from REV | [IVD, REV) |

At APP, APP+30, IVD, IVD+15, REV, REV+10 and TODAY, every shape's WIP + AR equals its amount exactly, and WIP matches the expectation. Before APP, WIP is 0. Today, aging = pipeline = board = jobCost unbilled = 738. `totalInvoicedLast30d` is 307 at IVD+15 and 0 today.

`r078-wip-release-on-cancel.int.test.ts` covers the rest:

- time on a draft is held, and both paths refuse to bill it again;
- cancelling releases it: the board shows it not held, the practice path re-bills it, and the legacy picker lists it and the legacy route re-bills it;
- a second claim holds it again;
- soft-delete of a draft carrying billed time is refused and `deleted_at` stays null;
- an invoice with no billed time and a cancelled one still delete.

---

### Cancel is available wherever billed time can sit (lead's condition, 2026-09-14)

The refusal only leaves the user a way out if cancel works for every status that can carry billed time, drafts above all. Checked, and no change needed:

- **API.** `customer-invoices-detail.ts` POST `{ action: 'cancel' }` → `cancelCustomerInvoice`. That refuses only a soft-deleted invoice, one with payments or live allocations, or a closed period for its reversal. It has no status gate: draft and pending-approval (no journal, reversal skipped) cancel exactly like approved.
- **UI.** `useCustomerInvoiceActions.canCancel = !['paid', 'partially_paid', 'cancelled'].includes(status)`, so "Cancel Invoice" is offered on draft, pending_approval, approved, sent and overdue.
- The refusal message says "cancel it instead, which returns the time to WIP". The customer invoice UI has no delete button for an invoice; soft-delete is API-only.

`tests/integration/r078-draft-throwaway-e2e.int.test.ts` drives the whole path through the routes: WIP invoice → soft-delete (400, names cancel, `deleted_at` stays null) → cancel via `customer-invoices-detail` (200) → re-bill (201) → re-bill again (400; entry still on the second invoice) → second invoice issued. At every step it checks the WIP ageing, revenue pipeline, WIP board and job-cost unbilled figure. All four say R500 (in WIP) through steps 1–5 and 0 after the issue. The board's `held` goes false → true → true → false → true → true. Mutations E1 (soft-delete guard off), E2 (release keyed on 'void'), E3 (status leg dropped) each turn it red.

## Round 2 (blind review of `4be6dfd00`: 1 MEDIUM, 2 LOW)

**MEDIUM-1: undated approval.** Practice time approved through `timeTrackingService.approveEntries` before e5d0d49df (2026-09-10) has a NULL `approved_at`, because that path has no practice filter. The billed arm required `approved_at <= D`, so such an entry still left WIP when it went on a draft. After a cancel the release arm's `approved_at IS NOT NULL` stranded it: in no report, and not re-billable on the practice path.
- Fix: `wipAsOf.approvedOn` gives `approved` **and `billed`** entries the undated fallback `COALESCE(approved_at, LEAST(entry_date, today))`. A billed entry is certain to have been approved, because `markEntriesBilled` takes only `status = 'approved'`.
- `practiceBillable` releases a cancelled `billed` entry whatever its `approved_at`.
- **Decision, written into `wipAsOf.ts`:** a legacy `invoiced` entry with NULL `approved_at` keeps NO fallback and is not WIP at any date. `time-entries-invoice.ts` also invoices draft and submitted time, so the column is no evidence of approval, and WIP is approved work only. Counting it would put unapproved work in WIP.
  - The cost: legacy time that was approved by the old path and then invoiced to a draft is in neither report while the draft stands.
  - That group is indistinguishable from never-approved time, and the second impact query sizes it.
- Tests:
  - shape `undated` in `r078-wip-until-issued`: WIP at every date, and it reconciles;
  - "time approved with no approved_at … held, released and re-billable" in `r078-wip-release-on-cancel`;
  - the decision, pinned in `r078-round2-edges`.

**LOW-1: clock.** `practiceReportsService.todayString()` used UTC (`toISOString`), while the board, jobCost and the AR ageing use SAST (`fmtDate`). Between 00:00 and 02:00 SAST an invoice issued today was in the default-date WIP ageing and in AR at the same time. Now `fmtDate(new Date())`. `r078-round2-edges` sets the clock to 00:30 SAST: aging, pipeline and board are 0, AR is 700.

**LOW-2:** F2's double-bill sentence is corrected in place (see F2).

Round-2 mutations, each red and each restored byte-identical:

| # | Mutation | Red |
|---|---|---|
| R2a | `todayString` back to UTC | the 00:30 SAST case |
| R2b | no undated fallback for `billed` | 9 of 10 in `r078-wip-until-issued` |
| R2c | same, against the release file | the undated release case |
| R2d | release arm requires `approved_at` again | the undated release case |
| R2e | the fallback extended to legacy `invoiced` | the decision case |

## Mutations (each applied to the file, test run, file restored byte-identical, `cmp` true)

| # | Mutation | Red |
|---|---|---|
| M1 | fence: `company_id = $2` → `$2 IS NOT NULL` | both service-level override tests. **Route cases stay green**: under `withAuth` RLS hides B's rows from the fence's own SELECT, so the explicit filter is what protects non-RLS callers |
| M2 | fence: drop the 22P02 mapping | malformed-id case (500) |
| M3 | drop `createClientContact` fence | contacts POST + malformed |
| M4 / M5 | drop client-group fence on create / update | clients POST / clients PUT |
| M6 / M7 / M8 | drop template client / category / work-item fence | the matching template cases |
| M9 | drop the template-update call | both template PUT cases |
| M10 | drop `updateJob` fence | jobs PUT |
| M11 / M12 | drop override-service / deprecated fence | the matching service case (M11 also reddens the deprecated case through the shared B row) |
| M13 | entry-templates POST stops mapping the typed error | 3 template POST cases (500) |
| W1 | `billingExitedAsOf` without the status leg | 7 dated reconciliations |
| W2 | without the ledger leg | reversal-day, after-reversal, today, consumers |
| W3 | without the date leg | 9 of 10 |
| W4 | written-off arm never WIP | r059 dated cases |
| W5 | release on `'void'` instead of `'cancelled'` | practice + legacy release |
| W6 / W7 | drop the release arm of `practiceBillable` / `legacyBillable` | practice / legacy release |
| C1 | board summary back to `approved AND billed_at IS NULL` | consumers agree |
| C2 | `held` always false | held + release cases |
| C3 / C9 | jobCost ignores `unissued` | consumers agree (integration) / new unit case |
| C4 | pipeline drops the window's lower bound | consumers agree |
| C5 | `markEntriesBilled` back to the old predicate | practice release |
| C6 | soft-delete guard off | refusal case |
| C7 | cancelled invoice no longer exempt | "cancelled one still deletes" |
| C8 | legacy picker back to `approved AND invoiced=false` | legacy release |
| C10 | lock back to the old predicate | practice release |
| C11 | legacy route read back to the old predicate | legacy release |

## Gates — on the final tip `8b2fa87a7` (origin/master `7d708aac1` fetched 2026-09-14, already contained)

Full gate, `bash ci-slot.sh env -u DATABASE_URL bun run ci` (slot 1, 09:33:15), worktree with its own node_modules:

```
[ci] type-check PASS
[ci] lint PASS
[ci] agent-docs PASS
[ci] security-guards PASS
[ci] user-id-casts PASS
[ci] is-active-filters PASS
[ci] raw-transactions PASS
[ci] vat-guard-coverage PASS
[ci] self-defining-universe PASS
[ci] findings-numbering PASS
[ci] migration-rls PASS
 Test Files  969 passed (969)
      Tests  13341 passed | 5 skipped (13346)
[ci] unit-tests PASS
 Test Files  91 passed (91)
      Tests  564 passed (564)
[ci] component-tests PASS
[ci] migration-naming PASS
[ci] build PASS
[ci] all checks passed
[ci-slot] exit 0
```

Integration, fixture, `--no-file-parallelism`, on `8b2fa87a7`: `r073-practice-parent-fence` (21), `r078-wip-until-issued` (10), `r078-wip-release-on-cancel` (5), `r078-draft-throwaway-e2e` (1), `r059-wip-aging-as-of`, `k-040-wip-billed-count-rollback`, `k-040-wip-overlapping-runs-double-bill`, `k107-wip-invoice-double-bill`, `k107-time-entries-invoice-route` (27 together):

```
 Test Files  9 passed (9)
      Tests  64 passed (64)
EXIT=0
```

`customer-ownership-fence*.int.test.ts` were not run: `assertNotProductionDb` refuses any database but `isaflow_dev`/`isaflow_test`, and neither touches a practice service.

## Production impact SQL — for Hein, NOT run

```sql
-- R-073: practice child rows whose parent belongs to another company.
SELECT 'contacts.client_id' AS col, c.company_id, count(*) FROM practice_client_contacts c
  JOIN practice_clients p ON p.id = c.client_id WHERE p.company_id <> c.company_id GROUP BY 1, 2
UNION ALL SELECT 'clients.client_group_id', c.company_id, count(*) FROM practice_clients c
  JOIN practice_client_groups g ON g.id = c.client_group_id WHERE g.company_id <> c.company_id GROUP BY 1, 2
UNION ALL SELECT 'templates.practice_client_id', t.company_id, count(*) FROM practice_entry_templates t
  JOIN practice_clients p ON p.id = t.practice_client_id WHERE p.company_id <> t.company_id GROUP BY 1, 2
UNION ALL SELECT 'templates.job_category_id', t.company_id, count(*) FROM practice_entry_templates t
  JOIN practice_job_categories k ON k.id = t.job_category_id WHERE k.company_id <> t.company_id GROUP BY 1, 2
UNION ALL SELECT 'templates.work_item_id', t.company_id, count(*) FROM practice_entry_templates t
  JOIN practice_work_items w ON w.id = t.work_item_id WHERE w.company_id <> t.company_id GROUP BY 1, 2
UNION ALL SELECT 'jobs.practice_client_id', j.company_id, count(*) FROM practice_jobs j
  JOIN practice_clients p ON p.id = j.practice_client_id WHERE p.company_id <> j.company_id GROUP BY 1, 2
UNION ALL SELECT 'rate_overrides.client_id', o.company_id, count(*) FROM practice_client_rate_overrides o
  JOIN practice_clients p ON p.id = o.client_id WHERE p.company_id <> o.company_id GROUP BY 1, 2
UNION ALL SELECT 'time_entries.practice_client_id', te.company_id, count(*) FROM time_entries te
  JOIN practice_clients p ON p.id = te.practice_client_id WHERE p.company_id <> te.company_id GROUP BY 1, 2;

-- R-078: time that was in NEITHER WIP nor AR until this change, and moves into today's WIP.
-- `undated_approval` = a practice `billed` entry with NULL approved_at (approved by the pre-2026-09-10
-- approveEntries path); round 2 counts it from its entry date. Legacy `invoiced` + NULL approved_at
-- is excluded here because it stays out of WIP by decision — the next query counts it.
SELECT te.company_id, ci.status, (ci.deleted_at IS NOT NULL) AS deleted,
       (ci.invoice_date > CURRENT_DATE) AS future_dated, (te.approved_at IS NULL) AS undated_approval,
       count(*) AS entries, sum(te.line_total) AS value
FROM time_entries te
JOIN customer_invoices ci ON ci.id = te.invoice_id AND ci.company_id = te.company_id
WHERE te.status IN ('billed', 'invoiced') AND te.billable
  AND (te.approved_at IS NOT NULL OR te.status = 'billed')
  AND (COALESCE(ci.status, '') IN ('draft', 'pending_approval', 'cancelled')
       OR ci.deleted_at IS NOT NULL OR ci.invoice_date > CURRENT_DATE)
GROUP BY 1, 2, 3, 4, 5 ORDER BY 1;

-- R-078 round 2: legacy `invoiced` time with NO approved_at on an invoice that is not issued. By
-- decision it is not WIP (the legacy route also invoices draft/submitted time, so the column is no
-- evidence of approval); it is therefore in neither report while the invoice stays unissued. Those
-- approved by the old path before 2026-09-10 cannot be told apart from never-approved time — this
-- is the size of that ambiguity.
SELECT te.company_id, ci.status, count(*) AS entries, sum(te.line_total) AS value
FROM time_entries te
JOIN customer_invoices ci ON ci.id = te.invoice_id AND ci.company_id = te.company_id
WHERE te.status = 'invoiced' AND te.billable AND te.approved_at IS NULL
  AND (COALESCE(ci.status, '') IN ('draft', 'pending_approval', 'cancelled')
       OR ci.deleted_at IS NOT NULL OR ci.invoice_date > CURRENT_DATE)
GROUP BY 1, 2 ORDER BY 1;

-- R-078: invoices ALREADY soft-deleted while carrying billed time. Their time is WIP again but is
-- not re-billable (a soft-delete never releases). Each needs a human decision: undo and cancel, or leave.
SELECT ci.company_id, ci.id, ci.invoice_number, ci.status, ci.deleted_at, count(te.id) AS entries,
       sum(te.line_total) AS value
FROM customer_invoices ci
JOIN time_entries te ON te.invoice_id = ci.id AND te.company_id = ci.company_id
WHERE ci.deleted_at IS NOT NULL AND ci.status <> 'cancelled' AND te.status IN ('billed', 'invoiced')
GROUP BY 1, 2, 3, 4, 5;
```

## Out-of-scope findings, for the lead to register

**F1 — Client profitability counts unissued billing as revenue.** `practiceReportsService.getClientProfitability` computes revenue as `SUM(CASE WHEN te.status = 'billed' THEN line_total END)` over entries whose `entry_date` falls in the period. It therefore counts:
- time billed to a draft, pending-approval, soft-deleted or cancelled invoice (all WIP since R-078), so revenue and WIP now claim the same hours;
- nothing billed through the legacy route (`status = 'invoiced'`), so that revenue is understated.

The fix would route the revenue leg through `wipAsOf.billingExitedAsOf` at the period end and include `'invoiced'`. That changes a reported revenue figure, so it needs a decision.

**F2 — `markAsInvoiced` writes an unfenced invoice id and skips the billed check.** `reports/timeTrackingReportService.markAsInvoiced`, reached from `pages/api/accounting/time-entries-action.ts` (the `markInvoiced` action), writes `invoice_id = <body invoiceId>` with no check that the invoice belongs to the company. That is the R-067 class, with the parent being `customer_invoices`. Its WHERE is `status = 'approved' AND billable`. *(Round 2 correction: round 1 said this could re-point an entry already billed on the practice path onto a second invoice. It cannot. `markEntriesBilled` sets `status = 'billed'`, no writer returns a billed entry to `'approved'`, and the reviewer measured `updated: 0` on exactly that input. Only the unfenced `invoice_id` half of F2 stands.)* A foreign or non-existent id does not resolve for the company, so `billingExitedAsOf` treats the entry as always exited: WIP is understated, never inflated.

**F3 — Practice user-id columns are written unchecked.** These all take a user id from the request body with no check that the user belongs to the company:
- `practice_clients.assigned_partner_id` / `assigned_manager_id` (`create/updatePracticeClient`);
- `practice_jobs.partner_id` / `preparer_id` (`createJob`, `updateJob`);
- `practice_tasks.assigned_to` (`createTask`, `updateTask`).

It is the same shape as R-073, with the parent being users / `company_users` rather than a practice table.

**F4 — `practiceReportsService.ts` is over the 300-line limit.** It was already 351 lines on master and is about 359 after R-078's pipeline window. It needs its own split, for example the utilisation/profitability and the WIP/pipeline functions into separate files. That is a pure move, deliberately not mixed into this change.

**F5 — Invoices soft-deleted before R-078 hold billed time that cannot be released.** A live (non-cancelled) customer invoice soft-deleted before this change, with time entries billed to it, keeps its time in the WIP figure, consistently with the ageing. A soft-delete never releases, so that time is not re-billable, and `cancelCustomerInvoice` refuses a soft-deleted invoice. Each one needs a human decision: undo the delete, then cancel it. The third query in the impact SQL above lists them.

## Residual notes

1. A legacy `'invoiced'` entry re-billed through the practice path keeps `invoiced = true`, and a practice entry re-billed through the legacy route keeps its old `billed_at`. Neither flag is read once the entry is on a live invoice (`wipClaimReleased` and `billingExitedAsOf` key on `invoice_id`), but the columns are then stale history.
2. The WIP board page change (a held entry shows its invoice number instead of a checkbox) was verified through the service and the integration tests, and it passes type-check, lint and build. It was **not** loaded in a browser.
3. The shared node_modules was emptied twice (08:47–08:58) during this work, invalidating two gate runs. Both final gates above ran on this worktree's own node_modules.
