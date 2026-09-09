# K-057 — fix

**Trigger.** `generateCreditNotePdf`'s query selected two columns the schema
does not have: `cn.customer_id` (inside `COALESCE(cn.client_id, cn.customer_id)`
— that idiom belongs to `customer_invoices`, not `credit_notes`) and
`u.full_name` (`users` has `first_name` / `last_name`).

**Before.** Postgres raised 42703 at parse time, so every credit-note PDF
request through `pages/api/accounting/credit-note-pdf.ts` returned 500, for
every company, unconditionally. `message.includes('not found')` did not match
`column cn.customer_id does not exist`, so it surfaced as an internal error.

**After.** The customer is joined on `cn.client_id`, and the approver's name is
`NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '')` — NULL when the
note has no approver or the user carries no name, which is what the renderer
already treats as "omit the approval line". Both changed together: fixing one
alone still fails on the other.

**Files.** `src/modules/accounting/services/ar/creditNotePdfBuilder.ts` (query only).

**Tests.** `tests/integration/k057-credit-note-pdf-missing-column.int.test.ts`
(1, real DB) and `tests/integration/k057-credit-note-pdf-adjacent.int.test.ts`
(6, real DB): the approver name reaches the rendered page, the customer is
reached through `client_id`, an unapproved note renders with no approval line, a
user with only `first_name` renders with no stray whitespace, a supplier note
with `client_id` NULL renders, and another tenant's note is not found. jsPDF
writes uncompressed text, so the assertions read the strings out of the buffer
rather than only checking that the query did not throw. Mutation-proof: restoring
either column turns all 7 RED (see `green.log`).

**Migration / rollback.** None. Revert the commit.

**Historical-data impact.** None — a read path that never succeeded wrote no
rows. The impact is operational: no customer has ever received a credit-note PDF
from this route. Blast radius is in Bugsink (IsaFlow, project 1), not the
database.

**Limits.** No route-level test: the handler is a two-line passthrough behind
`withAuth`, and standing up GoTrue for it costs more than it proves. The joins
to `customers` / `suppliers` / `customer_invoices` still carry no
`AND x.company_id = cn.company_id`; the outer `WHERE cn.company_id` fences the
note itself, and adding those predicates is outside this defect — flagged, not
changed.
