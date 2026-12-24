/**
 * The bills / invoices one bank line's payment paid, each with its lines' CC1 / CC2 / BU (#1657, the line drawer's
 * quick view and, for money in, the remittance list). Read-only. Which documents a line paid is exactly
 * bank/settledDocumentSql's chain (credit notes are left out: they are not paid); its limits apply here too — a
 * gateway receipt journalled to a clearing account is not reached.
 *
 * Tenant scope: the line is read by id AND company_id, and every document, party, line and dimension on company_id.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { SETTLED_DOCUMENTS_MAX, settledEntitiesSql } from './settledDocumentSql';
import { lineDimensionSql, mapLineDimensions, type LineDimensions } from '../shared/documentLineDimensions';

export interface BankLineInvoiceLine {
  id: string;
  description: string;
  amount: number;
  dimensions: LineDimensions;
}

export interface BankLineInvoice {
  type: 'supplier_invoice' | 'customer_invoice';
  id: string;
  number: string;
  partyName: string | null;
  invoiceDate: string | null;
  currency: string;
  total: number;
  /** What THIS bank line's payment(s) applied to it. */
  applied: number;
  /** Still open after every live payment and applied credit note. */
  outstanding: number;
  paymentNumbers: string[];
  /** The line amounts are proven to be before VAT. A scanned bill can hold the printed, VAT-inclusive price. */
  linesExclVat: boolean;
  lines: BankLineInvoiceLine[];
}

export interface BankLineInvoices {
  /** The bank line's signed amount: positive is money received. */
  lineAmount: number;
  invoices: BankLineInvoice[];
  /** More settlements exist than are listed, so the listed amounts do not add up to the whole payment. */
  truncated: boolean;
}

type Head = {
  id: string; party_name: unknown; invoice_date: unknown; currency: unknown;
  subtotal: unknown; tax_amount: unknown; total_amount: unknown;
};

const cents = (v: unknown) => Math.round(Number(v ?? 0) * 100);
/** Proven only when the header adds up with VAT on top of the subtotal, and the lines add up to that subtotal. */
function provenExclVat(h: Head, lines: BankLineInvoiceLine[]): boolean {
  const vat = cents(h.tax_amount);
  return vat > 0 && cents(h.subtotal) + vat === cents(h.total_amount)
    && lines.reduce((sum, l) => sum + cents(l.amount), 0) === cents(h.subtotal);
}

const supplierHeads = async (companyId: string, ids: string[]) => (await sql`
  SELECT si.id, s.name AS party_name, si.invoice_date, COALESCE(si.currency_code, si.currency, 'ZAR') AS currency,
         si.subtotal, si.tax_amount, si.total_amount
    FROM supplier_invoices si
    LEFT JOIN suppliers s ON s.id = si.supplier_id AND s.company_id = si.company_id
   WHERE si.company_id = ${companyId}::UUID AND si.id = ANY(${ids}::UUID[])
`) as Head[];

const customerHeads = async (companyId: string, ids: string[]) => (await sql`
  SELECT ci.id, c.name AS party_name, ci.invoice_date, COALESCE(ci.currency_code, 'ZAR') AS currency,
         ci.subtotal, ci.tax_amount, ci.total_amount
    FROM customer_invoices ci
    LEFT JOIN customers c ON c.id = COALESCE(ci.client_id, ci.customer_id) AND c.company_id = ci.company_id
   WHERE ci.company_id = ${companyId}::UUID AND ci.id = ANY(${ids}::UUID[])
`) as Head[];

async function supplierLines(companyId: string, ids: string[]): Promise<DbRow[]> {
  const d = lineDimensionSql('sii', 'si');
  return (await sql`
    SELECT sii.id, sii.supplier_invoice_id AS invoice_id, sii.description, sii.line_total AS amount, ${sql.unsafe(d.columns)}
      FROM supplier_invoice_items sii
      JOIN supplier_invoices si ON si.id = sii.supplier_invoice_id AND si.company_id = ${companyId}::UUID
      ${sql.unsafe(d.joins)}
     WHERE sii.supplier_invoice_id = ANY(${ids}::UUID[])
     ORDER BY sii.created_at, sii.description, sii.id
  `) as DbRow[];
}

