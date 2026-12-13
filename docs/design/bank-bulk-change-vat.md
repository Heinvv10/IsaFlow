# Bulk "Change VAT" for posted bank transactions

Status: BUILT on branch `feat/bank-bulk-change-vat` (base `f39343559c`), not pushed. Hein's final decisions of 13 Dec 2026 are in section 0 and override the options and recommendations further down where they differ.

## 0. Final decisions and what was built (13 Dec 2026)

1. **Allocated and reconciled lines are both in scope, but a reconciled line is SKIPPED.** Hein's rule 3 says: if clearing the review stamp on a reconciled line breaks an invariant, skip it with a reason. It does: migration 980 makes "every line reviewed" a condition of completing a reconciliation (`bankReconciliationCommit.ts`, `reconciliationReviewGate.ts`), so a completed reconciliation holding an unreviewed line is a state the app otherwise never produces; and `bankTxTabCond.ts` keeps every `reconciled` line on the Reviewed tab whatever its stamp, so the line could never return to New for the re-check the cleared stamp asks for. The skip reason tells the person to reopen the reconciliation first; a reopened reconciliation puts its lines back to `allocated`, and then they can be changed. Keeping the stamp on reconciled lines (the existing reallocation behaviour) is the alternative if Hein prefers it; it is a one-line change in `bankBulkChangeVatEligibility.ts` plus a mode in the reallocation.
2. **Filed or VAT-locked period: skipped**, with a reason naming the period (`vat_period_locks` active row, which `finaliseVatReturn` writes when a VAT201 is finalised or filed). Never rolled forward. A closed or missing fiscal period is skipped the same way.
3. **After the change** the line keeps its allocation, now posted with the new VAT code on the ORIGINAL date with the same contra account, description and dimensions, and its review stamp is cleared (`reviewed_at`/`reviewed_by`), so it is back on the New tab. Migration 981's trigger already clears the stamp when `matched_journal_line_id` moves; `clearReviewAfterReallocation` states it explicitly and proves the row is what was posted.
4. **Cap 25 lines per server call** (`BULK_CHANGE_VAT_MAX_LINES`), refused as `BankRequestRefusal` 400 before any read. The UI sends larger selections in batches of 25, one after another, and shows one combined result.
5. **MCP tool in v1**: `bulk_change_bank_vat` (`src/lib/mcp/tools/writeBankChangeVat.ts`), wrapping the same service: `dry_run` required, same 25 cap, `approveModule: 'banking'`, scope `write:bank-tx`, `requiresPost`, `idempotency_key`, free of flow metering (a correction, like `reallocate_bank_transaction`). A dry run, and a live call that changed nothing, answer `wroteNothing`. Unlike the screen it runs each line's code through the MCP VAT guard (`resolveLineVatCode`), because it is unattended.

**Per-line failure (decided):** each line runs in its own savepoint. A refused or failed line is rolled back alone and reported as skipped with its reason; the lines before and after it stand. A typed refusal reads as its own sentence; an untyped error reads "could not post (internal error)" and is logged at error level (the bulk accept convention, `bankBulkAcceptRefusals.ts`).

**Preview:** the identical call inside an always-rolled-back savepoint (`inRolledBackSavepoint`), so it meets every check the live call meets. Instead of a signed token, the confirm sends `expectedJournals` (line id to the journal the preview saw); a line on another journal by then is skipped as "changed since the preview". The reallocation also re-checks the line's shape under its row lock.

**Files:** service `src/modules/accounting/services/bank/bankBulkChangeVatService.ts`, pure decision `bankBulkChangeVatEligibility.ts`, reads `bankBulkChangeVatFacts.ts`; reallocation widened with mode `'allocated'` (`bankReallocationGuards.ts`, `bankReallocationService.ts`, `bankReallocationWrites.ts`, and the `opts.reallocation` type in `bankAllocationService.ts`); route `pages/api/accounting/bank-transactions-change-vat.ts` (POST, `dryRun`); UI `src/components/accounting/bank-transactions/changeVat/` (`ChangeVatModal`, `useChangeVat`, `changeVatApi`), the button in `BankTxSelectionBar` (New and Reviewed tabs), mounted from `BankTxFilters`. No migration.

