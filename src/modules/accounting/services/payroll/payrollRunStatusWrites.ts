/**
 * The pay run status writers (wave 7 AD1, W6 part 1; migration 1063). Every application write of
 * payroll_run_headers.status / approval_history, and both header DELETEs, goes through one reviewed SECURITY DEFINER
 * per transition, which re-checks in SQL the caller (signed-in owner / admin / manager of the session company), the
 * actor it names and the transition's state rule before it writes. The services judge everything first, as before;
 * the definer is the second, independent check. AD2 then revokes app_user's direct UPDATE of the two columns.
 *
 * SQLSTATEs the definers raise (1063): PR001 forged caller, company or actor; PR002 role; PR003 the run is not this
 * company's or not in the state the transition starts from. A caller that had a "no row" answer before maps PR003
 * back onto it (isRunStateRefusal); PR002 is a 403 (isRunCallerRefusal); PR001 is a fault (500), which rolls the
 * request back.
 */
import { sql } from '@/lib/neon';
import type { DbRow, TxSql } from '@/lib/neon';

type Db = typeof sql | TxSql;

/** A calculation's totals, as saveCalculatedRunTotals (payrollRunLock) hands them to payroll_run_set_calculated. */
export interface CalculatedRunTotals {
  gross: number; paye: number; uif: number; sdl: number; eti: number; net: number; employeeCount: number;
}

/** The definer refused the transition's state rule (1063 PR003). */
export function isRunStateRefusal(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'PR003';
}

/**
 * The definer refused the caller's role (1063 PR002): the signed-in user is no longer an owner, admin or manager of the
 * company (demoted after withAuth read the membership). Answered 403 by respondToUnhandledError
 * (lib/apiRunKindUnsupported#respondIfPayrollRunRoleRefused). PR001 (a foreign company or actor) is not mapped: every
 * app path takes both from the session that set the GUCs, so it is a fault (500, rolled back).
 */
export function isRunCallerRefusal(err: unknown): err is Error & { code: 'PR002' } {
  return err instanceof Error && (err as { code?: unknown }).code === 'PR002';
}

/** draft | calculated -> calculated (payroll_run_set_calculated). */
export async function writeRunCalculated(
  companyId: string, runId: string, t: CalculatedRunTotals, preparedBy: string | null, calculationVersion: number,
): Promise<DbRow> {
  const rows = (await sql`
    SELECT * FROM public.payroll_run_set_calculated(${companyId}::uuid, ${runId}::uuid, ${t.gross}::numeric,
      ${t.paye}::numeric, ${t.uif}::numeric, ${t.sdl}::numeric, ${t.eti}::numeric, ${t.net}::numeric,
      ${t.employeeCount}::integer, ${preparedBy}::text, ${calculationVersion}::integer)
  `) as DbRow[];
  return rows[0]!;
}

/** draft | calculated (or approved with no journal) -> approved (payroll_run_approve). */
export async function writeRunApproved(companyId: string, runId: string, approvedBy: string, planHash: string): Promise<DbRow> {
  const rows = (await sql`
    SELECT * FROM public.payroll_run_approve(${companyId}::uuid, ${runId}::uuid, ${approvedBy}::text, ${planHash}::text)
  `) as DbRow[];
  return rows[0]!;
}

/** approved -> calculated, the approval it ends added to approval_history (payroll_run_reopen). */
export async function writeRunReopened(companyId: string, runId: string): Promise<DbRow> {
  const rows = (await sql`SELECT * FROM public.payroll_run_reopen(${companyId}::uuid, ${runId}::uuid)`) as DbRow[];
  return rows[0]!;
}

/** approved -> paid (payroll_run_mark_paid); 1053's trigger stamps paid_at and paid_by. */
export async function writeRunPaid(
  companyId: string, runId: string, paidBy: string, reference: string | null, paidOn: string,
): Promise<DbRow> {
  const rows = (await sql`
    SELECT paid_at, paid_by, paid_reference, paid_on::text AS paid_on
      FROM public.payroll_run_mark_paid(${companyId}::uuid, ${runId}::uuid, ${paidBy}::text, ${reference}::text, ${paidOn}::date)
  `) as DbRow[];
  return rows[0]!;
}

/** An off-cycle draft | calculated run, never approved, lines removed -> cancelled (payroll_run_cancel_off_cycle). */
export async function writeOffCycleCancelled(tx: Db, companyId: string, runId: string, cancelledBy: string): Promise<DbRow> {
  const rows = (await tx`
    SELECT * FROM public.payroll_run_cancel_off_cycle(${companyId}::uuid, ${runId}::uuid, ${cancelledBy}::text)
  `) as DbRow[];
  return rows[0]!;
}

/** An off-cycle bonus draft | calculated run, lines removed -> draft (payroll_run_reset_off_cycle_draft). */
export async function writeOffCycleBackToDraft(tx: Db, companyId: string, runId: string): Promise<void> {
  await tx`SELECT 1 FROM public.payroll_run_reset_off_cycle_draft(${companyId}::uuid, ${runId}::uuid)`;
}

/** A draft never calculated, approved or put up for approval is deleted (payroll_run_delete_draft). */
export async function deleteDraftRunHeader(companyId: string, runId: string): Promise<void> {
  await sql`SELECT public.payroll_run_delete_draft(${companyId}::uuid, ${runId}::uuid)`;
}

/** A calculated regular run with no approval evidence, its dependents gone, is deleted (payroll_run_cancel_regular). */
export async function deleteCancelledRegularRunHeader(tx: Db, companyId: string, runId: string): Promise<void> {
  await tx`SELECT public.payroll_run_cancel_regular(${companyId}::uuid, ${runId}::uuid)`;
}
