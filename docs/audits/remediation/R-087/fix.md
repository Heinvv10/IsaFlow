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
a WIP commit of the pre-fix service+route (checked out into a scratch worktree; `git
stash` is forbidden in this repo because `refs/stash` is shared across every worktree
and session — corrected here after review round 1 flagged that the original writeup
described using it): a reconciliation header stored `variance = 0` (struck at creation,
before a 300 bill was raised for the same supplier). POSTing `/mark-reconciled` returned
200 and flipped `status` to `'reconciled'` regardless. On the fixed commit, the same
request now returns a 4xx and the row is untouched.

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
2. Refuses immediately, before any recompute, if the statement is already
   `'reconciled'` (round 2, L3 below).
3. Recomputes the variance THROUGH `measureOurSide` — the one function creation and
   Rematch already call — against the AP ageing **as at the statement date**, not
   today, and not the stored column.
4. Recomputes the mismatch counts THROUGH `buildFreshLineInserts` — the same
   `loadSupplierInvoices` + `buildInserts` pair Rematch persists, extracted into one
   function both now call — instead of trusting the stored
   `missing_in_isaflow_count` / `amount_diff_count` (round 2, M1 below).
5. Refuses with a typed `ReconciliationVarianceError` (a 4xx, thrown before any write)
   when the recomputed variance is non-zero, OR when the FRESH mismatch counts are
   nonzero — the same three-part rule the UI's `canReconcile` flag already enforced,
   now with both halves measured at the same moment.
6. Only on success does it write: `status = 'reconciled'`, plus the freshly recomputed
   `isaflow_balance` / `variance` / mismatch counts (so the row reflects what it was
   actually judged against, not a stale figure from the last Rematch).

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
this item's scope, register decides the R-id). **Corrected after review round 1 (L5):**
the route (`pages/api/accounting/bank-reconciliations-action.ts:63-66`) actually answers
**400**, not 500 — it catches every thrown error, generic or typed, and maps all of them
to 400. The real defect is the OPPOSITE of what the original writeup here claimed: that
catch-all also swallows a genuine server fault raised mid-write inside
`createAdjustmentEntry` (journal posted, then a later step throws) as a 400, and
`withAuth` COMMITs a 4xx — so an unrelated bug there could commit a partial write, not
just mis-report a real variance refusal as a client error.

1. **No row lock.** `getReconciliationById` then the gate then the transaction is
   check-then-act with no `FOR UPDATE` — a concurrent adjustment or feed change
   between the read and the `UPDATE ... SET status = 'completed'` isn't excluded.
   Confirmed reachable by the round-1 reviewer (probe B1): a bank line posted for 50
   in a still-open transaction, then a concurrent `completeReconciliation` that read
   the difference before that commit, produced `status = 'completed'` with
   `difference = -50.00` on the same row.
2. **Plain `Error`, not a typed 4xx.** The route's catch-all already returns 400 for
   this specific throw, so the caller-visible refusal itself isn't broken today — but
   nothing distinguishes it from any other exception through the same catch (the
   partial-write risk above), and a status code alone can't tell a real-variance
   refusal from a server fault. (Not registered as a defect this round, since the
   CALLER of `completeReconciliation` — the route — is not in `affectedPaths` for
   R-087; flagging for the lead to decide whether it's worth its own item.)

## Mutations run (each red before the fix, green after)

1. **Remove the `canMarkReconciled` check** from `markReconciled` (restore the old
   unconditional `UPDATE`) → `supplierStatementReconMarkReconciled.test.ts`'s five
   refusal tests fail (resolve instead of reject); the integration test's refusal case
   fails (200 instead of 4xx, row flips to `reconciled`). Restored.
2. **Read the STORED `variance` column instead of recomputing** → measured RED: the
   "recomputes against the header row, not a caller-supplied variance" unit test fails
   because `getAPAgingDetail` is never called, and the integration test's stale-clean-
   header case fails (200 instead of a 4xx, row flips to `reconciled` at the stale
   variance). Restored.
3. **Round 2 (M1): read the STORED `missing_in_isaflow_count` / `amount_diff_count`
   instead of recomputing them via `buildFreshLineInserts`** → RED: the new
   "gates on a fresh line match, not stale header counts" unit test and the new
   integration case (Rematch to 0 counts, then cancel the two matched bills and
   capture one replacement bill of the same total) both fail — the statement
   reconciles at a stale-clean `missing_in_isaflow_count = 0` while a fresh match
   would show 2 lines missing in IsaFlow. Restored.
4. **Round 2 (L3): remove the already-reconciled status check** → RED: the new
   "refuses to re-mark an already-reconciled statement" tests (unit + integration)
   fail — a second `markReconciled` call resolves and rewrites `variance`,
   `isaflow_balance` and `reconciled_by`. Restored.
5. **Drop the `FOR UPDATE`** → RED (round 2, L2): a new two-session test in the same
   integration file (`r087-supplier-statement-mark-reconciled-gate.int.test.ts`,
   `als.run` pattern matching `tests/integration/api/creditNoteLock.test.ts`) has
   session A hold the row with a raw `FOR UPDATE` and then change
   `supplier_balance` while still holding it; `markReconciled` on session B must
   block and then see A's write. With the lock removed, `settled` flips `true`
   within the 700ms window instead of staying `false` — B read the header before
   A's change landed. Restored.

Break-and-restore for rounds 1 and 2 was verified against a WIP commit of the pre-fix
files checked out into a disposable scratch tree, never `git stash` — a round-1 finding
(L5) was that the original version of this document described using `git stash`, which
this repo's CLAUDE.md forbids (`refs/stash` is shared across every worktree and
session). Corrected.

