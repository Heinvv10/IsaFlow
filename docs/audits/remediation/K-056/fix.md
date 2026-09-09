# K-056 — fix

**Trigger.** `resolveDispute(mode: 'resolve_with_credit')` passed the disputed
amount as `subtotal` with `taxRate: 0`. `disputed_amount` is GROSS by
construction (`raiseDispute` bounds it by `total_amount - amount_paid`, and
`total_amount` is VAT-inclusive), so the whole gross was booked as net.

**Before.** R1,150 invoice (R1,000 + R150 VAT) disputed in full produced a
credit note of subtotal 1,150 / rate 0 / VAT 0 / total 1,150. Approval posted
DR revenue 1,150, CR AR 1,150 — revenue reversed by R150 too much, and R150 of
output VAT already declared never recovered.

**After.** The same dispute produces subtotal 1,000 / rate 15 / VAT 150 / total
1,150, and posts DR revenue 1,000, DR VAT output 150, CR AR 1,150. The TOTAL is
unchanged, so the customer's balance relief is identical. Rate resolution: a
line-scoped dispute takes that line's `tax_rate`; an invoice-scoped dispute
takes the invoice's blended rate (`tax_amount / subtotal`), which is the header
rate on a single-rate invoice and the correct proportion on a mixed one. A
zero-rated or exempt invoice resolves to rate 0 and behaves exactly as before.
VAT is derived from the gross first and the net is the remainder, so
`subtotal + tax_amount` reproduces the gross to the cent.

**Files.**
- `src/modules/accounting/services/ar/disputeCreditSplit.ts` (new) — the pure arithmetic.
- `src/modules/accounting/services/ar/disputeService.ts` — reads the invoice/line VAT treatment and passes the split.
- `src/modules/accounting/services/ar/creditNoteService.ts` — honours an explicit `taxAmount`.
- `src/modules/accounting/types/ar.types.ts` — optional `taxAmount` on `CreditNoteCreateInput`.

**Tests.** `tests/integration/k056-dispute-credit-vat-split.int.test.ts` (1, real DB),
`tests/integration/k056-dispute-credit-vat-split-adjacent.int.test.ts` (6, real DB:
zero-rated, mixed-rate credited in full, line-scoped on each rate, gross that does
not divide cleanly, balanced journal, cross-tenant refusal),
`tests/unit/services/disputeCreditSplit.test.ts` (7, incl. gross preserved across
every cent of 0.01–200.00 at five rates). Mutation-proof: reverting the change
turns 5 of 7 integration assertions RED (see `green.log`).

**Migration / rollback.** None. Revert the commit.

**Historical-data impact.** Every dispute already resolved with credit carries the
gross as net and zero VAT. Read-only detector:

```sql
SELECT cn.company_id, count(*) AS notes, sum(cn.total_amount) AS gross,
       sum(ci.tax_amount / NULLIF(ci.subtotal, 0) * 100) / count(*) AS avg_invoice_rate
FROM credit_notes cn
JOIN customer_invoice_disputes d ON d.credit_note_id = cn.id
JOIN customer_invoices ci ON ci.id = d.customer_invoice_id AND ci.company_id = cn.company_id
WHERE cn.tax_amount = 0 AND cn.total_amount > 0 AND ci.tax_amount > 0
GROUP BY cn.company_id;
```

**Limits.** Existing notes are NOT restated: changing a posted note's split moves
output VAT in the period it was dated, which is a VAT201 correction and needs the
person who files the returns. `disputeService.ts` is 423 lines, over the 300-line
cap — it was 398 before this change; splitting it is out of scope here.
