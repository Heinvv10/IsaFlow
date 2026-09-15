# R-083 (and R-074): payment and credit-note status predicates, and the cancelled-credit rewind

Branch `fix/audit-r074-r083-aging-status-null`, cut from origin/master `7d708aac1`. One fix.md
for both items, as briefed.

## R-074: the registered claim does not reproduce through the real services. The defect behind it is larger.

**The claim.** agingRewind treats a credit note cancelled ON the as-at day as still in force.
The R-059 reviewer measured 2450 against 2650.

**What that measurement did.** It seeded a `cancelled` note that still carried
`applied_amount`. `cancelCreditNote` never produces that shape. Since #298 it has written
`applied_amount = 0` on cancel. The rewind's cancelled leg is `SELECT -cn.applied_amount`, so for
every real cancellation that leg was **0**, on every date. The brief's rule applies here: the
fixture was friendlier than production, and it hid the real behaviour.

**What the ledger actually does.** `cancelCreditNote` reverses the approval journal through
`reverseJournalEntry`, and `resolveReversalDate` dates the reversal:
- **to the original entry date while that period is open.** The ledger then says the note never
  happened, at any date. The inert leg agreed with this, by accident.
- **to the cancel day once the period is closed.** The ledger carries the credit from
  `credit_date` until the cancel day. The inert leg did not, so on every date in that window the
  ageing overstated the balance by the applied amount. A settled invoice read as outstanding,
  which is the one thing agingRewind promises never to do.

**Reproduced first** (`r074-cancelled-credit-note-dated-by-reversal`, real approve and cancel,
failing before the fix). Each side has K, with a note on −50 in a period closed before the
cancellation, and O, with a note on −20 in an open period. Both are cancelled today:

