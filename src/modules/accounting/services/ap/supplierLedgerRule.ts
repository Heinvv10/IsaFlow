/**
 * What we owe a supplier, as at a date: ONE rule for the statement page, the supplier ledger report, the statement given
 * to connected assistants, the supplier balances list and the aged report's netting. It follows the creditors account:
 *
 *   - a bill counts unless it is a draft, awaiting approval or cancelled (the ageing's rule);
 *   - a payment counts once it is PROCESSED. An approved one is named apart ("approved, not yet paid");
 *   - a credit note counts in full when approved or applied: its journal takes the whole note off the account;
 *   - a payment or credit note cancelled later, or a bill deleted later, stays until the date of its journal's reversal,
 *     which is then its own line. So a balance as at an earlier date never changes afterwards. Reversed on or before its
 *     own date, it was never owed or paid and no line is shown. The date is the LAST reversal in the journal's chain.
 *
 * A cancelled BILL is not held to the reversal date yet: cancelling clears the bill's journal link.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { documentInPopulation } from '../shared/documentPopulation';
import { documentInLedgerAsAtFragment } from '../shared/softDeleteLedgerPresence';

export type SupplierDocumentKind = 'invoice' | 'credit_note' | 'payment';

export interface SupplierDocument {
  kind: SupplierDocumentKind;
  id: string;
  supplierId: string;
  date: string;
  /** The document's own number; `reference` is the payer's reference where a payment has one. */
  number: string;
  reference: string;
  description: string;
  status: string;
  isRefund: boolean;
  totalCents: number;
  /** What this document moves what we owe by: a bill up, a payment or note down (a refund up). */
  effectCents: number;
  createdAt: Date | string | null;
  /** 'counts', 'reversed' (counts from its date to its reversal's) or 'no' (never owed or paid as at the date). */
  standing: 'counts' | 'reversed' | 'no';
  reversedOn: string | null;
}

export interface SupplierMovement {
  document: SupplierDocument;
  date: string;
  /** The reversal of a document that stood until then. */
  reversal: boolean;
  cents: number;
}

const PROCESSED = ['processed', 'reconciled', 'paid'];
const LIVE_NOTE = ['approved', 'partially_applied', 'applied'];
const ORDER: Record<SupplierDocumentKind, number> = { invoice: 0, credit_note: 1, payment: 2 };
const cents = (amount: unknown): number => Math.round(Number(amount) * 100);

type RuleAlias = 'si' | 'sp' | 'cn';

/** The journal that carries a document. A payment made in a batch has none of its own: the batch's journal pays it. */
const journalOf = (alias: RuleAlias): string => (alias === 'sp'
  ? `COALESCE(sp.gl_journal_entry_id, (SELECT b.gl_journal_entry_id FROM supplier_payment_batches b
        WHERE b.id = sp.batch_id AND b.company_id = $1::UUID))`
  : `${alias}.gl_journal_entry_id`);

/**
 * SQL for the date a journal finally left the ledger: the last reversal in its chain, or NULL. A journal reversed by
 * hand and re-instated before its document was voided stands until the void's own reversal. $1 is the company, the
 * journal must be dated on or before $2; `seed` picks it (`je`) and is this module's own text, never input.
 */
const finallyReversedOn = (seed: string): string => `(WITH RECURSIVE chain AS (
    SELECT je.id, je.entry_date, 0 AS depth FROM gl_journal_entries je
     WHERE ${seed} AND je.company_id = $1::UUID AND je.status = 'posted' AND je.entry_date <= $2::DATE
    UNION ALL
    SELECT r.id, r.entry_date, c.depth + 1 FROM chain c
      JOIN gl_journal_entries r ON r.reversal_of_id = c.id AND r.company_id = $1::UUID AND r.status = 'posted'
     WHERE c.depth < 64)
  SELECT MAX(entry_date) FILTER (WHERE depth > 0) FROM chain)`;

/** The date the alias's journal finally left the ledger, or NULL. `alias` is one of this module's own literals. */
export function reversedOnExpr(alias: RuleAlias, companyId: string, asAt: string) {
  return sql.unsafe(`to_char(${finallyReversedOn(`je.id = ${journalOf(alias)}`)}, 'YYYY-MM-DD')`, [companyId, asAt]);
}

/**
 * TRUE for a cancelled payment or credit note that still stood as at `asAt`: its journal was reversed after that date.
 * For the aged report's netting, whose bills have already had such a document's amount put back on them.
 */
export function stoodCancelledExpr(alias: 'sp' | 'cn', companyId: string, asAt: string) {
  return sql.unsafe(
    `(${alias}.status = 'cancelled' AND ${finallyReversedOn(`je.id = ${journalOf(alias)}`)} > $2::DATE)`,
    [companyId, asAt],
  );
}

const standingOf = (counts: boolean, cancelled: boolean, date: string, reversedOn: string | null): SupplierDocument['standing'] => {
  if (counts) return 'counts';
  return cancelled && reversedOn !== null && reversedOn > date ? 'reversed' : 'no';
};

function document(kind: SupplierDocumentKind, r: DbRow, totalCents: number, effectCents: number, standing: SupplierDocument['standing']): SupplierDocument {
  return {
    kind, id: String(r.id), supplierId: String(r.supplier_id), date: String(r.date),
    number: String(r.number ?? ''), reference: String(r.reference ?? r.number ?? ''), description: String(r.description ?? ''),
    status: String(r.status ?? ''), isRefund: r.payment_method === 'refund', totalCents, effectCents,
    createdAt: (r.created_at as Date | string | null) ?? null, standing, reversedOn: (r.reversed_on as string | null) ?? null,
  };
}

