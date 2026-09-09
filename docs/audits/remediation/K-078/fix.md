# K-078 fix — a supplier rule promoted itself on its own output

**Trigger.** `pages/api/accounting/capture/[id]/post.ts` asked the auto-publish
gate for the supplier rule and then fed that rule's own defaults straight back
into `recordCoding`, stamped `human:<uid>`. `recordCoding` decides `glMatches`
by comparing the entry's GL account to the rule's default, so the comparison was
the rule against itself and always true. `learned_sample_count` climbed on every
posting and at the threshold of five the rule set its own `auto_publish = true`,
after which supplier invoices posted as `approved` without review — with no
human having chosen or seen a GL account.

**Before / after.**
- `post.ts` now stamps `rule:<id>` when the coding came from the rule, falling
  back to `human:<uid>` only when no rule exists (that path carries a null GL
  account and cannot promote anything). `CodingEntry.postedBy` already declared
  that provenance; nothing wrote it.
- `recordCoding` takes the increment/promotion branch only for entries stamped
  `human:`. Everything else still writes its `supplier_coding_history` row and
  returns the rule's unchanged count. The drift branch and the auto-seed branch
  are untouched, so the AI pipeline path behaves exactly as before.

**Files.** `pages/api/accounting/capture/[id]/post.ts`,
`src/modules/accounting/services/capture/supplierRulesService.ts`.

**Tests.** `tests/unit/services/capture/supplierRules-k078-self-promotion.test.ts`
(9 unit), `tests/integration/supplier-rule-self-promotion.int.test.ts` (4 real
DB: five rule-sourced postings leave the counter and flag at 4/false while all
five history rows land, a human confirmation then promotes at 5, and a second
company's identical rule and history stay untouched). The RED file's
`beforeEach` was changed from `clearAllMocks` to `resetAllMocks`: a rule-sourced
coding deliberately issues no UPDATE, and `clearAllMocks` leaves the unconsumed
`mockResolvedValueOnce` queued into the next test. Mutation check: reverting
both production files takes the unit file to 5 failed / 4 passed and the
integration file to 3 failed / 1 passed.

**Migration / rollback.** None. Revert is the two source files.

**Historical-data impact.** Rules already promoted this way auto-approve
supplier invoices today, and `posted_by` cannot separate a rule echo from a real
human coding on existing rows — both read `human:<uid>` — so the count below is
an upper bound on genuine confirmations, not a measurement. Any rule whose
history is dominated by capture-posted entries should be reset to
`auto_publish = false` and re-earned; that sends those suppliers' invoices back
to the review inbox and needs telling. NOT run against production.

```sql
SELECT r.company_id, r.supplier_id, r.learned_sample_count, r.updated_at,
       count(h.id) FILTER (WHERE h.posted_by LIKE 'human:%') AS human_codings
FROM supplier_coding_rules r
LEFT JOIN supplier_coding_history h
  ON h.company_id = r.company_id AND h.supplier_id = r.supplier_id
WHERE r.auto_publish
GROUP BY r.company_id, r.supplier_id, r.learned_sample_count, r.updated_at;
```

**Limits.** No rule is reset here. The capture-post route collects no GL choice
from the user at all, so after this change nothing on that route advances the
counter — promotion now requires a confirmation the UI does not yet gather. The
related `ai-invoice-pipeline.ts` defect (a null GL account taking the drift
branch and wiping the learned default) is out of scope and still open.