async function customerLines(companyId: string, ids: string[]): Promise<DbRow[]> {
  const d = lineDimensionSql('cii', 'ci');
  return (await sql`
    SELECT cii.id, cii.invoice_id, cii.description, cii.amount, ${sql.unsafe(d.columns)}
      FROM customer_invoice_items cii
      JOIN customer_invoices ci ON ci.id = cii.invoice_id AND ci.company_id = ${companyId}::UUID
      ${sql.unsafe(d.joins)}
     WHERE cii.invoice_id = ANY(${ids}::UUID[])
     ORDER BY cii.line_position NULLS LAST, cii.created_at, cii.id
  `) as DbRow[];
}

/** Null when the line is not this company's (or does not exist). */
export async function getBankLineInvoices(companyId: string, bankTxId: string): Promise<BankLineInvoices | null> {
  const [line] = (await sql`
    SELECT amount FROM bank_transactions WHERE id = ${bankTxId}::UUID AND company_id = ${companyId}::UUID
  `) as DbRow[];
  if (!line) return null;

  // One row per (invoice, payment application).
  const rows = (await sql`
    SELECT se.entity_type, se.entity_id, se.entity_number, se.entity_total, se.applied, se.outstanding, se.payment_number
      FROM bank_transactions bt
     CROSS JOIN LATERAL (${sql.unsafe(settledEntitiesSql('bt', true))}) se
     WHERE bt.id = ${bankTxId}::UUID AND bt.company_id = ${companyId}::UUID AND se.entity_type <> 'credit_note'
     ORDER BY se.entity_number, se.entity_id, se.payment_number
     LIMIT ${SETTLED_DOCUMENTS_MAX + 1}
  `) as DbRow[];
  // One row past the maximum is what says more exist: exactly the maximum is the whole payment.
  const truncated = rows.length > SETTLED_DOCUMENTS_MAX;

  const invoices = new Map<string, BankLineInvoice>();
  for (const r of rows.slice(0, SETTLED_DOCUMENTS_MAX)) {
    const id = String(r.entity_id);
    const inv = invoices.get(id) ?? {
      type: String(r.entity_type) as BankLineInvoice['type'], id, number: String(r.entity_number ?? ''), partyName: null,
      invoiceDate: null, currency: 'ZAR', total: Number(r.entity_total ?? 0), applied: 0,
      outstanding: Math.max(Number(r.outstanding ?? 0), 0), paymentNumbers: [], linesExclVat: false, lines: [],
    };
    inv.applied = Math.round((inv.applied + Number(r.applied ?? 0)) * 100) / 100;
    const payment = r.payment_number == null ? null : String(r.payment_number);
    if (payment && !inv.paymentNumbers.includes(payment)) inv.paymentNumbers.push(payment);
    invoices.set(id, inv);
  }

  const ids = (type: BankLineInvoice['type']) => [...invoices.values()].filter((i) => i.type === type).map((i) => i.id);
  const bills = ids('supplier_invoice');
  const sales = ids('customer_invoice');
  const heads = [
    ...(bills.length ? await supplierHeads(companyId, bills) : []),
    ...(sales.length ? await customerHeads(companyId, sales) : []),
  ];
  for (const h of heads) {
    const inv = invoices.get(String(h.id))!;
    inv.partyName = h.party_name == null ? null : String(h.party_name);
    inv.invoiceDate = h.invoice_date == null ? null : fmtDate(h.invoice_date as Date | string);
    inv.currency = String(h.currency);
  }
  const lines = [
    ...(bills.length ? await supplierLines(companyId, bills) : []),
    ...(sales.length ? await customerLines(companyId, sales) : []),
  ];
  for (const l of lines) {
    invoices.get(String(l.invoice_id))!.lines.push({
      id: String(l.id), description: String(l.description ?? ''), amount: Number(l.amount ?? 0),
      dimensions: mapLineDimensions(l),
    });
  }
  for (const h of heads) {
    const inv = invoices.get(String(h.id))!;
    inv.linesExclVat = provenExclVat(h, inv.lines);
  }
  return { lineAmount: Number(line.amount), invoices: [...invoices.values()], truncated };
}
