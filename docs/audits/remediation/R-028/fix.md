# R-028 — the EFT export route read columns that do not exist

Registered by the K-067 validator: the truncation defect was unreachable
because its only caller could not produce a file at all.

**Trigger.** Every POST to `/api/accounting/eft-generate`, for every company,
every bank format, since the route was written.

**Before.** The route built each payment with `amount: Number(p.amount || 0)`
from `SELECT sp.*` — `supplier_payments` has `total_amount`, not `amount` — so
every payment carried 0 and `validateEFTBatch` answered "Amount must be greater
than zero". The route 400'd before any generator ran. The header was wrong the
same way: `company_name`, `bank_account_number`, `bank_branch_code` and
`payment_date` are not columns of `supplier_payment_batches` (it has
`bank_account_id` and `batch_date`), so the branch code and account number fell
back to `''` and the action date to today.

**After.** The batch query joins `companies` for the payer's name and
`gl_accounts` (via `bank_account_id`, company-scoped on both sides) for the
account number, branch code and account type, and takes `batch_date` for the
action date — rendered from the pg `Date` by calendar day, not `toISOString`,
which would shift a day in SAST. Payments read `sp.total_amount`. The bank
parameter is narrowed to `EFTBankFormat` once and used everywhere, so the
per-format reference width reaches `validateEFTBatch`.

**Files.** `pages/api/accounting/eft-generate.ts`. The inner `handler` is now a
named export so a test can drive the real route; the default export is
unchanged.

**Tests.** `tests/integration/api/r028-eft-generate-batch-export.test.ts` — 5
against a real database (production schema, zero rows): a two-payment approved
batch exports 200 and the file's own branch codes, account numbers, per-payment
cent amounts and trailer total equal the payments and foot to the response
total; another company's batch 404s; a batch naming no bank account 400s; a
payment that overflows the amount field 400s (K-067 active on the now-reachable
path); and the same batch that passes for Standard Bank 400s for FNB on the
narrower reference width. Proof runs in `../K-067/green.log`.

**Migration / rollback.** None. Revert the commit.

**Historical-data impact.** None. No EFT file was ever generated through this
route, so no supplier was paid from one and no truncated figure was ever
emitted. Nothing persists generated EFT content, so there is no impact SQL to
run. Payments themselves were unaffected — the route only reads.

**Limits.** The route still exports a batch in any status; whether a `draft`
batch should be exportable is a product decision, not this defect. Capitec
output is not length-validated because the format is comma-delimited.
