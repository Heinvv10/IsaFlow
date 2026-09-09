# Independent payment writer review

Named state: `d5685efa`, including original `7405d234`, invoice source repair `d56c9b5c`, and central dispatch/aggregate prerequisites. Reviewer: ar_recovery. Read committed production source with git show; no worker-tree edits, database run, or full CI. Author reports 14 actual PostgreSQL tests and 37 unit tests; those are author evidence, not a reviewer rerun.

## Open source-confirmed findings requiring PostgreSQL reproduction

1. P1: `paymentReleaseFile.ts:15-22` returns the bank artifact after current caller permissions, current source material and exported state checks, but never revalidates the original consumed approval participants or expiry. The dispatcher only renders/discards the file before marking exported; the first actual payload delivery may be this later download. Reproduce exported intent, revoke original approver, then download. Also test original approval expiry before first download. Delegate current participant checks to the shared receipt kernel, and explicitly preserve the release expiry contract. Sent author and root.

2. P1: `apOperationMaterializer.ts:78` refuses a batch child only for void. `supplierPaymentWorkflowService.ts:68-100` accepts an approved batch child for standalone processing, creating an individual auto_supplier_payment journal under supplier_payment.process policy. A batch-specific process approval can therefore be avoided through the child service, breaking the one aggregate journal lifecycle. Reproduce approved batch plus batch-specific approval rule, then direct processSupplierPayment(childId); require refusal before journal/effect. Sent author and root.

## Reviewed behavior

Original stale-invoice omission and settlement-amount findings are repaired: locked current invoice/item/journal/version observations, immutable current release fingerprint, exact receipt-backed settlement totals and AP/bank direction are checked. Preparation fingerprint normalization only subtracts separately proven own settlement. Pure fingerprint extraction removes the previous materializer-to-writer import cycle.

Release preparation seals the owned bounded population and verified banking payload; action parsers reject raw financial instructions. Both REST adapters retain withAuth/error/CSRF wrappers. Legacy raw Netcash submission throws. Enqueue uses shared approval execution and immutable per-payment reservations. Claim checks current requester/approvers, approval expiry, current bound material and exact reservations before a conditional ready-to-attempting transition. The private transport executes only after successful claim COMMIT; unknown/attempting/terminal states cannot retransmit. Acknowledgement uses exact tenant/intent/attempt and records protected change history. Atomic batch posting and child balance history use the parent permit and shared journal posting.

This review does not certify asynchronous job recovery, provider protocol correctness in production, final MCP/UI/REST workflow acceptance, or full integrated CI. Those remain programme work.
