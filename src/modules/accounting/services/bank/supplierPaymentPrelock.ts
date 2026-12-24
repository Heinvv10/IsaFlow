/**
 * A request that posts many bank lines (the rule sweep, the bulk allocate tool) holds the bills of ALL its supplier
 * payments before its first journal: once it has a number, asking for a bill deadlocks a supplier credit note being
 * raised on it. Lines first (id order), then bills: the single allocation's order.
 */
import { sql, withSavepoint } from '@/lib/neon';
import { holdBillsForSupplierPayments } from '../ap/supplierAutoAllocate';
import { SupplierPaymentRefusal } from '../ap/supplierPaymentRefusal';
import type { AutoApplyMode } from '../shared/autoAllocateStrategy';

export async function preLockSupplierPayments(
  companyId: string, lines: readonly { id: string; supplierId: string; autoApply?: AutoApplyMode }[],
): Promise<void> {
  if (lines.length === 0) return;
  // Money out and still to be posted; a line a peer holds is left to the line's own lock, which skips it.
  const rows = (await sql`
    SELECT id::TEXT AS id FROM bank_transactions
    WHERE id = ANY(${lines.map((l) => l.id)}::UUID[]) AND company_id = ${companyId}::UUID
      AND status = 'imported' AND amount < 0 AND reconciliation_id IS NULL
    ORDER BY id FOR UPDATE SKIP LOCKED`) as { id: string }[];
  const held = new Set(rows.map((r) => r.id.toLowerCase()));
  try {
    await withSavepoint('supplier_bill_prelock', () =>
      holdBillsForSupplierPayments(companyId, lines.filter((l) => held.has(l.id.toLowerCase()))));
  } catch (err) {
    // A bill held past the wait: each line then meets it itself and is skipped as busy, the rest still post.
    if (!(err instanceof SupplierPaymentRefusal)) throw err;
  }
}
