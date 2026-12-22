/**
 * Recurring Invoice Service
 * Phase 1 Sage Alignment: Auto-generate customer invoices on schedule
 */

import { sql } from '@/lib/neon';
import { UUID_RE } from '@/lib/validation';
import { fmtDate } from '@/lib/fmtDate';
import type { DbRow } from '@/lib/neon';
import { log } from '@/lib/logger';
import { RecurringInvoiceTemplateError } from './recurringInvoiceTemplate';
import { RecurringInvoiceLockTimeoutError } from './recurringInvoiceLock';
import { validateCreateDates } from './recurringInvoiceEdit';
import { priceRecurringLines } from './recurringInvoiceLineVat';
import { assertCustomerInCompany } from '../core/contactDirectoryService';
import type {
  RecurringInvoice,
  RecurringInvoiceCreateInput,
} from '../../types/ar.types';

type Row = DbRow;

export async function getRecurringInvoices(companyId: string, filters?: {
  status?: string;
  clientId?: string;
  /** One template by id (the edit page's read: never limited to the first page of the list). */
  id?: string;
  limit?: number;
  offset?: number;
}): Promise<{ items: RecurringInvoice[]; total: number }> {
  const limit = filters?.limit || 50;
  const offset = filters?.offset || 0;
  let rows: Row[];
  let countRows: Row[];

  if (filters?.id !== undefined) {
    const id = filters.id;
    // A value that is not a uuid is no template (not a 22P02 500).
    rows = UUID_RE.test(id) ? (await sql`
      SELECT ri.*, c.name AS client_name
      FROM recurring_invoices ri LEFT JOIN customers c ON c.id = ri.client_id AND c.company_id = ri.company_id
      WHERE ri.company_id = ${companyId} AND ri.id = ${id}::UUID
    `) as Row[] : [];
    return { items: rows.map(mapRow), total: rows.length };
  }
  if (filters?.clientId) {
    rows = (await sql`
      SELECT ri.*, c.name AS client_name
      FROM recurring_invoices ri LEFT JOIN customers c ON c.id = ri.client_id AND c.company_id = ri.company_id
      WHERE ri.company_id = ${companyId} AND ri.client_id = ${filters.clientId}::UUID
      ORDER BY ri.created_at DESC LIMIT ${limit} OFFSET ${offset}
    `) as Row[];
    countRows = (await sql`
      SELECT COUNT(*) AS cnt FROM recurring_invoices
      WHERE company_id = ${companyId} AND client_id = ${filters.clientId}::UUID
    `) as Row[];
  } else if (filters?.status) {
    rows = (await sql`
      SELECT ri.*, c.name AS client_name
      FROM recurring_invoices ri LEFT JOIN customers c ON c.id = ri.client_id AND c.company_id = ri.company_id
      WHERE ri.company_id = ${companyId} AND ri.status = ${filters.status}
      ORDER BY ri.created_at DESC LIMIT ${limit} OFFSET ${offset}
    `) as Row[];
    countRows = (await sql`
      SELECT COUNT(*) AS cnt FROM recurring_invoices WHERE company_id = ${companyId} AND status = ${filters.status}
    `) as Row[];
  } else {
    rows = (await sql`
      SELECT ri.*, c.name AS client_name
      FROM recurring_invoices ri LEFT JOIN customers c ON c.id = ri.client_id AND c.company_id = ri.company_id
      WHERE ri.company_id = ${companyId}
      ORDER BY ri.created_at DESC LIMIT ${limit} OFFSET ${offset}
    `) as Row[];
    countRows = (await sql`SELECT COUNT(*) AS cnt FROM recurring_invoices WHERE company_id = ${companyId}`) as Row[];
  }

  return { items: rows.map(mapRow), total: Number(countRows[0]?.cnt || 0) };
}

