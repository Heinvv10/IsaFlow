/**
 * Reading entity_changes (migration 888) — the per-entity timeline and the
 * company-wide feed. Runs as the request's app_user, so RLS
 * (entity_changes_read) already binds the tenant and the reader's role; the
 * `types` filter states the same rule for the caller (entityChangeTypes.ts)
 * so a narrower reader asks only for what they may see. Newest first, paged
 * by an opaque cursor: the last change's id, resolved to its (recorded_at, id)
 * position among the same changes this reader may page through — `seq` and
 * `txid` are platform-wide counters, which app_user cannot even read (breaker
 * #696 R3). A cursor that does not resolve is refused (EntityChangeCursorError),
 * never answered as an empty "end of history". Sensitive values come back
 * masked (entityChangeMasking.ts).
 */
import { sql } from '@/lib/neon';
import { changeFields } from './entityChangeMasking';
import { COMPANY_DEFAULT_TERMS_KEY } from '../../shared/paymentTerms';
import type { Channel, EntityChangePage, EntityChangeView, EntityType } from './entityChangeTypes';

export interface EntityChangeRow {
  id: string;
  entity_type: EntityType;
  entity_id: string;
  op: 'create' | 'update' | 'delete';
  changed: string[];
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  actor: string;
  actor_name: string | null;
  subject_name: string | null;
  channel: Channel;
  impersonator: string | null;
  recorded_at: Date | string;
}

export interface ListEntityChangesOptions {
  /** The types this reader may see (mayReadType); never empty. */
  types: readonly EntityType[];
  entityType?: EntityType;
  entityId?: string;
  /** payroll_bank_detail only: every row of this employee's bank details, retired ones too (a change retires a row and inserts a new id). */
  employeeId?: string;
  /** Only changes older than this change id (the previous page's nextCursor). */
  before?: string;
  /** Only changes recorded after this instant (an audit snapshot's taken_at). */
  since?: string;
  limit?: number;
}

export const MAX_PAGE = 100;

/** A `before` cursor that is not a change this reader could page through (another company, entity or type; unknown). */
export class EntityChangeCursorError extends Error {
  constructor() {
    super('This page cursor is not a change in this history; start again from the newest page.');
    this.name = 'EntityChangeCursorError';
  }
}

const nameOf = (p: Record<string, unknown> | null, key: string): string | null => {
  const v = p?.[key];
  return typeof v === 'string' && v.trim() !== '' ? v : null;
};

/** What the entity was called, from what the change recorded of it. */
export function entityLabel(type: EntityType, row: Pick<EntityChangeRow, 'before' | 'after' | 'subject_name'>): string | null {
  const p = row.after ?? row.before;
  switch (type) {
    case 'gl_account': {
      const code = nameOf(p, 'account_code');
      const name = nameOf(p, 'account_name');
      return [code, name].filter(Boolean).join(' ') || null;
    }
    case 'payroll_employee':
      return [nameOf(p, 'first_name'), nameOf(p, 'last_name')].filter(Boolean).join(' ') || nameOf(p, 'employee_number');
    case 'company_user':
      return row.subject_name ?? nameOf(p, 'user_id');
    case 'company_user_permission':
      return [row.subject_name ?? nameOf(p, 'user_id'), nameOf(p, 'module_key')].filter(Boolean).join(' · ') || null;
    case 'company_invitation':
      return nameOf(p, 'email');
    case 'approval_enforcement':
      return nameOf(p, 'document_type');
    case 'payroll_bank_detail':
      return nameOf(p, 'bank_name');
    case 'company_setting': {
      const key = nameOf(p, 'key');
      return key === COMPANY_DEFAULT_TERMS_KEY ? 'Default payment terms' : key; // the key is the only tracked one today
    }
    case 'supplier_invoice':
    case 'customer_invoice':
      return nameOf(p, 'invoice_number');
    default:
      return nameOf(p, 'name');
  }
}

export function toView(row: EntityChangeRow, reveal = false): EntityChangeView {
  return {
    id: row.id,
    entityType: row.entity_type,
    entityId: row.entity_id,
    entityLabel: entityLabel(row.entity_type, row),
    op: row.op,
    fields: changeFields(row.entity_type, row.changed, row.before, row.after, reveal),
    actor: row.actor,
    actorName: row.actor_name,
    channel: row.channel,
    impersonator: row.impersonator,
    recordedAt: row.recorded_at instanceof Date ? row.recorded_at.toISOString() : String(row.recorded_at),
  };
}

/**
 * The rows of entity_changes for this company, with the actor's and (for a
 * member or permission) the subject's name — names resolve only for current
 * members (approval_company_member_name); a script's 'db:<role>' has none.
 */
