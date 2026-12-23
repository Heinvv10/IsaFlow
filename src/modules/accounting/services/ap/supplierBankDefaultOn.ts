/**
 * Supplier bank verification is ON by default for a new company (#1661, migration 1069): every path that creates a
 * company calls this once, in the transaction that created it, beside the MCP connector's default-on
 * (src/lib/mcp/connectorDefault.ts). The SQL function (`supplier_bank_verification_default_on`, SECURITY DEFINER)
 * writes the company's `supplier_bank_details` approval_enforcement row for a company created in the last 10 minutes,
 * never overwrites, never raises and writes no baseline (a new company has no suppliers). It is not callable by
 * app_user; the onboarding wizard path gets it inside create_company_with_owner instead.
 *
 * actorUserId is the new owner, or for an admin-created company (no owner yet) the platform admin who made it. Call it
 * after the actor's users row exists: the switch's audit_log row (which makes a later off-then-on accept nothing)
 * references users and is skipped without one.
 */
import { sql } from '@/lib/neon';
import type { DefaultOnRunner } from '@/lib/mcp/connectorDefault';

export const ENABLE_SUPPLIER_BANK_DEFAULT_SQL =
  'SELECT public.supplier_bank_verification_default_on($1::uuid, $2::text) AS enabled';

/** On the caller's client (tenant provisioning's migration_admin client). True when the row was written. */
export async function enableSupplierBankVerificationDefault(
  client: DefaultOnRunner, companyId: string, actorUserId: string,
): Promise<boolean> {
  const r = await client.query<{ enabled: boolean }>(ENABLE_SUPPLIER_BANK_DEFAULT_SQL, [companyId, actorUserId]);
  return r.rows[0]?.enabled === true;
}

/** On the request `sql` (the admin pool: admin create). True when the row was written. */
export async function enableSupplierBankVerificationDefaultViaSql(companyId: string, actorUserId: string): Promise<boolean> {
  const rows = await sql<{ enabled: boolean }>`
    SELECT public.supplier_bank_verification_default_on(${companyId}::uuid, ${actorUserId}::text) AS enabled
  `;
  return rows[0]?.enabled === true;
}
