# R-084: `reconcileSubledger` invents reconciling items on books that tie (MEDIUM)

Branch `fix/audit-r084-reconcile-subledger`, cut from origin/master `7d708aac1`.

## Reproduction (measured on master, schema fixture)

`tests/integration/r084-reconciliation-journal-types.int.test.ts` builds one company from
the real services: `voidPaymentDocument` (AR direct, AP direct, and the AR bank path
through `allocateTransaction` + a customer strategy), `cancelCustomerPayment`,
`voidSupplierPayment`, `createBatch`/`approveBatch`/`processBatch` (one batch with a single
payment, one with two payments over three bills), a payment of 800 applied 400 + 400,
`approveCreditNote` + `cancelCreditNote` (linked, AR and AP), unlinked credit notes
(approved, and approved then cancelled) on both sides, and `cancelCustomerInvoice` /
`cancelSupplierInvoice` on posted documents. On these books the subledger, the control
account and the ageing agree.

On master, at today:

| Side | subledger | control | named on the control bridge | unexplained |
|---|---|---|---|---|
| AR | 7020 | 7020 | `posting_with_no_document` −1660 (5 journals), `document_not_on_control_account` +1430 (CNX, V2, MA1, MA2) | **+230** |
| AP | 9400 | 9170 | `posting_with_no_document` +40 (6 journals), `document_not_on_control_account` +130 (8 bills) | **+60** (difference 230) |

At the past date (before any settlement) both sides tie with nothing named. That matters:
the false items come from settling and reversing journals, not from the population.

The register's four shapes all reproduce. The census found two more, and they are
worse than the registered ones:

- **A payment applied to several documents.** The invoice leg summed the WHOLE payment
  journal onto every invoice it touched. A receipt of 1000 applied 400 + 400 gave
  `document_not_on_control_account` −1200 plus `unexplained` −1200 where the truth is
  one `unapplied_receipt` of 200 (genuine-differences file, PA).
- **A cancelled payment that keeps its allocation rows** (`cancelCustomerPayment`,
  `voidSupplierPayment` do not delete them, unlike `voidPaymentDocument`). The invoice
  leg counted its journal as applied cash with no status filter.

## Root cause: two partitions, four notions of "what a document owns"