export async function createRecurringInvoice(companyId: string, 
  input: RecurringInvoiceCreateInput,
  userId: string
): Promise<RecurringInvoice> {
  // Strict dates, End Date not before the next run: POST used to take anything the
  // SQL cast accepted, which is where legacy rows with End Date < next run came from.
  const dates = validateCreateDates(input);

  // R-067: the runner re-mints an invoice from this template EVERY period, so
  // a foreign client_id accepted here becomes a recurring cross-tenant document.
  await assertCustomerInCompany(companyId, input.clientId);

  // Migration 1068 (recurringInvoiceLineVat): every line typed and priced at the first run date, the invoice contract's
  // rules (vatType per line, or the legacy taxRate: the standard rate or 0), W1 line checks first. Refused before any write.
  const priced = await priceRecurringLines(companyId, {
    clientId: input.clientId, date: dates.nextRunDate, lines: input.lineItems, taxRate: input.taxRate, amountsAre: input.amountsAre, noVat: input.noVat,
  });

  const rows = (await sql`
    INSERT INTO recurring_invoices (
      company_id, template_name, client_id, project_id, frequency, next_run_date,
      end_date, description, line_items, subtotal, tax_rate, tax_amount,
      total_amount, amounts_are, payment_terms, created_by, content_authors
    ) VALUES (
      ${companyId}, ${input.templateName}, ${input.clientId}::UUID,
      ${input.projectId || null}, ${input.frequency}, ${dates.nextRunDate},
      ${dates.endDate}, ${input.description || null},
      ${JSON.stringify(priced.lineItems)}::JSONB, ${priced.subtotal}, ${priced.taxRate},
      ${priced.tax}, ${priced.total}, ${priced.amountsAre}, ${input.paymentTerms || null}, ${userId},
      ARRAY[${userId}::UUID]
    ) RETURNING *
  `) as Row[];

  log.info('Created recurring invoice', { id: rows[0]?.id }, 'accounting');
  return mapRow(rows[0]!);
}

export async function updateRecurringStatus(companyId: string,
  id: string,
  status: 'paused' | 'active' | 'cancelled'
): Promise<void> {
  const result = (await sql`UPDATE recurring_invoices SET status = ${status} WHERE id = ${id} AND company_id = ${companyId} RETURNING id`) as Row[];
  if (result.length === 0) throw new Error(`Recurring invoice not found: ${id}`);
  log.info('Updated recurring invoice status', { id, status }, 'accounting');
}

export { RecurringInvoiceTemplateError, RecurringInvoiceLockTimeoutError };

// Generation lives in recurringInvoiceRun.ts (split for the 300-line cap when
// R-035 PR4 taught it to hold a gated invoice for approval); re-exported so
// every caller keeps this one import surface.
export {
  RecurringInvoiceNotDueError, generateInvoiceFromRecurring, runRecurringInvoice, type RecurringInvoiceRun,
} from './recurringInvoiceRun';

function mapRow(row: Row): RecurringInvoice {
  return {
    id: String(row.id),
    templateName: String(row.template_name),
    clientId: String(row.client_id),
    projectId: row.project_id ? String(row.project_id) : undefined,
    frequency: String(row.frequency) as RecurringInvoice['frequency'],
    nextRunDate: fmtDate(row.next_run_date),
    endDate: row.end_date ? fmtDate(row.end_date) : undefined,
    lastRunDate: row.last_run_date ? fmtDate(row.last_run_date) : undefined,
    runCount: Number(row.run_count),
    status: String(row.status) as RecurringInvoice['status'],
    description: row.description ? String(row.description) : undefined,
    lineItems: Array.isArray(row.line_items) ? row.line_items as RecurringInvoice['lineItems'] : JSON.parse(typeof row.line_items === 'string' ? row.line_items : '[]'),
    subtotal: Number(row.subtotal),
    taxRate: Number(row.tax_rate),
    amountsAre: row.amounts_are === 'inclusive' || row.amounts_are === 'exclusive' ? row.amounts_are : null,
    version: Number(row.version ?? 1),
    taxAmount: Number(row.tax_amount),
    totalAmount: Number(row.total_amount),
    paymentTerms: row.payment_terms ? String(row.payment_terms) : undefined,
    createdBy: String(row.created_by),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    clientName: row.client_name ? String(row.client_name) : undefined,
  };
}
