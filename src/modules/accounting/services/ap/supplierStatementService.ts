/**
 * The supplier side of a statement of account: what we owe one supplier, and
 * the documents that got us there.
 *
 * What counts, and when, is `./supplierLedgerRule` (shared with the statement
 * page, the ledger report, the balances list and the aged netting). What does
 * not count is named in `excluded` with its amount rather than dropped in
 * silence — 56 draft supplier payments sit on these books.
 *
 * SIGN CONVENTION. This is a payable, so it runs the other way to the customer
 * statement: an invoice CREDITS the balance (we owe more), a payment DEBITS it
 * (we owe less), and a positive closing balance means we owe the supplier.
 *
 * Do not confuse this with `supplier_statement_reconciliations`, which compares
 * a statement the SUPPLIER sent us against our own ledger. This builds ours.
 */

import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { classifyStatementInvoice } from '../shared/statementInvoiceExclusion';
import { RunningBalance, toMoney } from '@/lib/money/decimalSum';
import {
  LIVE_NOTE, PROCESSED, approvedNotPaidCents, fetchSupplierDocuments, movementColumns, changeLabel, supplierMovements, type SupplierDocument,
} from './supplierLedgerRule';
import { documentInPopulation } from '../shared/documentPopulation';
import { countSupplierStatementLines } from './supplierStatementUniverse';

type Row = DbRow;

export interface SupplierStatementTransaction {
  /** The bill / payment / credit note row behind this line — lets a caller join it to the document. */
  documentId?: string;
  date: string;
  /**
   * `'refund'` (migration 681) is cash the supplier sent BACK. It rides in the
   * same `debit` column as a payment, NEGATIVE, because that is exactly what it
   * is — a payment of minus this amount. The running balance therefore RISES by
   * it, which is right: the company owes the supplier again. It is typed
   * separately so a reader is never asked to work that out from a sign.
   */
  /** `'reversal'`: a payment, note or bill undone on this date; the line it undoes stands above it. */
  type: 'invoice' | 'payment' | 'credit_note' | 'refund' | 'reversal';
  reference: string;
  /** Reduces what we owe. */
  debit: number;
  /** Increases what we owe. */
  credit: number;
  /** What we owe after this line. */
  balance: number;
}

export interface SupplierStatementExclusion {
  id: string;
  reason: string;
  detail?: string;
  amount?: number;
  documentNumber?: string;
}

export interface SupplierStatementPayload {
  supplier: { id: string; name: string; email: string | null };
  /** Date of the EARLIEST transaction found, not a rolling window. */
  fromDate: string;
  toDate: string;
  transactions: SupplierStatementTransaction[];
  excluded: SupplierStatementExclusion[];
  universeTotal: number;
  summary: {
    totalInvoiced: number;
    totalPaid: number;
    totalCredits: number;
    /** Positive means we owe the supplier. */
    balance: number;
    /** Approved payments not yet processed: not taken off the balance. */
    approvedNotPaid: number;
  };
  /** MAX(created_at) across the documents consumed, ISO-8601, or null. */
  postedThrough: string | null;
}

function maxIso(values: Array<unknown>): string | null {
  const iso = values
    .filter((v) => v != null)
    .map((v) => new Date(String(v)).toISOString())
    .sort();
  return iso.length > 0 ? iso[iso.length - 1]! : null;
}

function exclusionOf(d: SupplierDocument): SupplierStatementExclusion {
  const named = { id: d.id, amount: toMoney(d.totalCents / 100), documentNumber: d.number };
  // Its status would count it: only its journal keeps it off.
  const live = d.kind === 'invoice' ? documentInPopulation(d.status)
    : (d.kind === 'payment' ? PROCESSED : LIVE_NOTE).includes(d.status);
  if (live && !d.voided) return { ...named, reason: 'journal_reversed', detail: 'Its journal was reversed, so it is not in the accounts.' };
  if (d.kind === 'invoice') {
    return classifyStatementInvoice({ id: d.id, status: d.status, total_amount: d.totalCents / 100, invoice_number: d.number }, 'Bill')!;
  }
  if (d.kind === 'payment') {
    return { ...named, reason: 'payment_not_processed', detail: `Payment is '${d.status}'; it settles nothing until it is processed.` };
  }
  return { ...named, reason: 'credit_note_not_live', detail: `Credit note is '${d.status}'; only approved and applied notes reduce what we owe.` };
}

/** Returns null when the supplier is not in this company — never a distinct reply. */

export async function fetchSupplierStatementData(
  companyId: string,
  supplierId: string,
  asAtDate: string,
): Promise<SupplierStatementPayload | null> {
  const supplierRows = (await sql`
    SELECT id, name, email
    FROM suppliers
    WHERE id = ${supplierId}::UUID AND company_id = ${companyId}::UUID
  `) as Row[];
  if (supplierRows.length === 0) return null;
  const supplier = supplierRows[0]!;

  const [documents, universeTotal] = await Promise.all([
    fetchSupplierDocuments(companyId, asAtDate, supplierId),
    countSupplierStatementLines(companyId, supplierId, asAtDate),
  ]);
  const movements = supplierMovements(documents);

  const running = new RunningBalance(0);
  const totalInvoiced = new RunningBalance(0);
  const totalPaid = new RunningBalance(0);
  const totalCredits = new RunningBalance(0);
  const transactions: SupplierStatementTransaction[] = movements.map((m) => {
    const { up, down } = movementColumns(m);
    const d = m.document;
    const label = changeLabel(m);
    // A reversal takes its document's total with it and a re-instatement puts it back, so each total is what stands.
    const total = d.kind === 'invoice' ? totalInvoiced : d.kind === 'payment' ? totalPaid : totalCredits;
    total.add(toMoney((d.kind === 'invoice' ? m.cents : -m.cents) / 100));
    running.add(up);
    return {
      documentId: d.id,
      date: m.date,
      // A refund by its METHOD, never by the sign of the amount.
      type: m.reversal ? 'reversal' : d.isRefund ? 'refund' : d.kind,
      reference: label ? `${label}: ${d.number}` : d.number,
      debit: toMoney(down),
      credit: toMoney(up),
      balance: running.subtract(down),
    };
  });

  const excluded = documents.filter((d) => d.changes.length === 0).map(exclusionOf);

  return {
    supplier: {
      id: String(supplier.id),
      name: String(supplier.name),
      email: supplier.email ? String(supplier.email) : null,
    },
    fromDate: transactions[0]?.date ?? asAtDate,
    toDate: asAtDate,
    transactions,
    excluded,
    // What `transactions` and `excluded` must add up to, counted by its own query rather than from either of them.
    universeTotal,
    summary: {
      totalInvoiced: totalInvoiced.value(),
      totalPaid: totalPaid.value(),
      totalCredits: totalCredits.value(),
      balance: running.value(),
      approvedNotPaid: toMoney(approvedNotPaidCents(documents) / 100),
    },
    postedThrough: maxIso(documents.map((d) => d.createdAt)),
  };
}
