# K-079 — the payroll journal is unbalanced by exactly the ETI

**Trigger.** `buildPayrollJournalPlan` debited labour at `gross + employerUif + sdl − eti` but
credited 2140 at the full `paye`, so credits exceeded debits by exactly the ETI, the builder
raised its own `unbalanced` blocker, and `payrollJournalPostingService` threw on it. The run was
already `approved` by then and sat with `journal_entry_id` null and no in-app route past it.

**Before → after.** CR 2140 is now `paye − eti`. ETI is an offset against the PAYE remitted to
SARS: the PAYE withheld from employees is still owed, part of it settled by the incentive rather
than cash. That is the same figure `emp201Service` already declares as `payePayable`, and the
tests assert the two agree. Nothing else on the journal moves.

One case the validation did not name: `eti > paye` is the ordinary ETI shape, since employees
below the PAYE threshold pay no PAYE at all. `paye − eti` is then negative and
`gl_journal_lines` CHECKs `credit >= 0`, so the fix alone would have turned an `unbalanced`
blocker into a raw Postgres constraint violation. A new `eti_exceeds_paye` blocker catches it and
names the excess. SARS carries unused ETI forward; representing that carry-forward is an
accounting decision this builder has no standing to make.

**Files.** `src/modules/accounting/services/payroll/payrollJournalBuilder.ts`,
`payrollJournalPostingService.ts` (the new blocker code in `BLOCKER_MESSAGES`),
`.claude.md` (+ its AGENTS.md mirror).

**Tests.** `tests/unit/services/payroll/payrollJournalBuilder-k079-eti-balance.test.ts` (4, the
validator's RED) and `payrollJournalBuilder-k079-adjacent.test.ts` (9, new: ETI with and without
voluntary deductions, a cent-level ETI, ETI exactly equal to PAYE, no ETI, CR 2140 equal to
`generateEMP201().payePayable` in both directions, the excess blocker and a half-cent
non-trigger). `payrollJournalBuilder.test.ts:132-153` asserted the broken behaviour as a known
finding and now asserts balance plus the excess blocker. Full unit suite: 9,485 passed.

**Migration / rollback.** None. Pure code; revert the commit to roll back.

**Historical-data impact.** Nothing wrong was posted, because nothing posted at all. What may
exist is approved runs carrying ETI and no journal. No production query was run. Read-only:

```sql
SELECT company_id, id, period_year, period_month, total_eti
FROM payroll_run_headers
WHERE status = 'approved' AND journal_entry_id IS NULL AND COALESCE(total_eti, 0) > 0.005;
```

Those runs post normally once this ships, unless `total_eti > total_paye`, in which case they now
report `eti_exceeds_paye` instead of `unbalanced` — still blocked, but for the real reason.

**Limits.** The excess-ETI carry-forward has no journal representation and is not created here.
The 50/50 UIF split in the header is untouched and remains an approximation.
