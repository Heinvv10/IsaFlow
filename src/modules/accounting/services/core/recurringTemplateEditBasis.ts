/**
 * What a recurring transaction template edit must be based on, checked under the template's row lock before anything is
 * written (#2049). The edit form sends every field back, the next run date included. Refusing is done here, by the new
 * code only: the database (migration 1075) just moves the version, so the release before it keeps saving.
 *
 *   version    the template's `version`, moved by every change of the row, a run included: an edit naming an older one
 *              would restore what was loaded then: RECURRING_TEMPLATE_EDIT_CONFLICT. An edit with no version, from a page
 *              loaded before this release or an API caller: RECURRING_TEMPLATE_PAGE_OUTDATED.
 *   isActive   alone, a pause or a resume, is never refused on version, sent or not: it sends no figure back, and a run since
 *              the list was loaded must not stop someone stopping the billing.
 *   anchorDay  a chosen day of the month must be one the resulting template can have.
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
  name?: string;
  nextRunDate?: string | null;
  templateData?: Record<string, unknown>;
  frequency?: string;
  anchorDay?: number | null;
  isActive?: boolean;
  autoPost?: boolean;
}

export async function assertTemplateEditBasis(companyId: string, id: string, updates: TemplateEditBasis): Promise<void> {
  const pauseOrResume = Object.entries(updates).every(([k, v]) => k === 'isActive' || k === 'version' || v === undefined);
  if (pauseOrResume) return;

  const version = updates.version ?? null;
  if (version === null) {
    throw new RecurringTemplateEditConflict('RECURRING_TEMPLATE_PAGE_OUTDATED',
      'Nothing was saved: this edit does not say which version of the template it changes. Reload the page (or read the '
      + 'template again) to see its next run date, then make your change again. Copy anything you typed first.');
  }

  const rows = (await sql`
    SELECT version, next_run_date::TEXT AS date, frequency FROM recurring_transaction_templates
    WHERE id = ${id}::UUID AND company_id = ${companyId} FOR UPDATE
  `) as DbRow[];
  if (!rows[0]) throw new Error('Template not found');
  if (Number(rows[0].version) !== version) {
    // "run or been changed": the change may be a run, another person's save, or the user's own whose answer was lost.
    throw new RecurringTemplateEditConflict('RECURRING_TEMPLATE_EDIT_CONFLICT',
      'Nothing was saved: this template has run or been changed since you opened it. Close this form and open the template '
      + 'again to see its new next run date. Copy anything you typed first: closing the form discards it.');
  }
  if (updates.anchorDay != null) {
    assertRunDay(updates.nextRunDate ?? (rows[0].date as string | null), updates.frequency ?? String(rows[0].frequency), updates.anchorDay);
  }
}
