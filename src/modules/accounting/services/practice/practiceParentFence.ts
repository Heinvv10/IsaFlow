/**
 * R-073: the tenant fence for a caller-supplied PRACTICE parent id.
 *
 * Every practice child row carries its own `company_id`, but the FK from the
 * child to its parent (`practice_client_contacts.client_id`,
 * `practice_entry_templates.practice_client_id`, `practice_jobs.practice_client_id`,
 * `practice_clients.client_group_id`, ...) is tenant-agnostic, and an FK check
 * runs outside RLS. So company A could store company B's practice client under
 * its own company_id. The customer twin is `assertCustomerInCompany` (R-067);
 * this is the same fence over the practice parent tables, in one place, so the
 * routes and any future MCP tool share it.
 *
 * Call it BEFORE the first write: withAuth COMMITs a 4xx, so a refusal after a
 * write leaves the write behind.
 *
 * An absent id is not a refusal — every fenced column except
 * `practice_client_contacts.client_id` is nullable, and an update that leaves
 * the column alone passes none.
 *
 * Tenant only, no status or `is_active` filter: an update may keep pointing at
 * an archived client or an inactive category the company already owns. The
 * create paths that also require an active parent (createJob,
 * validateClientCategoryWorkItem) keep their own stricter reads.
 *
 * The read takes a SAVEPOINT: a malformed id raises 22P02, which would abort
 * the request transaction and turn this refusal into 25P02 on the next
 * statement. A malformed id is by definition not this company's, so it is
 * refused; every other error propagates.
 */

import { sql, withSavepoint } from '@/lib/neon';
import type { DbRow } from '@/types/db';

/** The practice tables a child row may name as its parent. Literals, never input. */
export type PracticeParentTable =
  | 'practice_clients'
  | 'practice_client_groups'
  | 'practice_job_categories'
  | 'practice_work_items';

const LABEL: Record<PracticeParentTable, string> = {
  practice_clients: 'Practice client',
  practice_client_groups: 'Client group',
  practice_job_categories: 'Job category',
  practice_work_items: 'Work item',
};

export class PracticeParentNotInCompanyError extends Error {
  readonly code = 'PRACTICE_PARENT_NOT_FOUND';
  constructor(table: PracticeParentTable, id: string) {
    super(`${LABEL[table]} ${id} was not found for this company`);
    this.name = 'PracticeParentNotInCompanyError';
  }
}

/** Sequenced: Postgres shadows a re-declared savepoint name. */
let fenceSeq = 0;

export async function assertPracticeParentInCompany(
  companyId: string,
  table: PracticeParentTable,
  id: string | null | undefined,
): Promise<void> {
  if (!id) return;
  const owned = await withSavepoint(`practice_parent_${++fenceSeq}`, async () => {
    const rows = (await sql.unsafe(
      `SELECT 1 FROM ${table} WHERE id = $1::uuid AND company_id = $2::uuid LIMIT 1`,
      [id, companyId],
    )) as DbRow[];
    return rows.length > 0;
  }).catch((err: unknown) => {
    // 22P02 invalid_text_representation — the id is not even a UUID.
    if ((err as { code?: string }).code === '22P02') return false;
    throw err;
  });
  if (!owned) throw new PracticeParentNotInCompanyError(table, id);
}
