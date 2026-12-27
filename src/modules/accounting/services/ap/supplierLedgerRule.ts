/**
 * Which supplier documents count in what is owed to a supplier: one rule for the supplier ledger report and the
 * supplier statement page, so the two cannot disagree. Each is an expression over the named alias, spliced with
 * sql.unsafe; the as-at date bound and the dated soft-delete test (shared/softDeleteLedgerPresence) stay with each query.
 */
import { documentInPopulationExpr } from '../shared/documentPopulation';

/** supplier_invoices `si`: not a draft, awaiting approval or cancelled (the ageing's rule). */
export const SUPPLIER_BILL_COUNTS = documentInPopulationExpr('si');
/** supplier_payments `sp`. */
export const SUPPLIER_PAYMENT_COUNTS = "sp.status NOT IN ('cancelled', 'draft')";
/** credit_notes `cn`. */
export const SUPPLIER_CREDIT_NOTE_COUNTS = "cn.type = 'supplier' AND cn.status NOT IN ('cancelled', 'draft')";