The decomposition has two partitions that must each cover the control account exactly
once: documents that claim a journal (`unpostedDocumentService` plus unapplied cash) and
journals no document claims (`unappliedCashService`'s orphans). Each partition decided
for itself what a document claimed:

1. **Cancelled documents.** A void or cancel reverses the journal and keeps the link to
   the original. The orphan scan treated the original as claimed (by a document no one
   counted any more) and the reversal as an orphan. Invoices avoid this only because their
   cancel paths NULL the link, so there both halves are orphans and `dropCancelledReversalPairs`
   nets them.
2. **Batches.** `processBatch` links its journal only to `supplier_payment_batches`, which
   neither partition read. The bills read as not on control and the journal as an orphan.
3. **Split postings.** The invoice leg took the full payment journal per allocation. Unapplied
   cash took `posted − min(allocated, posted)`. Those two only agree for a single allocation.
4. **Liveness.** Unapplied cash dropped a payment with `status <> 'cancelled'`, which is
   NULL-unsafe. The invoice leg applied no status filter at all. The orphan scan counted
   any status as claiming.

Plus one leg that was simply missing: `apSubledgerService` carried no credit-note rows,
and its header said AP had no such leg. That is false: `creditNoteLinkService` accepts a
supplier note with no `supplier_invoice_id`, and approving one debits AP control.

## The fix: one rule in one place

New `reconciliation/journalOwnership.ts`. Both partitions read it and neither decides for
itself:

- `ownedJournalIds(doc)`: a document owns its journal and, **once cancelled**, the reversal
  of that journal (found through `ux_gl_je_reversal_of`). `ownedControlMovement` sums them.
  `unclaimedJournalFilter` excludes exactly them from the orphan scan (invoices, payments,
  write-offs, credit notes, batches) plus the soft-delete reversals it already excluded.
- `paymentPostings`: one row per payment journal with `posted` (net cash on control as at the
  date, reversal included) and `allocated` (allocations of LIVE payments only). On AP a
  batch owns the journal its payments share.
- `appliedPaymentShares`: each allocation's share is `amount × LEAST(allocated, posted) / allocated`.
  The shares of one posting sum to exactly what unapplied cash treats as applied.
- Liveness is `status IS DISTINCT FROM 'cancelled'` everywhere in this module. A cancelled
  payment applies nothing, whatever rows it keeps.

`unappliedCashService` mechanism 1 reads `paymentPostings`, and mechanism 2 reads
`unclaimedJournalFilter`. The per-document legs in `unpostedDocumentService` (own journal,
credit notes, write-offs) read `ownedControlMovement`, and the payment leg reads
`appliedPaymentShares`. The JavaScript around them is unchanged.

New `ar/subledgerCreditNotes.ts`: the unallocated credit-note leg, shared by the AR and AP
snapshots. AP now carries approved unlinked supplier notes, negative, like AR. The aged
bridge's existing `unallocated_credit_note` item explains them against the aged report.

**Why a live document does NOT own a reversal:** a hand reversal of a live payment's or
credit note's journal is a real difference. The ledger has the cash back and the document
still says it is applied, so it has to stay a `posting_with_no_document`. Mutation F1w
below proves the tests hold that line.

## Class census

**By table, every journal-owning document** (the tables the orphan scan checks):

| Table | Owns | Cancelled keeps link? | Before | Now |
|---|---|---|---|---|
| `customer_invoices` / `supplier_invoices` | `gl_journal_entry_id` | no, cancel NULLs it | nets via orphan pair | unchanged (a legacy cancelled row that kept its link now nets on the document) |
| `customer_payments` | own journal | yes (all three void/cancel paths) | false items | owns reversal when cancelled |
| `supplier_payments` | own journal; batch rows have none | yes | false items | same, plus batch below |
| `supplier_payment_batches` | the batch journal | only `draft` can cancel (no journal) | **not read at all** | owner of its payments' journal |
| `credit_notes` (both types) | own journal | yes | false pair (linked); orphan + residual (unlinked AR cancelled) | owns reversal when cancelled |
| `customer_write_offs` | own journal | cancel only in `draft` (no journal) | counted (R-059 r6) | same rule, unreachable today |
| `soft_delete_journal_reversals` | the delete's reversal | n/a | excluded | excluded (unchanged) |

**By consumer:** `getUnappliedControlCash` is read by `reconcileSubledger` and by
`reports/agingReportService.getAgingReport` (`unappliedReceipts: cash.total`). Both inherit
the fix. The aging report's `unappliedReceipts` no longer carries the false −400 of a voided
payment. `getAPSubledger` is read by `reconcileSubledger` and by `getAgingReport` (AP
`subledgerTotal` now nets unlinked supplier notes, as AR's always has). Buckets are built from
`ageable` documents only, so they are unchanged. `getUnpostedSubledgerDocuments` is read only
by `reconcileSubledger`.

**Journal types that settle or reverse a document, each covered by the mixed-set test:**
invoice post / cancel, receipt confirm / cancel / void (direct and bank), supplier payment
process / void (both paths), batch process, credit note approve / cancel (linked, unlinked,
both sides), write-off (R-059 r6's test), soft-delete / undo (k053 files, still green).

## Tests

- `r084-reconciliation-journal-types.int.test.ts` (13). Round 2 added 6 NULL-status tests:
  a confirmed receipt, a processed supplier payment, and one payment of a processed batch,
  each confirmed or processed through the real service and then set to `status = NULL`.
  NULL counts as IN FORCE, the convention `documentPopulation` uses for invoices and R-083
  (`settlementPopulation`, branch `fix/audit-r074-r083-aging-status-null`) adopts for
  payments. After the payment and at today, AR and AP each show subledger = control =
  open, with no items at all. Before the payment only the residual is asserted (0):
  master's settlement rewind drops a NULL-status payment (R-083), so there the two sides
  genuinely disagree until R-083 lands. The original 7 are the premise (3 cancelled receipts,
  2 cancelled supplier payments, 4 cancelled notes, all keeping their journal links, and 3
  batch payments with no journal of their own). Then AR and AP each at a date before the
  settlements, after them, and today: subledger = control = expected, difference 0,
  residual 0, control bridge `[]`, aged bridge exactly the one unallocated note.
- `r084-reconciliation-genuine-differences.int.test.ts` (9). Each is its own company whose
  books do NOT tie, and each asserts the exact items, sign and amount, with residual 0:
  - HR-AR / HR-AP: a live payment hand-reversed. −400 `posting_with_no_document` naming the reversal.
  - VD: a receipt voided with a later reversal. +400 `unapplied_receipt` in between, nothing after.
  - BV: one payment of a processed batch voided. +400 `unapplied_receipt` naming the batch.
  - PA: 1000 applied 400 + 400. +200 `unapplied_receipt`, nothing else.
  - HR-CN: a live linked note hand-reversed. −230.
  - HR-SCN: an unlinked supplier note hand-reversed. −230.
  - CK-AR / CK-AP: a payment cancelled after its month closed. The reversal lands today and
    the allocation rows survive (both premises asserted). +400 `unapplied_receipt` in between,
    nothing after.
- On master: journal-types 2 of 7 red, genuine-differences 6 of 9 red (VD, BV, PA, HR-SCN,
  CK-AR, CK-AP). HR-AR / HR-AP / HR-CN pass on master and on the branch. They are the guards
  against widening.
- `tests/unit/mcp/w2/unappliedCash.test.ts`: its `sql` mock now passes nested fragments
  through (the same technique `unpostedDocuments.test.ts` already uses), and the scoping test
  reads the fragments' values too.

## Mutations (file copies, each restored and `cmp`-verified)

| # | Mutation | Red |
|---|---|---|
| F1 | a cancelled document does not own its reversal | 7 (VD, CK-AR, CK-AP, AR+AP after settlements and today) |
| F1w | a LIVE document owns its reversal too (the rule widened) | 4 (HR-AR, HR-AP, HR-CN, HR-SCN) |
| F2a | batches are not payment postings | 3 (BV, AP ×2) |
| F2b | batch journals not claimed by the orphan scan | 3 (BV, AP ×2) |
| F3 | each allocation takes the full posting (master's shape) | 6 (BV, PA, AR ×2, AP ×2) |
| F4-AR / F4-AP | a cancelled payment's allocations still count | 1 each (CK-AR / CK-AP) |
| F6 | a voided batch payment's allocations still share the posting | 1 (BV) |
| F5 | AP subledger drops the credit-note leg | 3 (HR-SCN, AP ×2) |
| L1 (round 2) | all five `IS DISTINCT FROM 'cancelled'` in `journalOwnership.ts` → `<> 'cancelled'` (master's spelling) | 4 (NULL AR ×2, NULL AP ×2). Round 1's tests were all green under it: the review's LOW-1 |
| L1a–e (round 2) | each of the five sites alone (lines 107, 120, 141, 163, 169) | 2 each. 107 and 163 turn NULL AR red; 120, 141 (the batch arm) and 169 turn NULL AP red |

## Real books (isaflow_dev, read-only, inside a rolled-back transaction)

isaflow_dev lacks `soft_delete_journal_reversals` and `ux_gl_je_reversal_of` (its migrations
are behind). Both were created inside the transaction and rolled back, and afterwards
`pg_indexes` shows no trace. ISAFlow Demo AR, master → branch:
`posting_with_no_document` 1825 → 100 and `document_not_on_control_account` −1380 → 345.
That is a false 1725 pair on real data, gone. The residual is 0 in both, and every other
sampled company is unchanged.

**Timing: the branch is slower.** My own interleaved runs on isaflow_dev at load 50–67 put
AR at 262–504ms on master against 315–327ms on the branch, and AP at 106–119 against
105–131. Round 1 said that was "not distinguishable from noise". That was too generous. The
round-1 blind reviewer measured a book built to exercise these paths (300 iterations of the
settling shapes), with interleaved runs at load 64–76:
- branch AR 238–367ms and AP 235–311ms;
- master AR 190–341ms and AP 145–180ms.

That is about 1.5× slower on that shape, AP especially. I have not profiled where the
extra time goes on that book. On that same book master's answer was wrong
(unexplained +13800 AR, −150000 AP) and the branch's was 0 / 0.

## Gates (on `c0e42156a`, the fix commit)

`env -u DATABASE_URL bun run ci` through `ci-slot.sh`, worktree on its own hardlinked
node_modules, slot acquired 09:21:31:

```
 Test Files  969 passed (969)
      Tests  13340 passed | 5 skipped (13345)
[ci] unit-tests PASS
 Test Files  91 passed (91)
      Tests  564 passed (564)
[ci] component-tests PASS
[ci] migration-naming PASS
[ci] build PASS
[ci] all checks passed
[ci-slot] exit 0
CI_EXIT=0
```

Fixture integration, `--no-file-parallelism`, every `r084-*` (2), `r059-*`, `k053-*`, `r079-*`:
**38 files / 244 tests passed, 0 failed** (JSON reporter; r084 journal-types 7, genuine-differences 9).

`tests/unit/mcp/w2/{reconcileSubledger,settlementFlags,subledgerTiesToAging}.integration.test.ts`
on the fixture: 4 pass, 5 fail, and the same 5 fail identically with master's service code
(the K053ID −1150, settlementFlags +5000, "no company with >20 live customer invoices" ×3).
Not counted as passes.

## Production impact: SQL for Hein (NOT run)

No ledger data is wrong. Only the report was. These count how many companies see false
items today:

```sql
-- cancelled payments / credit notes whose journal link survived (each gave a false item)
SELECT 'receipt' AS kind, company_id, COUNT(*) FROM customer_payments
 WHERE status = 'cancelled' AND gl_journal_entry_id IS NOT NULL GROUP BY company_id
UNION ALL
SELECT 'supplier_payment', company_id, COUNT(*) FROM supplier_payments
 WHERE status = 'cancelled' AND gl_journal_entry_id IS NOT NULL GROUP BY company_id
UNION ALL
SELECT 'credit_note', company_id, COUNT(*) FROM credit_notes
 WHERE status = 'cancelled' AND gl_journal_entry_id IS NOT NULL GROUP BY company_id
UNION ALL
-- processed batches (bills read "not on control" + journal as orphan)
SELECT 'batch', company_id, COUNT(*) FROM supplier_payment_batches
 WHERE gl_journal_entry_id IS NOT NULL GROUP BY company_id
UNION ALL
-- unlinked approved supplier credit notes (left unexplained)
SELECT 'unlinked_supplier_cn', company_id, COUNT(*) FROM credit_notes
 WHERE type = 'supplier' AND status = 'approved' AND supplier_invoice_id IS NULL GROUP BY company_id;

-- payments applied to more than one document (each invoice was credited the full payment)
SELECT 'receipt' AS kind, p.company_id, COUNT(*) FROM customer_payments p
 WHERE p.gl_journal_entry_id IS NOT NULL
   AND (SELECT COUNT(*) FROM customer_payment_allocations a WHERE a.payment_id = p.id) > 1
 GROUP BY p.company_id
UNION ALL
SELECT 'supplier_payment', p.company_id, COUNT(*) FROM supplier_payments p
 WHERE p.gl_journal_entry_id IS NOT NULL
   AND (SELECT COUNT(*) FROM payment_allocations a WHERE a.payment_id = p.id) > 1
 GROUP BY p.company_id;
```

## Residual risk, and findings outside scope (not fixed)

1. **The cancelled-credit rewind is dead code.** `cancelCreditNote` sets `applied_amount = 0`,
   and `agingRewind.creditsCancelled` rewinds `-cn.applied_amount`, so it always rewinds 0.
   A note in force on a past date and cancelled since is not restored at that date. Here it
   happens to agree with the ledger, because the reversal is dated with the original. Where
   the reversal lands later (closed period), the subledger and control disagree between the
   two dates. Candidate for its own R-id. It sits beside R-074, which is about the same leg's
   timestamptz comparison.
2. **Partially applied linked credit notes.** Approval credits control for the note's full
   total, but `applied_amount` is capped at the outstanding balance and the excess is in no
   subledger (the AR snapshot takes only `status='approved' AND customer_invoice_id IS NULL`).
   It shows as `document_not_on_control_account` on the invoice. The books genuinely differ,
   so this is not an R-084 false item, but the label is wrong. `ar/.claude.md` already records
   the GL/subledger divergence as open.
3. **Unlinked credit notes are not point in time.** The credit-note leg reads today's
   `status = 'approved'`. A note cancelled after the as-at is out of the subledger at that
   date while its journal is still in control until the reversal date. Same as before on AR.
   It now applies to AP too.
4. **NULL-status payments** now count as in force everywhere in this module (unapplied
   cash used to drop them), and round 2 pins it. The settlement rewind on master still drops
   them. R-083 fixes that, and until it merges a past date before a NULL-status payment shows
   a genuine difference (named, residual 0).
5. The fixture's leftover `K053ID` companies still leave −1150 in
   `reconcileSubledger.integration.test.ts`. That is identical on master and is the fixture
   artefact R-059 round 8 documented.
