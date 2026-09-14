# R-080 / R-097 — policy/helper parity + auto-post run id CHECK gap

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
  `pg_policies.qual` for `procurement_documents.tenant_isolation_via_parent` on the
  fixture DB, extracts each `(entity_type, table)` pair with a regex, and asserts the
  set equals `OWNERSHIP_PARENT_TABLES`. This is the test that goes red the next time
  either side drifts, regardless of which side changes.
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
2. Reverted migration 693's CHECK to the pre-fix (675) definition on the fixture DB →
   `r097-bank-tx-nonposted-run-id.int.test.ts`'s first case (pending INSERT + run id)
   went red; re-applied 693 and it went green again.

## R-097 — bank_tx_nonposted_unlinked omits auto_post_run_id

### Reproduction
Migration 675's CHECK `bank_tx_nonposted_unlinked` requires `status`,
`matched_journal_line_id`, `reconciliation_id`, `provisional_je_id` and
`allocation_type` to be NULL/'imported' outside `feed_state = 'posted'`, but not
`auto_post_run_id`. Confirmed on the fixture DB (before the fix): an `INSERT` of a
`feed_state = 'pending'` row carrying a real `auto_post_run_id` succeeds. The
`bank_tx_feed_state_guard` trigger (675) already refuses the matching `UPDATE`
(comparing the whole tuple including `auto_post_run_id` when `OLD.feed_state <>
'posted'`), because a trigger only fires on `UPDATE` — this is the `INSERT` gap the
trigger never sees, exactly as the register's `processNotes` describes.

### Class census — every writer of `bank_transactions.auto_post_run_id`
Grepped `src/` and `pages/` (excluding tests) for `auto_post_run_id`:
- `autoPostGateService.ts:260` — `UPDATE ... SET auto_post_run_id = $id WHERE id = $row.id`.
  This UPDATE runs unconditionally on the row the gate just allocated; the existing
  675 trigger already blocks it on a non-posted row (tuple comparison), so this
  writer only ever succeeds on an already-'posted' row. Unaffected by the new CHECK.
- `autoPostHandCorrection.ts:130` and `autoPostUndoService.ts:164` — both `UPDATE
  ... SET auto_post_run_id = NULL`, clearing the column. Always admissible (NULL
  satisfies the new CHECK's `auto_post_run_id IS NULL` arm trivially).
- `bankIngestionPersistence.ts`'s `insertFeedRow` — the only `INSERT` that sets
  `feed_state` (to `'pending'` or `'posted'` per the normalized transaction) — never
  sets `auto_post_run_id` at all (omitted from the column list, defaults to NULL).
  This is the shape the new CHECK must keep admitting; proven directly in the test.

No writer inserts a non-NULL `auto_post_run_id` on a non-posted row — the register's
`severityRationale` ("latent... no writer inserts pending rows with a run id") holds.

### Fix
New migration `693_bank_tx_nonposted_unlinked_run_id.sql` (675 is deployed; not
edited). It:
1. Probes `bank_transactions` for existing violating rows (`feed_state <> 'posted'
   AND auto_post_run_id IS NOT NULL`) and `RAISE EXCEPTION` naming the count and up
   to 20 ids if any exist, before touching the constraint.
2. Drops and re-adds `bank_tx_nonposted_unlinked` under the same name, with
   `AND auto_post_run_id IS NULL` added to the non-posted arm, `NOT VALID` then
   `VALIDATE` (matching 675's own pattern for a constraint added after the table
   already has rows).

Applied to the fixture DB (`isaflow_schema_fixture`); no violating rows found.

### Test
`tests/integration/r097-bank-tx-nonposted-run-id.int.test.ts` — four cases, real
Postgres:
1. A pending INSERT carrying a run id is refused (`bank_tx_nonposted_unlinked`).
2. A pending INSERT with no run id — `insertFeedRow`'s actual shape — is admitted.
3. A posted INSERT carrying a run id is admitted (the posted arm of the CHECK
   bypasses the whole non-posted clause).
4. A pending INSERT carrying a pre-existing linked column (`allocation_type`) is
   still refused — no regression on 675's original arms.

Also ran the full R-079 integration suite (7 files, 59 tests) plus
`bank-feed-statement-dedup.int.test.ts` and `rls-policy-coverage.test.ts` against the
new constraint: all green, confirming the auto-post gate/undo/hand-correction paths
are unaffected.

### Mutation
Reverted the constraint to the pre-693 (675) definition directly on the fixture DB;
case 1 of the new test went red (`3 passed | 1 failed`); re-ran 693 and it went green.

## Production impact SQL (read-only, for Hein — NOT run against production)

Register's own probe, to confirm the fix is a no-op on live data before deploying
693 to production:

```sql
-- Should return 0 rows. If it returns any, 693's DO block will refuse to apply
-- and name them — this is the same probe run manually first, for visibility.
SELECT id, company_id, feed_state, auto_post_run_id
FROM bank_transactions
WHERE feed_state <> 'posted' AND auto_post_run_id IS NOT NULL;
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