| as-at | truth = control | ageing / route / subledger before | after |
|---|---|---|---|
| −55 | 2300 | 2300 | 2300 |
| −45, −20, −1 | **2070** | **2300** (R230 overstated) | 2070 |
| today (K's cancel day) | 2300 | 2300 | 2300 |

AR and AP were measured identically.

**The boundary, decided from the rest of agingRewind.** A payment dated ON the as-at date is not
rewound (`payment_date > as-at`): the as-at date is inclusive, and whatever is dated on it has
happened by the end of it. A cancellation is treated the same way. It is dated by its **reversal
journal's `entry_date`**, because that is the date the control account it reconciles to moves, and
it is in force on the as-at date only when that date is later than the as-at. Where there is no
reversal (a note that was never posted, or imported), it falls back to `cancelled_at` taken as a
**SAST calendar date**. The old bare `cancelled_at > as-at::date` compared with midnight UTC, and
that is the literal R-074: a note cancelled at 12:00 SAST on the as-at day stayed in force. It is
now pinned by adding the −10 truth to `r059-aging-route-equals-service-every-day` (1650 on both
sides; it read 1450 before).

**What changed (round 2, after the lead's census requirement).**
- `creditNoteCancelService` still zeroes `applied_amount`, and now also copies the pre-cancel
  figure to **`cancelled_applied_amount`**. That column comes from migration
  `717_credit_note_cancelled_applied_amount.sql` (prefix reserved by `reserve-prefix.sh`;
  `ADD COLUMN IF NOT EXISTS … NOT NULL DEFAULT 0`), and only the rewind reads it.
- `agingRewind.creditsCancelled` reads `-cn.cancelled_applied_amount`, dated as above.
- Round 1 simply stopped zeroing `applied_amount`. The census below rules that out, so round 2
  replaced it.

**Why #298 zeroed it.** Neither the commit message nor the PR body gives a reason; the #298 PR
text and `claude-recall` were both searched. The zeroing reads as "a cancelled note has applied
nothing now", which is the meaning the MCP tool's comment gives the column ("what was actually
credited to the linked invoice").

**Census of every reader of `credit_notes.applied_amount`** (grep of `src/`, `pages/`, `scripts/`,
the migrations and the UI `.tsx`):

| reader | how it uses the column | cancelled notes kept out? |
|---|---|---|
| `shared/agingRewind` creditsApplied | sums per invoice | yes: `creditNoteInForceExpr` |
| `ar/creditNoteCancelService` | reads the note being cancelled | yes: refuses unless approved or applied |
| `ar/creditNoteApproveService`, `applyCreditNoteToInvoice` | writers | n/a |
| `shared/creditNoteAppliedAmount` (JS) and `creditNoteAppliedAmountExpr` (SQL) | the credit a live note gives | yes: gated on `'applied'`; every caller filters in-force first |
| `ar/statementEmailService`, `ap/supplierStatementService` | per-note credit | yes: `creditNoteInForce` |
| `ap/supplierStatementBalancesService` | on-account = total − applied | yes: `creditNoteInForceExpr` |
| `customer-statement.ts`, `customer-statement-detail.ts` | per-note credit and totals | yes: `creditNoteInForceExpr` |
| **`ar/creditNoteMapper` → REST credit-note routes, MCP `list_credit_notes` / `get_credit_note`** | returned as `applied_amount`, described as "what was actually credited to the linked invoice" | **NO**: shown next to the status but not filtered by it; an agent or client can sum it |
| **natural-language query** (`core/nlQueryFkPairs` includes `credit_notes`) | arbitrary user- or agent-written SQL | **NO**: nothing forces a status filter |
| invoice outstanding / amount_due, allocations, VAT, GL reconciliation, UI pages | do not read the column (outstanding is `total_amount - amount_paid` on the invoice) | n/a |
| migrations 529 (index `WHERE applied_amount > 0`) and 535 (comment) | none | n/a |

Two readers are not bound to a status filter. Un-zeroing would make each of them count a
cancelled note as credit it still gives, which is the mirror-image bug. So the zeroing stays, and
the figure moves to a column only the rewind reads.

## R-083: reproduced. A NULL status silently dropped payments and credit notes

`status` is nullable on `customer_payments`, `supplier_payments` and `credit_notes`. All three
have `DEFAULT 'draft'`, and their CHECK constraints admit NULL. No application writer writes NULL:
every INSERT in `src/`, `pages/` and `scripts/` either names a status or takes the default, and
every UPDATE writes a literal or a computed non-null value. So a NULL is a value someone wrote over
the default.

**NULL's meaning, decided per table, and the same everywhere: IN FORCE** (not a draft, not
cancelled). This is the convention `documentPopulation` applies to a NULL invoice, which Hein
confirmed for R-059, and R-059's reasoning carries over unchanged: the default is `'draft'`, so a
NULL is an overwrite and not an omission. One convention now covers documents, payments and credit
notes. The alternative, `COALESCE(status, 'draft')`, is still open to Hein, and switching is a
one-line change in each of the two shared modules. `posted_to_gl` in the SQL below is the column
that settles it for a given row.

**Reproduced first.** `r083-null-status-funds-population`: A open; PN with a payment of 400 on
−20; CN with a linked note of 230 on −20; U with an unallocated payment of 100. Each is driven
through the real services on both sides and then set to NULL. Before the fix, 8 of 9 tests were red:

| surface | before | after (= truth) |
|---|---|---|
| ageing + subledger at −45 (control 3450) | 2820 (the rewind dropped PN and CN) | 3450 |
| reconcile at today, unexplained | 100 (unapplied cash dropped U) | 0 |
| emailed / supplier statement | paid 0, credits 0, three rows "excluded" | paid 500, credits 230 |
| screen statements (3 routes) | paid 0, credits 0 | paid 500, credits 230 |
| supplier statement balances, on account | 0 | 100 |
| customer ledger | no receipts, no note | 400, 100, 230 |
| unapplied receipts / payments / origins | 0 | 100 each |

### The class census, by table and by consumer

Built from every file in `src/` and `pages/` that names one of the three tables. Every status
comparison on an alias of those tables was enumerated in every spelling (`NOT IN`, `IN`, `<>`,
`!=`, `= ANY`, `<> ALL`, `IS DISTINCT FROM`, and the JS `Set.has` allowlists). The census scripts
are in the fixer's scratch folder. A first pass that chunked template literals missed agingRewind
itself, because a nested backtick broke the chunking. The second pass aliases file-wide. The rule
now lives in ONE module, `shared/settlementPopulation`, and asks **two questions**:

- **in force**: has it moved the balance? `paymentInForceExpr(alias, side)`: AR excludes
  draft/cancelled; AP excludes draft, **approved** and cancelled (see the decision below).
  `creditNoteInForceExpr`: excludes draft/cancelled. `creditNoteUnallocatedExpr`: in force and
  `applied_amount = 0`. Each has a JS twin that reads the same list.
- **not voided**: does it still exist? `notVoidedExpr`: excludes only cancelled. Guards and the
  cash reports ask this, and drafts count.

| site | question | before | now |
|---|---|---|---|
| `shared/agingRewind` payments ×2, credits applied | in force | `NOT IN` / `IN` | routed |
| `shared/agingRewind` cancelled leg | (R-074) | `= 'cancelled'` | unchanged; NULL is correctly not cancelled |
| `ar/arSubledgerService` unallocated notes | unallocated | `= 'approved'` | routed |
| `ar/arAgingService` unallocated notes | unallocated | `= 'approved'` | routed; **inert**: calculateAgingBuckets drops balance ≤ 0 (its own comment), so M11 stays green |
| `customer-statement.ts` payments ×2, notes ×2 | in force | `IN (confirmed, reconciled)`, `= 'approved'` | routed, notes at the applied amount |
| `customer-statement-detail.ts` payments ×2, notes ×2 | in force | same | routed |
| `customer-statements.ts` payments | in force | `IN` | routed |
| `supplier-statement-detail.ts` payments ×2, notes ×2 | in force | `NOT IN (cancelled, draft)` | routed |
| `ap/supplierStatementBalancesService` payments, notes | in force | `NOT IN` | routed |
| `ar/statementEmailService` (JS) | in force | `Set.has` allowlists | twins |
| `ap/supplierStatementService` (JS) | in force | `Set.has` allowlists | twins |
| `ar/customerLedgerService` receipts ×2, notes ×2 | not voided / in force | `!=`, `= ANY` | routed |
| `ar/unappliedReceiptService` ×3 | not voided | `<>` | routed |
| `ar/unappliedReceiptOrigin` | not voided | `<>` | routed |
| `ap/unappliedPaymentService` ×3 | in force | `IN (processed, reconciled)` | routed (exactly equal plus NULL) |
| `reconciliation/unappliedCashService` ×2 | not voided | `<>` | routed |
| `core/softDeleteInvoiceGuards` ×2 | not voided | `<>` | routed (AP half reads a dead table, see below) |
| `ar/customerInvoiceCancelService` | not voided | `<>` | routed |
| `bank/bankAllocationUnwind` ×2 | not voided | `<>` | routed |
| `reports-supplier-ledger.ts` | not voided | `!=` | routed |
| `reports/vat201NilRatedSupplies` notes | not voided | `<> ALL` | routed |
| `vat201NilRatedSupplies`/`vatBoxBasisQuery` `= ANY(CANCELLED)` | voided | positive | exempt: a NULL is correctly not cancelled |
| `ar/gatewayInvoiceReceiptService` | not voided | `IS DISTINCT FROM` | exempt: already NULL-safe and consistent |
| pending sums `= 'draft'` (`customerPaymentService`, gateway), `IN ('draft','approved')` (`supplierPaymentService`, `masterDeleteGuards`), dunning `cn.status = 'draft'` | pending | positive | exempt: a NULL is correctly not pending |
| workflow transitions (`= 'draft'`, `= 'approved'`, `= 'processed'` in approve/confirm/process/cancel/batch/link) | state machine | positive | exempt: a NULL row has no transition, so it fails closed |
| user filters `status = ${filters.status}` | filter | parameter | exempt |
| `portalService` `status = 'posted'` | — | invalid status | exempt: registered as R-095 |

**`approved` supplier payments are NOT in force: the lead's decision, on the condition that the
AP/bank journal posts at PROCESS. Verified.** Every writer of `supplier_payments` was enumerated
(`git grep "UPDATE supplier_payments|INSERT INTO supplier_payments"`):
- `approveSupplierPayment` (`supplierPaymentWorkflowService:41`) and `approveBatch`
  (`batchPaymentService:117`) only write the status and approver. No journal, and no `amount_paid`.
- `processSupplierPayment` claims `approved→processed`, then `createJournalEntry` +
  `postJournalEntry`, then `amount_paid`, then links `gl_journal_entry_id` (`:125`, `:188`).
  `processBatch` does the same (`batchPaymentService:151`, `:181`, `:210`).
- `supplierBankPaymentService` and `supplierAutoAllocate` INSERT at `'processed'` together with
  their journal. `import-sage-britech` INSERTs at `'processed'`. `supplierPaymentApplicationService`
  only moves `processed→reconciled`. `voidSupplierPayment` accepts only `processed`.
- `bankAllocationUnwind`, `supplier-merge` and `duplicateMergeService` write cancel or
  `supplier_id` only.

No path posts a journal at approve, so treating `approved` as not settled lines the subledger up
with the GL. `amount_paid` moves only in `processSupplierPayment` and the batch process step.
`masterDeleteGuards` already calls `approved` "unprocessed". The emailed supplier statement and
`unappliedPaymentService` already excluded it. agingRewind, `supplier-statement-detail` and
`supplierStatementBalancesService` counted it. Measured: a bill of 1150 with 600 processed on
−50 and 400 approved on −20 aged at **950** at −30 against a control of **550**. It now ages at
550. The reconcile-by-outcome test `r083-approved-supplier-payment-reconciles` adds a further 100
approved and unallocated. At −30 and at today it asserts that the ageing, the AP subledger, the
payable control, supplier-statement-detail (paid and balance), the statement balances (total, on
account, net) and the emailed supplier statement ALL read 550 owed and 600 paid. It also checks
that neither approved payment carries a journal, and that the emailed statement names both as
`payment_not_processed`. **Behaviour change at today**: the
supplier-statement-detail and statement-balances screens stop showing an approved-but-unprocessed
payment as paid. That is correct, since no money has left the bank. The SQL below sizes it.

**The second decision taken the same way: the screen customer statements now count `applied`
notes.** `customer-statement.ts` and `customer-statement-detail.ts` counted only
`status = 'approved'`, at face value. Every applied (linked) note was therefore missing from the
screen, while the emailed statement counted it, which the emailed statement's own comment calls
a defect ("hid every applied note and overstated the balance"). Routing these through the shared
rule brings applied notes in, at `creditNoteAppliedAmountExpr` (the SQL twin of
`creditNoteAppliedAmount`). **Behaviour change at today** for every customer with an applied note.
Pinned by a partial application (a note of 230 applying 150): all three statements now read 150.
The reconcile-by-outcome test `r083-statement-credit-notes-reconcile` covers an approved
(unlinked) note, a fully applied one, a partially applied one and one cancelled through the real
`cancelCreditNote`. The screen, detail and emailed statements agree on the summary (credits 610)
and on the per-note credit lines [150, 230, 230]. The cancelled note is on none of them and is
named in the emailed statement's `excluded`.

**For fix-r095a (the portal reuses the in-app statement service), and for whichever branch merges
second:** this branch changed these statement functions and SQL, and nothing else in the
statement path:
- `ar/statementEmailService.fetchStatementData`: the payment and credit-note classification now
  calls `paymentInForce(status, 'ar')` and `creditNoteInForce(status)`. The local
  `SETTLING_PAYMENT_STATUSES` and `LIVE_CREDIT_NOTE_STATUSES` Sets were removed.
- `ap/supplierStatementService.fetchSupplierStatementData`: the same, with the `'ap'` twin. The
  module-level Sets were removed.
- `pages/api/accounting/customer-statement.ts` and `customer-statement-detail.ts`: the payment
  predicate is `paymentInForceExpr('cp','ar')`; the credit-note list and totals use
  `creditNoteInForceExpr('cn')` and `creditNoteAppliedAmountExpr('cn')`.
- `customer-statements.ts` and `supplier-statement-detail.ts`: the payment and note predicates.
- New: `shared/settlementPopulation.ts`, and `creditNoteAppliedAmountExpr` in
  `shared/creditNoteAppliedAmount.ts`.

`isaflow_dev` measured: 0 NULL payments, 0 NULL notes, 0 approved supplier payments, 0 cancelled
notes, 672 applied customer notes (all linked), and 37 applied supplier notes with no invoice link
(seed rows). `creditNoteUnallocatedExpr` keeps those 37 out, exactly as `= 'approved'` did, and
the per-site test pins that direction with the same shape on the customer side.

## Unit tests adjusted (mock churn, stated)

Six unit files mock `sql` without `.unsafe`: `unappliedCash`, `unappliedPaymentService`,
`customerInvoiceCancelService`, `unappliedReceiptOrigin`, `bankAllocationUnwind` and
`reverseReconciledAttribution`. Each mock gains `unsafe: (s) => s`. Three assertions read the bare
predicate from the template text. They now assert that the shared fragment is passed, as a
value: `COALESCE(<alias>.status, '') NOT IN (...)`.

## Mutations (each run on the fixture, restored byte-identically, 40 in total)

| # | mutation | result |
|---|---|---|
| M1 | cancelled leg back to `cancelled_at > as-at` | 4 red (r074 AR+AP, every-day AR+AP) |
| M2 | `> as-at` → `>= as-at` | 4 red |
| M3 | fallback compares raw `cancelled_at` | 2 red (every-day −10) |
| M4 | (round 1) cancel zeroes `applied_amount` again | 3 red. Superseded by M4b |
| M4b | (round 2) cancel stops writing `cancelled_applied_amount` | see the round-2 table |
| M5 | shared rule without COALESCE | 17 red across the 3 files; JS twins covered by M18/M19 |
| M6 | AP rule treats `approved` as settled | 1 red |
| M7–M9 | rewind cp / sp / credits-applied line pre-fix | 1 / 1 / 2 red |
| M10, M10b | arSubledgerService pre-fix | 1 red |
| M11 | arAgingService pre-fix | **green, expected**: that read is inert (noted in its own comment) |
| M12, M13 | customer-statement / -detail pre-fix | 2 red each |
| M14, M15 | customer-statements / supplier-statement-detail pre-fix | 1 red each |
| M16, M17, M17b | statement-balances payment / note line | 1 red each |
| M18, M19 | emailed / supplier statement pre-fix | 1 red each |
| M20 | customerLedgerService pre-fix | 2 red (body and opening balance) |
| M21–M23 | unapplied receipts: page / orphan / totals | 1 / 1 / 2 red |
| M24 | unappliedReceiptOrigin | 1 red |
| M25–M27 | unapplied payments: page / orphan / totals | 1 / 1 / 2 red |
| M28, M29 | unappliedCash AR / AP | 1 red each |
| M30 | soft-delete guard AR | 1 red |
| M31 | soft-delete guard AP | **green, expected**: it joins the dead table (below) |
| M32 | customerInvoiceCancelService | 1 red |
| M33, M34 | bank unwind AR / AP | 1 red each |
| M35 | reports-supplier-ledger | 1 red |
| M36 | vat201NilRatedSupplies | 1 red (field 2: 1000 instead of 800) |
| M37 | applied-amount SQL twin credits face value | 1 red |
| M38 | unallocated rule admits `applied` | 1 red |

### Round 2 mutations (re-run in full after the column change; "pre-fix" = the file at `7d708aac1`)

All 39 were re-run. Each gave the same red set as round 1, except where round 2 added targets:
M6 gives 2 red (the approved-payment reconcile file); M8, M15 and M16 give 2 (they add the
approved reconcile); M12, M13 and M37 give 3, 3 and 2 (they add the credit-note reconcile). M11
(inert) and M31 (dead table) are still green, as expected. New in round 2:

| # | mutation | result |
|---|---|---|
| M4b | cancel stops copying the applied figure into `cancelled_applied_amount` | 3 red (r074 premise, AR, AP) |
| M4c | rewind reads the zeroed `applied_amount` again | 4 red (r074 AR+AP, every-day AR+AP) |
| M38 | the unallocated rule admits `applied` | 1 red |
| M39 | screen statement credit-note list back to `status = 'approved'` | 1 red (the credit-note reconcile) |

## Gates (on `237a76fbb`)

`env -u DATABASE_URL bun run ci`: every step PASS, `[ci] all checks passed`, exit 0. Unit:
969 files, 13340 passed and 5 skipped. Components: 91 files, 564 passed. The build passed. The
first run failed on `ReportPageDrillDimensions.test.tsx` at load 58. That file passed on its own,
and the full component suite and the full CI both passed on re-run at load 32.

Integration on the fixture, `--no-file-parallelism`, run over all `r059-*`, `k053-*`, `r082-*`,
`r074-*`, `r083-*` and `k011-*` files plus `statement-grid-foots`, `supplierStatementBalances` and
`api/creditNote*` (47 files): 45 passed, 247 tests passed and 7 skipped. The 2 failures fail
IDENTICALLY on a clean `git archive 7d708aac1`:
`supplierStatementBalances.int` (its TEMP `supplier_invoices` has no `deleted_at`; this branch
adds the `gl_journal_entry_id` its TEMP `credit_notes` now needs) and `api/creditNotePartialApply`
(the fixture lacks company `…0001`). `creditNotePartialApply` passes against `isaflow_dev` (1/1),
and `aging-point-in-time` passes against `isaflow_dev` (22/22).

## Round 3 — the blind review's two findings (`review-r083-r1.md`, 0H / 2M / 1L)

**M1 (the gate is red) is answered by the PRE-MERGE section below**: the failure is migration 717
not being on isaflow_dev, which Hein declined before the merge. Nothing else fails.

**M2 — the AP twin of the credit-note amount rule. FIXED here.**
`supplier-statement-detail.ts` credited a supplier note at `cn.total_amount` in both the row list
and `total_returns`, while `ap/supplierStatementService` credits `creditNoteAppliedAmount(cn)` —
exactly the divergence round 1 closed on the AR side and did not mirror. Both now use
`creditNoteAppliedAmountExpr('cn')`. Measured on the fixture through the real services (bill 1150,
1000 processed, then a 230 note that can only absorb the 150 still owed):

| | note credited | total_returns | balance |
|---|---|---|---|
| screen, before | 230 | 230 | **−80** (a negative payable for a supplier who is square) |
| screen, after | 150 | 150 | 0 |
| emailed statement (unchanged) | 150 | 150 | 0 |

Pinned by the AP half of `r083-statement-credit-notes-reconcile`, and mutation-proofed twice:
M40 (the row amount back to face value) and M41 (the aggregate back to face value) each turn it red.

**L1 — `vat201NilRatedSupplies` narrowing `CANCELLED_STATUSES`. Deliberate, and now stated in the
code.** `CANCELLED_STATUSES` is `['cancelled','void','voided']`; `notVoidedExpr` excludes only
`'cancelled'`. `credit_notes_status_check` admits draft / approved / applied / cancelled, so the
other two spellings cannot occur on THAT table, while the invoice tables keep the wider list where
they are reachable. The comment at the site says so, so the divergence reads as a choice. (Writing that comment with backticks INSIDE the sql template broke the file — the R-059 hazard; type-check caught it.)

## Round 3 gate (on the round-3 tip, via `ci-slot.sh`, foreground, at load 14)

Identical to round 2: every step PASS except unit-tests, which fails the SAME 10 tests, with the
same two distinct errors (`column cn.cancelled_applied_amount does not exist` ×7 and the 25P02 that
follows ×3). `Test Files 4 failed | 965 passed (969)`, `Tests 10 failed | 13330 passed | 5 skipped`.
Components 91 files / 564 passed; build PASS. See the PRE-MERGE section.

Integration on the fixture, 49 files: 47 passed, `Tests 252 passed | 1 failed | 7 skipped (260)`.
The two failing files are the same pre-existing pair, failing identically on a clean archive of
`7d708aac1` (`si.deleted_at does not exist` in a TEMP shadow table, and a fixture with no company
…0001).

## Round 2 gate (on `716ecc826`, via `ci-slot.sh`, foreground, at load 22)

`env -u DATABASE_URL bun run ci`: type-check, lint, agent-docs, all guards, component-tests
(91 files / 564), migration-naming and build all **PASS**. unit-tests **FAIL**: `Test Files 4 failed
| 965 passed (969)`, `Tests 10 failed | 13330 passed | 5 skipped (13345)`. The ONLY failures are
these 10 tests, and the only distinct errors in the log are `column cn.cancelled_applied_amount
does not exist` (7) and `current transaction is aborted` (3, the 25P02 that follows the first
error inside the same transaction):

```
FAIL tests/unit/services/integrityChecks.db.test.ts > … finds exactly one violation of each of the thirteen checks
FAIL tests/unit/services/integrityChecks.db.test.ts > … does not flag the rows that are correct
FAIL tests/unit/services/integrityChecks.db.test.ts > … honours as_at — a violation dated after it is out of scope
FAIL tests/unit/mcp/w2/reconcileSubledger.integration.test.ts > … closes its own arithmetic on real AR and AP books
FAIL tests/unit/mcp/w2/reconcileSubledger.integration.test.ts > … closes its arithmetic at a HISTORICAL date, with no document named twice
FAIL tests/unit/mcp/w2/settlementFlags.integration.test.ts > … names the flagged bill, with its id and the date it was flagged
FAIL tests/unit/mcp/w2/settlementFlags.integration.test.ts > … does NOT change the difference or the residual
FAIL tests/unit/mcp/w2/subledgerTiesToAging.integration.test.ts > … reports the aging report's OWN total as agedTotal, at every date
FAIL tests/unit/mcp/w2/subledgerTiesToAging.integration.test.ts > … moves subledgerTotal when the reporting date moves
FAIL tests/unit/mcp/w2/subledgerTiesToAging.integration.test.ts > … closes the aged-to-subledger bridge with named items, not a shrug
```

Why: `vitest.config.ts` loads `.env.local` through `loadEnv`, so these four DB-backed "unit" files
run against **isaflow_dev**, and isaflow_dev does not have migration 717. Hein declined applying
it before the merge. All four passed in the round-1 gate, which predates 717.

**They could NOT be shown green on the fixture, and the fixture is not a valid target for them.**
Run against `isaflow_schema_fixture` (the fixture has 717):
- `integrityChecks.db.test.ts` is refused by the **`assertNotProductionDb` guard**
  (`tests/helpers/assertNotProductionDb.ts`: "not one of isaflow_dev / isaflow_test"). Not
  bypassed.
- The three `mcp/w2` files are unguarded, but they are written for isaflow_dev's real books.
  `subledgerTiesToAging` throws "no company with >20 live customer invoices";
  `reconcileSubledger` gets −1150 against 0; `settlementFlags` gets 0 against 5000.
- **A clean `git archive 7d708aac1` fails exactly the same way on the fixture:** the same 15
  failures, the same 10 guard refusals, the same three assertion messages. So none of this is
  caused by this branch; those files simply need dev data.

The only environment that proves these four files green with this branch is isaflow_dev with 717
applied. That has to happen at merge time.

## PRE-MERGE (for the lead and for Hein)

**Migration 717 must be applied to isaflow_dev before this PR's Golden Paths run and before the
deploy gate.** That needs Hein's go at that point. Until then the CI unit step fails on exactly the
10 tests above. After applying it, re-run `bun run ci` and expect them green. 717 is additive
(`ADD COLUMN IF NOT EXISTS … NOT NULL DEFAULT 0`), and no other branch reads the column. Every
ageing query on this branch reads it, so the branch must not deploy without it.

## Production impact: NOT measured (no agent queries production). SQL for Hein

```sql
-- 1. NULL statuses: what R-083 now counts as in force. posted_to_gl is the
--    column that decides the convention: a NULL row with a journal is real.
SELECT 'customer_payments' AS t, company_id, COUNT(*) AS n, SUM(total_amount) AS value,
       COUNT(*) FILTER (WHERE gl_journal_entry_id IS NOT NULL) AS posted_to_gl
FROM customer_payments WHERE status IS NULL GROUP BY company_id
UNION ALL
SELECT 'supplier_payments', company_id, COUNT(*), SUM(total_amount),
       COUNT(*) FILTER (WHERE gl_journal_entry_id IS NOT NULL)
FROM supplier_payments WHERE status IS NULL GROUP BY company_id
UNION ALL
SELECT 'credit_notes', company_id, COUNT(*), SUM(total_amount),
       COUNT(*) FILTER (WHERE gl_journal_entry_id IS NOT NULL)
FROM credit_notes WHERE status IS NULL GROUP BY company_id;

-- 2. Approved (unprocessed) supplier payments: they leave supplier-statement-detail
--    and statement-balances totals today, and stop being rewound in past AP ageing.
--    with_journal MUST be 0 (no path posts at approve); a non-zero figure means a
--    journal exists for a payment the subledger now treats as unsettled.
SELECT sp.company_id, COUNT(*) AS approved_payments, SUM(sp.total_amount) AS value,
       MIN(sp.payment_date) AS oldest,
       COUNT(*) FILTER (WHERE sp.gl_journal_entry_id IS NOT NULL) AS with_journal,
       COALESCE(SUM(pa.allocated), 0) AS allocated_to_bills
FROM supplier_payments sp
LEFT JOIN (SELECT payment_id, SUM(amount_allocated) AS allocated FROM payment_allocations
           GROUP BY payment_id) pa ON pa.payment_id = sp.id
WHERE sp.status = 'approved' GROUP BY sp.company_id;

-- 3. Cancelled credit notes cancelled BEFORE migration 717: applied_amount zeroed and
--    cancelled_applied_amount still 0, so the figure is gone and no backfill exists.
--    reversed_after_issue > 0 = past ageing between credit_date and the reversal
--    stays overstated for those rows.
SELECT cn.company_id, cn.type, COUNT(*) AS cancelled_linked_zeroed,
       COUNT(*) FILTER (WHERE rev.entry_date > cn.credit_date) AS reversed_after_issue
FROM credit_notes cn
LEFT JOIN gl_journal_entries rev
  ON rev.reversal_of_id = cn.gl_journal_entry_id AND rev.company_id = cn.company_id
WHERE cn.status = 'cancelled' AND cn.applied_amount = 0 AND cn.cancelled_applied_amount = 0
  AND COALESCE(cn.customer_invoice_id, cn.supplier_invoice_id) IS NOT NULL
GROUP BY cn.company_id, cn.type;

-- 4. Applied customer notes the screen statements now credit (previously omitted).
SELECT company_id, COUNT(*) AS applied_notes, SUM(applied_amount) AS now_credited
FROM credit_notes WHERE type = 'customer' AND status = 'applied' GROUP BY company_id;

-- 5. Applied customer notes with no invoice link (stay OUT of the unallocated list).
SELECT company_id, COUNT(*), SUM(applied_amount)
FROM credit_notes WHERE type = 'customer' AND status = 'applied' AND customer_invoice_id IS NULL
GROUP BY company_id;
```

## Residual risk, and what is outside scope (for the lead to register)

1. **Rows cancelled before migration 717 have `applied_amount = 0` and
   `cancelled_applied_amount = 0`.** For a cancellation in a closed period, past ageing stays
   overstated between issue and cancellation. Query 3 counts them. Nothing records the applied
   figure, so no backfill is possible.
   **Migration 717 must be applied with this branch** (fixture: applied by psql; isaflow_dev:
   NOT applied by me). The rewind reads the column, so every ageing query errors without it.
2. **`softDeleteInvoiceGuards` (AP half) reads `supplier_payment_allocations`**, the dead table
   (0 rows in dev and prod; `ap/.claude.md`). The AP delete guard never sees an allocation, so it
   fails open. `supplierStatementService` also joins it for the payment amount and always falls
   back to `total_amount`. Routed NULL-safe here but not fixed: that is a separate defect.
3. **`vat201NilRatedSupplies` invoice line** `ci.status <> ALL(CANCELLED)` is the invoice-table
   twin of the NULL trap (R-059's census missed it). It is not this table, so it is left.
4. **Cancelled notes on statements and on the unallocated-credit list are dropped at EVERY as-at
   date**, including dates before the cancellation when the ledger still carried them. The ageing
   rewinds them (this fix); the statements and `arSubledgerService`'s unallocated read do not.
   This is related to R-084.
5. **`customerLedgerService`** credits notes at `total_amount`, not the applied amount, and keeps
   an invoice allowlist that excludes NULL invoices (R-082 tabled its parity). Draft receipts
   still appear on it, and on `reports-supplier-ledger`, where draft and approved payments show as
   "paid". AR unapplied receipts include drafts while AP unapplied payments do not. All of these
   are preserved by `notVoidedExpr`, and none is decided here.
6. `creditNoteAppliedAmount` (JS and SQL) credits a NULL-status note at face value, because the
   status is not 'applied'. That is exact unless a NULL note was partially applied.
7. `tests/integration/aging-point-in-time.int.test.ts` refuses any database other than
   `isaflow_dev`/`isaflow_test`, so it was run against `isaflow_dev` (it seeds and removes its own
   rows): 22/22 passed. Its seeded cancelled notes have no journal, so they take the
   `cancelled_at` fallback.
8. `unappliedPaymentService.ts` was 315 lines before this change and is 316 now (one import).
