# K-080 — the ETI engine matches neither SARS table

**Trigger.** `taxTables.ts` carried four scalar ETI constants on the tax-year config —
floor 2,000, ceiling 7,500, taper anchored at 4,500 — the old floor and taper start bolted to
the post-April-2025 ceiling. Reachable from `resolveEtiForEmployee` on every pay run.

**Before → after.**
- Below the minimum wage the engine returned R0. Now 75% of remuneration (60% from 1 Apr 2025),
  half that in the second 12 months.
- The taper ran 1,500 over a 3,000 band (0.50/rand from R4,500). Now 0.75/rand from the table's
  own flat-band top. The plan's example — first-year employee, R5,000, May 2025 — returns R1,500.
- One config for every period. Now two effective-dated tables selected by the PERIOD DATE
  (`getEtiTable`), because the bands changed on 1 Apr 2025, a month into tax year 2026. Before
  April 2025 the ceiling is R6,500, not R7,500, so the engine no longer claims for employees who
  never qualified — that direction was an overclaim to SARS, not a shortfall.
- No hours normalisation existed. `EtiInput.hoursWorked` now grosses remuneration up to a
  160-hour month before the table is read and prorates the incentive back (SARS PAYE-GEN-01-G05).
  Absent, zero, or >= 160 hours means no normalisation; nobody is grossed down.
- `calculateEti(input, _taxYear?)` keeps its second parameter for the existing call sites and no
  longer uses it. The ceiling test is now `>=` (SARS: "R7,500 and above — nil").

Sources cited in `taxTables.ts`: SARS *Employment Tax Incentive (ETI)*; SARS *ETI changes with
effect from 1 April 2025*; SARS *Guide for Employers in respect of the ETI* (PAYE-GEN-01-G05).

**Files.** `src/modules/accounting/services/payroll/taxTables.ts`, `etiEngine.ts`,
`payrollTypes.ts`, `.claude.md` (+ its AGENTS.md mirror).

**Tests.** `tests/unit/services/payroll/etiEngine-k080-sars-tables.test.ts` (11, the validator's
RED) and `etiEngine-k080-boundaries.test.ts` (22, new: band edges at R2,000/R2,500/both ceilings
and one cent either side, months 12/13/24/25, the 160-hour normalisation, the 31 Mar/1 Apr 2025
changeover, eligibility gates below the minimum wage). `etiEngine.test.ts` had two cases
asserting the wrong table for a March-2025 period and now asserts the SARS figures (R375, not
R750, at R6,000; ineligible, not R0, at R7,500). Full unit suite: 9,485 passed, 234 skipped.

**Migration / rollback.** None. Pure code; revert the commit to roll back.

**Historical-data impact.** No production query was run. Both directions are possible in
`payroll_run_headers`/`payroll_run_lines`: under-claim below the floor and in the taper, and
over-claim at R6,500–R7,499.99 before April 2025, which would have gone onto an EMP201. Read-only:

```sql
SELECT h.company_id, h.period_year, h.period_month, sum(l.eti_amount) AS eti
FROM payroll_run_lines l
JOIN payroll_run_headers h ON h.id = l.payroll_run_id AND h.company_id = l.company_id
WHERE COALESCE(l.eti_amount, 0) > 0
GROUP BY h.company_id, h.period_year, h.period_month
ORDER BY 1, 2, 3;
```

Expected empty: every `payroll_employees` row is recorded as having a null `date_of_birth`, so
`resolveEtiForEmployee` has always taken the indeterminate branch. If rows come back, the
overclaim rows are the ones needing an EMP501 adjustment, which is an accounting decision.

**Limits.** No caller populates `hoursWorked` yet, so normalisation is available but dormant —
wiring it to the pay run is separate work. Tables before 1 Mar 2022 are not modelled; an earlier
period date falls back to the 1 Mar 2022 table. Second-12-months figures are derived as half the
first, which is how the SARS tables are stated but is an assumption if a future table breaks it.
