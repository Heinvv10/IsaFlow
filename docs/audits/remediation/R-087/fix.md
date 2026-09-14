# R-087: supplier statement mark-reconciled has no server-side gate (MEDIUM)

Branch `fix/audit-r087-supplier-statement-gate`, cut from `origin/master` `7d708aac1`.

## Trigger

Measured by the R-059 round-8 blind reviewer: `markReconciled` in
`supplierStatementReconService.ts` stamped `status = 'reconciled'` on a statement
carrying a variance of 300, unconditionally. The route
(`pages/api/accounting/supplier-statements/[id]/mark-reconciled.ts`) called it with no
check of its own. The only thing stopping this in practice was the detail page's
`canReconcile` flag disabling the button — a direct POST (curl, a script, a future MCP
tool) bypassed it entirely.

## Reproduction (before the fix)

`tests/integration/r087-supplier-statement-mark-reconciled-gate.int.test.ts`, run against
the pre-fix service+route (verified by `git stash`-ing the fix and re-running): a
reconciliation header stored `variance = 0` (struck at creation, before a 300 bill was
raised for the same supplier). POSTing `/mark-reconciled` returned 200 and flipped
`status` to `'reconciled'` regardless. Restoring the fix, the same request now returns
a 4xx and the row is untouched.

## Root cause

Two related gaps:

1. **No gate at all.** `markReconciled` never read `variance` — creation and Rematch
   (`R-059` round 10) both measure it, but marking reconciled skipped the read entirely.
2. **Staleness.** Even a variance check reading the STORED column would have been
   wrong: a bill posted, approved, or edited for the supplier between the last Rematch
   and this call moves the true variance without moving the stored one. Only Rematch
   used to re-measure it, and Rematch is optional — a user can go straight from
   Create to Mark Reconciled.

## Fix

`markReconciled` now:

1. `SELECT ... FOR UPDATE`s the header row (same lock discipline as `rematchLines`,
   which already held the row for its own check-then-act).
2. Recomputes the variance THROUGH `measureOurSide` — the one function creation and
   Rematch already call — against the AP ageing **as at the statement date**, not
   today, and not the stored column.
3. Refuses with a typed `ReconciliationVarianceError` (a 4xx, thrown before any write)
   when the recomputed variance is non-zero, OR when `missing_in_isaflow_count` /
   `amount_diff_count` (the counts from the last Rematch's line-matching) are nonzero
   — the same three-part rule the UI's `canReconcile` flag already enforced.
4. Only on success does it write: `status = 'reconciled'`, plus the freshly recomputed
   `isaflow_balance` / `variance` (so the row reflects what it was actually judged
   against, not a stale figure from the last Rematch).

**One function, not two copies.** `src/modules/accounting/services/capture/supplierStatementReconGate.ts`
is a new, zero-import module exporting `canMarkReconciled(recon)`. Both the server
(`markReconciled`) and the client page
(`pages/accounting/ap/supplier-statements/[id].tsx`, `canReconcile`) now call it —
previously the UI's `Math.abs(recon.variance) <= 0.01 && ...` was a hand-copied rule
with no server twin, so the two rules could (and did) drift.

`pages/api/accounting/supplier-statements/[id]/mark-reconciled.ts` catches
`ReconciliationVarianceError` and answers `apiResponse.badRequest` (400) — safe even
though `withAuth` commits 4xx responses, because nothing was written before the throw.

## Class census

Every path that can set `supplier_statement_reconciliations.status = 'reconciled'`,
found by grepping the table name across `src/`, `pages/`, and `src/lib/mcp`:

| Surface | Disposition |
|---|---|
| `markReconciled` (service) | **FIXED** — this item |
| `pages/api/.../mark-reconciled.ts` (the only caller) | **FIXED** — 4xx mapping |
| `src/lib/mcp/tools/inventoryAndAp.ts` | Reads AP ledger only; its own docstring says it does not read `supplier_statement_reconciliations` at all. No MCP tool writes this table. |
| Bulk actions / imports | None found — `grep -rl supplier_statement_reconciliations` outside the three files above returns nothing. |

**Customer-side twin.** No `customer_statement_reconciliations` table or equivalent
exists — `supplierStatementService.ts` (our own AP statement) and
`ar/statementEmailService.ts` (our own AR statement) both BUILD a statement of our own
books; neither compares it against a statement the counterparty sent us, so there is
no "mark reconciled" action to gate on the customer side. Confirmed by grep for
`customer_statement_reconciliations` / `debtor.*reconcil` — no hits.

**Bank reconciliation "complete" twin — NOT the same shape, not fixed here.**
`bankReconciliationService.completeReconciliation` (`src/modules/accounting/services/bank/bankReconciliationService.ts:111`)
already has a variance gate: `if (Math.abs(recon.difference) > 0.01) throw new Error(...)`.
Two things are worse than R-087's fix, worth a follow-up item (not fixed here — out of
this item's scope, register decides the R-id):

1. **No row lock.** `getReconciliationById` then the gate then the transaction is
   check-then-act with no `FOR UPDATE` — a concurrent adjustment or feed change
   between the read and the `UPDATE ... SET status = 'completed'` isn't excluded.
2. **Plain `Error`, not a typed 4xx.** `withErrorHandler` maps an un-typed thrown
   `Error` to 500 (`src/lib/api-error-handler.ts`), not the caller-fixable 4xx this
   register class calls for — a client can't distinguish "you have a real
   variance" from a server bug by status code alone. (Not registered as a defect this
   round, since the CALLER of `completeReconciliation` — the route — is not in
   `affectedPaths` for R-087; flagging for the lead to decide whether it's worth its
   own item.)

