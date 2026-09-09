# Cash domain refusal regression evidence

Exact base df0c8af8d, owner invoice_evidence. Owned new cashDomainRefusals.int.test.ts and this plan only. Existing gate behavior appears present; the confirmed gap is missing actual PostgreSQL acceptance, not a presumed source defect.

Reconciled void: create direct supplier payment with real allocated invoice, independent process approval, actual posted journal and settlement. Model existing reconciled status in synthetic database, obtain fresh independent void approval, then require the exact reconciliation-domain error from the shared writer. Compare payment/invoice/allocations/journals/control effects/events and approval remains unconsumed. No bank child or invented kernel permit; does not claim actual UI bank reconciliation transition coverage.

Foreign bank: otherwise valid owned payment with explicit owned bank first admits independent approval. Replace with existing foreign bank account while requester belongs to both companies. Fresh approval preparation and prior-approved execution must report owned-account failure, preserving all financial/control state. This proves refusal is not an earlier missing-context/approval/source issue.

Tests first; no source edits planned absent confirmed failure. Run dedicated actual PostgreSQL under root lease, independently review named commit before integration. Root retains complete cash integration, migrations and transport responsibility.

## Actual verification

Test-first commit6fbb4c478. PG46852 terminal0: both dedicated tests pass (`cash-domain-refusals-pg.log`,817ms total). Actual log shows real payment journal creation/posting and supplier processing followed by exact voidSupplierPaymentInner reconciliation refusal. Foreign bank owned-account refusal reached both approval preparation and shared processing. Poolclosed and DBlease returned to root.

This closes missing regression evidence; it did not reproduce a new implementation defect, and no source behavior was changed. No source type-check needed for this test-only change; repository TS excludes integration tests. Independent named review requested6fbb4c478 vsdf0c8af8d. Complete cash integration and final integrated acceptance remain root-owned.
