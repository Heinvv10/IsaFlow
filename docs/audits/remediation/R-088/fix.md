# R-070 / R-077 / R-088 — the capture posting guards, closed as one class

Branch `fix/audit-r070-r077-r088-capture-post-guards`, cut from origin/master `7d708aac1`.
Fixer: `fix-r088a`. One fix.md for three register ids, because all three are answered by the same
two functions every posting route calls: `refusalForPosting` (the read guard, under the row lock) and
`claimCapturedDocumentForPosting` (the fence, the last read-only step before the first ledger write).

| Id | Verdict on `7d708aac1` | What this branch does |
|---|---|---|
| R-070 (HIGH) — two routes never read `status`, a second call posts again | **NOT REPRODUCED.** Already fixed by K-072 (`47e73f95b`, `85e8baef9`) before this branch was cut | Nothing new for the named sites; the guard is now asked through one function on every route (census below) |
| R-077 (MEDIUM) — post-expense posts an un-extracted event | **REPRODUCED** on post-expense (employee branch: 200 + a claim) | `hasExtractedTotal` + `refusalForPosting` → `'not_extracted'` on all four routes |
| R-088 (HIGH) — the same receipt uploaded twice posts once per upload | **REPRODUCED** on all four routes, and the legacy upload recorded no hash at all | content identity (`raw_bytes_sha256`) checked in the claim, serialised by a per-hash lock; hash recorded on the legacy upload |

## Reproduction (tests written first, run on the unmodified tree = `7d708aac1`)

**R-088** — `tests/integration/r088-capture-content-duplicate.int.test.ts`: **6 failed | 4 passed (10)**.

```
× stamps the sha256 of the uploaded bytes, and the copy refuses to post   expected null to be '6dde5d9f…'
× capture post (supplier invoice) refuses a copy already turned into a journal   expected 200 to be 400
× ai-invoice-pipeline refuses a copy already posted as petty cash                expected 200 to be 400
× post-expense refuses a copy on both branches — claim and petty cash            expected [200,200] to deeply equal [400,400]
× two copies posted CONCURRENTLY book one journal, not two                       expected [200,200] to deeply equal [200,400]
× an unposted original does not block its copy — whichever posts second is refused   expected 200 to be 400
```

The four that passed are the "fails in neither direction" cases (a different slip with the same
figures, another tenant, a reversed original, NULL hashes) — they must pass before and after.

The legacy `document-capture` upload (the one feeding `receipt-to-journal` and `ai-invoice-pipeline`)
is driven end-to-end through its real multipart handler with the OCR mocked: two uploads of one PNG
stored `raw_bytes_sha256 = NULL` both times, so no content rule could ever have matched them.

The cross-route cases are the ones that matter: `capture/[id]/post` and `ai-invoice-pipeline` run
`findDuplicate`, which catches a second SUPPLIER INVOICE — but when the first upload went to a
journal or a claim there is no invoice to find, and the copy became an invoice claiming the same VAT.

**R-077** — `tests/integration/r077-capture-unextracted-post.int.test.ts`: **3 failed | 2 passed (5)**.

```
× refuses the employee claim on a received event carrying the empty default   expected 200 to be 400
× refuses a reading that found no total — the claim would be for R0.00         expected 200 to be 400
× receipt-to-journal, capture post and ai-invoice-pipeline write nothing       expected 'Validation failed: totalAmount is req…' to match /extract/i
```

Honest reading of the third: those three routes already refused `'{}'` — through their own
`validateReceiptExtraction` / `validatePipelineInput` ("totalAmount is required"), not through an
extraction guard. No ledger row was written there on master; that assertion is red only on the
wording, and is kept to pin that all four routes now answer by one rule. The petty-cash branch of
post-expense also already refused `'{}'` on master (by its balance pre-check), so the live defect is
the employee branch: a `'received'` event → 200 and an expense claim for R0.00.

**R-070** — measured on a clean `git archive 7d708aac1` with the existing K-072 tests:
`k072-capture-fourth-route.int.test.ts` ("posts the pipeline once and refuses its own retry") and
`k072-capture-double-post.int.test.ts` ("refuses a sequential retry of a document already posted",
`receipt-to-journal`): **Test Files 2 passed (2), Tests 17 passed (17)**. Both routes lock the
document, refuse on `posted_at` and claim before the first write. The register's claim ("zero
comparisons against 'posted'") was true of the audited SHA, not of `7d708aac1`. Not a defect; no fix.

