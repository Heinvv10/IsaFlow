/**
 * What a recurring transaction template edit must be based on, checked under the template's row lock before anything is
 * written (#2049). The edit form sends every field back, the next run date included.
 *
 *   version    the template's `version` (migration 1072), moved by every change of the row, a run included: an edit naming
 *              an older one would restore what was loaded then: RECURRING_TEMPLATE_EDIT_CONFLICT. An edit that sends a next
 *              run date or template data with no version is a page from before the version:
 *              RECURRING_TEMPLATE_PAGE_OUTDATED. A rename or a pause may leave it out.
 *   anchorDay  a chosen day of the month must be one the resulting next run date can be.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { assertRunDay } from './recurringTemplateSchedule';

export class RecurringTemplateEditConflict extends Error {
  constructor(readonly code: 'RECURRING_TEMPLATE_EDIT_CONFLICT' | 'RECURRING_TEMPLATE_PAGE_OUTDATED', message: string) {
    super(message);
    this.name = 'RecurringTemplateEditConflict';
  }
}

export interface TemplateEditBasis {
  version?: number | null;
  nextRunDate?: string | null;
  templateData?: Record<string, unknown>;
  anchorDay?: number | null;
}

export async function assertTemplateEditBasis(companyId: string, id: string, updates: TemplateEditBasis): Promise<void> {
  const version = updates.version ?? null;
  if (version === null && (updates.nextRunDate != null || updates.templateData != null)) {
    throw new RecurringTemplateEditConflict('RECURRING_TEMPLATE_PAGE_OUTDATED',
      'This page is out of date: reload it, then make your change again.');
  }
  if (version === null && updates.anchorDay == null) return;

  const rows = (await sql`
    SELECT version, next_run_date::TEXT AS date FROM recurring_transaction_templates
    WHERE id = ${id}::UUID AND company_id = ${companyId} FOR UPDATE
  `) as DbRow[];
  if (!rows[0]) throw new Error('Template not found');
  if (version !== null && Number(rows[0].version) !== version) {
    // Neutral: the change may be a run, another person's save, or the user's own save whose answer was lost.
    throw new RecurringTemplateEditConflict('RECURRING_TEMPLATE_EDIT_CONFLICT',
      'This template changed since you opened it (it may have run). Close this form, open the template again and make your change.');
  }
  if (updates.anchorDay != null) {
    assertRunDay(updates.nextRunDate ?? (rows[0].date as string | null), updates.anchorDay);
  }
}