## Mutations run (each red before the fix, green after)

1. **Remove the `canMarkReconciled` check** from `markReconciled` (restore the old
   unconditional `UPDATE`) → `supplierStatementReconMarkReconciled.test.ts`'s five
   refusal tests fail (resolve instead of reject); the integration test's refusal case
   fails (200 instead of 4xx, row flips to `reconciled`). Restored.
2. **Read the STORED `variance` column instead of recomputing** → the
   "recomputes against the header row, not a caller-supplied variance" unit test and
   the integration test's first case (stale-clean header, fresh 300 variance) both go
   green incorrectly for the wrong reason once, then are caught by asserting
   `getAPAgingDetail` was actually called with the statement date. Restored.
3. **Drop the `FOR UPDATE`** → no test currently forces a concurrency failure (would
   need a two-connection race harness); documented as residual risk below rather than
   asserted mechanically, matching the same lock the pre-existing `rematchLines`
   relies on.

Actual break-and-restore verified by `git stash` of the two touched source files
(service + route) and re-running the integration test — see Reproduction above; both
files restored byte-identical (`git stash apply` + `git stash drop`, diff confirmed
clean before recommitting).

## Gate lines

Unit (`env -u DATABASE_URL bunx vitest run tests/unit/services/capture/supplierStatementReconMarkReconciled.test.ts tests/unit/services/capture/supplierStatementReconGate.test.ts tests/unit/services/capture/supplierStatementReconOrchestration.test.ts tests/unit/services/capture/supplierStatementReconService.test.ts`):
```
Test Files  4 passed (4)
     Tests  42 passed (42)
```

Integration (`source <scratchpad>/fixture.env && bunx vitest run --config vitest.integration.config.ts --no-file-parallelism tests/integration/r087-supplier-statement-mark-reconciled-gate.int.test.ts tests/integration/r059-supplier-statement-detail-population.int.test.ts tests/integration/r059-supplier-statement-balances-population.int.test.ts`):
```
Test Files  3 passed (3)
     Tests  9 passed (9)
```

Full CI gate (`env -u DATABASE_URL bun run ci`, via the shared load limiter):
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
[ci] unit-tests PASS
[ci] component-tests PASS
[ci] migration-naming PASS
[ci] build PASS
[ci] all checks passed
```
exit 0. (Earlier runs in this session failed on `tsc`/`eslint`/`vitest`/`next`: command
not found — a peer session's `next build` had deleted through the shared `node_modules`
symlink mid-run; unrelated to this diff, and re-run clean once the worktree had its own
`node_modules` again.)

`typedRefusalReachesAgent.test.ts`'s master-wide census (every `readonly code`
declared under `src/` must be in `REFUSAL_CODES` or `NOT_A_REFUSAL_CODES`) initially
failed against `RECONCILIATION_VARIANCE`; added to `REFUSAL_CODES` in
`src/lib/mcp/tools/toolHelpers.ts`, alongside its sibling `RECONCILIATION_CLOSED`.

## Production impact SQL (for Hein — not run)

Register's `historicalDataImpact` asks for a count of supplier statements marked
reconciled whose recomputed variance is non-zero. The recompute needs the same AP
ageing rewind this fix calls (`getAPAgingDetail`), which is not expressible as a single
SQL statement (it applies `documentInLedgerAsAtFragment` + `documentInPopulationExpr`
per invoice). A close proxy, comparing the STORED `variance` at reconciliation time
(cheap, but blind to drift since the last Rematch — likely an undercount):

```sql
SELECT company_id, id, supplier_id, statement_date, supplier_balance, isaflow_balance,
       variance, missing_in_isaflow_count, amount_diff_count
FROM supplier_statement_reconciliations
WHERE status = 'reconciled'
  AND (ABS(variance) > 0.01 OR missing_in_isaflow_count > 0 OR amount_diff_count > 0)
ORDER BY statement_date DESC;
```

## Residual risk

- The `FOR UPDATE` closes the check-then-act window against a concurrent `rematchLines`
  or a second `markReconciled` call, but not against a bill posted/approved for the
  supplier in a fully separate transaction that commits between this lock's acquisition
  and its own release — Postgres row locks don't block a writer to a DIFFERENT table
  (`supplier_invoices`). That gap is inherent to comparing two tables without locking
  the whole supplier's AP population, and pre-dates this fix (same gap in Rematch).
  Out of scope for R-087, which is specifically the missing check, not this second
  extremely narrow race.
- The bank-reconciliation twin's two weaknesses (no lock, untyped error) are flagged
  above for the lead to register or wave into a follow-up; not touched by this diff.
