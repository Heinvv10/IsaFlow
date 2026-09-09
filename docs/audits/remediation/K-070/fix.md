# K-070 — the customer bank rule now records its receipt in the AR subledger

**Trigger.** The unattended sweep `applyRules` → `autoPostRuleLine`, for any active rule with `client_id` set and `auto_create_entry = true`, matching a DEPOSIT.

**Before.** `autoPostRuleLine` posts its own journal instead of calling `allocateTransaction`, and its payment-document block was gated `allocType === 'supplier' && supplierId && !isDeposit`. A customer deposit credited Accounts Receivable in the GL and wrote no `customer_payments` row and no movement on the customer's invoices: the GL said the customer had paid, the subledger said they still owed, and no report or apply tool could reach the cash.

**After.** A mirror arm, `allocType === 'customer' && customerId && isDeposit`, calls the new `recordCustomerBankReceipt` — the AR twin of `recordSupplierBankPayment`. It inserts the `customer_payments` row at status `confirmed`, carrying this line's journal and bank account, then applies it through the existing `autoApplyCustomerReceipt` under the customer's `auto_allocate_strategy` (default `off`: the document exists, unapplied). A customer REFUND creates nothing, mirroring `!isDeposit` on the supplier arm. Not caught — the sweep's per-line savepoint unwinds the whole line.

**Files.** `src/modules/accounting/services/ar/customerAutoAllocate.ts` (new `recordCustomerBankReceipt`); `.../bank/bankRuleAutoPostLine.ts` (`customerId` on `AutoPostLineInput`, the new arm); `.../bank/bankRulesMatchingService.ts` (threads `ruleClientId`).

**Tests.** `tests/integration/k070-customer-rule-no-ar-subledger.int.test.ts` — 5 tests, real PostgreSQL, all passing, mutation-proofed (green.log). No unit test: the defect is a missing write, provable only against the database.

**Migration.** None. **Rollback.** Revert the commit; no schema or data changed.

**Historical-data impact.** Every customer-rule auto-post to date credited AR with no receipt behind it. Minting those receipts retrospectively WILL MOVE REPORTED AGING, so it belongs in a dated backfill — the AR mirror of migration 615 on the AP side — not here and not in a silent sweep. That backfill must, per affected bank transaction, insert the `customer_payments` row against the journal already posted and apply it only where the customer's strategy is not `off`, every statement scoped by `company_id`, with the run date recorded so the aging shift is attributable. Read-only probe (NOT run; production was not touched):

```sql
SELECT bt.company_id, bt.id AS bank_transaction_id, bt.transaction_date,
       bt.amount, bt.allocated_entity_name, jl.journal_entry_id
FROM bank_transactions bt
JOIN gl_journal_lines jl
  ON jl.id = bt.matched_journal_line_id AND jl.company_id = bt.company_id
LEFT JOIN customer_payments cp
  ON cp.gl_journal_entry_id = jl.journal_entry_id AND cp.company_id = bt.company_id
WHERE bt.allocation_type = 'customer' AND bt.allocation_rule_id IS NOT NULL
  AND bt.amount > 0 AND cp.id IS NULL
ORDER BY bt.company_id, bt.transaction_date;
```

**Limits.** Only the sweep changes; the attended path already created its own receipt. A customer on the default `off` strategy gets the document and no application — the invoice still reads as open, which is correct and visible rather than silent.
