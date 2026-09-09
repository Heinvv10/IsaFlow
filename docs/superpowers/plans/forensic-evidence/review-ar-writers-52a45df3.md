# Independent AR writer review: 52a45df3

Named scope: `52a45df3` against `6a864620`, the 35-file writer/route/test change, with named dependency reads of AR material, journal controls and invoice status recomputation. No AR author-tree edits or reviewer database run. Author's 13 PostgreSQL/93 unit checks do not cover the two traces below.

## P1: existing journal pointer is accepted without a valid invoice posting receipt

`src/modules/accounting/services/ar/customerInvoiceFinancialEffect.ts:18` returns any non-null journal pointer before posting/relationship checks. The approval writer accepts draft, pending_approval and approved states. `runArControlled` only attempts the defensive receipt lookup when no approvalId was supplied; a fresh supplied independent approval therefore reaches the unsafe early return. Materialization observes an owned linked journal but does not enforce its invoice source linkage, active posted state or matching monetary receipt.

Seed a pending/draft invoice linked to a draft, reversed or unrelated same-tenant journal; request/decide the current approval and execute with its ID. The effect can report approved and record a posting receipt without a valid posted AR journal. Do not trust a pointer simply because an approver reviewed the current material. Validate existing linkage and a matching owned posted receipt in the financial effect, or refuse adoption pending an explicit reconciliation process. Add actual PostgreSQL regression for all malformed-link variants, including supplied approval.

## P1: manual credit application can consume credit against a cancelled or unposted invoice

`creditNoteApplicationControl.ts:10-25` checks party identity but not target posting/status eligibility. `arCreditMaterial` likewise derives application from current customer/currency/outstanding without requiring an active posted target journal. `creditNoteCancelService.ts:155-181` then updates any matching customer invoice's amount_paid and marks the credit applied. `recomputeInvoiceStatus` deliberately preserves cancelled/draft states, so it does not repair/refuse this misuse.

An approved unapplied customer credit can be prepared/approved/applied to a cancelled invoice retaining positive gross total and zero amount_paid, or to a draft/unposted invoice. This consumes valid customer credit without reducing a valid posted receivable. Require current eligible posted target/source-journal state under the existing locks in preparation/material and before effect, with replay handled explicitly. Add actual PostgreSQL cancelled, draft, missing/reversed-journal target regressions proving no amount, credit status, effect or history mutation.

Both findings are confirmed committed-source control-flow gaps; reviewer did not claim live PostgreSQL reproduction. Sent directly to AR author and root for RED reproduction and repair. Re-review is required before integration. Full MCP/UI workflows and remaining direct-bank/import/draft-event gaps remain programme work, not proof from this checkpoint.