## Root causes

- **R-077.** `captured_documents.extracted_data` is `JSONB DEFAULT '{}'` (migration 233:8) and every
  ingest INSERT except the legacy upload writes the row before any reading exists. `'{}'` is truthy,
  so the four routes' `if (!extracted_data)` guards were dead code. `post-expense`'s employee branch
  then read `extracted.totalAmount ?? 0` and booked a R0.00 claim.
- **R-088.** Each upload is its own row. K-072's claim (`posted_at`) and R-058's row lock are keyed on
  the ROW, so they stop a double-click on one document and never meet a second upload of the same
  bytes. `raw_bytes_sha256` (migration 410) and a NON-unique `(company_id, raw_bytes_sha256)` index
  (migration 436) already existed on every ingest path but one; nothing read them at posting time.

## Class census

### By table — every writer of `captured_documents` (ingestion), and whether it records the hash

| Writer | Hash recorded? |
|---|---|
| `capture/upload.ts` (PWA) | yes, at INSERT |
| `inboundEmailService` (Postmark) | yes, at INSERT |
| `whatsAppInboundService` (Twilio media) | yes, at INSERT |
| `imapMirrorService` | yes, at INSERT |
| `document-capture.ts` (legacy upload → `receipt-to-journal`, `ai-invoice-pipeline`, `doc-auto-invoice`) | **NO → now yes, at INSERT** (this branch) |
| `supplier-statements/index.ts` | yes, UPDATE after storage upload (statements are never posted by these routes) |
| `bank-statements/index.ts` | yes, at INSERT (never posted by these routes) |
| `invoicePdfSnapshotService`, `sentMirrorService`, `dunningSend` | yes (outbound AR evidence; never posted by these routes) |
| `whatsAppInboundService` text commands | no document row at all (event only) — nothing to post; `lockCaptureEventForPosting` answers 404 |

### By consumer — every route that turns a captured document into a ledger row

