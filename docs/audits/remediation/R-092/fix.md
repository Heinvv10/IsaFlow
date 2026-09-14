# R-092 + R-090 — captured figures that do not reconcile; evidence that does not show the VAT

Branch `fix/audit-r090-r092-capture-extraction`, from `origin/master` `7d708aac1`.

## R-092 — reproduction (fixture DB, `7d708aac1`)

`tests/integration/r092-capture-extraction-reconcile.int.test.ts`, run on the unfixed code (5 of its 10 tests red):

| Input | Before | After |
|---|---|---|
| K-072 r34 column page `Item Qty Excl VAT Incl` / `Cement 50kg 10 1000.00 150.00 1150.00` / `Sub Total 2500 / VAT 375 / TOTAL 2875`, through `ai-invoice-pipeline` | **APPROVED**, lines 150 000 + 337 500 on a 2 875 bill | draft, one line 2 500, reason in `notes`; a person approves it through `supplier-invoices-action` and it posts DR expense 2 500 / DR VAT 375 / CR AP 2 875; both MCP approve tools refuse |
| a model that read the subtotal as the total (2 226.14 of 2 487.00) | **APPROVED** at 2 226.14, lines 1 806.14 + 420 | draft, one line 1 965.28, refused to an agent |
| a model that read the columns shifted (qty 1000 x 150), photo, header right | **APPROVED**, lines 150 000 + 337 500 | draft, one line 2 500, refused to an agent |
| a consistent pre-tax read (subtotal 1 965.28 + VAT 260.86 = 2 226.14) whose page prints 2 487.00 | draft (K-072 gate), lines as read | draft, one line, reason; refused to an agent |
| the same column page through `capture/[id]/post` | **APPROVED** | draft with the reason |
| a LEGACY draft carrying the old 487 500 of lines | MCP `approve_supplier_invoice` **threw** (`Invalid journal entry: Line 2: Debit and credit amounts cannot be negative` → generic failure); the UI action answered 400 with that text | refused by a read, before the service, with the reason |

The approve "throw" was a plain `Error` from `createJournalEntry`'s validation: `buildExpenseLines` gives the last line
`subtotal − Σ(other lines)`, negative when the lines exceed the net. The UI action route catches it (400); MCP did not.

## Root cause

`buildInvoiceFromExtraction` copied the extraction's lines and total without ever checking that they agree with each
other, and the routes consulted only `refusesUnattendedApproval` (credit, fallback, VAT printed, ambiguous total). None of
those compares the lines with the bill, or `subtotal + VAT` with the total, and `isAmbiguousTotal` judges the text's own
candidate, never the stored total — so a self-consistent pre-tax read passed.

## The rule (one function, every site)

`aiInvoicePipelineService.unreconciledExtraction(extracted)` — the K-072 receipt principle (an unattended post needs an
extraction that reconciles end to end) applied to supplier invoices. It refuses when

1. `subtotal` is read and `subtotal + VAT ≠ total` (to the cent; with no VAT read, `subtotal ≠ total`);
2. the lines as drafted (`quantity ?? 1` × `unitPrice ?? total`, the lines the route inserts) add up to neither the net
   nor — VAT-inclusive lines, which `buildExpenseLines` already scales — the total, beyond a unit price's half-cent
   rounding per unit (`1 + ⌈Σ qty × 0.5⌉` cents);
3. a VAT is read and the page prints `total + VAT`: the total read is pre-tax.

Sites: `buildInvoiceFromExtraction` (sets `reviewReason`, drafts ONE line at the net, appends `UNRECONCILED_NOTE` + the
reason to `notes`); `ai-invoice-pipeline` and `capture/[id]/post` (`reviewReason` ⇒ `manual_review` / draft, overriding
`auto_publish`; the reason is in the response); `capturedVatEvidence.invoiceVatRefusals` (both MCP approve tools),
checked AFTER the K-072 VAT and meals refusals so their wording is unchanged. The route's line-skip uses the same
`isDraftableLine` the rule sums over.

## R-092 probe corpus (41 inputs, pure pipeline path; `agents/fix-r092a/probe.test.ts`)

26 column-class inputs (19 pages through the text reader stored as the model's read, as the K-072 reviewers seeded them,
including their exact r40/r41 pages; 7 model-shaped misreads) and 15 honest shapes. WRONG = approved unattended at a
wrong total or with lines that do not reconcile; REFUSED = draft; PASSED = approved correctly.

