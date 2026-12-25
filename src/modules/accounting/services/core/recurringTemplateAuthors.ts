/**
 * The authors of a recurring transaction template (R-035): its creator and every
 * stamped editor (`content_authors`, migration 865), company-scoped, read as
 * lower-case text and de-duplicated. One query for the two readers that union a
 * template's authors into what it mints: the generated journal
 * (gl/manualJournalAuthors) and the generated customer invoice
 * (ar/customerInvoiceUpstreamAuthors).
 *
 * Read as text, so the same SQL runs whether the columns are uuid/uuid[],
 * VARCHAR or, after AAb's migration 1065, TEXT/text[]. A NULL author is dropped.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/types/db';

export async function recurringTransactionTemplateAuthors(companyId: string, templateId: string): Promise<string[]> {
  const rows = (await sql`
    SELECT lower(a) AS author FROM recurring_transaction_templates t, unnest(t.content_authors::TEXT[] || ARRAY[t.created_by::TEXT]) a
    WHERE t.id = ${templateId}::UUID AND t.company_id = ${companyId}::UUID
      AND a IS NOT NULL
  `) as DbRow[];
  return [...new Set(rows.map((r) => r.author).filter((a): a is string => typeof a === 'string'))];
}
