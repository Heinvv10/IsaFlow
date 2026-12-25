/**
 * What we owe a supplier, as at a date: ONE rule for the statement page, the supplier ledger report, the statement given
 * to connected assistants, the supplier balances list and the aged report's netting. It follows the creditors account:
 *
 *   - a bill counts unless it is a draft, awaiting approval or cancelled (the ageing's rule);
 *   - a payment counts once it is PROCESSED. An approved one is named apart ("approved, not yet paid");
 *   - a credit note counts in full when approved or applied: its journal takes the whole note off the account;
 *   - and each of these, or one cancelled or deleted since, counts on a date only while its journal STANDS: an odd number
 *     of entries in the chain dated on or before it. Every change is its own line, so a balance as at an earlier date
 *     does not move when a journal is reversed later. One with no journal counts by its status;
 *   - a CANCELLED payment or note counts only if its journal was reversed at some time: one cancelled with its journal
 *     never reversed stays off, and party_ledger_check names it.
 *
 * A cancelled BILL is not held to its journal yet: cancelling clears the bill's journal link.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { documentInPopulation } from '../shared/documentPopulation';
import { journalReversalDatesSql } from '../shared/softDeleteLedgerPresence';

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
  /** Cancelled or deleted: it is on the account only where its journal still stands. */
  voided: boolean;
  /** When it starts and stops counting, in turn, up to the as-at date. Empty = never on the account. */
  changes: string[];
}

export interface SupplierMovement {
  document: SupplierDocument;
  date: string;
  /** It stops counting here; false where it starts to. */
  reversal: boolean;
  cents: number;
}

export const PROCESSED = ['processed', 'reconciled', 'paid'];
export const LIVE_NOTE = ['approved', 'partially_applied', 'applied'];
const ORDER: Record<SupplierDocumentKind, number> = { invoice: 0, credit_note: 1, payment: 2 };
const cents = (amount: unknown): number => Math.round(Number(amount) * 100);

type RuleAlias = 'si' | 'sp' | 'cn';

/** The journal that carries a document. A payment made in a batch has none of its own: the batch's journal pays it. */
const journalOf = (alias: RuleAlias): string => (alias === 'sp'
  ? `COALESCE(sp.gl_journal_entry_id, (SELECT b.gl_journal_entry_id FROM supplier_payment_batches b
        WHERE b.id = sp.batch_id AND b.company_id = $1::UUID))`
  : `${alias}.gl_journal_entry_id`);

/** The reversal dates of the alias's journal (journalReversalDatesSql). `alias` is a literal of ours. */
export function reversalDatesExpr(alias: RuleAlias, companyId: string, asAt: string) {
  return sql.unsafe(journalReversalDatesSql(journalOf(alias)), [companyId, asAt]);
}

/**
 * TRUE for a supplier payment or credit note on the account as at `asAt`, by the same rule, for the aged report's
 * netting. Its bills already carry a cancelled document's amount again, so one that stood then is netted back off.
 */
export function onAccountExpr(alias: 'sp' | 'cn', companyId: string, asAt: string) {
  const live = (alias === 'sp' ? PROCESSED : LIVE_NOTE).map((status) => `'${status}'`).join(', ');
  return sql.unsafe(
    `(${alias}.status IN (${live}, 'cancelled') AND (SELECT CASE WHEN c.dates IS NULL THEN ${alias}.status <> 'cancelled'
        ELSE (${alias}.status <> 'cancelled' OR cardinality(c.dates) > 0)
             AND (SELECT COUNT(*) FROM unnest(c.dates) AS r(day) WHERE r.day::date <= $2::date) % 2 = 0 END
        FROM (SELECT ${journalReversalDatesSql(journalOf(alias))} AS dates) c))`,
    [companyId, asAt],
  );
}

/**
 * The dates, up to `asAt`, on which a document dated `date` starts and stops counting. Two rules on where this differs
 * from what a status alone would say:
 *   1. A cancelled payment or note whose journal was never reversed does not appear as paid; `party_ledger_check` flags
 *      it with the amount (the one deliberate difference from the creditors account).
 *   2. A live document whose journal was reversed comes off from that date; `party_ledger_check` names it as active with
 *      a reversed journal, with its number and amount.
 */
function changesOf(date: string, reversals: readonly string[], asAt: string): string[] {
  const dates = reversals.filter((d) => d <= asAt);
  const changes: string[] = [];
  for (const day of [date, ...[...new Set(dates)].filter((d) => d > date).sort()]) {
    const stands = dates.filter((d) => d <= day).length % 2 === 0;
    if (stands !== (changes.length % 2 === 1)) changes.push(day);
  }
  return changes;
}