**Skip reasons implemented** (`SKIP` in `bankBulkChangeVatEligibility.ts`, plus the reallocation's own refusals): pending feed row; not posted (imported or NULL status); excluded; Sage-reconciled (no session); reconciled on a completed reconciliation (the review-stamp invariant above); in a reconciliation session; provisional; matched (no `allocation_type`, or status `matched`); transfer; split; supplier or customer allocation, or a journal with a live payment, receipt or payment batch (VAT belongs on the document); no posted journal; not a single-account journal; already on the chosen code (reported as unchanged, no journal); journal dated off the statement date; closed or missing fiscal period; VAT-locked period (named); line changed since the preview; and, from the reallocation under the line lock: reversal history, multi-line chain, payment batch, a date the reversal cannot keep, the step-2 controls (`agentReversalRefusal`, `assertMayReverse`: the allocator may not reverse a money-out line under enforcement), a held line (busy, retry), a missing VAT system account.

**[VERIFY] resolved:**
- *The reversal's live-bank-line check passes for an allocated line once it is re-linked.* Yes, by reading the code: `reverseJournalEntry` reaches `refuseReversingCompletedCash`, which reads the chain's cash lines with `findChainCashLines` and refuses through `liveBankLineReversal.liveLinesLosingCash`. That query joins `bank_transactions.matched_journal_line_id` to lines of the journal being reversed and the entries an even number of steps up its `reversal_of_id` chain. The reallocation re-links the line to the NEW journal before it reverses the old one, and the new journal is not on the old one's reversal chain, so the old journal books no live line and the check passes, exactly as it does for a reconciled line. The status (`allocated` vs `reconciled`) plays no part in that query beyond being in `LIVE_STATUSES`. Not exercised against a real database in this branch (see Unverified).
- *The 300-line cap decided the separate route.* Yes: `bank-transactions-action.ts` is 232 lines and its body schema lives in a separate file already; the new route is its own POST with a `dryRun` flag.
- *No migration is needed.* Confirmed: the build adds no column, table or trigger.
- *Warning flags for input-denied / non-supply accounts.* The screen posts as asked (attended paths never coerce); the preview does not flag these lines in v1. The MCP tool coerces through `resolveLineVatCode` and reports `vat_coerced`.

**Still unverified:** the ledger effect on a real Postgres (VAT201 figures, bank balance as at the line date, the cleared stamp through the 981 trigger) has no integration suite yet (`tests/integration/bank-bulk-change-vat.int.test.ts` is not written); the UI has not been loaded in a browser (the brief ruled out dev servers and browsers); the count of real lines whose journal date differs from the statement date is unknown; the 40P01 allocate-vs-reversal cycle noted in the bank `.claude.md` would surface as a skipped "busy" or generic line, not measured.

## 1. Problem

A trial customer (Nompilo Makhaye) has hundreds of posted revenue lines on Banking > Bank Transactions coded "No VAT" that should be "Standard 15%". The only way to fix one today is: Undo allocation, re-code the VAT on the row, allocate again. Per line, three clicks and two journals, hundreds of times. The fix must change the VAT on many posted lines at once without breaking the ledger, the bank reconciliation, or a filed VAT201.

Success: she selects the lines, picks "Standard 15%", sees a preview (how many change, how many are skipped and why, how much output VAT that adds), confirms, and the lines show Standard 15% with the GL, VAT201 and bank balance correct.

Non-goals (v1): changing the contra account, contact or dimensions in bulk; split lines; transfers; lines settling invoices or bills. (An MCP tool was a non-goal in the scoping; Hein's decision 5 put it in v1.)

Anti-goals: a bank balance that moves as at any past date; a filed (locked) VAT period whose figures change; a silent date roll (the reversal on one date, the repost on another); a partial write on a refused line.

## 2. Current behaviour (verified in code at `f39343559c`)

- Selection bar: `src/components/accounting/bank-transactions/BankTxSelectionBar.tsx`. Actions (Mark as Reviewed, Batch Allocate, Batch Edit, Delete) render only when `showActions`; `BankTxFilters.tsx:171` passes `showActions={tab === 'new'}`. On the Reviewed tab the bar shows only the count and Clear.
- VAT cell: `src/components/accounting/bankTx/BankTxDimensionCells.tsx`. An unposted row gets a select (`VAT_OPTIONS`: `none`, `standard`, `zero_rated`, `exempt`, from `bankTx/bankTxTypes.ts`); an allocated row renders `tx.postedVatCode` read-only (lines 127-134).
- Batch Edit (`BankTxBatchPanel.tsx`) has no VAT field and acts on unposted lines.
- Undo is one line at a time: `pages/api/accounting/bank-transactions-action.ts` action `reverse` (Banking Approve via `refuseWithoutApprove(..., 'banking', ...)`, line 176) calls `reverseReconciledTransaction` (`src/modules/accounting/services/bank/bankReverseReconciled.ts`). That function:
  - accepts status `allocated`, `matched` or `reconciled`, but refuses cash on a COMPLETED reconciliation or the Sage import (`refuseLockedCash`), so a reconciled line can only be undone by reopening its reconciliation;
  - unwinds documents, posts the contra via `reverseJournalEntry`, and resets the line to `imported`, all in one savepoint;
  - dates the contra on the original entry date when that period is open, else today; past an active VAT lock the date ROLLS FORWARD (`gl/journalEntryReversalVatRoll.ts`, `rollDefaultReversalDate`) when the journal moves a VAT figure;
  - resetting to `imported` clears the review stamp (mig 980 trigger), so the line drops back to the New tab.
- Re-allocation: `allocateTransaction` (`bankAllocationService.ts`) needs status `imported` (else `BankAllocationRefusal`), posts on the line's `transaction_date` (`bankAllocationService.ts:139`), resolves an open fiscal period first (`bankAllocationPeriod.allocationPeriodFor`; closed/locked period is `ClosedFiscalPeriodError`), and the VAT split is in `bankAllocationPlan.ts:107-124`: `standard` adds a VAT line on `vat_output` (money in) or `vat_input` (money out) and tags the base leg; `none` writes no `vat_type` and no VAT line; a supplier/customer settlement posts NO VAT whatever code is sent (`gl/settlementVat.isControlAccountSettlement`).
- Single-line reallocation of a RECONCILED line exists: `reallocateReconciledTransaction` (`bankReallocationService.ts`) with guards in `bankReallocationGuards.ts` (`planReallocation`), exposed as MCP `reallocate_bank_transaction` (`src/lib/mcp/tools/writeBankReallocate.ts`). It posts the NEW journal first, then reverses the old one, BOTH on the original date (refuses rather than rolls), keeps the bank leg identical, restores `reconciled` and the review stamp, all in one savepoint, and accepts a changed `vatType` with the same account target (`sameTarget` compares VAT). It refuses: not reconciled on a completed reconciliation (status `allocated`/`matched` gets "reverse then allocate"), in-progress session, Sage-reconciled, transfers, multi-line chains, splits, provisional journals, payment batches, matched-not-allocated lines, reversal history, journal date different from statement date.
- VAT lock (`gl/journalVatLockGuard.ts`): a journal may not post inside an active `vat_period_locks` period if any line has a `vat_type` other than `no_vat`, or hits a `vat_input`/`vat_output` account. Consequence for this feature:
  - reversing a No VAT journal moves no VAT figure, so it posts on the original date even inside a lock;
  - posting the Standard replacement does move one, so it is REFUSED inside a lock (`VatPeriodLockedError`);
  - reversing a zero-rated/exempt/standard journal inside a lock rolls the contra forward.
- Reversal control (`bankReversalGate.assertMayReverse`): under approval enforcement the person who made an allocation may not reverse it (unless sole approver). Money in is ungated; money out is gated.
- Existing bulk precedents: bulk accept (`bankBulkAcceptService.ts`, preview + pinned token + per-line savepoint, cap 25 per confirm, measured 25 lines ~0.9 s, 100 ~3 s under the journal-number lock); MCP `bulk_allocate_bank_transactions` (`MAX_LINES = 500`), `reverse_allocations` (`MAX_RANGE = 500`, refuses rather than truncates).

## 3. Options considered

### 3.1 How each line is changed

- **A. Compose `reverseReconciledTransaction` + `allocateTransaction` per line.** Reuses the two most-exercised paths. Problems: the reversal date can roll (closed period to today, VAT lock forward) while the repost stays on the statement date, so a line could end up reversed in October and reposted in April; the review stamp is lost; reconciled lines are refused outright; the old journal's contra account, description and dimensions must be read back by the caller and re-sent. Rejected as the core, but its guards are the right list.
- **B. Generalise `reallocateReconciledTransaction` to also accept an `allocated` line (recommended).** It already does exactly "same target, new VAT, same date, bank leg unchanged, review stamp kept, one savepoint", and already refuses every shape v1 excludes. Work: a mode on `planReallocation` (`refuseUnlessCompleted` becomes "completed reconciliation OR allocated and in no session"), `allocateTransaction`'s `opts.reallocation` gate (`assertReallocatableRow`) widened to the allocated case, and `restoreReconciled` replaced by "restore the line's previous status and review stamp". [VERIFY] the reversal's live-bank-line check (`JOURNAL_HAS_LIVE_BANK_LINE`) passes for an allocated line once it is re-linked, as it does for a reconciled one.
- **C. Edit the existing journal in place** (add a VAT line, retag the base leg). Rejected: posted journals are immutable in this ledger; it would bypass the VAT lock, period and audit guards.

### 3.2 Posting date of reversal and repost

Both on the ORIGINAL entry date, or the line is skipped. Never roll. Changing a VAT code is a correction of the original supply, and the VAT belongs in the period of the supply; a rolled contra would also put the two halves in different VAT periods.

### 3.3 VAT period locked / fiscal period closed

Skip the line with the reason, before any write. The preview reports these separately ("12 lines are in a filed VAT period (Mar-Apr 2026); unlock the period to change them"). Unlocking stays an owner/admin act on the VAT page. A closed fiscal period is skipped the same way.

### 3.4 Eligible lines

| Line | v1 | Why |
|---|---|---|
| `allocated`, account arm, own journal, reviewed or not | change | the trigger case |
| `reconciled` on a COMPLETED reconciliation, account arm | change | existing reallocation path keeps the recon |
| in an in-progress reconciliation session | skip | reallocation refuses; unmatch first |
| Sage-reconciled | skip | reallocation refuses |
| `matched` (cash matched to someone else's journal, no `allocation_type`) | skip | changing it would reverse another document's journal |
| supplier/customer allocated (settles bills/invoices) | skip | a settlement posts no VAT; VAT lives on the invoice |
| transfer, multi-line chain, split, provisional, payment batch, reversal history | skip | reallocation v1 refuses |
| journal date differs from statement date | skip | cannot keep the date |
| `imported` / `excluded` | skip | not posted; set VAT on the row |
| already on the chosen code | skip as "no change" | `nothing_changed`, no journals |
| money-out line made by the actor under enforcement | skip | `assertMayReverse` |

Standard on an account flagged `vat_input_denied`, or a non-supply account: attended paths never coerce, so it posts as asked; the preview flags these lines with the same warning the row shows [VERIFY] the exact flags the row uses (`vatInputDenied`, `NON_SUPPLY_LABEL`).

### 3.5 Cap per call

25 lines per confirm, as bulk accept, because each line posts two journals under the journal-number lock (25 lines = 50 journals, roughly the measured 100-line bulk-accept cost). The UI sends the selection in chunks of 25 with progress, like Batch Allocate's "Allocating N of M". Alternative: 100 per call (fewer round trips, longer lock hold).

### 3.6 All-or-nothing vs per line

Per line: each line in its own savepoint, a refused line is skipped with its reason, the rest commit. Hundreds of lines with a few in a locked period should not fail as a whole. Lines locked in id order (canonical lock order), a held line is "busy, retry" not a wait.

### 3.7 Permission

Banking Approve (`refuseWithoutApprove(res, companyId, userId, 'banking', 'bank allocations')`), plus `withWriteAccess` and `withCsrf`, as `reverse` and `allocate` already require.

### 3.8 Preview / dry run

Yes, mandatory. A preview computes, from reads only, per line: change / skip(reason), and totals: lines changing, VAT that will be raised or removed (sum of `amount * 15/115` for to-Standard), by VAT period. It returns a token pinning id + `updated_at` per line (bulk accept pattern); confirm re-reads under the lock and refuses a changed line rather than posting stale.

### 3.9 Audit trail

Per line: the existing `auditReallocation` record (old journal, reversal, new journal, old/new VAT) plus `auditedReversal`. Per call: one `audit_log` row naming the batch (user, from-code, to-code, line count, skipped by reason). No new table.

### 3.10 MCP exposure

Not in v1. `reallocate_bank_transaction` already covers one reconciled line; a bulk tool can wrap the same service later.

## 4. Proposed architecture

- **Service**: `src/modules/accounting/services/bank/bankBulkChangeVat.ts`
  - `previewBulkChangeVat(companyId, ids[], toVatCode)` returns `{ lines: [{ id, outcome: 'change'|'no_change'|'skip', reason?, vatDelta }], totals, token }`. Reads only, no row locks.
  - `bulkChangeVat(companyId, ids[], toVatCode, userId, { token })` returns `{ changed: [{id, newJournalEntryId, reversalJournalEntryId}], unchanged: [], skipped: [{ id, reason }] }`. Refuses `ids.length > 25` and an unknown code (`ALLOCATION_VAT_CODES`) as `BankRequestRefusal` 400 before any write. Sorts ids, then per line in a savepoint calls the generalised reallocation (option B) with target `{ kind: 'account', glAccountId: <old contra> }`, `vatType: toVatCode`, the old contra's dims, `expectedJournalEntryId` from the line's current journal, `autoApply: 'none'`.
  - Eligibility in a pure helper `bankBulkChangeVatEligibility.ts` shared by preview and confirm (dry run equals live, the `partitionAllocationLines` lesson).
- **Reallocation change**: `planReallocation` mode `'allocated' | 'reconciled'`; restore previous status + review stamp; MCP tool keeps `'reconciled'` only, so its behaviour is unchanged.
- **Endpoint**: new route `pages/api/accounting/bank-bulk-change-vat.ts`, GET preview / POST confirm, `withAuth(withErrorHandler(withCsrf(withWriteAccess(handler))))`, Banking Approve on POST, typed refusals via `respondIfBankRefusal`, lock timeouts via `respondIfLockTimeout`. A separate route rather than a new `bank-transactions-action` case, because that file is at 232 lines and the preview is a GET [VERIFY] the 300-line cap is the deciding factor.
- **UI**: a "Change VAT" button in `BankTxSelectionBar` on BOTH tabs (a new prop, not `showActions`, which stays New-only). It opens `BankTxChangeVatDialog`: pick the code, see the preview (N change, M skipped grouped by reason, VAT impact in Rand, flagged lines), confirm. Then chunks of 25 with progress; final toast with changed/skipped counts and a "show skipped" list. Lines on the New tab that are `imported` are skipped with "not posted yet".
- **Nav**: no new page, so `accountingNavConfig.ts` is unchanged.

## 5. Test plan

- Unit (mocks, `tests/unit/services/bank/bankBulkChangeVat.test.ts`, skeleton committed as `it.todo`): eligible line reposted with new VAT on the same date; locked VAT period skipped before any write; closed period skipped; reconciled (completed) goes through reallocation; in-session, transfer, split, matched, supplier/customer skipped with reason; per-line isolation (one throw does not undo the others); cap 25; unknown code; preview equals confirm on the same facts; stale token line refused.
- Unit: `planReallocation` allocated mode, both directions (allocated accepted in bulk mode, still refused in MCP mode).
- Integration (`tests/integration/bank-bulk-change-vat.int.test.ts`, real Postgres): No VAT to Standard on a money-in line: VAT201 output tax up by `amount*15/115`, revenue down by the same, bank GL balance as at the line date unchanged, review stamp kept, a locked period's line untouched; reconciled line keeps its reconciliation figures.
- Component test for the dialog (preview rendering, chunking, progress, skipped list).
- Browser proof on dev with a QA company before merge (UI rule).
- Mutation check: remove the lock skip, the integration test goes red.

## 6. Rollback plan

- Code: the feature is one new route, one service, one dialog and a mode on reallocation. Rollback is the normal blue/green code rollback; no migration is needed [VERIFY] once the reallocation change is written.
- Data: every change is a reversal plus a new journal, never an edit. A wrong bulk change is undone by running Change VAT back to the old code on the same lines (same mechanism), or per line with Undo allocation. The audit row lists the lines and journals of each batch.

## 7. Risks

- Output VAT jumps for the customer: hundreds of lines to Standard adds 15/115 of their revenue as VAT payable in open periods. The preview must show the Rand figure before confirm.
- Widening the reallocation gate touches the only writer allowed to move a completed reconciliation's line (D12). It needs the adversarial ledger review.
- Journal-number lock contention during a large run (two journals per line). Mitigated by the 25 cap and chunking; the recorded allocate-vs-reversal 40P01 cycle (bank `.claude.md`, reallocation row) applies and fails safe as a skipped line.
- VAT-impossible or input-denied accounts set to Standard: posted as asked, flagged only.
- Lines whose journal date differs from the statement date are skipped; the count on real data is unknown [VERIFY].

## Open questions (answered by Hein on 13 Dec 2026, see section 0)

1. **Change reconciled lines too, or only allocated ones?** Recommended: both, because `reallocateReconciledTransaction` already keeps a completed reconciliation intact, and a customer who has reconciled would otherwise still face reopen-reverse-reallocate.
2. **A line inside a filed (locked) VAT period: skip, or roll the change into the current period?** Recommended: skip and say so, because rolling would put the reversal and the repost in different VAT periods and the VAT belongs to the period of the supply.
3. **Keep the review stamp after the change, or send the line back to the New tab?** Recommended: keep it, because the user reviewed the line's allocation and only corrected its VAT; the existing reallocation path already keeps it.
4. **Cap 25 lines per request with the UI chunking, or a larger cap?** Recommended: 25, because each line posts two journals under the company's journal-number lock and 25 matches the measured bulk-accept budget.
5. **Expose it as an MCP tool in v1?** Recommended: no, ship the screen first; the MCP agent already has `reallocate_bank_transaction` per line, and a bulk tool can wrap the same service later.