Enumerated from the writers of `gl_journal_entries` / `supplier_invoices` / `expense_claim_lines`
carrying `source_document_id` (K-072's round-7 census, re-run on `7d708aac1`; unchanged).

| # | Route → writer | Row | Posted (R-070) | Extracted (R-077) | Copy (R-088) |
|---|---|---|---|---|---|
| 1 | `receipt-to-journal.ts` | GL journal | `refusalForPosting` + claim | same function | claim |
| 2 | `capture/[id]/post-expense` → `pettyCashJournalService` | GL journal | route read + service claim | same function | claim |
| 3 | `capture/[id]/post-expense` → `expenseClaimService.createClaim` | claim line | route read + claim | same function | claim |
| 4 | `capture/[id]/post.ts` | supplier invoice | route read + claim | same function | claim |
| 5 | `ai-invoice-pipeline.ts` | supplier invoice | route read + claim | same function | claim |

Each rule is spelled ONCE (`capturePostingClaim.ts` / `captureContentCopy.ts`); no route spells a
predicate of its own. The claim re-runs `refusalForPosting` on the row, so a route that forgot the
read guard would still be refused before its first write.

Not capture postings, deliberately outside (unchanged from K-072): `journal-entries.ts` (manual,
`source` forced to `'manual'`), the evidence-attach paths, `bankAllocationService`'s lineage stamp,
`doc-auto-invoice.ts` (read-only: it prepares invoice data and writes nothing). See "Outside scope"
for the manual expense-claim route.

## What changed

- `services/capture/capturePostingClaim.ts` — `CapturedDocumentRefusal` gains `'not_extracted'` and
  `'duplicate_content'`. New `hasExtractedTotal(extracted)`: a non-array object whose `totalAmount`
  is a finite number (a string is refused — the routes do arithmetic on it; zero is left to the
  routes' own validation). `refusalForPosting` checks posted → rejected → not extracted, in that
  order (the truer fact first); a caller that omits `extracted_data` fails closed. The claim now reads
  the row, applies `refusalForPosting`, looks for a posted copy, and only then runs the predicated
  UPDATE; it returns `CapturedDocumentClaimRefusal { reason, message, originalDocumentId }`, and every
  route answers with `.message`, which for a copy names the original's id and file name.
- `services/capture/captureContentCopy.ts` (new) — `findPostedContentCopy`: another document in the
  same company, same non-NULL `raw_bytes_sha256`, `posted_at IS NOT NULL`. Liveness IS the K-072
  fence: `posted_at` is released by `capturePostingClaimRelease` when the original's journal is
  reversed, its invoice cancelled or its claim rejected, so a reversed original no longer blocks the
  copy. `lockCapturedContent`: `pg_advisory_xact_lock(hashtextextended('captured_content:<company>:<hash>', 0))`.
- `services/capture/captureRowLock.ts` — `lockCapturedDocumentForUpdate` selects `raw_bytes_sha256`
  and takes the content lock inside the same bounded `lock_timeout = 5s` window, right after the row
  lock. Measured on the fixture: `lock_timeout` does cancel an advisory-lock wait
  (`ERROR: canceling statement due to lock timeout`), so a wait answers
  `CaptureRowLockTimeoutError` (409/400, retry) and never escapes as a 500. Lock order: row, then
  content key; nothing holds a content key while waiting on a document row, so there is no cycle.
  The lifecycle gate (confirm/reject) goes through the same function and takes the key too — harmless.
- The four routes — the dead `!extracted_data` checks are gone (subsumed), `refusalForPosting`
  receives `extracted_data`, and claim refusals answer `.message`.
- `document-capture.ts` — records `raw_bytes_sha256` / `raw_bytes_size` at INSERT.
- Docs: capture module and route `.claude.md` (+ AGENTS mirrors), `documentStorage.claude.md` (the
  hash is now the posting identity, still never unique), the `CAPTURED_DOCUMENT_ALREADY_POSTED`
  rationale in `mcp/tools/toolHelpers.ts` (the copy message now carries the original's id and name,
  read by company_id).

No migration. The hash column (410) and the non-unique company index (436) already exist; the index
must stay non-unique — production can already hold copies, and a copy must still be storable.

### Existing tests changed, and why

- `k072-draft-claim-release.int.test.ts` — the claim returns an object now: `.toBe('already_posted')`
  → `.toMatchObject({ reason: 'already_posted' })`.
- `k072-posting-fence-refusal.test.ts` — its lifecycle table rows carry a reading (`{ totalAmount }`),
  since an unread row is now refused as `'not_extracted'`.
- `r058-capture-router-post-race.int.test.ts` — two tests posted a `'{}'` document inside
  `routeEvent`'s window, which is exactly the R-077 defect and now 400s. They exist to pin the
  predicates on `routeEvent`'s writes (R-071), so they now seed a document that already carries a
  reading (vendor "R058d Prior Reading", so a stale rewrite by `routeEvent` is still visible) — the only
  state in which a post can land in that window now. Re-proved: removing `AND status = 'received'` and
  `AND status = 'extracting'` from `captureRouterService` turns both red (and a third), restored
  byte-identical. The real window with no reading is covered by the new R-077 file (received and
  extracting events → 400, nothing written).

## Mutations (each red, each restored byte-identical — sha256 compared)

| # | Mutation | Red |
|---|---|---|
| M1 | drop `if (copy) return copyRefusal(copy)` in the claim | r088: 6 failed |
| M2 | drop `lockCapturedContent` from `lockCapturedDocumentForUpdate` | r088: the CONCURRENT case (`[200,200]`) |
| M3 | legacy upload writes `NULL` instead of `sha256(buffer)` | r088: the upload case |
| M4 | drop the `'not_extracted'` line in `refusalForPosting` | r077: 3 failed |
| M5 | drop `posted_at IS NOT NULL` from the copy lookup | r088: 7 failed (incl. reversed original, unposted original) |
| M6 | drop `company_id =` from the copy lookup | r088: the other-tenant case |
| M7/M8 | drop `AND status = 'received'` / `'extracting'` in `routeEvent` | r058 router race: 3 failed |

M6 first SURVIVED: with the test user in one company, forced RLS on `captured_documents` hid the
other tenant's row, so the explicit predicate was untested. The fixture now makes the same user a
member of both companies (a bookkeeper serving two clients), so only the lookup's own `company_id`
keeps them apart — and M6 goes red. M2 also first survived: the two requests did not actually
overlap. The concurrent test now holds request A between its claim and its COMMIT (intercepting the
real `sql` call) and starts B inside that window.

`id <> documentId` in the copy lookup is not killable: the row's own claim is refused earlier by
`refusalForPosting`, so the lookup can never meet itself with `posted_at` set. Kept as a statement
of intent.

## Gates

**Full gate on `df7c01b0b`** — `bash <scratchpad>/ci-slot.sh env -u DATABASE_URL bun run ci`, worktree on
its own (hard-linked, not symlinked) `node_modules`. **Exit 0.**

```
[ci-slot] got slot 1 at 09:14:47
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
 Test Files  970 passed (970)
      Tests  13353 passed | 5 skipped (13358)
[ci] unit-tests PASS
 Test Files  91 passed (91)
      Tests  564 passed (564)
[ci] component-tests PASS
[ci] migration-naming PASS
[ci] build PASS
[ci] all checks passed
[ci-slot] exit 0
```

Two earlier attempts are void and not evidence: one was stopped by me at load 73, and one died on
`tsc: command not found` while the shared `node_modules` had been emptied (08:47–08:55; root cause
found by the lead: `next build` deleting through a symlinked `node_modules`).

**Integration** (fixture DB, `--no-file-parallelism`). Twenty capture files together — every
`k072-*`, `r058-*`, `r075*`, `capture-inbox-routing`, and the two new files — gave **184 passed,
9 failed (193)**. All 9 were `429 RATE_LIMIT` in `k072-capture-vat-unread` and
`k072-vat-declaration`: the shared limiter key `ai:ai-invoice-pipeline:ip:127.0.0.79` in the
fixture's `rate_limit_counters` had reached 91 (limit 20 per 15 min) in a window that parallel runs
opened at 06:36:15Z. Nothing was reset; after that window lapsed, each file run ALONE, sequentially, on
`df7c01b0b`:

```
k072-capture-vat-unread.int.test.ts        Test Files 1 passed (1)  Tests 10 passed (10)  exit 0
k072-vat-declaration.int.test.ts           Test Files 1 passed (1)  Tests 39 passed (39)  exit 0
r088-capture-content-duplicate.int.test.ts Test Files 1 passed (1)  Tests 10 passed (10)  exit 0
r077-capture-unextracted-post.int.test.ts  Test Files 1 passed (1)  Tests  5 passed (5)   exit 0
```

(If a reset is ever needed: `DELETE FROM rate_limit_counters WHERE key = 'ai:ai-invoice-pipeline:ip:127.0.0.79'`
on `isaflow_schema_fixture` only.)

## Round 2 — blind review of `4b31a3136` (0 HIGH / 0 MEDIUM / 3 LOW), all fixed

| Finding | Fix | Pin (mutation → red) |
|---|---|---|
| LOW-1 nothing pinned the 5s bound on the content-lock wait (`captureRowLock.ts:132`); the reviewer's M10 (content lock taken AFTER `lockWithTimeout` returns, so unbounded) survived the suite | No code change — the bound was right, only unpinned | `r088-content-lock-and-remedy` holds `captured_content:<company>:<hash>` from an independent session for 8s: `receipt-to-journal` answers 400 "…retry…" at ≥4.5s and <7s, no journal, `posted_at` NULL. **M10 → red** (the request waited out the holder, 8263 ms, and posted) |
| LOW-2 the claim's own `not_extracted` fence (`capturePostingClaim.ts:161`) was untested; fix.md's "a route that forgot the read guard would still be refused" was an unproven claim | Test added, claim kept: `claimCapturedDocumentForPosting` called directly (as a route without the read guard would) on a `'{}'` row → `{ reason: 'not_extracted' }`, `posted_at` NULL; and a read row is still claimed | **M9 (delete `if (own) return claimRefusal(own)`) → red** |
| LOW-3 the copy refusal said "Reverse or cancel" when the original's journal was a DRAFT, which cannot be reversed | `captureContentCopy.copyRemedy` reads the original's live outputs (same three liveness predicates as the release) and names an undo that exists: draft journal → confirm or reject the original (discards the draft, releases the claim); posted journal → reverse; invoice → cancel (paid → credit); submitted/draft claim → reject or cancel; approved/posted claim → no undo exists, discard the copy. Every message leads with "Discard this copy" — the usual right answer for a true copy | Integration: draft → "confirm or reject", and that undo then lets the copy post (200); posted → "reverse"; invoice → "cancel"; claim → "reject or cancel". Unit table `r088-copy-remedy` (8). **M11 (old fixed sentence) → 4 red; M12 (draft treated as reversible) → red** |

All four mutations restored byte-identical (sha256 compared).

The sentence in "What changed" that the claim re-running `refusalForPosting` protects a route that
forgot the read guard is now pinned by the LOW-2 test — for `not_extracted` that re-run is the only
fence behind the read guard (for `already_posted` / `rejected` the UPDATE's own predicates are).

Also from the review, recorded and not changed: `captureContentCopy`'s comment said `posted_at` is
"exactly 'this content is in the ledger'". It is not: a document attached as evidence to a
provisional bank journal (`provisional/[jeId]/attach.ts`) is left unclaimed by K-072, so a copy of
it is not refused. The comment now says so; the gap is in "Outside scope" below.

### Round 2 gates (on `753b86366`)

Full gate, `bash <scratchpad>/ci-slot.sh env -u DATABASE_URL bun run ci`, worktree's own `node_modules`. **Exit 0.**

```
[ci-slot] got slot 2 at 10:37:59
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
 Test Files  971 passed (971)
      Tests  13361 passed | 5 skipped (13366)
[ci] unit-tests PASS
 Test Files  91 passed (91)
      Tests  564 passed (564)
[ci] component-tests PASS
[ci] migration-naming PASS
[ci] build PASS
[ci] all checks passed
[ci-slot] exit 0
```

The run before it (10:30:52, load 91) failed ONE component test that this branch does not touch
(`tests/unit/components/charts/PresentSlideLoading.test.tsx` › "shows the income slide as loading": the
loading text was not found in time). There is no diff under `tests/unit/components`, `src/components` or
`pages/accounting` against `7d708aac1`. The same file then passed on its own twice (11/11 each, load 22), and
the full re-run above passed 91/91.

Capture integration files on the fixture DB, run **one file per process, one after another**
(`--no-file-parallelism`). **21 files, 200 passed, 0 failed, no 429s:**

```
capture-inbox-routing.int.test.ts: Tests 6 passed (6)
k072-capture-double-post.int.test.ts: Tests 7 passed (7)
k072-capture-fourth-route.int.test.ts: Tests 10 passed (10)
k072-capture-posting-fence.int.test.ts: Tests 15 passed (15)
k072-capture-vat-unread.int.test.ts: Tests 10 passed (10)
k072-claim-vat-classification.int.test.ts: Tests 4 passed (4)
k072-draft-claim-release.int.test.ts: Tests 12 passed (12)
k072-journal-vat-evidence.int.test.ts: Tests 4 passed (4)
k072-meals-held.int.test.ts: Tests 12 passed (12)
k072-post-expense-claim-vat.int.test.ts: Tests 4 passed (4)
k072-receipt-entertainment-vat.int.test.ts: Tests 9 passed (9)
k072-receipt-vat-unread.int.test.ts: Tests 8 passed (8)
k072-vat-declaration.int.test.ts: Tests 39 passed (39)
r058-capture-post-double-post.int.test.ts: Tests 19 passed (19)
r058-capture-router-post-race.int.test.ts: Tests 8 passed (8)
r075-callback-tenant-scope.int.test.ts: Tests 6 passed (6)
r075-llm-residual-after-commit.int.test.ts: Tests 1 passed (1)
r075-route-event-after-commit.int.test.ts: Tests 4 passed (4)
r077-capture-unextracted-post.int.test.ts: Tests 5 passed (5)
r088-capture-content-duplicate.int.test.ts: Tests 10 passed (10)
r088-content-lock-and-remedy.int.test.ts: Tests 7 passed (7)
```


## Round 3 — blind review of `d96c1f533` (1 MEDIUM), fixed

**MEDIUM-1: for a PAID supplier invoice the refusal named "credit the invoice", which can never
release the document.** Measured by the reviewer on the fixture: `creditNoteService` writes no
`supplier_invoices.status` (it only reads the table), and the only AP caller of
`releaseCapturedDocumentPostingClaim` is `cancelSupplierInvoice`, which throws "Cannot cancel invoice
with payments" on exactly this status. So the operator was sent to raise a real credit note — reducing
AP and reversing input VAT — and the copy stayed refused afterwards. This is the state R-088 exists
for: the duplicate that arrives after the first bill was paid.

**Choice: name the undo that exists, rather than build a new one.** There IS a path, and it is two
steps: `voidSupplierPayment` rolls `amount_paid` back and returns the invoice to
`approved` / `partially_paid`, after which `cancelSupplierInvoice` goes through and releases the
document. The message now says "void the payment on the original's supplier invoice, then cancel the
invoice", and never says "credit". Wiring a credit note to release the claim was the alternative and
was NOT taken: a credit note is a ledger correction of its own, it can be partial, and making it
release a posting claim would need its own liveness rule in
`releaseCapturedDocumentPostingClaim` — a change to the K-072 fence, on a branch whose job is the
content guard.

Proved end to end, through the real routes, in
`tests/integration/r088-content-lock-and-remedy.int.test.ts`: `ai-invoice-pipeline` posts the
original, a supplier payment is created / approved / processed until the invoice reads `paid`, the
copy is refused with the new sentence (and not "credit"), then void + cancel, and the copy posts 200.
The unit table's paid row (`tests/unit/services/r088-copy-remedy.test.ts`), which pinned the wrong
sentence, now pins this one, plus a `partially_paid` row.

Mutations (each red, restored byte-identical): **M13** (the old "credit the invoice" sentence) and
**M14** (paid treated like an unpaid invoice, so the message says cancel alone) both fail the
end-to-end test.

One fixture correction came with it: the fixture's payables account carried
`account_subtype = 'accounts_payable'`, which `getSystemAccount('payable')` does not resolve, so the
AP payment path 500'd. The real seeded chart uses `payable` (`scripts/qa-seed/coa.ts:11`) and the
fixture now matches it — the seeded shape, not a friendlier one.

### Round 3 gates (on `51494ce92`)

Full gate, `bash <scratchpad>/ci-slot.sh env -u DATABASE_URL bun run ci`. **Exit 0.**

```
[ci-slot] got slot 3 at 17:12:08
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
 Test Files  971 passed (971)
      Tests  13362 passed | 5 skipped (13367)
[ci] unit-tests PASS
 Test Files  91 passed (91)
      Tests  564 passed (564)
[ci] component-tests PASS
[ci] migration-naming PASS
[ci] build PASS
[ci] all checks passed
[ci-slot] exit 0
```

Capture integration, one file per process, one after another. **21 files, 201 passed, 0 failed:**

```
capture-inbox-routing.int.test.ts: Tests 6 passed (6)
k072-capture-double-post.int.test.ts: Tests 7 passed (7)
k072-capture-fourth-route.int.test.ts: Tests 10 passed (10)
k072-capture-posting-fence.int.test.ts: Tests 15 passed (15)
k072-capture-vat-unread.int.test.ts: Tests 10 passed (10)
k072-claim-vat-classification.int.test.ts: Tests 4 passed (4)
k072-draft-claim-release.int.test.ts: Tests 12 passed (12)
k072-journal-vat-evidence.int.test.ts: Tests 4 passed (4)
k072-meals-held.int.test.ts: Tests 12 passed (12)
k072-post-expense-claim-vat.int.test.ts: Tests 4 passed (4)
k072-receipt-entertainment-vat.int.test.ts: Tests 9 passed (9)
k072-receipt-vat-unread.int.test.ts: Tests 8 passed (8)
k072-vat-declaration.int.test.ts: Tests 39 passed (39)
r058-capture-post-double-post.int.test.ts: Tests 19 passed (19)
r058-capture-router-post-race.int.test.ts: Tests 8 passed (8)
r075-callback-tenant-scope.int.test.ts: Tests 6 passed (6)
r075-llm-residual-after-commit.int.test.ts: Tests 1 passed (1)
r075-route-event-after-commit.int.test.ts: Tests 4 passed (4)
r077-capture-unextracted-post.int.test.ts: Tests 5 passed (5)
r088-capture-content-duplicate.int.test.ts: Tests 10 passed (10)
r088-content-lock-and-remedy.int.test.ts: Tests 8 passed (8)
```


## Production impact SQL — for Hein, NOT run (never connected to `isaflow`)

```sql
-- R-088 (a): byte-identical documents that are EACH holding a posting claim — every row after the
-- first per group is a double post (journal, invoice or claim). Earliest first = the original.
SELECT company_id, raw_bytes_sha256, COUNT(*) AS posted_copies,
       array_agg(id ORDER BY posted_at, id) AS documents,
       array_agg(file_name ORDER BY posted_at, id) AS files
  FROM captured_documents
 WHERE raw_bytes_sha256 IS NOT NULL AND posted_at IS NOT NULL
 GROUP BY company_id, raw_bytes_sha256
HAVING COUNT(*) > 1
 ORDER BY company_id;

-- R-088 (b): the population the hash cannot see. no_bytes = legacy uploads (bytes never kept, hash
-- unrecoverable); in_storage = bytes in Supabase Storage, hash backfillable by a script (not SQL).
SELECT company_id,
       COUNT(*) FILTER (WHERE storage_path IS NULL)     AS no_bytes,
       COUNT(*) FILTER (WHERE storage_path IS NOT NULL) AS in_storage,
       COUNT(*) FILTER (WHERE posted_at IS NOT NULL)    AS of_which_posted
  FROM captured_documents
 WHERE raw_bytes_sha256 IS NULL
 GROUP BY company_id;

-- R-088 (c): for hashless posted rows only, a SIGNAL (not proof — a genuine repeat purchase matches
-- too): the same vendor, date and total posted more than once.
SELECT company_id, vendor_name, document_date, total_amount, COUNT(*), array_agg(id)
  FROM captured_documents
 WHERE posted_at IS NOT NULL AND raw_bytes_sha256 IS NULL
 GROUP BY company_id, vendor_name, document_date, total_amount
HAVING COUNT(*) > 1;

-- R-077: documents posted with no reading behind them. routeEvent's writes are predicated on
-- 'extracting' since R-071, so a document posted from '{}' still carries '{}' today.
SELECT cd.company_id, cd.id, cd.posted_at,
       (SELECT COUNT(*) FROM expense_claim_lines ecl
         WHERE ecl.company_id = cd.company_id AND ecl.source_document_id = cd.id) AS claim_lines,
       (SELECT COUNT(*) FROM gl_journal_entries je
         WHERE je.company_id = cd.company_id AND je.source_document_id = cd.id
           AND je.source = 'auto_expense_receipt') AS journals,
       (SELECT COUNT(*) FROM supplier_invoices si
         WHERE si.company_id = cd.company_id AND si.source_document_id = cd.id) AS invoices
  FROM captured_documents cd
 WHERE cd.posted_at IS NOT NULL
   AND (cd.extracted_data IS NULL
        OR jsonb_typeof(cd.extracted_data -> 'totalAmount') IS DISTINCT FROM 'number');
```

Remedy for any hit is a person's: reverse the surplus journal, cancel the surplus invoice, or reject
the surplus claim. This branch refuses NEW copies; it does not touch existing ones.

## Residual risk

- **Not byte-identical is not caught.** A slip photographed twice, or an image WhatsApp recompressed
  before forwarding, has different bytes. A PDF forwarded by email and by WhatsApp-as-document keeps
  its bytes and is caught. The register's second key (normalised vendor + date + total + VAT) would
  catch more, and would also refuse genuine repeat purchases — a policy choice with a human-confirm
  flow, not made here.
- **Hashless history.** Rows from the legacy upload before this branch can never get a hash (the
  bytes were never kept); rows whose bytes are in Storage but whose hash is NULL could be backfilled by
  a script that downloads and hashes them — not migration-safe, not built. Query (b) sizes both.
- **Liveness is `posted_at`, so it is only as good as its release paths.** Reverse, cancel,
  claim reject/cancel and the draft release all clear it (K-072). `archiveExecutionService` deletes
  supplier invoices without releasing — a copy of an archived document stays refused, which is the
  right answer (it was posted). Any future path that removes a live output without calling the
  release would strand copies as refused; the refusal names the original, so it is visible, not silent.
- The DB backstop R-070's notes recommend (a partial-unique index on `expense_claim_lines` per source
  document) is not built: the claim fence covers the only automated claim writer. See below.

## Outside scope — registrable (described; the lead allocates ids)

- **`provisional/[jeId]/attach.ts` links a captured document as evidence to a bank-first provisional
  journal without stamping `posted_at`** (found by the round-1 blind reviewer; not measured). That
  document, and any byte-identical copy of it, stays postable through all four routes — a second
  expense against a bank line the provisional journal already booked. Pre-existing; K-072 put the
  evidence-attach paths outside the fence.

- **`POST /api/accounting/expense-claims` takes `lines[].sourceDocumentId` from the body with no
  ownership check and no posting claim** (`expenseClaimService.insertLine`, read not measured). A
  person can put a slip already posted through capture onto a manual claim (a second claim of the same
  input VAT), and — because a foreign-key check does not go through RLS — may be able to reference
  another tenant's `captured_documents.id`. `journal-entries.ts` already refuses a foreign id
  (ownership check) for the same column; the claim route has no equivalent.
