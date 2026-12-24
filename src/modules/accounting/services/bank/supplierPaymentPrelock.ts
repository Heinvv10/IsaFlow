/**
 * The bills a bank line's supplier payment may settle are held BEFORE its journal takes a number: a new supplier credit
 * note holds its bill and then takes the number (holdSupplierBill), so the other order deadlocks. A request that posts
 * many lines (the rule sweep, the bulk allocate tool) holds the bills of all of them before its first journal: the lines
 * first (id order), then the bills, as a single allocation does.
 */
import { sql, withSavepoint } from '@/lib/neon';
import { fetchOpenSupplierBills } from '../ap/openSupplierBills';
import { SupplierPaymentRefusal } from '../ap/supplierPaymentRefusal';
import type { AutoApplyMode } from '../shared/autoAllocateStrategy';

/** In supplier id order. */
export async function holdBillsForSupplierPayments(
  companyId: string, payments: readonly { supplierId: string; autoApply?: AutoApplyMode }[],
): Promise<void> {
  const applying = payments.filter((p) => p.autoApply !== 'none').map((p) => p.supplierId.toLowerCase());
  for (const supplierId of [...new Set(applying)].sort()) {
    await fetchOpenSupplierBills(companyId, supplierId, true, { forUpdate: true });
  }
}

export async function preLockSupplierPayments(
  companyId: string, lines: readonly { id: string; supplierId: string; autoApply?: AutoApplyMode }[],
): Promise<void> {
  if (lines.length === 0) return;
  // Money out and still to be posted; a line a peer holds is left to the line's own lock, which skips it.
  const rows = (await sql`
    SELECT id::TEXT AS id FROM bank_transactions
    WHERE id = ANY(${lines.map((l) => l.id)}::UUID[]) AND company_id = ${companyId}::UUID
      AND status = 'imported' AND amount < 0 AND reconciliation_id IS NULL AND feed_state = 'posted'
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
