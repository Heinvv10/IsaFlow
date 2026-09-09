# K-069 — fix: a transfer reversal frees BOTH legs

**Trigger.** Allocating one leg of an inter-account transfer auto-links the
opposite bank's statement line to the same journal
(`autoLinkCounterpartyTransfer`). `reverseReconciledTransaction` reversed that
journal and reset exactly one row (`WHERE id = ${bankTxId}`), and its column
list cleared neither `counterparty_account_id` nor `transfer_journal_entry_id`.

**Before.** The counterparty line stayed `'allocated'` against a contra'd
journal — missing from the feed and overstating the reconciled set — and
re-allocating the transfer was refused outright, because the duplicate guard in
`allocateTransaction` matches on exactly `counterparty_account_id = <this bank>
AND transfer_journal_entry_id IS NOT NULL`. The line could never be re-posted.

**After.** The reversed row's reset also nulls `counterparty_account_id` and
`transfer_journal_entry_id`, and the new `unlinkCounterpartyTransfer` returns
every OTHER line carrying this journal to `'imported'` with the same columns
cleared. It runs inside the existing `bank_reverse_reconciled` savepoint, so a
later failure takes it back with the reversal (the partial-commit class K-021
closed). Scoped by `transfer_journal_entry_id` so it cannot touch an unrelated
transfer, and by `company_id` so it cannot cross a tenant.

**Files.** `src/modules/accounting/services/bank/bankAllocationService.ts` (the
reset column list plus the call) and
`src/modules/accounting/services/bank/bankTransferAutoLink.ts` (the new helper,
placed beside the auto-link it undoes; the service is already over the 300-line
limit, which is why the SQL did not go inline).

**Tests.** `tests/integration/k069-transfer-reversal-leaves-counterparty.int.test.ts`
— 4 tests, real PostgreSQL: the counterparty returns to the feed with both
columns cleared, the transfer re-allocates afterwards, both bank accounts net to
zero across the original and its contra, and another tenant's line carrying the
same journal id is untouched. Mutation check: dropping the two columns from the
reset and disabling the unlink call turns tests 1 and 2 RED again.

**Migration / rollback.** None. Revert the commit to roll back.

**Historical-data impact.** Every already-reversed transfer left its counterparty
line stuck. Read-only probe (NOT run):

```sql
SELECT bt.company_id, bt.id, bt.bank_account_id, bt.amount, bt.transaction_date, bt.status
FROM bank_transactions bt
JOIN gl_journal_entries je ON je.id = bt.transfer_journal_entry_id
WHERE bt.status = 'allocated' AND je.reversed_at IS NOT NULL;
```
Those rows need `status='imported'` with the allocation and transfer columns
cleared before the line can be re-allocated; that backfill is not in this commit.

**Limits.** Reversing the counterparty leg directly is symmetrical and covered by
the same code path. A transfer posted by a bank RULE still carries no
`transfer_journal_entry_id` at all (named, not fixed, in the bank module doc), so
nothing here changes that shape.