| | WRONG | REFUSED | PASSED |
|---|---|---|---|
| column class, before | 8 | 14 | 4 |
| column class, after | **1** | 22 | 3 |
| honest shapes, before | 1 | 1 | 12 |
| honest shapes, after | **0** | 2 | 12 |

Drafts whose approve would throw: 7 → 0. The column-class PASSED 4 → 3 is `v10`, an extraction (`subtotal 2875, VAT
375, total 2875`) that is the same bytes as `v11` whose truth is 3 306.25 — nothing on it says which total is payable, so
refusing both is correct. **Cost (honest, newly refused): 1** — `v08`, a model's line list with a negative discount line
the draft cannot carry (the route skips negative prices, so the drafted lines would exceed the net). The other honest
refusal (`p04`, inclusive recap) is K-072's, unchanged. The one WRONG left is the residual below.

## `capture/[id]/post` wrote no lines (same class; the lead brought it into R-092)

Measured on the fixture at `7d708aac1`: `capture/[id]/post` inserts a `supplier_invoices` header and NO
`supplier_invoice_items`, so a person approving any of its drafts got a 400 — `approveSupplierInvoice` built VAT + AP
only ("Journal entry must have at least 2 lines for double-entry; Entry is not balanced: total debit R0.00 != total
credit R1000.00"). The product's only posting button made drafts nobody could approve.

Fix: `capture/captureDraftItems.insertDraftedItems(invoiceId, items)` is now the ONE writer of a capture draft's lines;
both routes call it with `buildInvoiceFromExtraction`'s lines, which reconcile to the bill or are one line at its net —
never the raw lines read. Proved (`r092-capture-extraction-reconcile.int.test.ts`):
- a reconciling draft, VAT read (950 + 300, VAT 187.50) and no VAT read (1 000): a person approves it through
  `supplier-invoices-action`, and the journal is DR expense = net, DR VAT = VAT, CR AP = the document total;
- the r34 column page: draft, one line 2 500, the reason, refused to an agent; a person's approval posts the document's
  2 500 / 375 / 2 875;
- a subtotal-read-as-total: draft, one line 1 965.28, the reason naming the discrepancy, refused to an agent.

**Touched functions, for the second merger (fix-r088a adds guards at the top of the same routes):**
- `pages/api/accounting/capture/[id]/post.ts` `handler`: one import (`insertDraftedItems`); the `unattendedRefused`
  line (`|| invoiceInput.reviewReason !== undefined`) and its comment, just above `invoiceStatus`; one call
  `insertDraftedItems(invoice.id, invoiceInput.items)` right after `if (!invoice) return … 'Failed to create invoice'`;
  `reviewReason` added to both success payloads. The guard preamble (lock, status, refusal, validation) is untouched.
- `pages/api/accounting/ai-invoice-pipeline.ts` `handler`: one import; the `approvalRoute` line and its comment; the
  item-insert loop replaced by the `insertDraftedItems` call (its 42703 history comment kept); `reviewReason` in the
  success payload. The preamble is untouched.
- New `src/modules/accounting/services/capture/captureDraftItems.ts` (`insertDraftedItems`).
- `aiInvoicePipelineService.ts`: `buildInvoiceFromExtraction`, new `unreconciledExtraction`, `isDraftableLine`,
  `UNRECONCILED_NOTE`, `PipelineInvoiceInput.reviewReason`.
- `capturedVatEvidence.ts`: `invoiceVatRefusals` (new last branch), `journalVatRefusal` (query moved into
  `journalVatAgainst`), new `provisionalEvidenceRefusal`. `evidenceAttachmentService.ts`: `attachEvidenceToProvisional`.

## R-090 — reproduction and fix

`attachEvidenceToProvisional` flipped a provisional journal to evidenced (`needs_evidence = false`,
`posting_agent = 'ai-evidenced:v1'`, `evidenced_at`, bank line `matched`) for any slip matching supplier, amount and date.
The bank-first poster derives the journal's VAT (15/115); a slip whose VAT was never read then "evidenced" that claim.
`tests/integration/r090-evidence-vat.int.test.ts`: with the check disabled (N1, = master) the two refusal tests go red.

Fix: `capturedVatEvidence.provisionalEvidenceRefusal(company, journal, document)` — the journal's VAT is the net debit on
every tax account, by the SAME query `journalVatRefusal` uses (refactored into `journalVatAgainst`, which joins the given
document, else the journal's own source; `journalVatRefusal` passes none, so its SQL is unchanged). The marker needs the
document's READ VAT (`evidencedVat`) to equal it to the cent; a journal claiming no VAT has no VAT line to support and is
evidenced as before. Otherwise the document is ATTACHED (`source_document_id`, hash), the journal keeps
`needs_evidence`, its poster and no `evidenced_at`, the bank line stays `provisional` (so it stays on the outstanding
list and a later, better document can still evidence it), and the result says `evidenced: false` + `reason` (both
capture routes return it in `provisionalAttach`).

## Census

- **By consumer of `buildInvoiceFromExtraction`**: `ai-invoice-pipeline`, `capture/[id]/post` — both route on
  `reviewReason`. Tests mocking it: `capturePostFingerprint.test.ts` (mock returns a fixed input, no `reviewReason`: unchanged).
- **By consumer of the approve path for capture-origin bills**: UI `supplier-invoices-action` / bulk action (a person —
  not gated, and the draft is now approvable); MCP `approve_supplier_invoice` / `bulk_approve_supplier_invoices` —
  both via `invoiceVatRefusals`.
- **By writer of the evidenced marker** (`needs_evidence = false` / `ai-evidenced:v1`): `evidenceAttachmentService`
  (fixed) and `pages/api/accounting/provisional/[jeId]/attach.ts` — a PERSON choosing the document; left unchanged, as
  K-072 leaves the attended workflow unchanged. Noted as residual.

## Mutations (each RED, restored byte-identically — md5 checked by the script, `agents/fix-r092a/mutate.py`)

| | unit (r092, 25) | integration |
|---|---|---|
| M1 subtotal + VAT = total check off | 5 red | r092: 1 red |
| M2 line-sum check off | 7 red | r092: 4 red |
| M3 VAT-inclusive lines not accepted (other direction) | 3 red | r092: 1 red |
| M4 pre-tax tripwire off | 2 red | r092: 1 red |
| M5 no unit-price rounding slack (other direction) | 1 red | — |
| M6 builder keeps the lines read | 4 red | r092: 4 red |
| M7 `ai-invoice-pipeline` ignores `reviewReason` | — | r092: 3 red (of 13) |
| M8 `capture/[id]/post` ignores `reviewReason` | — | r092: 2 red (of 13) |
| M9 MCP read ignores the unreconciled refusal | — | r092: 7 red (of 13) |
| M10 `capture/[id]/post` writes no lines (= master) | — | r092: 4 red (of 14) |
| M11 `insertDraftedItems` drops the draftable-line filter | — | r092: 1 red (of 14) |
| N1 evidence ignores the VAT refusal (= master) | — | r090: 2 red |
| N2 zero-VAT journal not exempt (other direction) | — | r090: 1 red |
| N3 read VAT never compared | — | r090: 2 red |
| N4 compares the journal's own source, not the attached document | — | r090: 2 red |

## Gates

All on `3611315e1` (code final; this doc commit changes no code). `origin/master` is still `7d708aac1`.

- `ci-slot.sh env -u DATABASE_URL bun run ci`: type-check, lint, agent-docs, security-guards, user-id-casts,
  is-active-filters, raw-transactions, vat-guard-coverage, self-defining-universe, findings-numbering, migration-rls
  PASS; unit `Test Files 970 passed (970)`, `Tests 13366 passed | 5 skipped (13371)`; components `Test Files 91 passed
  (91)`, `Tests 564 passed (564)`; migration-naming PASS; build PASS; `[ci] all checks passed`, **EXIT=0**.
- Integration (fixture, `--no-file-parallelism`, one run, files sequential), 12 files — `r092-capture-extraction-reconcile`
  (14), `r090-evidence-vat` (4), `k072-meals-held`, `k072-journal-vat-evidence`, `k072-capture-fourth-route`,
  `k072-capture-posting-fence`, `k072-receipt-vat-unread`, `k072-vat-declaration`, `r058-capture-post-double-post`,
  `k072-draft-claim-release`, `k072-capture-vat-unread`, `k072-capture-double-post`: `Test Files 12 passed (12)`,
  `Tests 154 passed (154)`, **EXIT=0**.
- The r092 integration file uses its own client address and deletes its rate-limit rows: the pipeline's AI limit is
  20 per IP per 15 minutes in the shared fixture DB, and the shared helper's `127.0.0.79` exhausts it across runs.

## Production impact (for Hein — NOT run)

```sql
-- R-092 (a) capture-origin bills whose lines add up to neither their net nor their total
SELECT si.company_id, si.id, si.status, si.subtotal, si.tax_amount, si.total_amount, SUM(sii.line_total) AS lines
FROM supplier_invoices si
JOIN supplier_invoice_items sii ON sii.supplier_invoice_id = si.id
WHERE si.source_document_id IS NOT NULL
GROUP BY si.id
HAVING ABS(SUM(sii.line_total) - si.subtotal) > 0.05 AND ABS(SUM(sii.line_total) - si.total_amount) > 0.05;

-- R-092 (b) capture-origin bills whose extraction's subtotal + VAT is not its total (status 'approved' = unattended)
SELECT si.company_id, si.id, si.status, si.total_amount,
       cd.extracted_data->>'subtotal' AS sub, cd.extracted_data->>'vatAmount' AS vat, cd.extracted_data->>'totalAmount' AS total
FROM supplier_invoices si
JOIN captured_documents cd ON cd.id = si.source_document_id AND cd.company_id = si.company_id
WHERE jsonb_typeof(cd.extracted_data->'subtotal') = 'number' AND jsonb_typeof(cd.extracted_data->'vatAmount') = 'number'
  AND ABS((cd.extracted_data->>'subtotal')::numeric + (cd.extracted_data->>'vatAmount')::numeric
          - (cd.extracted_data->>'totalAmount')::numeric) > 0.01;

-- capture/[id]/post drafts with NO lines: each fails a person's approve until it is re-entered
-- (the route stamps no posting_agent; its bills are the capture-origin ones not from ai-invoice-pipeline)
SELECT si.company_id, si.status, COUNT(*) AS bills, SUM(si.total_amount) AS total
FROM supplier_invoices si
WHERE si.source_document_id IS NOT NULL
  AND si.posting_agent IS DISTINCT FROM 'ai:ai-invoice-pipeline:v1'
  AND NOT EXISTS (SELECT 1 FROM supplier_invoice_items sii WHERE sii.supplier_invoice_id = si.id)
GROUP BY si.company_id, si.status ORDER BY si.company_id, si.status;
-- ('approved' rows there were auto-published with no lines AND no journal — see vatExceptionsService's
--  "approved without a GL journal" exception; not changed by this branch)

-- R-090 provisional journals marked evidenced whose document's read VAT is not their VAT Input
-- (posting_agent 'ai-evidenced:v1' is also written by the manual attach route; evidenced_at dates them)
SELECT je.company_id, je.id, je.evidenced_at, v.claimed, cd.extracted_data->>'vatAmount' AS read_vat
FROM gl_journal_entries je
JOIN captured_documents cd ON cd.id = je.source_document_id AND cd.company_id = je.company_id
CROSS JOIN LATERAL (
  SELECT COALESCE(SUM(jl.debit - jl.credit), 0) AS claimed
  FROM gl_journal_lines jl JOIN gl_accounts ga ON ga.id = jl.gl_account_id AND ga.company_id = jl.company_id
  WHERE jl.journal_entry_id = je.id AND jl.company_id = je.company_id AND ga.account_subtype = 'vat_input') v
WHERE je.posting_agent = 'ai-evidenced:v1' AND v.claimed <> 0
  AND (jsonb_typeof(cd.extracted_data->'vatAmount') IS DISTINCT FROM 'number'
       OR ABS((cd.extracted_data->>'vatAmount')::numeric - v.claimed) > 0.01);
```

No data is changed by this branch; existing rows keep their state. A legacy capture draft that fails the rule is now
refused to an agent (a person approves it).

## Residual risk

- A model that reads a CONSISTENT pre-tax total (subtotal + VAT = the total read, lines summing to it as if VAT-inclusive)
  from a photo with no text cannot be told from an honest VAT-inclusive bill (probe `v03`, the 1 WRONG left).
- Drafts `capture/[id]/post` made BEFORE this branch still have no lines (count above); a person must re-enter them.
- **Deliberate (lead decision, 2026-09-14):** a draft refused for a wrong-looking TOTAL (subtotal + VAT ≠ total, or the
  page prints total + VAT) carries the total read. An agent cannot approve it; a PERSON can, as it stands, with the
  discrepancy named in its notes. That is the intended human-review path, so `approveSupplierInvoice` does not block
  people — do not "fix" this by gating the attended approve.
- A person approving a LEGACY bad-lines draft in the UI still gets the cryptic 400 from `createJournalEntry`
  (`supplierInvoiceWorkflowService` is 527 lines; not touched).
- The manual `provisional/[jeId]/attach` route still marks evidenced whatever the document's VAT (a person's choice).
- `attachEvidenceToProvisional` catches every error and continues; a caught SQL error still poisons the request's
  transaction (pre-existing; its new SELECT adds one more statement inside that catch).
