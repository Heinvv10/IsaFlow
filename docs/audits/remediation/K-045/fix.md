# K-045 — fix

**Trigger.** `verifyEntityOwnership` unioned `sage_supplier_invoices` — the Sage migration staging
table — but never `supplier_invoices`, the live AP bill table that `entity_type = 'supplier_invoice'`
refers to everywhere else. A migrated bill resolved; a natively captured one did not.

**Before.** Uploading a document against a real bill was refused at `documents.ts:118`, the
per-document read at `:179`, and `listEntityDocuments` answered `entity_not_found` — so an existing
bill showed no documents either.
**After.** One company-scoped `UNION ALL SELECT 1 FROM supplier_invoices WHERE id = ... AND
company_id = ...` branch, alongside the Sage one, which stays (migrated bills still live there).

**Files.** `src/modules/accounting/services/core/documentStorageService.ts` (one branch, plus the
comment saying why both tables are unioned).

**Tests.** `tests/integration/k-045-documents-supplier-invoice-ownership.int.test.ts` — 4 tests,
real Postgres (disposable fixture), all passing: a live bill is recognised while the customer-invoice
control on the same call still is; `listEntityDocuments` returns ok for it; another company's bill is
refused in both directions and its listing still says `entity_not_found`; an id in no parent table is
refused. Mutation-proof (`green.log`): removing the branch turns 2 tests red, and dropping its
`company_id` predicate turns the cross-tenant test red.

**Migration.** None. **Rollback.** Revert the commit; no schema or data change.

**Historical-data impact.** None — the check only ever refused. The loss is documents never attached.
Any pre-existing row that bypassed the check:
```sql
SELECT count(*) FROM procurement_documents pd
JOIN supplier_invoices si ON si.id = pd.entity_id
WHERE pd.entity_type = 'supplier_invoice';
```

**Limits.** `autoLinkSupplierInvoice` still reads only `sage_supplier_invoices`, so auto-linking a
natively captured bill remains a separate, non-blocking gap. The widened set is company-scoped
exactly like its siblings, so tenant reach is unchanged.