/** `live` and `voided` are both false for a document its status keeps off the account (a draft, an approved payment). */
function document(kind: SupplierDocumentKind, r: DbRow, totalCents: number, effectCents: number, live: boolean, voided: boolean, asAt: string): SupplierDocument {
  const date = String(r.date);
  // Null = no posted journal. A cancelled or deleted document needs one to have been on the account at all, and a
  // cancelled payment or note also a reversal of it.
  const reversals = (r.reversals as string[] | null) ?? null;
  const stood = voided && reversals !== null && (kind === 'invoice' || reversals.length > 0);
  return {
    kind, id: String(r.id), supplierId: String(r.supplier_id), date,
    number: String(r.number ?? ''), reference: String(r.reference ?? r.number ?? ''), description: String(r.description ?? ''),
    status: String(r.status ?? ''), isRefund: r.payment_method === 'refund', totalCents, effectCents,
    createdAt: (r.created_at as Date | string | null) ?? null, voided,
    changes: live || stood ? changesOf(date, reversals ?? [], asAt) : [],
  };
}

/** Every bill, payment and supplier credit note dated on or before `asAt`, of one supplier or (null) of all. */
export async function fetchSupplierDocuments(companyId: string, asAt: string, supplierId: string | null): Promise<SupplierDocument[]> {
  const [bills, payments, notes] = (await Promise.all([
    sql`
      SELECT si.id, si.supplier_id, si.invoice_number AS number, to_char(si.invoice_date, 'YYYY-MM-DD') AS date,
             si.total_amount, si.status, si.notes AS description, si.created_at, si.deleted_at IS NOT NULL AS deleted,
             ${reversalDatesExpr('si', companyId, asAt)} AS reversals
        FROM supplier_invoices si
       WHERE si.company_id = ${companyId}::UUID AND (${supplierId}::UUID IS NULL OR si.supplier_id = ${supplierId}::UUID)
         AND si.invoice_date <= ${asAt}::DATE`,
    sql`
      SELECT sp.id, sp.supplier_id, sp.payment_number AS number, sp.reference, to_char(sp.payment_date, 'YYYY-MM-DD') AS date,
             sp.total_amount, sp.status, sp.description, sp.payment_method, sp.created_at,
             ${reversalDatesExpr('sp', companyId, asAt)} AS reversals
        FROM supplier_payments sp
       WHERE sp.company_id = ${companyId}::UUID AND (${supplierId}::UUID IS NULL OR sp.supplier_id = ${supplierId}::UUID)
         AND sp.payment_date <= ${asAt}::DATE`,
    sql`
      SELECT cn.id, cn.supplier_id, cn.credit_note_number AS number, to_char(cn.credit_date, 'YYYY-MM-DD') AS date,
             cn.total_amount, cn.status, cn.reason AS description, cn.created_at,
             ${reversalDatesExpr('cn', companyId, asAt)} AS reversals
        FROM credit_notes cn
       WHERE cn.company_id = ${companyId}::UUID AND cn.type = 'supplier' AND cn.supplier_id IS NOT NULL
         AND (${supplierId}::UUID IS NULL OR cn.supplier_id = ${supplierId}::UUID) AND cn.credit_date <= ${asAt}::DATE`,
  ])) as DbRow[][];

  const documents: SupplierDocument[] = [];
  for (const r of bills!) {
    const inPopulation = documentInPopulation(r.status as string | null);
    const deleted = r.deleted === true;
    const total = cents(r.total_amount);
    const bill = document('invoice', r, total, total, inPopulation && !deleted, inPopulation && deleted, asAt);
    // A deleted bill that was never on the account is not on the statement at all.
    if (!deleted || bill.changes.length > 0) documents.push(bill);
  }
  for (const r of payments!) {
    const total = cents(r.total_amount);
    documents.push(document('payment', r, total, -total, PROCESSED.includes(String(r.status)), r.status === 'cancelled', asAt));
  }
  for (const r of notes!) {
    const total = cents(r.total_amount);
    documents.push(document('credit_note', r, total, -total, LIVE_NOTE.includes(String(r.status)), r.status === 'cancelled', asAt));
  }
  return documents;
}

/** The lines that make up what we owe, in date order: within a day bills, credit notes, payments, reversals. */
export function supplierMovements(documents: readonly SupplierDocument[]): SupplierMovement[] {
  const movements: SupplierMovement[] = [];
  for (const document of documents) {
    document.changes.forEach((date, i) => {
      const reversal = i % 2 === 1;
      movements.push({ document, date, reversal, cents: reversal ? -document.effectCents : document.effectCents });
    });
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

const NOUN: Record<SupplierDocumentKind, string> = { invoice: 'Bill', credit_note: 'Credit note', payment: 'Payment' };
const VOID_LABEL: Record<SupplierDocumentKind, string> = { invoice: 'Bill deleted', credit_note: 'Credit note cancelled', payment: 'Payment reversed' };

/** What a line that is not the document itself says it is; null for the document's own line. */
export function changeLabel(m: SupplierMovement): string | null {
  const { kind, voided, changes, date } = m.document;
  if (!m.reversal) return m.date > date ? `${NOUN[kind]} re-instated` : null;
  return voided && m.date === changes[changes.length - 1] ? VOID_LABEL[kind] : `${NOUN[kind]} reversed`;
}
