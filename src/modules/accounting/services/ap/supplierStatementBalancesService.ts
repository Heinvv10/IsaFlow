import { sql } from '@/lib/neon';
import { getAPAging } from './apAgingService';
import { fetchSupplierDocuments, supplierMovements } from './supplierLedgerRule';
import type { AgingBucket } from '../../types/ap.types';

export interface SupplierStatementBalance extends AgingBucket {
  /** What the open bills' total exceeds the balance by: money and credit not set against a bill. */
  onAccount: number;
  netBalance: number;
}

/**
 * The balance is `./supplierLedgerRule`'s, the statement's own; the age buckets are the ageing's, gross, and `onAccount`
 * is the difference between the two.
 */
export async function getSupplierStatementBalances(companyId: string, asAtDate: string): Promise<SupplierStatementBalance[]> {
  const aging = await getAPAging(companyId, asAtDate);
  const owed = new Map<string, number>();
  for (const m of supplierMovements(await fetchSupplierDocuments(companyId, asAtDate, null), asAtDate)) {
    owed.set(m.document.supplierId, (owed.get(m.document.supplierId) ?? 0) + m.cents);
  }
  const named = (await sql`
    SELECT id, name FROM suppliers WHERE company_id = ${companyId}::UUID AND id = ANY(${[...owed.keys()]}::uuid[])
  `) as { id: string; name: string }[];

  const balances = new Map<string, SupplierStatementBalance>(aging.map(row => [row.entityId, {
    ...row, onAccount: 0, netBalance: 0,
  }]));
  for (const { id, name } of named) {
    if (!balances.has(id) && owed.get(id) !== 0) {
      balances.set(id, {
        entityId: id, entityName: name, current: 0, days30: 0, days60: 0, days90: 0, days120Plus: 0, total: 0,
        onAccount: 0, netBalance: 0,
      });
    }
  }
  for (const row of balances.values()) {
    row.netBalance = (owed.get(row.entityId) ?? 0) / 100;
    row.onAccount = Number((row.total - row.netBalance).toFixed(2));
  }
  return [...balances.values()].sort((a, b) => b.netBalance - a.netBalance);
}
