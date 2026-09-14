/**
 * The STATUS half of "which payments and credit notes have moved money" — one
 * definition for every surface that settles, rewinds, lists or guards against
 * them. The sibling of documentPopulation (the invoice rule), and built for the
 * same reason: R-059 fixed the invoice rule site by site for three rounds and
 * each round missed a sibling. This rule was re-typed in five spellings across
 * the ageing rewind, the statements, the ledgers, the unapplied-cash reports and
 * the delete guards (R-083) — `NOT IN`, `<>`, `!=`, `IN`, `= ANY` — and every
 * negative spelling silently dropped a NULL status.
 *
 * NULL STATUS. `status` is nullable on customer_payments, supplier_payments and
 * credit_notes, and all three DEFAULT 'draft'. No application writer ever
 * writes NULL, so a NULL is a value someone wrote over the default. This rule
 * reads it the way documentPopulation reads a NULL invoice (Hein confirmed that
 * convention for invoices, R-059): not a draft and not cancelled — so IN FORCE.
 * One convention across documents, payments and credit notes; changing it
 * means changing it HERE and in documentPopulation, together.
 *
 * TWO QUESTIONS, not one:
 *
 *   IN FORCE — has it moved the balance? A customer receipt settles on
 *   confirm; a supplier payment on PROCESS, not on approve (amount_paid moves
 *   in processSupplierPayment and the batch process step; an 'approved' payment
 *   is still pending, which masterDeleteGuards already calls "unprocessed"). A
 *   credit note is in force once approved or applied.
 *
 *   NOT VOIDED — does it still exist as a document? Guards and the cash
 *   reports ask this: a draft receipt allocated to an invoice must still block
 *   deleting that invoice. Only 'cancelled' is void.
 *
 * AN EXPRESSION STRING, like documentInPopulationExpr, so it splices into a
 * WHERE or a CASE: `${sql.unsafe(paymentInForceExpr('cp', 'ar'))}`. It carries no
 * parameter — the alias is one of a fixed set of literals, never input. A JS
 * TWIN of each, for callers that classify rows already in hand, reads the same
 * list, so the two can never drift relative to each other.
 */

export type SettlementSide = 'ar' | 'ap';
/** Every alias a caller of this rule gives its payment or credit-note table. */
export type SettlementAlias = 'cp' | 'sp' | 'p' | 'cn';

/** Statuses that put a payment OUTSIDE the in-force set. The one list both twins read. */
const PAYMENT_NOT_IN_FORCE: Record<SettlementSide, readonly string[]> = {
  ar: ['draft', 'cancelled'],
  ap: ['draft', 'approved', 'cancelled'],
};
/** Statuses that put a credit note OUTSIDE the in-force set. */
const CREDIT_NOTE_NOT_IN_FORCE: readonly string[] = ['draft', 'cancelled'];
const VOID = 'cancelled';

function notIn(alias: SettlementAlias, statuses: readonly string[]): string {
  return `COALESCE(${alias}.status, '') NOT IN (${statuses.map((s) => `'${s}'`).join(', ')})`;
}

/** TRUE when the payment has settled what it is allocated to. */
export function paymentInForceExpr(alias: SettlementAlias, side: SettlementSide): string {
  return notIn(alias, PAYMENT_NOT_IN_FORCE[side]);
}

/** The JS twin of {@link paymentInForceExpr}. */
export function paymentInForce(status: string | null | undefined, side: SettlementSide): boolean {
  return !PAYMENT_NOT_IN_FORCE[side].includes(status ?? '');
}

/** TRUE when the credit note has credited the account. */
export function creditNoteInForceExpr(alias: SettlementAlias): string {
  return notIn(alias, CREDIT_NOTE_NOT_IN_FORCE);
}

/** The JS twin of {@link creditNoteInForceExpr}. */
export function creditNoteInForce(status: string | null | undefined): boolean {
  return !CREDIT_NOTE_NOT_IN_FORCE.includes(status ?? '');
}

/**
 * TRUE when the credit note is in force and has applied nothing — unallocated
 * credit the customer still holds. By amount, not by status: approval records
 * `applied_amount` and sets 'applied' only when it is above zero, so this is
 * exactly `status = 'approved'` for every row a writer produces, and it also
 * reads a NULL-status note by what it did. The caller adds its own "no linked
 * invoice" condition.
 */
export function creditNoteUnallocatedExpr(alias: SettlementAlias): string {
  return `${creditNoteInForceExpr(alias)} AND ${alias}.applied_amount = 0`;
}

/** TRUE unless the payment or credit note has been cancelled — drafts included. */
export function notVoidedExpr(alias: SettlementAlias): string {
  return notIn(alias, [VOID]);
}
