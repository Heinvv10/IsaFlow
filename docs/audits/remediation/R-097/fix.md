# R-080 / R-097 — policy/helper parity + auto-post run id CHECK gap

## Round 2 (blind review of 5c040eda4)

Review found 1 MEDIUM / 3 LOW, all in the R-097/R-080 test reach and the migration
prefix — the underlying fixes were verified correct (injection-safe, company-scoped,
675 untouched, probe-then-RAISE works, idempotent). Addressed below, inline in the
relevant sections:

- **M1 (migration prefix collision)**: 693 collided with a same-numbered file on
  `chore/master-reconciliation-20260914` at review time. That branch has since
  renumbered its own migrations again, off 693 and up to 800-840 — by the time this
  was resolved, 693 was used only by this branch across every ref and worktree. Lead
  decision: **keep 693** (avoids re-applying under a new name on the fixture; a
  reservation for 694 was released). This prefix was contested and then vacated by
  that branch's renumber — **whoever merges this must re-check uniqueness against
  master and every open branch at merge time**, not just trust this file's own
  history.
- **L2 (CHECK still missing sibling columns)**: `allocation_batch_id` and
  `allocation_rule_id` are two more columns the 675 trigger guards on UPDATE that
  the 693 CHECK left open to the same INSERT gap as `auto_post_run_id`. Folded into
  the same migration — see the updated R-097 sections below.
- **L3 (parity test reach)**: the R-080 parity test now checks both `qual` (USING)
  and `with_check` (WITH CHECK — the expression that fences the upload INSERT), and
  FAILS instead of silently under-matching when a policy branch is shaped
  differently than the regex expects. See the updated R-080 Test section.
- **L4 (stale guard rationale)**: `tests/unit/guards/bankFeedStateReaderCensus.test.ts`
  exempted `autoPostHandCorrection.ts` partly because "the 675 CHECK ... omits that
  column — registered"; after the fix that's no longer true. Updated the sentence to
  cite the new migration.

## R-080 — verifyEntityOwnership vs procurement_documents' RLS policy

