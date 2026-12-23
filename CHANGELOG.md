# ISAFlow — Milestone Changelog

Phase-based history of shipped work. Each entry corresponds to a merged branch, deploy tag, or closeout doc. Dates reflect merge/closeout, not when work began.

Last updated: 2026-04-19 · 643 commits on `master` · 144 migrations (000 → 351)

---

## Unreleased / In Flight

- **A recurring transaction template form opened before a run can no longer put the next date back (migration 1075, #2049; not deployed)** — the save names the version of the template it loaded and is refused, with a message to reopen the template, if the template has run or changed since. A page left open across the release is told to reload.
- **Recurring transaction templates keep their day of the month (migration 1071, #2031; not deployed)** — the next run is now counted from the date the template was due on, not from the day Run Now is pressed. A late run makes one document, dated the day it is run, and the next run keeps the usual date, **which can be in the same month** (due 30 January, run on 10 April: one document dated 10 April, then the next on 30 April); periods in between get none. Before, the schedule moved to the day of the late run. A 31st template shows 28 February after January and returns to 31 March; the screen shows the stored day and lets you pick it where the next date is a month end. A daily or weekly template keeps no day of the month.
- **One VAT201 screen, numbered as SARS numbers it (master plan D3, #831)** — `/accounting/sars/vat201` now shows the official VAT201 (fields 1, 1A, 2, 2A, 3, 4, 4A, 5 to 20), with the pre-filing exceptions and the GL tie-out; `/accounting/reports/vat-return` redirects to it. **The VAT201 CSV layout changed**: it was eleven rows numbered 1 to 11 (field numbers that were not SARS's), and is now one row per SARS field with its SARS number, the SARS wording and the amount (blank where IsaFlow does not compute the field: accommodation 5 to 9, second-hand goods 10 to 11, imported capital goods 14A, change in use 16). Supply values in fields 1 and 1A include VAT, as the form defines them (they were VAT-exclusive). Domestic reverse charge input tax is now in field 15, not "change in use". A "Review before filing" box lists classification calls to confirm. The saved-draft and export storage keys (`field1_standardRatedSupplies` ...) are unchanged. **`vat201_export` (MCP) and the SARS payload export net VAT now equal the return's net**: output tax on other and imported services and domestic reverse charge (field 12) was missing from the payload, and input adjustments (bad debts, change in use, other) were added to the net instead of subtracted, so a period with either exported a wrong net; the export now refuses if its net ever differs from the report's. Direct eFiling submission now refuses with "payload not yet mapped to SARS field numbers" until its payload is remapped; the channel was dark and still is.

- **A supplier's default CC1 / CC2 / BU on its bill lines (migration 890, #707; not deployed)** — a supplier's coding rule may name the FNO, project and business unit its bill lines default to; a line's own dimensions win, a line naming a project never takes the default FNO, and an inactive default is not applied. Set on the coding-rule page or with the new MCP tool `set_supplier_default_dimensions`; the bill screen pre-fills the project and BU (a default cannot be cleared on a line, and the screen says so). Applied by the bill screen / REST create, MCP `create_supplier_invoice` and `bulk_create_supplier_invoices`, and the Sage import; NOT by captured, auto-published or recurring bills, or by `update_supplier_invoice`. A bill the dimensions refuse no longer consumes its bill number, a project that is a supplier default cannot be moved to another FNO, and a rule that holds only dimensions is never auto-published.
- **No journal posts to a balance-sheet header (2026-10-12)** — a line on an asset, liability or equity account below level 3 that has sub-accounts is refused with "Line N: <code> <name> is a header with sub-accounts; post to one of them", in every writer: manual and recurring journals, MCP, imports, bank allocations, document postings, depreciation and the year-end close. The balance sheet and trend report leave such an account out, so a rand posted there vanished from both while the trial balance still footed. Revenue and expense headers still post (the income statement carries them), and reversals and reclassifications off a header still post. **Rollout:** a bank feed or rule that posts to a header now gets this refusal; on production only Velocity Fibre's 1544420 (Bank Transfer acc - ABSA Paycards) took such lines (71 bank allocations on 2026-09-11, moved out on 2026-09-23, balance R0.00). A bank rule pointed at a header now skips that line ("the rule's account is a header with sub-accounts") and categorises the rest; a GL import with a header row is refused before anything is written, naming the row. Disposing of an asset whose cost or accumulated-depreciation account has become a header is refused too — reclassify the balance to a sub-account first.
- **Cost-centre picks can no longer bypass the slot rule (2026-10-12)** — a journal line that reaches the ledger still carrying an unplaced cost-centre pick is refused before anything is written, and no new journal line writes the legacy `cost_center_id` column: bank allocations stop mirroring CC1 into it, and reversals and reclassifications carry CC1 / CC2 but not the legacy column. Every writer that takes a pick already places it, so nothing that posts today is refused. Historic lines keep their `cost_center_id`, and a cost centre used on any line (legacy, CC1 or CC2) still cannot be deleted.
- **Approval enforcement's last raw-SQL bypasses closed (R-035 N1b; migrations 880, 881, 883; #689, #690, #691; not deployed)** — four tables the approval decision trusts were writable by raw SQL as `app_user`. `audit_log` is now append-only (880: no UPDATE, DELETE, TRUNCATE or TRIGGER for any role but its owner; INSERT stays). `approval_rules` and `approval_enforcement` are written only through SECURITY DEFINER functions that repeat every TypeScript check, with refusals mapped back to the same errors (881). `company_users` and `company_invitations` enforce the app's role rules in BEFORE triggers (883): only an owner grants or invites `owner` — Hein's decision, so an admin's owner invitation now answers 403 — the last owner is never demoted in the app (the admin portal keeps no last-owner rule, as before), and an owner invitation cannot be re-pointed by a non-owner. Who may do what is otherwise unchanged. 883 refuses to apply while any live owner invitation exists; cancel them first. Remaining limits: `RESET ROLE` from the login role (N3), forged extra audit rows, and run-time-built SQL.
- **Invoice lines carry their own revenue account and job (migration 874), with #663's CC1 / CC2 / BU** — a customer invoice line may name the revenue account it credits and the job (Project Profitability) its revenue belongs to, beside its CC1 / CC2 / BU; posting splits the revenue credit by line over all five, the customer's FNO on every revenue leg; a linked credit note reverses to the same legs, capped at what earlier live notes took (recorded per leg; a cancelled note's share is available again), and refuses its own job / CC1 / CC2 / BU; an unlinked note posts its header job too. An invoice with no coded line posts exactly as before. The header job is display only and is no longer guessed from the client's projects. **Changed from #663**: a discount line on its own dimensions now posts as its own debit leg (it used to collapse the invoice to one FNO-only line, dropping every CC2 / BU), and lines that do not add up to the subtotal are refused (they used to put the difference on the last group). **MCP: `create_draft_invoice` and `bulk_create_customer_invoices` now REFUSE an unknown line key** (e.g. camelCase `glAccountId`) instead of silently dropping it.
- **Day counts are measured over the reporting period's own days (2026-10-07)** — debtor days, creditor days, inventory days and the cash conversion cycle multiplied every window's revenue or cost of sales by 365, so any period shorter than a year was overstated in proportion: earlier board, management and monthly packs, Financial Analysis and the KPI scorecard printed about twice the true figure for a six-month window, and the monthly ratio trends about twelve times. They now multiply by the days the window holds (1 March to 31 August is 184), each comparative by its own; a debtor-days target scored against the old figure may flip from MISSED to met. The ratio trends' current month ends today, inventory days are no longer taken over a rounded turnover, and the extended-ratio and KPI routes refuse a malformed or backwards window.
- **The refund ceiling is cumulative per supplier (migration 683)** — two refund lines for one supplier, each under the ceiling but jointly over it, were both minted by a single back-fill run. The run now decides a supplier's refunds in order, carrying what each accepted refund has consumed. Also: `bank-match-confirm`'s refusal-to-status mapping moved to `bank/bankMatchRefusalStatus`, where the default is "not classified, answer 500" — the status decides whether `withAuth` commits, so a refusal is added there only by someone who can show it is raised before the first write.
- **The refund ceiling reaches the back-fill (migration 682)** — 681 gave the live path a ceiling and left the batch path minting regardless, which is the worse half to leave ungoverned because nobody is watching it. `ap_supplier_on_account_credit` is now the one definition both read, and a line breaching it is reported under `refund_exceeds_credit` and never minted. The run also takes a single materialised snapshot of the classification instead of re-evaluating the view between writes: the payment arm's own mints raise a supplier's credit, so a line logged over-ceiling at skip time could have been minted by the same batch. On staging the one production refund lands on `refund_exceeds_credit` — Blitz Fibre held R0.00 on account on 2026-09-04 against a R160,609.85 deposit, because the FIFO back-fill had already applied all 88 of its payments — so nothing is minted there until somebody decides what that cash was.
- **Supplier and customer refunds get a document (migration 681)** — cash coming back from a supplier posted DR Bank / CR Accounts Payable and created no subledger row at all, so the control account moved, the subledger did not, and the supplier's on-account credit stayed overstated by the whole refund. A refund is now a NEGATIVE on-account entry: a `supplier_payments` row at `payment_method = 'refund'` with a negative `total_amount`, carrying the bank line's journal, applied to nothing and never auto-applied. It nets against that supplier's other unapplied cash in `list_unapplied_payments`, aged creditors and the statement, and the journal leaves `posting_with_no_document`. A refund larger than the credit the supplier is holding is REFUSED before the journal posts, because `withAuth` commits on a 4xx. The AP backfill classifies the two production journals already in this shape — `create_refund` for the supplier-named one (R160,609.85) and `refund_on_control_unresolved`, reported and never minted, for the deposit allocated straight to the AP control account (R120,290.00). The customer mirror is the same document on `customer_payments`.
- **AP payment-document backfill sees re-allocated lines (migration 679)** — a bank line whose first document was cancelled and whose first journal was reversed, then re-allocated onto a new journal with no document, is now classified `create` instead of `document_cancelled_journal_stands`; 28 lines worth R403,809.15 on Velocity Fibre. A live document on a different journal for the same line gets the new `document_on_other_journal` outcome and is reported rather than minted over. Migration 680 requires a reversing entry to be posted before it counts as a reversal, applies the same test to the line's own journal, and keys the backfill log's uniqueness floor on (bank line, journal) so a line re-allocated a second time can be minted again.
- **`auto_apply_unapplied` — the back-fill for cash already in the ledger** — a new MCP write tool (and `scripts/auto-apply-unapplied-dryrun.ts`) applies the BACKLOG of unapplied supplier payments, customer receipts and credit notes to each contact's oldest open documents, oldest cash first. **Dry run is the default** and posts no journal and creates no document — only the subledger moves. Payments with nothing open to apply to are reported separately as `no_open_documents`, and sources the run may not touch as `skipped`, each with its reason. Each source applies in its own savepoint, re-running is a no-op, and every application is an ordinary allocation row that `void_payment` / `void_receipt` / `cancel_credit_note` reverses.
- **The reconciler attributes a credit note by its allocation rows** — `reconcile_subledger` relieved a document by `credit_notes.applied_amount` joined through the single link column, which since migration 677 attributes a note applied FIFO over several documents wholly to the one it links to, and an unlinked note to none. On a production copy that reported `document_not_on_control_account` of −R3,728,724.75 over 150 AP documents against an equal and opposite `unexplained_difference` — every figure internally consistent and none of it a fact about the books. It now reads `credit_note_allocations`, capped at each note's share of what reached the control account, with the pre-677 link column behind a `NOT EXISTS`. The residual for that company is R0.04.
- **Credit notes apply FIFO (migration 677)** — approving a credit note now applies it to the entity's open documents oldest first, after its linked document, unless `auto_apply: "none"` is passed. Whatever it cannot place stays as on-account credit and the note reads `partially_applied`. Aged debtors and aged creditors gained an `unapplied` column per entity and a `net` total beside the gross one.
- **Bank allocations apply the cash** — allocating a bank line to a supplier or customer without naming a document now applies the cash FIFO to that entity's oldest open documents; pass `auto_apply: "none"` to leave it on account. Users who relied on allocate-now-apply-later will see documents close automatically.
- **Phase 3b — TOTP 2FA via GoTrue native MFA** — design spec + 17-task implementation plan landed 2026-04-19 (not yet merged)
- **Xero-parity UX roadmap** — see FEATURES.md §21.1 (Setup Guide drawer, adaptive dashboard, shared component library, breadcrumbs, invoice preview, report favouriting)
- **L4 — decimal running balances** — customer/supplier statement and GL ledger running balances are now computed in decimal (`src/lib/money/decimalSum.ts`) and serialised to 2dp, fixing float-drift payload values like `126629.94999999995` and `-4.3655745685100555e-11`

---

## 2026-12-15 — Dev Storage Separation, Golden Path Fixes (z14, z39)

**CI / Dev Environment**

- Dev storage now scoped to the dev stack; refuses the shared stack's storage URL; storage URL tests added (#1994)

**CI / Golden Paths**

- z14 test budget raised to 180 s to cover observed 90 s+ runs on a healthy chunk; timeout comments corrected (#1989)
- z39 types a day that is never today, fixing the daily flake on the 15th (#1992)

---

## 2026-12-14 — Payroll FW1 Fringe Benefits, Sage PO Draft Import, Dev GoTrue Separation

**Payroll — Wave 7 / FW1**

- Weekly and fortnightly lines now cost fringe benefits; vehicle benefit spread as twelve monthly values over pay-day slots (W22 part 1, calculation engine version 23) (#1973)
- Pay-week card reports when an unapproved weekly or fortnightly run holds the week slot (#1973)
- `easyFileExportService` split into separate employer-record and employee-record modules (file-size refactor) (#1979)

**Approvals — W7 AAb**

- Author-array writes now accept both `uuid[]` and `text[]` column shapes (#1970)

**Sage Migration**

- Open Sage POs (Pending, Overdue) imported as drafts; deleted imported POs closed in Sage skipped rather than refused; re-runs accept existing work on already-imported draft POs (#1972)

**Mobile**

- Customer statement list and statement-run tables as labelled cards below `lg`; 44 px action buttons (#1968)
- SARS Filing History and Compliance Calendar recent-filings lists as cards below `lg`; View buttons named by filing type and period (#1971)

**CI / Dev Environment**

- Dev GoTrue separated: own service key, endpoint allowlist, QA-login gate; dev and CI can no longer share the production GoTrue service key (#1978)
- Post-deploy golden run bound to the deployed colour; proves app auth URLs and acceptance database (#1969)
- Integration suite trigger-mode guard: suites that change a trigger mode must restore it; a suite that leaves one changed fails (#1980)

---

## 2026-12-08 — Zero-Amount Journal Refusal, Golden Gate Failure Naming

**Bank / GL**

- R0.00 bank allocation line now returns 400 (`zero_amount_line`) instead of a 500 from the journal validator; unit test suite added (#1964)

**CI / Golden Paths**

- Failed golden-gate chunk and spec name are now surfaced in the CI output; `failed-specs.ts` extracts them from the Playwright report; `workflowRunsCiRule` updated with test coverage (#1963)

---

## 2026-11-26 — Billing Mandate Ceiling Fix, Admin Mobile, Payroll Test & E2E Hardening

**Billing**

- Self-serve upgrade can no longer debit above the authorised mandate amount; ceiling floor uses the charge planner's eligibility; integration and unit test suites added (#1931)

**Admin / Mobile**

- In-flow admin sidebar hidden below `lg`; the drawer carries the nav on small screens (#1930)

**Payroll**

- `w6-oc-forge` test uses a fixed 2020 date range, not one relative to `now()` — eliminates time-sensitive flake (#1936)

**CI / Golden Paths**

- Dev-target guard on every spec refuses production ports, hosts and databases; QA scripts ask the server which database it is on; `beforeAll` refusal stops later hooks (#1938)

---

## 2026-11-25 — Intercompany P4e/P5/P6f, AP Void Clamp, Payroll W31, Mobile Wave, Bank JIT

**Intercompany**

- P4e receiver readiness, P5 loan reconciliation, P6f payment messages (migrations 1029, 1030, 1031)

**AP**

- `voidSupplierPayment` now clamps a short bill at 0 and warns, matching MCP `void_payment` behaviour; missing bill refused before the clamp warning; lock wait proven bounded (#1883)

**Payroll**

- Dead year-end page and status API deleted (W31); IRP5 summary skips natural-person validation for a PSP-only payee (#1896)
- Readiness card: no 429 for an interactive session; shared read started early; 429 explains reason; server-timing stages cleaned up
- `payroll_employees.tax_directive_number` kept masked in entity-change events (privacy fix)

**SARS Codes**

- `official_excerpt` column no longer selected or served on tenant or admin paths (W19); 41xx SARS code parse pinned (W24)

**Bank**

- Single-line, export-all and three integrity checks run with JIT off (W8); `withJitOff` reads named

**GRN**

- MCP `list_goods_received` / `get_goods_received` and PO detail resolve receiver's name from user id; one helper per request

**Cash Flow**

- Pay day choice (cash13) no longer overwritten by the form's first sync

**Mobile — Card Layout (wave continued)**

- CaseWare export mapping editor as labelled cards below `lg`; 44 px fields and toolbar (#1884)
- My Reports template list as labelled cards on mobile; actions no longer clipped off-screen; 44 px row actions
- Captured documents list and group entity summary as labelled cards on mobile; 44 px tap targets on My Reports links and employee-portal sign-in

**MCP**

- Dead from-date check in `po_status_report` dropped; missing company role covered in registry-agreement test

**CI**

- Vitest fork heap raised to 4 GB for unit and component tests

Migrations: **1029** (`intercompany_p4e_receiver_readiness`), **1030** (`intercompany_p5_loan_reconciliation`), **1031** (`intercompany_p6f_payment_messages`)

---

## 2026-11-24 — Mobile Card-Layout Wave (AR/AP/Inventory/Reports), UI Dark-Mode Fixes, CI Hardening

**Mobile — Card Layout (wave continued)**

- Capture inbox detail panel full-width, close and action controls 44 px below `lg` (#1839)
- Expense claims and delivery notes as labelled cards below `lg`; delivery note tabs 44 px; items list Active dot fixed (#1840)
- Customer statements and batch payments as cards below `lg`; icon buttons named; hidden-action test extended (#1845, #1846)
- Bank statement imports and paired extensions as cards below `lg`; Upload PDF and Revoke 44 px (#1847)
- Disputes queue as cards below `lg`; controls 44 px (#1848)
- DRC VAT invoices as cards below `lg`; tab strip full-width on phones; Apply DRC 44 px (#1849)
- Goods received list as cards below `lg`; New GRN and search 44 px (#1850)
- Business units as cards below `lg`; form and row controls 44 px; customer categories inline-add row stacks, named icon buttons (#1853)
- Shared `ConfirmDialog` buttons 44 px, viewport-capped, long message scrolls, long unbroken tokens wrap, no chained scroll (#1857)
- `BulkConfirmModal`, `ConfirmSendModal` and year-end typed field 44 px, viewport-capped (#1859)
- Stock levels as labelled cards below `lg`; filter and wrapping header 44 px (#1865)
- Unallocated payments/receipts and item listing as labelled cards on mobile (#1866)
- Item movement/valuation and purchases/sales report tables as labelled cards on mobile (#1867)
- Item quantities report as labelled cards on mobile; 44 px action buttons (#1868)

**UI — Dark-Mode & Style Fixes**

- `ff-input` and `ff-select` CSS layer definitions added (used in ~75 files but never defined); caseware-export code column widened (#1860)
- Dunning templates heading, subtitle, empty hint; My Reports heading, subtitle and empty-state title; Paystack return page status text: all now use theme tokens (were invisible or low-contrast in dark mode) (#1860, #1861)

**CI / Golden Paths**

- Golden-path observability: dev-server heap limit raised to 10 240 MB with guard; z19-native-selects split per theme; planChunk arithmetic corrected; `muted-text-stops` baseline lowered for fixed pages (#1836)
- Golden warmup: server warmup fixes and flake elimination (#1838)
- `u-list` bank test waits for the page's first list response before typing the date; no unhandled rejection if `openScreen` throws (#1858)

---

## 2026-11-23 — Intercompany P4a Contra-Settlement Service, Mobile Payroll Wave

**Intercompany — P4a**

- Contra-settlement posting extracted into `contraSettlementPosting.ts` (284-line service); `writeSettleByContra` MCP tool slimmed by ~125 lines; `boundRequestTx` test helper added; 659 new test lines across three suites (#1776)
- Two new MCP refusal codes registered for contra-settlement path

**Mobile — Payroll**

- Payroll loans: loan list, detail (schedule + payments), new-loan form and compliance history as cards below `lg`; 44 px touch targets (#1778, #1784, #1785)
- Payroll leave, pay scales, components, tax directives, training events, UIF declarations, IRP5 readiness and EMP501 reconciliation as cards below `lg`; header, filter and row-action controls phone-sized (#1792–#1800)
- Payroll batch detail lines and batches list as cards below `lg` (#1809, batch in #1791 queue merge)
- Payroll parallel-run imports, action group and report drill-down tables as cards below `lg` (#1806, #1810)
- Payroll cost centres list, add form, row actions and GL mapping select phone-sized (#1802)
- SARS return lifecycle bar, filing-file download buttons and Mark-filed dialog 44 px below `lg` (#1801)
- Shared `Drawer` close X is a 44 px square below `lg`; title can shrink/wrap so it is never pushed off a phone (#1807)

**Accounting**

- `ChartRefusal` on account create logged at `warn` instead of `error` (#1811)

**CI / Tests**

- Admin bulk Suspend/Enable golden-path flake fixed: list ticks only after page settles (#1792)
- Eliminations-notes test flake fixed: waits for Auto-Generate to be enabled before clicking (#1786)

---

## 2026-11-20 — Payroll Wave 6 (FQd/RI/DBF/PSP-H/EZF), VAT201 Nil Pair, Mobile Cards

**Payroll — Wave 6**

- FQd (frequency-keyed runs): calculation version 19; weekly garnishee refused for `garnishee_frequency` alone; `EmployeeWorkCard` PSP-then-frequency order (#1622)
- RI run inputs: per-employee run input units; RI calculation version 18; overtime cell with no hourly rate rendered as a one-line link, not a disabled input (#1580, #1692)
- DBF DB fund factor table (migration 1014) (#1571)
- PSP-H entity particulars: certified PSP ids bound as text; company-format vs trust number validation; `PSP_REGISTRATION_NOT_FOR_ENTITY` refusal; particulars role-gated, logged, injection-safe; modulus-10 check; H record on EZF code map (migration 1015) (#1689)
- EZF BRS codes: portal never refuses a filed certificate; `@1` versions cannot be marked filed; leaver tax period fix; BRS-field warning on every e@syFile export (wave-7 warn-not-refuse) (#1688)

**VAT201**

- Nil-rated cancelled pair rule fix; pair rule review round 1 (#1698)

**AmountInput / AR**

- `AmountInput` min/max compared in units of 10^decimals (not raw cents); submit guard scoped to the form/modal (#1696)
- Allocation invoice shape fix (#1686)

**Sage**

- Sage supplier sync fix (#1693)

**GL**

- Reclassification line-lock fixture seeds a draft journal (`999n` refuses lines on a posted journal); fixture cleanup failures now fail the test (#1690)

**Mobile**

- Supplier statement balances as cards below `lg`; 44 px touch targets (#1702)
- Bureau clients as cards below `lg`; 44 px touch targets (#1700)

**CI**

- Advisory job: migrations tested against prod schema (phase A) (#1694)

Migrations: **1011** (`payroll_run_lines_rls`), **1012** (`intercompany_pairing`), **1013** (`payroll_psp_tax_status`), **1014** (`payroll_db_fund_factor`), **1015** (`payroll_psp_entity_particulars`), **1017** (`payroll_run_input_units`)

---

## 2026-11-19 — MCP PO-Bill Links & Maintenance, Intercompany P1, Payroll OC, VAT201 Rate-Check

**MCP / AP — PO-Bill Links**

- New MCP tools: `link_bills_to_purchase_order`, `unlink_bill_from_purchase_order`, `get_purchase_order` (with three-way view and `purchase_order_ids`); backfill covers all unposted bills; closing-record heir carried across sync (#1604)
- Tie semantics: line-only vs header-only, one `unlink` exit for every tie kind, tie check on every cancel, 0.01 way-out; `get_purchase_order` lists every tie kind (migration 1006)
- Backfill plan made linear: posted cents materialised once per bill, NOT IN anti-join, EXPLAIN ANALYZE guard capped at 4× (bills + POs) rows; bounded KEY SHARE wait in bill create

**MCP / AP — PO Maintenance**

- New MCP tools: `update_purchase_order`, `cancel_purchase_order`, `close_purchase_order`, `set_purchase_order_status`; bulk import budget_check and skip flag (#1665)
- Approved edit restricted to owner/admin with restamp; `set_status` clears link closing records and closes from approved only; REST draft edit returns 503 on a held PO
- `purchase_orders.closed_from_status` for short-close and set-status reopen (migration 1007)

**MCP / AP — Goods Received Notes**

- New MCP tools: `create_goods_received`, `cancel_goods_received`, `list_goods_received`, `get_goods_received`; `goods_received` as an upload / attach / `find_by_external_ref` kind; optional `external_system` + `external_ref` per note (#1697, migration 1021)
- Cancel keeps the note (status `cancelled`), takes its quantities back off the PO lines and recomputes the PO status, through the definer `goods_received_note_cancel`; app_user can no longer UPDATE or DELETE notes or their items, and `grn_items` is under row security through its note
- A bill names only a live goods received note of its company, on a PO of the bill's supplier (one the bill names, when it names any) (create and undo of a deleted bill), held `FOR SHARE` while it commits; a cancelled or deleted bill frees its note for cancel
- Cancel takes no number lock and bounds its row-lock waits (5 s, typed); a note with an item of a line on another PO is refused `items_not_on_po`
- A bill's documents include its note's and POs' documents (read-time, company-fenced), whenever they were filed; the legacy `goods_receipt_note` type is readable through the note
- A PO whose notes are all cancelled can be cancelled and its header edited; its lines stay fixed (the cancelled notes keep their items) and an imported one cannot go back to draft

**Intercompany — P1 Connections**

- P1 merged: statement-level changers, bounded wait and attempt cap with exponential backoff, narrowed lock set, group-table grants, backfills as `migration_admin`, company-delete test (#1594)
- Migration 1002 `intercompany_round2`; demo reseed refuses while a connection, message or link names Demo; `intercompany_company_locks` kept table (one row per company)

**Payroll — Off-Cycle (OC) Wave 6**

- OC Cancel run uses the accessible `Modal`; `cancelled_at` column fix for prod drift (migration 999f)
- SDL floored at month level as catch-up: `max(0, 1% of month-to-date − final runs' SDL)`, split by share; a run may refund within the month (#1620 code merged; migration reverted via #1675 — daytime constraint on prod)
- Bonus amount edit: audit row + 999x UPDATE guard; correct paid off-cycle bonus keeps month SDL at exactly 1%
- OC UI delta: cancelled state, focus return, focused submit error, client pay-date floor

**Payroll — SS-c Employee IRP5 Portal**

- Employee's own IRP5 from filed EMP501 versions available in the employee portal (#1596)
- Portal rate-limit key pinned; a company naming another company's employee stays hidden

**VAT201 / VAT**

- One `rateCheck`/`filingRateCheck` contract on all four surfaces; filability records its own 15% verdict; true wording when credit notes net the give-back (#1596)
- MCP `vat_status` and `vat201_export` report the 15% verdict the gate judged
- Supplier credit note line VAT: shared VAT types and per-line calculation (two review rounds)

**Bank — CC Filter**

- CC2 options follow the chosen CC1 on a bank row; BU list reads business units; CC2 files under CC1 by fnoCode or parent chain (#1668)
- Ref-data hook serves the real `{ items }` shape; fetches abort on unmount

**AmountInput**

- Ambiguous 3-decimal comma refused (not sticky); lone `.` invalid; 2-decimal limit; paste normalisation; aria-invalid; click-safe select; leading-zero fix (#1654)
- Raw-input allowlist lowered after supplier-returns and sibling money fields moved to `AmountInput`

**MCP**

- `token_info` returns the token holder's own user (id, email, name); non-member backstop (#1596)

**GL Export**

- `budget_versions` and `budgets` tables added to `isaflow-budgets-1.0` export contract; control total (float sum check) added (#1634)

**Nav / Mobile**

- Section bar dropped where the main-row menu already carries it; `navPath` now reaches the main-row menu and the sidebar
- Debtors manager, quotes and sales orders rendered as cards below `lg`; 44 px touch targets

**Golden Paths / CI**

- z1: Create routes warmed before any page opens; flake eliminated (#1643)
- s2: waits for the announcement bar before hovering the top nav (#1638)
- `apt install` proceeds even when `apt-get update` stalls on `security.ubuntu.com`

Migrations: **999f** (`payroll_run_headers` prod-drift fix), **1001** (`purchase_order_import`), **1002** (`intercompany_round2`), **1003** (`vat_returns_app_user_grant`), **1005** (`items_canonical_model`), **1006** (`purchase_order_bill_links`), **1007** (`purchase_order_closed_from_status`)

---

## 2026-11-18 — Payroll Annualisation (AN), VAT Returns Unify, Slot Email Migration, Bank WP4b

**Payroll — Wave 6 / Annualisation (AN)**

- Statutory period ratios use the frequency's period count P, not a hard-coded 12; deduction-to-date bounded before the AE is taxed; donation spill past the year takes the taxed deduction (#1578)
- `payeExplain` retirement and annual-payment steps split to `payeExplainRetirement.ts`

**VAT Returns — VR (Wave 6)**

- Settlement clearing journal exempted from the next period's VAT lock (coordinator ruling); nil top-up after a tax-neutral amend; typed 409 for the settlement race; lock exemption scoped to the company's own net-VAT account only (security round 3 T10) (#1555)
- Ledger-gap reason CHECK uses the visible set from migration 971, capped at 1 000 chars
- Migration 999g adds `vat_returns_return_version`

**Settings**

- Post-save re-read scoped to the company it was read for; merges server-derived fields and fails softly; year panel re-read after a fiscal year start move (#1581)

**Bank / Mobile**

- WP4b round 6: opt-in menu Escape marker for `useFocusTrap`; page size base guarded and skipped on the server
- Mobile card layout and 44 px touch targets on bank Rules and Provisional pages; select-all and sort controls at mobile breakpoint (#1573)

**SARS / Cash Flow**

- Cash-flow SARS section: "Total SARS" label; assumed-paid one-line warning; pay and SARS dates moved off SA public holidays
- Legacy SARS compliance marks match after holiday-shifted due dates; stable list keys
- Migration 999m seeds 2024/2025 SARS source codes

**Intercompany / MCP**

- Revoked side of an intercompany connection still takes `ON DELETE SET NULL`; migration renamed `999p_intercompany_connections → 1000_intercompany_connections` (999p taken on prod)
- Migration 999q adds `mcp_upload_intents` table

**Golden Paths / CI**

- Slot-email migration CLI hardened: strict args, `--apply` flag, env-file discovery, deploy-env write, exactly-one-user check, write-root prefix guard, per-file allowlist; test/QA logins moved from `@isaflow.dev` to `@isaflow.co.za` (#1599)
- z24 golden path waits for animations and settles after resize before axe (#1582)
- Pack timing/load tests made robust (#1572)

Migrations: **999g** (`vat_returns_return_version`), **999m** (`sars_source_codes_2024_2025`), **999p** (`payment_journal_entry_indexes`), **999q** (`mcp_upload_intents`), **1000** (`intercompany_connections`)

---

## 2026-11-17 — Payroll Wave 6 (PE/BF/EF), Bank WP4a/WP5/WP7, MCP Budget Excel

**Payroll — Wave 6**

- Payslip email (PE): send payslips from the run card; owner/admin address gate; durable per-send records; batched delivery with per-row status and Try-again / Retry-all-failed; migration 999o (#1542)
- Salary bank file (BF): per-employee items and settlement (never netted); foot check; void-attestation flow; items guard (tenant employee, run line, exact net); journal bound to its run anchor (#1524)
- EMP201 finality (EF): e@syFile, IRP5 summary, EMP501 and year-end surfaces read final runs only; cumulative PAYE YTD scoped to final runs; run-kind refusal surfaced before the error log
- Run-keyed reader census (FQb1/FQb2): payslipSnapshot and final-run readers refactored outside payroll services; wave-6 census classified (#1549)

**Bank**

- WP4a: chosen-account kept in state (not a ref read during render); URL sync edges; stable refetch; relink once per account; light-theme parity (#1533)
- WP5: account switcher with pinned cards + All accounts combobox; roving tabindex; middle truncation; closes on focus leave and Safari press order fixed
- WP7: bank service files split under the 300-line cap — behaviour-neutral refactor (#1547)
- #1494 follow-ups: batch and range reversals pre-lock transfer counterparts; range re-screens its locked lines; one shared pre-lock deadline; MCP `reverse_allocations` reports how many allocations entered the range (#1545)

**Budgets / MCP**

- Budget tools — Excel import: free-form sheets read by XML parser; South African rand format allowlist (exact-string, documented); rounds 7–9 fixes (LibreOffice conditional formats, fill chars, merge ranges, escaped space) (#1523)
- Budget tools — PR 3: drivers, three-way view, remaining, alerts, slice submit; plan_hash binds status and slices; rate limits (#1526)
- MCP budget plan_hash refusal wording corrected per tool (#1543)

**UI**

- Company switcher shows each company's logo (#1550)
- Landing hero overlay lightened so river numbers stay visible (#1541)

Migrations: **999o** (`payslip_email`)

---

## 2026-11-06 — Auth Session Hardening, Cash Flow Alignment, Payroll s18A, Board Pack Fixes

**Auth — Session Hardening**

- "Keep me signed in" now survives the default idle limit on return; expired access cookie no longer signs the user out (#1183, #1184)
- Login-as may end only with the initiating admin; stale admin stash cannot be reused; missing hint not counted as tick (#1185, #1186)
- Idle limit enforced before input can reset it; heartbeat repairs corrupt timestamps and survives bad stamps / hidden tabs (#1192, #1194, #1197)
- Sign Out ends only this device's session (#1170)

**Cash Flow / Reports**

- Direct and indirect cash flow methods now read the same journals; each journal placed by one rule (#1176)
- Direct cash flow reads cash-only journals and closes on the ledger with an Unexplained Difference row (#1172, #1174, #1175, #1177, #1178)
- Cash flow ledger fault excluded from pack's operating cash and printed on page 8 (#1188)
- Due-by-date total includes disputed, equal to the Aged Debtors total; open-items export contract updated

**Management Pack / Board Pack**

- Board pack merged disclosures shipped (#1154)
- Pack cash flow shows direct statement's unexplained difference; whole-cent and ledger-tie checks (#1149)
- Suppressed section stops a rebuild; accepted / overridden / locked draft preserved; rebuild replaces only an unacted draft (#1191)
- Dropped-columns page says its columns once; approved variance notes always reach the pack (#1195)

**Payroll**

- s18A donations require a receipt and are capped at 5% of income (migration 959)
- Retirement deduction split on pay before donations; only s18A-rule donations count in the retirement split
- `invalid_net_pay_setting` blocker message corrected (needs support repair, not a re-save)

**AR**

- Invoice converted from a quote or sales order is dated today (#1190)

**AP**

- Bills copied from a PO now link to that PO and show it on the bill; abandoned PO copy leaves no spinner (#1182)
- Review's paths back to an unlinked bill restored (#1183)

**CI**

- Hosted runner apt mirrors: fail or retry fast when a mirror stalls; new apt step pinned in workflow-runs-ci rule

Migrations: **957** (`payroll_run_line_sdl_state`), **958** (`seeded_long_term_loans_subtype`), **959** (`s18a_donation_deduction`), **960** (`payment_terms_model`), **961** (`company_default_terms_history`)

---

## 2026-11-05 — Payroll Approval, Management Pack Hardening, AP Refusal Fixes

**Payroll — Pay-Run Approval**

- Pay-run approval gate with R-035 guard: `approve_pay_run` MCP tool refuses a run no person has cleared (migrations 951, 952, 953) (#1092)
- Net pay credits to the bank-role holder account, not the hardcoded 1110; bank-role and loan bank must be asset accounts (#1146)
- Run header locked before posting its journal to prevent concurrent double-post (#1152)
- Loan bank must be an asset; UIF not-submitted typed as 409 (#1139)
- Recovery posting posts only the plan its approval hashed; batch deadlock answered as retryable (#1092)
- MCP tool-call pinned-company RLS tightened (migration 950)
- Retirement fund component added (migration 948)

**AFS / Management Pack**

- Management pack sections render titled, readable content; `overrides.blocks` empty value clears generated content; row kinds allow-listed before reaching class attribute (#1145)
- AFS document page reads its period from the route in-process, not over HTTP; accepted AI narrative prints once; `suppressReason` retained in overrides schema (#1144, #1145)
- Statement read fault aborts the pack; non-string cell/title/list item in section content no longer crashes DOCX export (#1145)

**AP — Bulk Refusal Joiner**

- Bulk refusal banner joins multiple reasons without `.;` separator; normalises trailing stop; keeps ellipses; blank reason falls back gracefully (#1159)
- Scorecard prior-column note numbered after the row notes it references (#1157)

**Budgets — Phase 5**

- P5-2b off-slice refuse: rows outside a holder's slice refused at manual attach; revert of P5-4 digest retry fixer (#1132, #1138)

**CI**

- Schema-drift parser: dollar-quoted defaults read as text; `--` / `/*` preserved inside literals; exits 2 on any parse failure, not only unbalanced quotes

**Customer Invoices**

- Invoice item line position column added (migration 956)

Migrations: **948** (`payroll_retirement_fund`), **950** (`mcp_tool_calls_pinned_company_rls`), **951** (`pay_run_approval`), **952** (`payroll_bank_details_tenant_history`), **953** (`payroll_component_superseded_and_calc_stamp`), **954** (`budget_controls`), **955** (`budget_holder_slices`), **956** (`customer_invoice_item_line_position`)

---

## 2026-11-04 — AFS Pack Export + Pack Viewer, Budgets P3/P5, MP Wave 3 Payrun Grid

**AFS / Management Pack**

- Pack export no longer fails on AFS-only blockers (review/disclosure/sign-off checks skipped for management packs); pack reads its own month for its period rather than the AFS fiscal-year end (#1134)
- Pack viewer: skeleton-before-load, extracted tabs, pack title aligned, defensive null blocks; muted-text uses ink tokens
- Monthly pack always prints its month even when a fiscal year is attached; pack signer wording aligned; blank-period DOCX description fixed

**Budgets — Phase 3**

- Page 6 footnote wording preserved for untrimmed pages; dropped-columns note only printed where the page carries it untrimmed (#1121)
- IS slide returns 400 for invalid params; deck's budget Retry superseded on window/params change; 429 Retry bounded (#1120)
- Template year hands its mid-month last month only to a STORED next year — template→stored hand-off edge case fixed (#1124)
- Reviewed rows frozen before driver dependencies; approved variance note wording preserved
- Shared `budgetStateOf`; ratios-slide and classifier tests added; LB-2(b) adversary repros (#1128)

**Budgets — Phase 5**

- PO approval step (#1114)

**Management Pack — Wave 3**

- Payrun review grid (#1091)

**MCP**

- Bank rule autopost scope restricted (#1094)

---

## 2026-10-29 — Bank Export, Budget Notes, Invoice Form Kit, GL Re-type Guard

**Bank**

- Export all bank accounts for a date range added; CC / BU dimensions wired into the bank report builder (#935)

**Budgets**

- Editable year-scoped notes on the budget grid workspace; note lineage carried through every version seed (#926)

**Invoice — Wave 2 (Master Plan)**

- New and edit invoice forms migrated to the shared form kit (wave 2, PR I); `InvoiceHeaderFields`, `InvoiceSummaryCard`, and `invoiceHeaderForm` extracted (#919)

**GL / Import**

- Imports and migration re-runs refuse to re-type an existing non-system account; `migrationReimportRows` extracted; integration test suite added (#934)

**OAuth / MCP**

- OAuth consent and personal-token scoping restricted to companies with the MCP connector feature enabled (#930)

**CI**

- Golden-path dev server never binds to port 3659 (#928)

---

## 2026-10-28 — GL Parent Guard Gaps, Budgets P2D Cutover, Auth/Email Fixes

**GL**

- COA import, template seed and bank grouping no longer hide posted accounts from the balance sheet when a parent account exists (#922)
- Import never re-types a parent into a hiding header; NULL level treated as below 3; Opening Balance Equity edge case fixed (#922)

**Budgets**

- P2D cutover: `/accounting/budgets` now routes to the budget workspace; legacy POST endpoint returns 405 (#901)
- Budget workspace axe spec moved to dev-only; CI fixture requires active (non-header) accounts (#897, #911)

**Auth / Email**

- Invitation emails logged under the inviting company's `company_id`, not NULL (#924)
- Accept-invite page: app styling, dark-mode readability, and autofill hints (#918)

---

## 2026-10-23 — Security S-07c, PAYE 4a R2 Gate, AP Approved-Batch Digest

**Security — S-07c**

- Credential and membership writes (`users`, `company_users`, `company_invitations`, `auth.users`) moved off the app pools onto `SECURITY DEFINER` functions callable only via `migration_admin`; SQL injection on either pool can no longer forge RLS claims (migration 930, #808)
- Invitations never auto-add; definer hash covers the whole function body and owner; GoTrue calls moved outside the transaction; owner-lock bounded to one row
- S-07b follow-ups: `app_user` loses its grant on `ap_payment_document_backfill_candidates` (916b); `app_login_role_violations()` extended to refuse owner-run views `app_user` can reach (917b); service pool can no longer write `users.email` directly or via token path (918); AR last-viewed materialized view wrapped in a company-scoped regular view (919); pool-reach violation rules checked on every deploy (920) (#800, #798)

**Payroll — PAYE 4a R2**

- Stale year-to-date gate now reads the exact approval and reopen history (migration 925): gate refuses only for employees the closed approval actually taxed; a run with no lines no longer reads as rewritten after every month (#809)
- Non-blocking advisory added when a later month is paid before its turn (limit f with warning); gate moved to its own module (#765)
- AP batch approval digest: an approved batch is now refused if its content (payees, amounts, bank details) changed after approval — enforcement ON or OFF (migration 922, #806)

**Bank — Categorisation Learning Loop**

- Bank-line categorisation learning write runs in its own savepoint; the route reports whether it learned; the bank-line read and VAT resolution run inside the same savepoint (#765, #767, #759)
- CRON_SECRET sent on stdin (not argv) in the shared-merchant-pool cron unit (#767)

**SARS / Compliance**

- Days-left counter now counts calendar days across a daylight-saving boundary, fixing a DST-induced miscalculation that was red on CI since 09:00 (#803)

**Document Capture**

- Mapper tolerates a stored JSON null; empty-extraction rule documented; capture migration renumbered 910 → 921 (#801, #804)

**Portal**

- Portal sign-out now redirects correctly (#799)

**CI**

- Merge-queue CI speedup: `ciSkipGlue` builds its child env without the runner's GitHub vars (#772)

Migrations: **916b** (`revoke_app_user_backfill_view`), **917b** (`app_login_role_violations_views`), **918** (`users_email_off_service_pool`), **919** (`ar_view_summary_company_wrapper`), **920** (`app_pool_reach_violations`), **921** (`captured_document_read_attempt`), **922** (`payment_batch_approved_digest`), **925** (`payroll_run_reopened_at`), **930** (`credential_membership_writes_off_app_pools`)

---

## 2026-10-22 — GL Export Bearer Auth, Payroll Directives, Security Hardening

**GL Export / MCP**

- GL lines export now accepts Personal Access Tokens (PAT/bearer) alongside session cookies; open-items and bank tables added to the export manifest (#791)
- Stale-cursor refusal extended to every change type the cursor now detects; NULL reconciliation status no longer wins a tie-break; MCP cursor digests every row; aging drill-down predicate preserved in the auth census

**Payroll — PAYE 4a Directives**

- Directive filing integrity: reason 02 only below the threshold; re-paying a reversed directive correctly identified by journal narrative; taxable income fix; EMP201 directive breakdown restricted to payroll-detail roles; issued-date range enforced (migration 912) (#784)
- EMP201 drafts carry totals rather than the full breakdown; directive form sends no blank dates; warning header capped by encoded size

**Security**

- Member guard: only an owner may change another owner; admin site cannot create an ownerless company; owner row moved off its company counts as leaving (migration 908b)
- Extension pairing token now validates company standing and the pairer's current role (S-06b, #778)

**Document Capture**

- Document Capture and Scan & Fill uploads processed in the background (migration 909); only answers newer than the last shown are applied; successful answer clears a prior reload error

**Settings / Onboarding**

- Financial year start locked once a company has posted; a new company's fiscal periods follow its financial year start; same-month save no longer realigns periods (#777)

**Migration Wizard**

- Migration 908 relabels Britech Sage history journals; wizard fixes and golden-path spec added (#771)

**AP**

- Draft EFT batch's bank file and Netcash send refused regardless of the approval switch setting

**Portal / AFS**

- AFS portal pages open without requiring a staff login; email text rendered inside the card

Migrations: **908** (`relabel_sage_history_journals`), **908b** (`company_member_owner_rules`), **909** (`captured_document_read_state`), **912** (`tax_directive_issued_date`)

---

## 2026-10-21 — Security S-07, AR Exact-Cents Fixes, VLM Multi-Page, Auth Hardening

**Security — S-07**

- `app_user` can no longer write privilege columns on `users`; `users.email` revoked from `app_user` and pinned via trigger; erasure via data-subject-rights endpoint fails loudly on a 0-row write and refuses impersonation (migration 902) (#761)

**AR**

- Customer invoice readers and FIFO cash settlement decide open/settled in exact cents; credit-note remainder and apply picker are exact cents; one-cent remnant clears correctly (#754)

**Auth**

- `withRole` frozen as owner/admin allow-list; mandate/verify enforced as POST + CSRF + owner/admin (K-202); `verify` refuses a NUL in `ref` with 400 (#762)
- Billing flow role gate added to `auto-topup` and `purchase` API routes; Paystack return page hardened (#755)

**Capture — VLM**

- Multi-page scanned invoice reads pages 1–3 in a single VLM call; four review rounds of LOWs addressed (#766)

**MCP**

- MCP marketplace readiness: `mcp/index.ts` restructured; reviewer sandbox doc and `mcp-connect.md` updated (#756)

**CI / Tests**

- k-036 midnight-date flake fixed: receipts and periods booked by the app's SAST day, not UTC `CURRENT_DATE`; k021 and r185 suites hold across a call that straddles midnight (#760)

Migrations: **902** (`users_privilege_columns_app_user`)

---

## 2026-10-15 — Admin Company Restore, CI Lifecycle Hardening

**Admin**

- Deleted companies can now be restored from the admin platform; billing halts from the delete date, in-flight charges are re-voided on restore, and a fresh billing start is created; suspend and activate cannot undelete (#717)

**CI**

- `finish_run` returns the caller's `errexit`; `run.sh`'s tail is a validated allowlist; `record()` start-time fixed; forker children restore `TERM` and kill only before exit; shell options fully restored; deterministic regression tests added (#718)
- Integration report: failing shards always named with their log tail; vitest per-file result lines parsed correctly; `finish_run` survives a non-blocking stdout pipe; `run.sh`'s final stage is `report.sh`'s `finish_run`; unreadable compares and skip reports hardened (#713)

**Bank (decision)**

- Contact-only split gating is confirmed per-contact (decided 2026-10-14; not deployed) (#715)

---

## 2026-10-14 — CI Integration Suite Hardening

**CI / Test Infrastructure**

- Cancelled-path LOW scenarios covered: tests for short leader-budget timeouts and missing `setsid` wait (#710)
- Integration failure logs bounded — log output no longer unbounded on suite failure (#710)
- Baseline snapshot refreshed after TERM signal handling fix (#710)
- Integration lifecycle scripts (`lifecycle.sh`, `pg-cluster.sh`, `shard.sh`, `run.sh`) updated; `integrationGate.ts` and `suiteRoute.ts` revised to match (#710)

---

## 2026-10-09 — Invoice Line Dimensions, Deploy Parity Gate, FX Guard, Bank Fixes

**AR — Invoice Lines**

- Customer invoice lines now post to their own revenue account and job alongside CC1 / CC2 / BU; discount lines post as separate debit legs with their own dimensions; linked credit notes reverse to per-leg caps; unrecognised line keys refused by `create_draft_invoice` and `bulk_create_customer_invoices` MCP tools (migration 874) (#685)

**Deploy**

- Migration parity gate runs first in `deploy.sh`: flags reused/duplicate pending prefixes, allowlists 13 historic prod orphans, advisory lock, cluster identity check, 15-min apply cap, real two-database integration test (#686)

**Bank**

- Auto-match now pairs a deposit with the bank DEBIT leg and a withdrawal with the CREDIT leg — direction-blind matching was applying cash to the wrong side (#687)
- Bank transfers revived; matched-line probe keyed on (bank line, company) (#670)

**Approvals / Security**

- Migration 872 tightened: exempts only the deploy role running it, not every owner-member; N1 catalogue writer check updated to match (#680)

**FX**

- Foreign-currency documents refused at submission (PR0 guard) until the ledger can carry them (migration 871) (#682)

Migrations: **871** (`fx_document_refusal`), **874** (`invoice_line_dimensions`)

---

## 2026-10-08 — Approvals Hardening (R-035 N1+UI), Dimensions Phase 1, Reports Day-Count Fix

**Approvals — R-035**

- `approval_requests` is now writable only through SECURITY DEFINER functions; `app_user` direct-write path removed (N1, migration 872) (#674)
- Rules UI: create, edit, deactivate approval rules, seed from recommended starter set — Rules tab live (#672)
- Approval digest extended to cover CC1/CC2/BU dimension columns (migration 873) (#675)
- R-035 N3 design spike: caller-set claims, role-escape vector, exemption GUC, hash-chained audit history landed as spec docs (#667)

**Dimensions**

- Phase 1 shipped: CC1/CC2/BU dimension infrastructure; CC1 derivation guards against malformed non-UUID CC2 values (#663, #673)

**Reports**

- Debtor days, creditor days, inventory days and cash conversion cycle now multiply by the window's own day count instead of 365 — shorter periods were overstated in proportion; all comparatives use their own window (#664)

**Commentary**

- "Approve with edits" action on commentary items, constrained to what page 4 can print (#665)

**Admin**

- A 5xx response now rolls back the admin action but still writes the `admin_request_failed` audit row — the action cannot silently disappear (#669)

Migrations: **872** (`approval_request_definer_writes`), **873** (`approval_digest_dimensions`)

---

## 2026-09-18 — Subledger Reconciliation: Control Accounts, Unapplied Cash, Invariants

**Reconciliation**

- `reconcile_subledger` resolves the control account by SUBTYPE ONLY, so a `settle_by_contra` account is never mistaken for one — the posting probe adopted loan accounts reached through a supplier payment, producing three "AP control accounts", a +R453m item and a −R437m unexplained difference
- Accounts a subledger's own documents move that are not typed for the role are reported as `postings_on_non_control_accounts` warnings instead of counted
- "Unapplied payment" has one definition, shared by `reconcile_subledger`, `list_unapplied_payments` and `list_unapplied_receipts`: document total less allocations, capped, above a cent
- Unapplied credit notes are itemised as `unapplied_credit_note` — the AP subledger carries no credit notes at all, so supplier credit fell into the residual with no name on it
- A payment leg is attributed to a document by its allocated amount, not by its whole journal
- A cancelled payment or credit note no longer claims its journal, so its reversal is no longer reported as a posting with no document
- A credit note relieves a document by its applied amount, not by its whole journal, so unconsumed credit is counted once
- Unapplied credit is any non-draft, non-cancelled note with a remainder — `applied` notes carry one too
- Three invariants are checked and REPORTED in the response rather than thrown
- `posting_with_no_document` names one cause class with a remedy: an allocation journal with no payment document, created by bank allocation paths that post the control leg and no payment row — R124,704.80 across 39 journals on a production copy, all stamped `mcp:bulk_allocate_bank_transactions`. Create the payment document, then apply it
- A supplier refund (bank in, payable up) is itemised with the sign its movement has, instead of dropping out of the itemisation into the residual
- `item_within_cited_gross` compares each item's absolute member total, so an overstated row cannot hide behind an opposite-signed one
- Measured against a full production copy: AP unexplained difference R15,707,991.88 → R0.00

---

## 2026-08-28 — Bank Allocation Hardening + MCP GL Tool

**Bank**

- Lock bank transaction row before allocating or reversing — eliminates concurrent double-allocation race (#268)
- Accept ABSA compact `YYYYMMDD` dates in CSV import (#274)

**MCP**

- `list_gl_accounts` read tool added (#272)
- Statement reference resolves from either `bank_transactions` column (reference or description) (#273)
- Bulk allocation skips already-allocated lines instead of failing the entire batch (#275)

**Security**

- `sars_efiling_events` RLS gap closed; append-only policy added; integration-test debt cleared (#270)
- End-impersonation now requires the impersonated session token — covers pentest C1 (#271)

**Ops**

- `deploy.sh` made worktree-friendly (#269)

Migrations: **514** (`bank_allocation_batches`), **515** (`bank_allocation_batch_lines`), **516** (`set_default_company_fn`), **517** (`sars_efiling_events_rls`), **518** (`sars_efiling_events_append_only`), **519** (`bank_tx_reference_trim_indexes`)

---

## 2026-08-20 — Non-VAT-Vendor Support

**VAT**

- `vat_system_type = 'none'` / `vat_period = 'none'` now the canonical non-vendor flag — companies that are not registered for VAT no longer receive VAT201 screens, compliance-calendar deadlines, VAT set-asides, or bureau signals (#255)
- `normalizeVatCadence` replaced by `normalizeVatSetting` — every call site was forced to decide what a non-vendor sees; no silent fall-through to a cadence (#255)
- `withVatVendor` middleware added — VAT API routes return 403 for non-vendor companies rather than silently returning empty data (#255)
- Nav items (sidebar, top, secondary, library) and VAT pages (VAT201, VAT return, VAT reconciliation, VAT adjustments, DRC VAT) hidden for non-vendors; VAT settings link kept so companies can re-register (#255)
- Bureau signals (VAT-due, compliance calendar), SARS dashboard, reports hub, dashboard workbench, and AFS Note 1 all respect the non-vendor flag (#255)
- Bug: onboarding wizard wrote `Monthly`/`Bi-Monthly` while settings read `monthly`/`bi-monthly` — settings dropdown rendered blank for all wizard-created companies; mig 511 normalises existing rows (#255)
- Bug: `/accounting/company-settings` ignored `?tab=` query param — "Open VAT settings" deep link always landed on Company Details (#255)
- Companies API now validates `vat_period` against `monthly`/`bi-monthly`/`none` — typos no longer silently become bi-monthly filing reminders (#255)
- 20 new unit tests, mutation-proved (#255)

Migrations: **511** (`normalize_vat_period_casing`), **512** (`align_vat_system_type_none`), **513** (`create_company_writes_vat_system_type`)

---

## 2026-08-19 — Self-Serve Signup + Email Verification

**Auth**

- Self-serve registration opened; waitlist gate removed from `/register` — new tenants land on a 14-day trial with `payg_eligible` derived from declared turnover at signup (#254)
- Email verification flow added (`/verify-email`, `emailVerificationService`) — signup issues a one-time token; account activates on verification (#254)
- Tenant provisioning extracted into shared `tenantProvisioningService` — self-serve and waitlist-promotion paths share one write path so plan/PAYG policy cannot drift (#254)
- `waitlistPromotionService`: double `INSERT INTO subscriptions` on promotion fixed — `createCompany` already inserts the row; adding a second wrote a conflicting `status='active'` row (#254)
- Orphaned GoTrue users on failed provisioning now actually deleted (prior `catch` block called nothing) (#254)
- Signup notification no longer logged under the new tenant's `company_id` (would have appeared in their Customer Communication report) (#254)
- `InviteRegisterForm` (dead duplicate of `/accept-invite`) deleted; `?invite=` now redirects to the real acceptance page (#254)

Migrations: **510** (`auth_email_verification_tokens`)

---

## 2026-08-17 — Group Setup + Dashboard Repair

**Group consolidated reporting**

- `group/setup`: company pickers rendered blank options — `api/companies?action=user-companies` returns camelCase but setup.tsx fed untyped `res.json()` into snake_case types; fixed at parse boundary with `toSimpleCompanies`, correcting all four render sites in one place (#251)
- `group/setup`: memberless group permanently orphaned — `listGroupsForUser` INNER JOIN excluded it and `add-member` gated on an existing member; LEFT JOIN + creator bootstrap added; `userCreatedGroup` not folded into `userBelongsToGroup` to preserve read-access boundary (#251)
- `group/setup`: 7 route actions 400'd — UI sent snake_case bodies, routes destructure camelCase; `groupRequests.ts` typed body builders fix all call sites; unknown POST/PUT actions now rejected (previously a GL account payload could create a company group) (#251)
- `group/setup`: group edit (plain-PUT) always 400'd — page forwarded `id`, route destructures `groupId`; also closed a latent ungated `holdingCompanyId` body-assignment hole exposed when the path became reachable (#251)
- `group/dashboard`: crashed on first render — page declared its own response types with invented field names mismatching the API (`entities` vs `entitySummaries`, etc.); now uses `GroupDashboardStats` from the service (#252)

---

## 2026-08-14 — Pentest Remediation Batch + GL / Ops Hardening

**Security — pentest findings closed**

- `nl-query`: tenant scope guard rebuilt at AST level — FK→PK edge restriction, non-INNER join rejection, CTE shadow bypass fix, `company_id` stripped from FK edge set (CRITICAL)
- `csv`: formula injection neutralized in EMP501, customers-bulk, and two hand-rolled exporters
- `upload`: magic-byte validation on all file upload paths (pentest M5/M6)
- `auth`: stale GoTrue sessions revoked on password change/reset
- `intercompany`: cross-tenant record forgery rejected on intercompany create
- `bulk-email`: statement-bulk-email rate-limited (email-bomb DoS prevention)
- `reports`: heavy report/export/PDF endpoints throttled (MEDIUM)
- `input-limits`: exchange-rates LIMIT clamped; customers-bulk batch size capped

**GL**

- All direct-INSERT posting paths routed through the validated posting service (#244)

**MCP**

- Three write tools no longer commit partial writes on failure (#247)

**Ops**

- Daily prod DB backup, PITR, and weekly restore drill configured (#245)

**Bug fixes**

- `reports`: stop reading the vestigial `bank_accounts` table (#249)
- `close`: continuous-close queries repaired — written against a non-existent schema (#248)

Migrations: **509** (`gl_je_source_asset_and_import`)

---

## 2026-06-12 — MT940 Bank Import + Auth/Email Fixes

**Bank import (Dotbiz Pilot — WS-F groundwork)**

- MT940 SWIFT statement parser added (`bankMt940Parser`); accepts `.mt940`, `.sta`, `.940` extensions — covers Standard Bank BusinessOnline, FNB Enterprise, Nedbank business exports (#170)
- Threaded `mt940` through full import path: BankFormat, StatementFileType, Zod enums, folderTraversal, BulkImportPanel; no new endpoint or migration needed
- WS-F aggregator spike kit landed: runbook + coverage probe for Salt Edge / Mono vendor evaluation (`docs/wsf-bank-feeds/`, `scripts/wsf-aggregator-probe.ts`) (#170)

**Bug fixes**

- `auth`: GoTrue `adminGetUserByEmail` used wrong filter syntax (PostgREST expression vs literal ILIKE) — every password-reset lookup resolved zero users; fixed with exact client-side match, also closes ILIKE substring-match security edge (#170)
- `email`: SMTP transport had no TLS servername — all outbound app emails (invoices, password resets) silently errored since April; resolved via `SMTP_TLS_SERVERNAME` env var matching the host cert's SAN (#170)

---

## 2026-06-11 — Dotbiz Pilot Workstreams + VAT/Auto-Post Fixes

**Dotbiz Pilot — 4 workstreams shipped**

- Workstream A: pre-filing VAT exceptions report with degraded-data flag, draft-JE labeling, item-level unposted VAT (#158)
- Workstream C: payroll parallel-run comparison vs external payslips (migration 495) (#165)
- Workstream D: WhatsApp client query loop for bank transaction queries (migration 496) (#166)
- Workstream E: statutory calendar → triage-board work items (migration 494) (#159)

**Bug fixes**

- `vat201`: active company's full VAT settings now fetched — page was reading stale data (#164)
- `vat`: SARS-correct Cat C (monthly) vendor alignment semantics (#163)
- `auto-post`: LLM pass gated behind opt-in flag — no AI spend until explicitly enabled; run-record snapshot corrected (#160)
- `audit`: savepoints for in-request fallbacks + WhatsApp webhook URL hardened fail-closed (#161)

Migrations: **494** (`company_compliance_obligations`), **495** (`payroll_external_imports`), **496** (`bank_tx_queries`)

---

## 2026-04-19 — Phase 3 Admin Platform on GoTrue

Platform-admin layer now rides on Supabase auth with BYPASSRLS for cross-tenant reads.

- `withAdmin` rewired to `withPlatformAdmin`
- Integration + E2E tests: super_admin allowed, tenant user 403, anonymous 401
- `PLATFORM_ADMIN_DATABASE_URL` + `COOKIE_DOMAIN` env vars documented
- Prod deploy drift reconciled

---

## 2026-04-18 — Supabase Cutover (Phase 1 + Phase 2)

Full migration off Neon auth onto Supabase/GoTrue with row-level security.

**Phase 1 — Neon → Supabase driver**
- `pg.Pool` driver + cutover script
- Prod on Supabase, dev on `isaflow_dev` DB
- Per-project DBs on ports 5437 / 5436 / 6543 / 8300

**Phase 2 — GoTrue + Postgres RLS (Stages 1–5)**
- GoTrue auth end-to-end (login, invite, reset-password)
- RLS policies on every tenant table
- `WITH CHECK` clauses block cross-tenant writes
- `set_config('request.jwt.claims', ..., true)` in-transaction pattern
- Supavisor `:6543` pooling safe under RLS
- E2E: cross-tenant forge rejected · invite accept golden path · auth golden path
- Rollback script `phase2-disable-rls.sql` drops all policies + helpers
- 15 production users migrated

Migrations: **348** (`rls_and_auth_helpers`), **349** (`users_profile_shadow`), **350** (`invitations_gotrue_link`), **351** (`rls_helpers_no_recursion`)

Tags: none (rolled forward on `master`)

---

## 2026-04-17 — UI/UX Overhaul + Auto-Posting

- Navigation restructure: **15 → 9 top-level menus** (Option B)
- Automatic double-entry posting engine with audit trail (migration 347)

---

## 2026-04-16 — AFS Engine Shipped + Payroll SARS Compliance

**AFS Engine — all 8 plans merged in one day**

| Plan | Scope |
|------|-------|
| Plan 1 | Document engine foundation |
| Plan 2 | Note engine (30 note generators) |
| Plan 3 | Primary statements (BS, IS, CF-direct, CF-reconciliation, changes-in-equity) |
| Plan 4 | Export & design system (HTML, DOCX, Weasyprint PDF) |
| Plan 5 | Review workflow (state machine, comments, versions, proof checklist) |
| Plan 6 | Client Portal + Signum (magic-link auth, portal docs, e-signing) |
| Plan 7 | Management Pack Scheduler (KPIs, AI summary, cron delivery) |
| Plan 8 | Compliance Layer + PIS Calculator + CIPC filing guide |

Migrations: **333–345** (afs_documents, afs_sections, note_templates, afs_generation_log, management_pack_configs, brand_profiles, afs_uploaded_images, afs_section_comments, portal_contacts, portal_magic_links, afs_signum_columns, afs_section_comments_author_type, compliance_alerts) + **346** (afs_generation_log company FK)

52 AFS services · 291 tests green

**Payroll SARS Compliance (same day merge)**
- SARS code reference (migration 341)
- Medical aid dependants + credit applied to PAYE (migration 342)
- ETI computation per payslip (migration 343)
- Payroll audit log on create/update/run complete/reverse (migration 344)

**Ops**
- PITR + rollback drill transcripts — both passed

---

## 2026-04-15 — Phase 4 + Phase 5 Closeouts

End-of-sprint closeout day: Phase 4B/C/D and Phase 5 all signed off. **P0 = 0, P1 = 0.**

**Phase 4B — Security Hardening** (closeout doc)

**Phase 4C — Observability**
- `withErrorHandler` threads `requestId` via AsyncLocalStorage
- `logRequestCompleted` structured-shape helper
- `request_completed` events emitted

**Phase 4D — Ops Readiness**
- Migration runner dev rollout + schema fixes (Task 6)
- PITR restore drill runbook (Task 7)
- Rollback rehearsal runbook (Task 8)
- Prod migration go-live plan for 292+325–332 batch (Task 9)
- Closeout (Task 10)

**Phase 5 — Verification Sprint**
- Wave 1 mop-up checkpoint signed
- Wave 2: 7 parallel audit streams (tenant isolation, IDOR surface, logging/Sentry, auth/CSRF, schema invariants, migration integrity) — findings BL-47..BL-121
- Wave 3 fixlog: ~56 BL-IDs fixed (customer payment allocation company_id, credit note company_id, async_hooks webpack fallback, P1 tenant supplements, 3 bank_tx guards, 100 non-money-moving routes wrapped in `withCsrf`)
- Wave 4 scorecard: **exit gate passed**
- Batch H3 findings (BL-103..121) marked FIXED/DEFERRED

**BL-53 — Multi-project error tracking**
- Sentry live end-to-end: tenant tags, FNV-1a scrub, GIT_SHA releases
- Source maps gated behind flag
- Bugsink project 3 DSN for ApexGEO

Tags: `pre-phase6-deploy-2026-04-15`, `post-phase6-deploy-2026-04-15`

---

## 2026-04-13 to 2026-04-14 — Phase 3 + Audit Remediation

- Phase 3 closeout — all P0/P1 fixed, Wave A/B/C done
- 2026-04-13 audit findings all resolved

---

## 2026-04-12 — Quality Sprint

- Accessibility: 156 form/detail/settings inputs given `name` attributes
- Test coverage: **+101 unit tests + 83 E2E tests** for new services

---

## 2026-04-11 — Security Hardening Day

Batch of independent security + UX fixes merged the same day.

**Security**
- Role-gate: viewer writes blocked on **246 endpoints**
- Invite: token hash leak fixed in listing endpoint
- Bank import: refuse when statement account # mismatches target account
- COA: owner/admin only writes + universal delete-balance guard

**Bank Import — Smart Preview Flow**
- File-first smart bank import with preview, dedupe, rules
- Real server error shown on import failures
- Unlabelled header fallback + real-statement E2E test
- PDF parsing restored after pdf-parse v2 upgrade

**Onboarding**
- Auth-gate + `/onboarding` API shape fix (redirect race)
- Editable email on invite accept + drop redundant accept step
- Auto-login after register (skip password retype)
- CIPC registration number whitespace stripped
- VLM address parsing + SA province inference
- Document-reask UX

---

## 2026-04-06 — Transaction Atomicity

- `company_id` defense-in-depth in payroll run service
- Write-off approval + payment cancellation wrapped in transactions
- Year-end close wrapped in transaction

Tag: `pre-autoresearch-2026-04-05` (set just before)

---

## 2026-04-04 — Onboarding UX

- Auto-dismiss accounting tour for existing users on login
- Onboarding walkthrough stopped appearing for existing users
- Audit item #28: `company_id` added to Sage staging tables

---

## 2026-03-30 — Marneweck Roadmap + Admin Platform (Major Release)

Two massive deliveries in one day — the single biggest feature push in the project's history.

**Marneweck Roadmap — 22 features across 8 workstreams**

Migrations **267–278**:
- 267 `audit_trail` — field-level audit log with JSONB diffs
- 268 `soft_delete` — 30-second undo window
- 269 `two_factor_auth` — TOTP + SMS + backup codes + trusted devices
- 270 `granular_permissions` — module-level + account-range restrictions
- 271 `materialized_views` — consolidated trial balance
- 272 `description_templates` — transaction description auto-suggest
- 273 `custom_reports` — custom report builder
- 274 `disclosure_notes` — IFRS note generator
- 275 `data_archiving` — 7-year retention engine
- 276 `webhooks` — HMAC-signed outbound webhooks + delivery log
- 277 `recurring_transactions` — beyond journals/invoices
- 278 `migration_import_tracking`

**Admin Platform — Phases 1-4**
- Dashboard (KPI cards, revenue + signup charts)
- Companies (list, detail, suspend/reactivate, POPIA export, impersonation)
- Users (cross-tenant list, reset password, force logout, add/remove from company)
- Billing (plans Starter/Professional/Enterprise, subscriptions, invoices, dunning)
- Features (feature flags, per-company overrides, middleware gating)
- Tools (announcements, Sage import, migrations)

**Migration Wizard**
- UI pages + nav config
- Session complete action + validate response shape

**Docs**
- Comprehensive feature doc
- Landing page with 16 features highlighted

---

## 2026-03-29 — Autoresearch Remediation

Full autoresearch report remediation: schema fixes, tenant isolation, detail pages.

---

## 2026-03-28 — Feature Sprint (Sage Parity Push)

The "everything module" day. Commits in order:

- Payroll · SARS e-filing · Client portal · Document capture · Approval workflows · Bank feeds · Cash flow forecast · Multi-company · Group consolidated reporting
- Time tracking · PayFast payment gateway · PWA enhancements · Quote-to-invoice conversion
- Document capture in-memory file buffering (EROFS fix)
- Complete onboarding workflow (registration, company setup wizard, document management)
- Comprehensive company settings with Sage feature parity

---

## 2026-03-25 — First Build-Out

- Auth session creation fixed · schema patches · port 3101 locked
- Dark/light theme toggle + horizontal `AccountingNav`
- Customers + Suppliers CRUD (pages + API routes)
- 4 client-side crashes on allocation / unallocated pages resolved

---

## 2026-03-24 — Project Birth

Initial commit: standalone accounting app extracted from FibreFlow.

---

## Tags

| Tag | Purpose |
|-----|---------|
| `v-pre-phase2` | Snapshot before Supabase Phase 2 (GoTrue + RLS) |
| `pre-autoresearch-2026-04-05` | Snapshot before autoresearch remediation |
| `pre-phase6-deploy-2026-04-15` | Snapshot before Phase 5 closeout deploy |
| `post-phase6-deploy-2026-04-15` | Confirmed-live tag after Phase 5 deploy |

## How to Update This Doc

Add a new top-level date heading for each closeout/merge worth remembering. Pull from:

- `git log --merges --pretty=format:"%ad|%s" --date=short` — phase merges
- `git log --pretty=format:"%ad|%s" --date=short -i --grep="closeout\|shipped\|phase"` — phase commits
- `docs/superpowers/plans/YYYY-MM-DD-*.md` — dated plan files
- `docs/audits/YYYY-MM-DD/` — dated audit folders
- `scripts/migrations/sql/NNN_description.sql` — migration ledger
- `MEMORY.md` phase entries

Rule of thumb: if it got its own git merge commit, its own closeout doc, or its own block of migrations — it belongs here.
