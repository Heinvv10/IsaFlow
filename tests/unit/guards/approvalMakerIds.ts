/**
 * What migration 1065 says about the author ("maker") ids behind each approval document type, read from its SQL:
 *  - refusedTypes: the types approval_request_decide refuses to an approver whose id is not UUID-shaped;
 *  - authorColumns: per type, every author column approval_document_authors reads, through the functions it calls.
 * Shared by approvalMakerIdCensus.test.ts and tests/integration/w7-aab-approver-id-shape.int.test.ts.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const MIGRATION = readFileSync(resolve(__dirname, '../../../scripts/migrations/sql/1065_ap_ar_actor_columns_text.sql'), 'utf8');

/** The body of a function 1065 creates. Throws when it is not there, so a rename cannot empty the census. */
function body(fn: string): string {
  const m = MIGRATION.match(new RegExp(`CREATE (?:OR REPLACE )?FUNCTION public\\.${fn}\\([\\s\\S]*?AS \\$\\$([\\s\\S]*?)\\$\\$;`));
  if (!m) throw new Error(`1065 does not create ${fn}`);
  return m[1]!;
}

export function refusedTypes(): string[] {
  const m = body('approval_request_decide').match(/document_type IN \(([^)]*)\)\s+AND v_decided_by !~/);
  if (!m) throw new Error('approval_request_decide has no id-shape refusal');
  return [...m[1]!.matchAll(/'(\w+)'/g)].map((x) => x[1]!).sort();
}

const branches = (): Map<string, string> => new Map(
  [...body('approval_document_authors_pre_payroll_951').matchAll(/^ {4}WHEN '(\w+)' THEN \(([\s\S]*?)^ {4}\)/gm)].map((m) => [m[1]!, m[2]!]));

/** `table.column` for each author column `sql` reads, itself or through the author functions it calls. */
function readsOf(sql: string, byType: Map<string, string>): Set<string> {
  const out = new Set<string>();
  for (const [, table, alias] of sql.matchAll(/(?:FROM|JOIN) public\.(\w+) (\w+)/g)) {
    for (const [, col] of sql.matchAll(new RegExp(`\\b${alias}\\.(created_by|prepared_by|content_authors|bank_details_setters)\\b`, 'g'))) {
      out.add(`${table}.${col}`);
    }
  }
  if (sql.includes('approval_supplier_payment_authors(')) readsOf(body('approval_supplier_payment_authors'), byType).forEach((c) => out.add(c));
  for (const [, type] of sql.matchAll(/approval_document_authors\([^,()]+, '(\w+)'/g)) readsOf(byType.get(type!)!, byType).forEach((c) => out.add(c));
  return out;
}

/** document type -> the author columns its author list is read from. */
export function authorColumns(): Map<string, string[]> {
  const byType = branches();
  const out = new Map([...byType].map(([type, sql]) => [type, [...readsOf(sql, byType)].sort()]));
  out.set('pay_run', [...readsOf(body('approval_document_authors'), new Map())].sort());
  return out;
}

/** Author columns that are still uuid after 1065 (checked against the database by the integration suite). */
export const UUID_AUTHOR_COLUMNS = ['customer_quotes.created_by', 'customer_sales_orders.created_by', 'gl_journal_entries.created_by'];