## Gate lines

Unit (`env -u DATABASE_URL bunx vitest run tests/unit/services/capture/supplierStatementReconMarkReconciled.test.ts tests/unit/services/capture/supplierStatementReconGate.test.ts tests/unit/services/capture/supplierStatementReconOrchestration.test.ts tests/unit/services/capture/supplierStatementReconService.test.ts`):
```
Test Files  4 passed (4)
     Tests  45 passed (45)
```
(Round 1 was 42; round 2 added 3 tests to `supplierStatementReconMarkReconciled.test.ts` for M1 and L3.)

Integration, round 3 final (`source <scratchpad>/fixture.env && bunx vitest run --config vitest.integration.config.ts --no-file-parallelism` against both R-087 files plus every supplier-statement-recon integration file, so the `buildFreshLineInserts`/`persistLinesAndUpdateCounts` changes' effect on Rematch itself is proven, not just asserted):
```
tests/integration/r087-supplier-statement-mark-reconciled-gate.int.test.ts   (4 tests: base ×2, M1 round1, L3)
tests/integration/r087-mark-reconciled-round2.int.test.ts                   (3 tests: M1 SPLIT, L2 lock, L2 concurrent)
tests/integration/r059-supplier-statement-detail-population.int.test.ts
tests/integration/r059-supplier-statement-balances-population.int.test.ts
tests/integration/r059-statement-recon-rematch.int.test.ts
tests/integration/r059-statement-recon-match-candidates.int.test.ts
tests/integration/r059-statement-recon-as-at-statement-date.int.test.ts
tests/integration/k053-statement-recon-variance.int.test.ts

Test Files  8 passed (8)
     Tests  26 passed (26)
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

## Browser check (review round 1, L4)

`pages/accounting/ap/supplier-statements/[id].tsx`'s `handleMarkReconciled` now reads
`json.error?.message` from the route's real error envelope (`{ error: { code, message } }`
— it previously read the non-existent top-level `json.error` and showed a hardcoded
"Failed to mark reconciled") and calls `void load()` on refusal, not just on success.

Verified in a real browser against a dev server on this worktree (`bunx next dev -p
3287`, `isaflow_dev`, own PID killed after):

1. Seeded a company/supplier/statement in `isaflow_dev` whose STORED header ties
   (`supplier_balance = isaflow_balance = variance = 0.00`) but carries one open,
   unclaimed bill of 300 — the page loads showing `Variance R 0,00` and an enabled
   "Mark reconciled" button, exactly the stale-display shape L4 is about.
2. Clicked "Mark reconciled". Network: `POST .../mark-reconciled` → **400**, followed
   by a `GET .../supplier-statements/:id` reload (the fix's `void load()`).
3. Screenshot: a red toast reading **"This statement cannot be marked reconciled: the
   variance, recomputed now, is -300.00 (or a mismatched line remains). Rematch it
   first."** — the server's real message, not the old generic string.

Session minted via GoTrue `generate_link` + `/verify` (memory: "mint dev session
without password") through a temporary, `NODE_ENV !== 'production'`-gated route
(`pages/api/_dev-mint-session-r087.ts`) — deleted before this round's gates ran, never
committed. Every seeded row was deleted from `isaflow_dev` afterward.

## Review round 2 (rev-r087b): 1 MEDIUM, 3 LOW

Scored `e80f69e70`. M1 (round 1), L3 and L4 held; the browser check passed. Four new
findings, all fixed here.

**MEDIUM (M1, part 2): an admit wrote only the header's fresh variance/counts and left
`supplier_statement_lines` (and `missing_in_statement_count`) at whatever the last
Rematch produced.** Reviewer's SPLIT probe: one matched line (X), one synthetic
`missing_in_statement` line for bill Y; Y is cancelled; POST mark-reconciled returns
200 with `missing_in_isaflow_count: 0` in the header while the LINE table still lists
X as `missing_in_isaflow` and names Y (now cancelled) as missing. Fixed:
`markReconciled` now calls `persistLinesAndUpdateCounts(reconciliationId, freshInserts)`
— the exact writer Rematch uses — before the header UPDATE, so the reconciled record's
lines and all three counts describe the SAME fresh match the gate just judged. The
header UPDATE no longer sets `missing_in_isaflow_count`/`amount_diff_count` directly;
`persistLinesAndUpdateCounts` owns all three counts now. **This also corrects fix.md's
own claim (previously at what is now line ~59): "the row reflects what it was actually
judged against" was false before this round — it now holds.** Test:
`tests/integration/r087-mark-reconciled-round2.int.test.ts` → "M1 — an admit persists
the fresh lines, not just the fresh counts".

**LOW (L2, corrected): the "ties at creation" fixture didn't tie.** The original L2
test used the shared `SUPPLIER`, which carries the top-level `beforeAll`'s 300
`R087-BILL` — a statement made with it at `(0, 0, 0)` is refused on ANY read, stale or
fresh, so the test proved nothing about the lock specifically. Fixed by giving that
test its own `supplierL2` with no bills. **Also added the concurrent double-mark test
finding 2 asked for**, in the new `r087-mark-reconciled-round2.int.test.ts`: two real
`markReconciled` calls, each wrapped in its OWN explicit transaction (the shape
`withAuth` gives a real request — a bare, un-transacted client lets its `FOR UPDATE`
auto-commit and release after the first SELECT, which is exactly mutation MB2's gap).
Verified red under MB2 (plain SELECT, then a late useless `FOR UPDATE`, keeping the
stale header): B resolved instead of being rejected. Green with the real fix: B blocks
until A commits, then is rejected as `ReconciliationAlreadyReconciledError`, and
`reconciled_by` stays A's.

**LOW (L3, doc): `pages/api/accounting/supplier-statements/.claude.md` still said "No
server-side gate".** Neither it nor its generated `AGENTS.md` mirror was in the R-087
diff, so a future agent reading it would be told something the commit made false.
Rewrote both `mark-reconciled` entries and added a Recent changes line; regenerated
the mirror with `bun run agent-docs:generate` (75 mirrors regenerated, only this one
changed — confirmed via `git status`).

**LOW (L4, size): the service file (398 lines) and the round-1 integration test file
(459 lines after round 1's additions) both broke the 300-line limit.** Split along a
real seam, no behaviour change:
- `supplierStatementReconService.ts` (now 226 lines) keeps `createReconciliation`,
  `getReconciliation`, `listReconciliations`, the shared types, and `measureOurSide`
  (exported — `createReconciliation` still needs it).
- New `supplierStatementReconLifecycle.ts` (226 lines) holds `rematchLines`,
  `markReconciled`, `buildFreshLineInserts`, and the three typed error classes;
  imports `measureOurSide` and the `SupplierStatementReconciliation` type back from
  the service module (the same circular-import shape `supplierStatementReconDb.ts`
  already had with the service module, for the same reason).
  `supplierStatementReconService.ts` re-exports the moved symbols, so every existing
  caller (both API routes, every test) keeps importing from the same path — the split
  is internal, not a public API change.
- The round-1 integration file (now 263 lines) keeps the two base route tests plus
  round 1's M1 and L3 describes. New `r087-mark-reconciled-round2.int.test.ts` (260
  lines) holds the SPLIT test and both L2 describes (raw-lock + concurrent
  double-mark) — none of those call the HTTP route, so the split file needs none of
  the withAuth/withCsrf/withWriteAccess mocks or req()/res() helpers.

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