export async function selectEntityChanges(companyId: string, opts: {
  types: readonly EntityType[]; entityType?: EntityType; entityId?: string; employeeId?: string; before?: string; changeId?: string; since?: string;
  limit: number;
}): Promise<EntityChangeRow[]> {
  return (await sql`
    SELECT ec.id, ec.entity_type, ec.entity_id, ec.op, ec.changed, ec.before, ec.after,
           ec.actor, ec.channel, ec.impersonator, ec.recorded_at,
           CASE WHEN ec.actor LIKE 'db:%' THEN NULL
                ELSE public.approval_company_member_name(ec.company_id, ec.actor) END AS actor_name,
           CASE WHEN ec.entity_type IN ('company_user', 'company_user_permission')
                THEN public.approval_company_member_name(ec.company_id, COALESCE(ec.after, ec.before) ->> 'user_id')
           END AS subject_name
    FROM entity_changes ec
    WHERE ec.company_id = ${companyId}::UUID
      AND ec.entity_type = ANY(${[...opts.types]}::TEXT[])
      AND (${opts.entityType ?? null}::TEXT IS NULL OR ec.entity_type = ${opts.entityType ?? null}::TEXT)
      AND (${opts.entityId ?? null}::UUID IS NULL OR ec.entity_id = ${opts.entityId ?? null}::UUID)
      AND (${opts.employeeId ?? null}::TEXT IS NULL OR lower(COALESCE(ec.after, ec.before) ->> 'employee_id') = lower(${opts.employeeId ?? null}::TEXT))
      AND (${opts.changeId ?? null}::UUID IS NULL OR ec.id = ${opts.changeId ?? null}::UUID)
      AND (${opts.since ?? null}::TIMESTAMPTZ IS NULL OR ec.recorded_at > ${opts.since ?? null}::TIMESTAMPTZ)
      AND (${opts.before ?? null}::UUID IS NULL OR (ec.recorded_at, ec.id) < (
        SELECT b.recorded_at, b.id FROM entity_changes b WHERE b.id = ${opts.before ?? null}::UUID AND b.company_id = ${companyId}::UUID))
    ORDER BY ec.recorded_at DESC, ec.id DESC
    LIMIT ${opts.limit}
  `) as EntityChangeRow[];
}

export async function listEntityChanges(companyId: string, opts: ListEntityChangesOptions): Promise<EntityChangePage> {
  if (opts.types.length === 0) return { items: [], nextCursor: null };
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), MAX_PAGE);
  if (opts.before) {
    // The cursor must be one of the very changes this query pages through (RLS applies too).
    const [hit] = await selectEntityChanges(companyId, { ...opts, before: undefined, changeId: opts.before, limit: 1 });
    if (!hit) throw new EntityChangeCursorError();
  }
  const rows = await selectEntityChanges(companyId, { ...opts, limit: limit + 1 });
  const page = rows.slice(0, limit);
  return {
    items: page.map((r) => toView(r)),
    nextCursor: rows.length > limit ? page[page.length - 1]!.id : null,
  };
}

/**
 * The work terms (migration 967), the superset of TS-b's and HD's: tax status, pay basis, hours and rates decide how PAYE, UIF, SDL and ETI are
 * taken (TS-b), and what an hourly or daily line was priced and judged on hangs on them (HD). Any change after calculation counts, for any
 * employee. The employment type feeds the director check and the hours warning.
 */
const WORK_TERMS = ['tax_status', 'pay_basis', 'hours_per_week', 'hours_per_day', 'hourly_rate', 'daily_rate', 'employment_type', 'eti_id_document', 'date_of_birth', 'id_number', 'psp_entity_type'];
/** The payroll_employees columns whose change after calculation sends a pay run back for recalculation. */
const PAYROLL_TERMS = [
  'end_date', 'termination_reason', 'termination_notice_period_days', 'termination_served_notice_days',
  'termination_severance_weeks_per_year', 'termination_include_leave_payout', 's18a_receipt_held',
  ...WORK_TERMS,
];
/** The termination details: they count only for an employee whose end date is on or before the run's last day. */
const TERMINATION_TERMS = PAYROLL_TERMS.filter(t => t.startsWith('termination_'));

