# K-044 — fix

**Trigger.** `executeRecurring`'s auto-post ran a bare
`UPDATE customer_invoices|supplier_invoices SET status = 'posted'`. No status CHECK admits
'posted', so every auto-post raised 23514; the route answered 400 and the aborted transaction
turned withAuth's COMMIT into a rollback. Auto-post produced nothing at all — no invoice, no
journal. The template's `lines` were also ignored entirely, so even a successful run would have
minted a header with no detail behind it.

**Before.** auto_post = true → 400, zero rows written, schedule not advanced.
**After.** The header is inserted at 'draft', the template's lines are written as
`customer_invoice_items` / `supplier_invoice_items`, and auto-post goes through
`approveCustomerInvoice` (DR AR / CR Revenue / CR VAT Output) or `approveSupplierInvoice`
(DR Expense / DR VAT Input / CR AP). A template whose lines do not foot to its stored subtotal is
refused before the ledger sees it, because AR posts from the header while AP's last expense line
absorbs the residual — a disagreeing detail contradicts the journal either way. A template with no
lines gets one derived from its own subtotal; without an item the AP journal has no expense leg and
fails the balance guard. The whole run is one `withSavepoint('recurring_txn_exec_<n>')`: the route
catches every error and answers 400, and withAuth COMMITs on a 4xx, so a failure after the header
INSERT would otherwise commit a half-built invoice while reporting failure.

**Files.** `src/modules/accounting/services/core/recurringTransactionService.ts` and the new
`recurringTransactionInvoices.ts` (the two invoice branches moved there verbatim; the service was
325 lines with the fix inline, over the 300-line limit).

**Tests.** `tests/integration/k-044-recurring-autopost-forbidden-status.int.test.ts` — 4 tests,
real Postgres (disposable fixture), all passing: customer auto-post approved with one item and
DR 1100 1150 / CR 4000 1000 / CR 2200 150 (debits = credits = invoice total, entry 'posted');
supplier auto-post approved with its two own lines and DR 5000 2000 / DR 2300 300 / CR 2100 2300;
a self-contradicting template leaves no header and an untouched schedule; another company's
template is refused. Mutation-proof (`green.log`): restoring either bare UPDATE, dropping the item
writes, and removing the savepoint each turn tests red.

**Migration.** None. **Rollback.** Revert the commit; no schema or data change.

**Historical-data impact.** None — every auto-post attempt failed and rolled back, so no wrong rows
exist. The loss is silent non-delivery. Templates that should have been billing and never did:
```sql
SELECT id, company_id, name, entity_type, frequency, last_run_date
FROM recurring_transaction_templates
WHERE auto_post = true AND is_active = true AND entity_type <> 'journal_entry';
```
Those templates will now post to the GL for the first time — confirm with the tenant which should
actually run before the next execution.

**Limits.** `entity_type = 'journal_entry'` was already correct and is untouched. The AR journal is
still posted from the header, not the items; the foot check is what keeps the two in agreement.