/** Every bill, payment and supplier credit note dated on or before `asAt`, of one supplier or (null) of all. */
export async function fetchSupplierDocuments(companyId: string, asAt: string, supplierId: string | null): Promise<SupplierDocument[]> {
  const [bills, payments, notes] = (await Promise.all([
    sql`
      SELECT si.id, si.supplier_id, si.invoice_number AS number, to_char(si.invoice_date, 'YYYY-MM-DD') AS date,
             si.total_amount, si.status, si.notes AS description, si.created_at, si.deleted_at IS NOT NULL AS deleted,
             ${documentInLedgerAsAtFragment('si', asAt, companyId)} AS present,
             ${reversedOnExpr('si', companyId, asAt)} AS reversed_on
        FROM supplier_invoices si
       WHERE si.company_id = ${companyId}::UUID AND (${supplierId}::UUID IS NULL OR si.supplier_id = ${supplierId}::UUID)
         AND si.invoice_date <= ${asAt}::DATE`,
    sql`
      SELECT sp.id, sp.supplier_id, sp.payment_number AS number, sp.reference, to_char(sp.payment_date, 'YYYY-MM-DD') AS date,
             sp.total_amount, sp.status, sp.description, sp.payment_method, sp.created_at,
             ${reversedOnExpr('sp', companyId, asAt)} AS reversed_on
        FROM supplier_payments sp
       WHERE sp.company_id = ${companyId}::UUID AND (${supplierId}::UUID IS NULL OR sp.supplier_id = ${supplierId}::UUID)
         AND sp.payment_date <= ${asAt}::DATE`,
    sql`
      SELECT cn.id, cn.supplier_id, cn.credit_note_number AS number, to_char(cn.credit_date, 'YYYY-MM-DD') AS date,
             cn.total_amount, cn.status, cn.reason AS description, cn.created_at,
             ${reversedOnExpr('cn', companyId, asAt)} AS reversed_on
        FROM credit_notes cn
       WHERE cn.company_id = ${companyId}::UUID AND cn.type = 'supplier' AND cn.supplier_id IS NOT NULL
         AND (${supplierId}::UUID IS NULL OR cn.supplier_id = ${supplierId}::UUID) AND cn.credit_date <= ${asAt}::DATE`,
  ])) as DbRow[][];

  const documents: SupplierDocument[] = [];
  for (const r of bills!) {
    const inPopulation = documentInPopulation(r.status as string | null);
    // A deleted bill the ledger no longer carries: it stood until its reversal. One never posted, or reversed on or
    // before its own date, never stood: it is not on the statement at all.
    const gone = r.present !== true;
    if (gone && !(r.deleted === true && inPopulation && r.reversed_on != null && String(r.reversed_on) > String(r.date))) continue;
    const total = cents(r.total_amount);
    documents.push(document('invoice', r, total, total,
      standingOf(!gone && inPopulation, gone, String(r.date), (r.reversed_on as string | null) ?? null)));
  }
  for (const r of payments!) {
    const total = cents(r.total_amount);
    documents.push(document('payment', r, total, -total, standingOf(PROCESSED.includes(String(r.status)),
      r.status === 'cancelled', String(r.date), (r.reversed_on as string | null) ?? null)));
  }
  for (const r of notes!) {
    const status = String(r.status);
    const total = cents(r.total_amount);
    documents.push(document('credit_note', r, total, -total, standingOf(LIVE_NOTE.includes(status),
      status === 'cancelled', String(r.date), (r.reversed_on as string | null) ?? null)));
  }
  return documents;
}

/** The lines that make up what we owe as at `asAt`, in date order: within a day bills, credit notes, payments, reversals. */
export function supplierMovements(documents: readonly SupplierDocument[], asAt: string): SupplierMovement[] {
  const movements: SupplierMovement[] = [];
  for (const document of documents) {
    if (document.standing === 'no') continue;
    movements.push({ document, date: document.date, reversal: false, cents: document.effectCents });
    if (document.standing === 'reversed' && document.reversedOn! <= asAt) {
      movements.push({ document, date: document.reversedOn!, reversal: true, cents: -document.effectCents });
    }
  }
  return movements.sort((a, b) => a.date.localeCompare(b.date)
    || Number(a.reversal) - Number(b.reversal) || ORDER[a.document.kind] - ORDER[b.document.kind]
    || a.document.id.localeCompare(b.document.id));
}

/**
 * A line's amounts, a rise in what we owe in `up` and a fall in `down`. A refund keeps its negative sign in the column
 * a payment uses; a reversal takes the column that shows it as a positive figure.
 */
export function movementColumns(m: SupplierMovement): { up: number; down: number } {
  const raises = m.reversal ? m.cents > 0 : m.document.kind === 'invoice';
  return raises ? { up: m.cents / 100, down: 0 } : { up: 0, down: -m.cents / 100 };
}

/** Approved payments not yet processed: outside what is owed, shown beside it. */
export function approvedNotPaidCents(documents: readonly SupplierDocument[]): number {
  return documents.reduce((sum, d) => sum + (d.kind === 'payment' && d.status === 'approved' ? d.totalCents : 0), 0);
}

export function reversalLabel(document: SupplierDocument): string {
  if (document.kind === 'invoice') return 'Bill deleted';
  return document.kind === 'payment' ? 'Payment reversed' : 'Credit note cancelled';
}