### Reproduction
`verifyEntityOwnership` (`src/modules/accounting/services/core/documentStorageService.ts`)
hand-coded a `UNION ALL` over five parent tables (`sage_supplier_invoices`,
`customer_invoices`, `supplier_payments`, `customer_payments`, `credit_notes`).
The table's RLS policy `tenant_isolation_via_parent` (migration 497, confirmed live
via `pg_policies.qual` on the fixture DB) covers a sixth: `purchase_orders`. Confirmed
by reading the live policy text, not the migration source (policies get edited in
place — this one hasn't been, but the process note says check anyway):

```
(entity_type)::text = 'purchase_order'::text) AND (EXISTS ( SELECT 1
   FROM purchase_orders p
  WHERE ((p.id = procurement_documents.entity_id) AND ...
```

### Root cause
Two independent hand-written lists of the same six-branch rule, one in the helper,
one in the migrated policy. They can drift, and did: R-080 found the drift.
`VALID_ENTITY_TYPES` (the upload-time allowlist) never included `purchase_order`
either, so no upload could create a `purchase_order`-typed row — but
`pages/api/accounting/documents.ts`'s DELETE handler (`handleDelete`) reads
`entity_type`/`entity_id` off an EXISTING row with no filter on `entity_type`, then
calls `verifyEntityOwnership`. Any `purchase_order`-typed row (e.g. from a future
writer, or data created before `VALID_ENTITY_TYPES` was tightened) would be refused
by the helper even though the RLS policy — and the DB itself — considers it this
company's. Fails closed; no cross-tenant leak. But "the next person to change either
will not know which is authoritative" (audit's own framing) is the real defect.

### Class census
By consumer: `verifyEntityOwnership` has exactly two callers
(`pages/api/accounting/documents.ts` upload + delete, `documentQueryService.ts`'s
`listEntityDocuments`) — grep confirms no other caller assembled its own copy of the
same six-table list.

### Fix
Added `OWNERSHIP_PARENT_TABLES`, one exported `{entityType, table}[]` constant in
`documentStorageService.ts`, documented as the single source of truth for both the
helper and the policy. `verifyEntityOwnership` now builds its `UNION ALL` from the
constant via `sql.unsafe` (table names are compile-time constants, never request
input — same pattern already used elsewhere in the codebase, e.g.
`adminCompanyService.ts`'s sort-column splice).

### Test
- `tests/unit/services/documentStorageService.test.ts` — asserts the constant's
  table list and that `verifyEntityOwnership`'s query references every one of them.
- `tests/integration/r080-ownership-policy-parity.int.test.ts` — reads
  `pg_policies.qual` AND `pg_policies.with_check` for
  `procurement_documents.tenant_isolation_via_parent` on the fixture DB, extracts
  each `(entity_type, table)` pair from both expressions with a regex, and asserts
  each set equals `OWNERSHIP_PARENT_TABLES`. Also counts every
  `(entity_type)::text` reference in the expression and throws if that count
  doesn't match the number of pairs extracted — round 2 review showed a branch
  shaped differently from the rest (e.g. `(entity_type)::text IN (...)`) silently
  fails the pair regex and would otherwise pass a check whose "positive" count came
  from fewer branches than the policy actually has. This is the test that goes red
  the next time either side drifts, regardless of which side changes, and regardless
  of whether the drift lands in USING or WITH CHECK.
- Updated `tests/unit/services/bl84-86-group-idor.test.ts` (BL-85 block): it mocked
  the tagged-template `sql()` call directly; `verifyEntityOwnership` now calls
  `sql.unsafe(text, values)` instead, so the mock and assertions were moved onto
  `sql.unsafe` (`tests/**` sits outside `tsconfig`, so this stale-caller shape was
  a silent runtime failure, not a type error — caught by running the file, not by
  the compiler).

### Mutations run (each observed red, then restored byte-identically)
1. Dropped `purchase_orders` from `OWNERSHIP_PARENT_TABLES` → both the unit test
   (`toContain('FROM purchase_orders ')`) and the integration parity test went red
   (parity test printed the exact drifted key: `+ "purchase_order": "purchase_orders"`
   missing from the received side).
2. Reverted the migration's CHECK to the pre-fix (675) definition on the fixture DB →
   `r097-bank-tx-nonposted-run-id.int.test.ts`'s first case (pending INSERT + run id)
   went red; re-applied the fix and it went green again.
3. (Round 2) `ALTER POLICY ... USING (...)` adding a `(entity_type)::text IN
   ('goods_receipt_note') AND entity_id IN (...)` branch alongside the existing six —
   the shape the round-1 reviewer used to show the old test's blind spot. The updated
   parity test throws (`found 7 (entity_type)::text reference(s) but only parsed 6
   pair(s)`) instead of passing. Restored via re-running migration 497.
4. (Round 2) `ALTER POLICY ... WITH CHECK (...)` dropping the `purchase_order`
   branch from WITH CHECK only (leaving USING untouched) — the round-1 reviewer's
   case that the old test never looked at WITH CHECK. The updated test now fails on
   the WITH CHECK assertion specifically (`- "purchase_order": "purchase_orders"`
   missing). Restored via re-running migration 497.

## R-097 — bank_tx_nonposted_unlinked omits three of the eight columns trigger 675 guards

### Reproduction
Migration 675's CHECK `bank_tx_nonposted_unlinked` requires `status`,
`matched_journal_line_id`, `reconciliation_id`, `provisional_je_id` and
`allocation_type` to be NULL/'imported' outside `feed_state = 'posted'`. Trigger
`bank_tx_feed_state_guard` (675) compares 8 columns on a non-posted row's UPDATE —
the same 5, plus `auto_post_run_id`, `allocation_batch_id` and `allocation_rule_id`.
The CHECK covers only 5 of those 8, so an `INSERT` can carry any of the three
missing columns on a `'pending'` row (a trigger only fires on `UPDATE` — this is the
`INSERT` gap the trigger never sees). Confirmed on the fixture DB (before the fix)
for all three:
- `feed_state='pending', auto_post_run_id=<uuid>` — INSERT succeeded.
- `feed_state='pending', allocation_batch_id=<uuid>` — INSERT succeeded (round 2
  review measurement).
- `feed_state='pending', allocation_rule_id=<uuid>` — INSERT succeeded (same class,
  verified in round 2's fix).

Round 1 only fixed `auto_post_run_id`; round 2 review found the same gap on the
other two trigger-guarded columns and both are fixed in the same migration here,
rather than opening a second migration for what is the same defect against the
same trigger.

### Class census — every writer of the three columns
Grepped `src/` and `pages/` (excluding tests):
- `autoPostGateService.ts:260` — `UPDATE ... SET auto_post_run_id = $id`. Runs
  unconditionally on the row the gate just allocated; trigger 675 already blocks it
  on a non-posted row (tuple comparison), so this writer only ever succeeds on an
  already-'posted' row. Unaffected by the new CHECK.
- `autoPostHandCorrection.ts:130`, `autoPostUndoService.ts:148,164` — `UPDATE ...
  SET auto_post_run_id = NULL, allocation_rule_id = NULL, allocation_rule_name =
  NULL, allocation_batch_id = NULL` (clearing, not setting). Always admissible —
  NULL trivially satisfies the CHECK's `IS NULL` arms.
- `bankAllocationBatchService.ts:89` — `UPDATE bank_transactions SET
  allocation_batch_id = $batchId`. Same class as the gate: an UPDATE on rows the
  caller already allocated, guarded by trigger 675 on a non-posted row.
- `bankRuleAutoPostLine.ts:212` — `UPDATE bank_transactions SET ...,
  allocation_rule_id = $ruleId, ...`. Same: UPDATE, trigger-guarded.
- `bankTxStatusMutations.ts:234`, `bankTransferAutoLink.ts:95-97`,
  `bankAllocationService.ts` (3 sites), `bankTransferLinkService.ts` (2 sites) — all
  `UPDATE ... SET allocation_rule_id = NULL, allocation_batch_id = NULL` (unwind
  paths). Clearing, always admissible.
- `bankIngestionPersistence.ts`'s `insertFeedRow` — the only `INSERT` that sets
  `feed_state` — sets neither `auto_post_run_id`, `allocation_batch_id` nor
  `allocation_rule_id` (omitted from the column list, default NULL). This is the
  shape the CHECK must keep admitting; proven directly in the test.

No writer INSERTs a non-NULL value into any of the three columns on a non-posted
row — every write to them is an UPDATE, and every non-posted UPDATE is already
blocked by trigger 675. The register's "latent" characterisation holds for all
three, not just `auto_post_run_id`.

### Fix
New migration (675 is deployed; not edited — see prefix note below). It:
1. Probes `bank_transactions` for existing violating rows (`feed_state <> 'posted'
   AND (auto_post_run_id IS NOT NULL OR allocation_batch_id IS NOT NULL OR
   allocation_rule_id IS NOT NULL)`) and `RAISE EXCEPTION` naming the count and up
   to 20 ids if any exist, before touching the constraint.
2. Drops and re-adds `bank_tx_nonposted_unlinked` under the same name, adding `AND
   auto_post_run_id IS NULL AND allocation_batch_id IS NULL AND allocation_rule_id
   IS NULL` to the non-posted arm, `NOT VALID` then `VALIDATE` (matching 675's own
   pattern for a constraint added after the table already has rows).

Applied to the fixture DB (`isaflow_schema_fixture`); no violating rows found.

**Migration prefix (round 2 M1)**: `693_bank_tx_nonposted_unlinked_run_id.sql`
collided with `693_control_exception_workflow.sql` on
`chore/master-reconciliation-20260914` at review time (that branch was mid-renumber
when this prefix was first reserved, so the reservation and the renumber never saw
each other). By the time this was investigated, that branch had renumbered again,
off 693 and up to 800-840 — 693 is used only by this branch across every ref and
worktree. Lead decision: **kept 693** rather than rename (avoids re-applying under
a new name on the fixture). Because this prefix was contested and only vacated by
someone else's renumber, **whoever merges this branch must re-check prefix
uniqueness against master and every open branch at merge time** — its history
alone doesn't prove it's still free then.

### Test
`tests/integration/r097-bank-tx-nonposted-run-id.int.test.ts` — six cases, real
Postgres:
1. A pending INSERT carrying a run id is refused (`bank_tx_nonposted_unlinked`).
2. A pending INSERT carrying an `allocation_batch_id` is refused (round 2).
3. A pending INSERT carrying an `allocation_rule_id` is refused (round 2).
4. A pending INSERT carrying none of the three — `insertFeedRow`'s actual shape —
   is admitted.
5. A posted INSERT carrying all three is admitted (the posted arm of the CHECK
   bypasses the whole non-posted clause).
6. A pending INSERT carrying a pre-existing linked column (`allocation_type`) is
   still refused — no regression on 675's original arms.

Also ran the full R-079 integration suite (7 files, 59 tests) plus
`bank-feed-statement-dedup.int.test.ts` and `rls-policy-coverage.test.ts` against the
new constraint: all green, confirming the auto-post gate/undo/hand-correction/
allocation-batch/rule-auto-post paths are unaffected.

### Mutation
Reverted the constraint to the pre-fix (675) definition directly on the fixture DB;
case 1 of the test went red; re-applied the fix and it went green again (round 1).
Round 2: ran the fixed test suite against the widened CHECK (all 3 columns) and
confirmed the two new refusal cases pass against the live constraint.

## Production impact SQL (read-only, for Hein — NOT run against production)

Probe to confirm the fix is a no-op on live data before deploying the migration to
production (covers all three columns after round 2):

```sql
-- Should return 0 rows. If it returns any, the migration's DO block will refuse
-- to apply and name them — this is the same probe run manually first, for
-- visibility.
SELECT id, company_id, feed_state, auto_post_run_id, allocation_batch_id, allocation_rule_id
FROM bank_transactions
WHERE feed_state <> 'posted'
  AND (auto_post_run_id IS NOT NULL OR allocation_batch_id IS NOT NULL OR allocation_rule_id IS NOT NULL);
```

## Residual risk
- R-080: none identified. The parity test pins both sides to the same source; a
  future entity type must be added to `OWNERSHIP_PARENT_TABLES` and the RLS policy
  together, and the test will say which side is missing it.
- R-097: none identified for the auto-post paths census above. If a future writer
  ever needs to INSERT a pending row that legitimately carries a run id (none does
  today), it will need its own migration to relax the CHECK deliberately, not a
  silent regression — this migration's existence is the guard rail for that
  conversation.
