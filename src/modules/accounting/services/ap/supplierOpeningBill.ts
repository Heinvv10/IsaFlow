/**
 * Whether a bill was brought in as an opening balance. The sign relied on is where its journal came from: the take-on wrote it
 * (`source = 'auto_migration'`, which no person or API can choose), it has no item lines, and apart from the payable leg every
 * leg is on equity. Any other journal on the opening balance
 * equity account is 'unclear' and refused, as is a take-on journal that is not wholly equity. An ordinary bill with a line on another
 * equity account (drawings) is credited like any bill. A bill with no
 * journal is NOT taken for an opening balance: a journal lost through a fault looks the same.
 */
import { sql } from '@/lib/neon';
import { log } from '@/lib/logger';
import { canonicalSubtype } from '../gl/accountSubtypes';
import { getSystemAccount } from '../gl/systemAccountResolver';

export type BillKind = 'posted' | 'opening' | 'unclear';

export interface BillKindRow {
  source?: string | null;
  has_items?: boolean | null;
  gl_account_id: string;
  account_subtype: string | null;
  account_type?: string | null;
}

export function classifyBill(rows: readonly BillKindRow[], roleIds: { payable: string | null; equity: string | null }): BillKind {
  if (rows.length === 0) return 'posted';
  const is = (r: BillKindRow, subtype: string, id: string | null) =>
    canonicalSubtype(r.account_subtype) === subtype || (id !== null && String(r.gl_account_id).toLowerCase() === id.toLowerCase());
  const other = rows.filter((r) => !is(r, 'payable', roleIds.payable));
  // By account TYPE as well as by the role: the role can be moved to another account after the take-on.
  const equity = other.filter((r) => r.account_type === 'equity' || is(r, 'opening_balance_equity', roleIds.equity));
  // An earlier importer posted the expense and VAT: those legs are there to reverse.
  if (equity.length === 0) return 'posted';
  if (rows[0]!.source !== 'auto_migration') {
    // An ordinary bill may book to an equity account (drawings). Only the take-on's own account is in doubt.
    const takeOn = equity.some((r) => is(r, 'opening_balance_equity', roleIds.equity));
    return takeOn ? 'unclear' : 'posted';
  }
  return equity.length === other.length && rows[0]!.has_items !== true ? 'opening' : 'unclear';
}

async function roleId(companyId: string, role: 'payable' | 'opening_balance_equity'): Promise<string | null> {
  try {
    return (await getSystemAccount(role, companyId)).id;
  } catch (error) {
    log.warn('System account not resolved; the account subtype decides', { companyId, role, error }, 'accounting');
    return null;
  }
}

export const takeOnRoleIds = async (companyId: string): Promise<{ payable: string | null; equity: string | null }> =>
  ({ payable: await roleId(companyId, 'payable'), equity: await roleId(companyId, 'opening_balance_equity') });

export async function supplierBillKind(companyId: string, billId: string): Promise<BillKind> {
  const rows = (await sql`
    SELECT je.source, a.id AS gl_account_id, a.account_subtype, a.account_type,
           EXISTS (SELECT 1 FROM supplier_invoice_items i WHERE i.supplier_invoice_id = si.id) AS has_items
    FROM supplier_invoices si
    JOIN gl_journal_entries je ON je.id = si.gl_journal_entry_id AND je.company_id = si.company_id
    JOIN gl_journal_lines jl ON jl.journal_entry_id = je.id AND jl.company_id = je.company_id
    JOIN gl_accounts a ON a.id = jl.gl_account_id AND a.company_id = jl.company_id
    WHERE si.id = ${billId}::UUID AND si.company_id = ${companyId}::UUID
  `) as BillKindRow[];
  return rows.length === 0 ? 'posted' : classifyBill(rows, await takeOnRoleIds(companyId));
}