/** Whether this caller may read the company's change history; callers fail closed on false. */
async function mayReadEntityChanges(companyId: string): Promise<boolean> {
  // The privilege on every column read below (app_user holds column grants only, so a table-level check would say no;
  // migration_admin bypasses RLS but holds none), AND either an RLS bypass or the 888 policy's own terms for this
  // company: the request's company and a payroll-reading role.
  const access = (await sql`
    SELECT (
      has_column_privilege(current_user, 'public.entity_changes', 'company_id', 'SELECT')
      AND has_column_privilege(current_user, 'public.entity_changes', 'entity_type', 'SELECT')
      AND has_column_privilege(current_user, 'public.entity_changes', 'entity_id', 'SELECT')
      AND has_column_privilege(current_user, 'public.entity_changes', 'changed', 'SELECT')
      AND has_column_privilege(current_user, 'public.entity_changes', 'before', 'SELECT')
      AND has_column_privilege(current_user, 'public.entity_changes', 'after', 'SELECT')
      AND has_column_privilege(current_user, 'public.entity_changes', 'recorded_at', 'SELECT')
    ) AND (
      COALESCE((SELECT r.rolsuper OR r.rolbypassrls FROM pg_catalog.pg_roles r WHERE r.rolname = current_user), false)
      -- The 888 policy is written for app_user: any other role fails closed. The CASE only guarantees the company-role
      -- lookup is not EVALUATED for a non-member; Postgres still checks permissions on everything the statement names
      -- while planning it, so a role without USAGE on schema app (or EXECUTE on the functions) gets permission denied:
      -- an error, which refuses the approval too, not null.
      OR CASE WHEN pg_has_role(current_user, 'app_user', 'MEMBER')
        THEN COALESCE(public.company_member_actor_role(${companyId}::uuid) IN ('owner', 'admin', 'manager'), false)
             AND ${companyId}::uuid IS NOT DISTINCT FROM app.current_company_id()
        ELSE false END
    ) AS can_read
  `) as Array<{ can_read: boolean }>;
  return access[0]?.can_read === true;
}

/**
 * For the payroll approval gate (payrollRunRecalcGate): the employees among `employeeIds` whose end date,
 * termination details or s18A receipt tick changed after run `runId` was calculated (both stamps compared in SQL: the capture's
 * clock_timestamp() against the run's calculated_at). An end-date change counts only when the earlier of the old and
 * the new date (empty = no end) is on or before the run's last day; a termination-detail change only for an employee
 * whose end date is on or before it; an s18A receipt tick or a work term (tax status, pay basis, hours, rates, employment type) always. NULL when this caller may not read the history: without SELECT on the columns
 * read (migration_admin has none), or neither bypassing RLS nor app_user (a member of it) acting as an owner / admin /
 * manager of the request's company.
 * The gate then fails closed rather than read "no change".
 */
export async function payrollTermsChangedSinceCalculation(
  companyId: string, runId: string, employeeIds: string[],
): Promise<string[] | null> {
  if (!(await mayReadEntityChanges(companyId))) return null;
  if (employeeIds.length === 0) return [];
  const rows = (await sql`
    SELECT DISTINCT c.entity_id
    FROM entity_changes c
    JOIN payroll_run_headers h ON h.id = ${runId}::uuid AND h.company_id = c.company_id
    CROSS JOIN LATERAL (
      -- The run's own last day (wave 6 FQc; a monthly regular run's is its month end, migration 999a).
      SELECT h.period_end AS last_day
    ) p
    WHERE c.company_id = ${companyId}::uuid AND c.entity_type = 'payroll_employee'
      AND c.entity_id = ANY(${employeeIds}::uuid[])
      AND c.recorded_at > h.calculated_at
      AND c.changed && ${PAYROLL_TERMS}::text[]
      AND (
        -- An empty end date is no end (infinity): the change counts when the earlier of the two is in or before the run.
        ('end_date' = ANY(c.changed) AND LEAST(
          COALESCE((c.before->>'end_date')::date, 'infinity'::date),
          COALESCE((c.after->>'end_date')::date, 'infinity'::date)) <= p.last_day)
        OR (c.changed && ${TERMINATION_TERMS}::text[]
          AND c.after->>'end_date' IS NOT NULL AND (c.after->>'end_date')::date <= p.last_day)
        -- The s18A receipt tick moves PAYE and SDL for any employee, in either direction.
        OR 's18a_receipt_held' = ANY(c.changed)
        -- The work terms (TS-b: tax status, pay basis, hours and rates; HD: a line's hours, price and ETI hang on them) and the employment type
        -- the director check and the hours warning read.
        OR c.changed && ${WORK_TERMS}::text[]
      )
  `) as Array<{ entity_id: string }>;
  return rows.map((r) => String(r.entity_id));
}

/**
 * For "Link again" (#1662): whether the employee's ID or passport number changed after `since` (a timestamptz as text,
 * against the capture's clock_timestamp()). True too when this caller may not read the history.
 */
export async function payrollIdentityChangedSince(companyId: string, employeeId: string, since: string): Promise<boolean> {
  if (!(await mayReadEntityChanges(companyId))) return true;
  const rows = (await sql`
    SELECT 1 FROM entity_changes c
    WHERE c.company_id = ${companyId}::uuid AND c.entity_type = 'payroll_employee' AND c.entity_id = ${employeeId}::uuid
      AND c.recorded_at > ${since}::timestamptz AND c.changed && ARRAY['id_number', 'passport_number']::text[]
    LIMIT 1
  `) as unknown[];
  return rows.length > 0;
}
