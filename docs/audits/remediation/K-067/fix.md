# K-067 — EFT fixed-width builders reject over-long values instead of truncating

**Trigger.** Any EFT payment or batch whose value is wider than its fixed-width
field: an amount ≥ R10,000,000.00 (11 cent digits), a 12+ digit account number,
a 7+ digit branch code, a name over 30 characters, or a reference over the
format's width (20 Standard Bank, 12 FNB/ABSA/Nedbank).

**Before.** `padLeft` was
`s.length > length ? s.substring(s.length - length) : s.padStart(length, '0')`
— it kept the LAST `length` characters, and `padRight` kept the first
`length`. R1,000,000,000.00 (100000000000 cents) was written into the 11-digit
amount field as `00000000000`; the account `9876543210123` was written as
`76543210123`. Nothing upstream bounded any field: `validateEFTBatch` checked
only non-empty and amount > 0, and never called `validateBankAccount`.

**After.** `padLeft`/`padRight` throw `EFTFieldOverflowError` (named field,
value, max length) rather than write a partial value, so no builder can emit a
figure that is not the figure approved. `validateEFTBatch` reports the same
conditions as batch errors — per payment and for the header — and now also runs
`validateBankAccount` on the header and on every beneficiary, plus the trailer's
payment-count and batch-total widths. It takes an optional bank so the narrower
FNB/ABSA/Nedbank reference width is enforced; Capitec is comma-delimited and is
not length-constrained.

**Files.** `src/modules/accounting/services/ap/eftFieldFormat.ts` (new: error,
padLeft/padRight, per-format widths), `eftValidation.ts` (new: extracted
`validateBankAccount` + `validateEFTBatch`, both re-exported from `eftService`),
`eftService.ts` (imports the utilities, names every field it writes; the 300-line
limit is why the two helpers are separate files).

**Tests.** `tests/unit/eft/k067-eft-padleft-truncation.test.ts` (3, the
validator's RED test, its two truncation assertions rewritten to assert the
named error — see red.log for the original), `k067-eft-field-limits.test.ts`
(25: one per field, exact-fit accepted, malformed branch code, per-format
reference width, Capitec unconstrained, all four fixed-width generators),
`eft-generation.test.ts` (2 assertions that pinned the truncation updated).
Full unit suite recorded in green.log.

**Migration / rollback.** None. Revert the commit.

**Historical-data impact.** Nil. The only caller
(`pages/api/accounting/eft-generate.ts`) read `sp.amount`, a column
`supplier_payments` does not have, so every export failed validation with
"Amount must be greater than zero" and no EFT file was ever produced through it
(see R-028, fixed in the following commit). No emitted file can carry a
truncated figure. No impact SQL applies: no table stores generated EFT content.

**Limits.** Rejecting turns a silently wrong file into a failed export — the
intended trade. Capitec's delimited format is unvalidated for embedded commas;
that is a separate concern, not touched here.
