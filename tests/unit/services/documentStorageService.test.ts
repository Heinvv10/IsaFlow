import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/neon', async () => {
  const original = await vi.importActual<typeof import('@/lib/neon')>('@/lib/neon');
  const sqlFn = Object.assign(vi.fn(), {
    transaction: vi.fn(),
    unsafe: vi.fn().mockResolvedValue([]),
  });
  return { ...original, sql: sqlFn };
});

import { sql } from '@/lib/neon';
import {
  OWNERSHIP_PARENT_TABLES,
  verifyEntityOwnership,
} from '@/modules/accounting/services/core/documentStorageService';

beforeEach(() => {
  vi.mocked(sql.unsafe).mockClear();
});

describe('OWNERSHIP_PARENT_TABLES', () => {
  it('names every parent table procurement_documents.tenant_isolation_via_parent checks, purchase_orders included — R-080', () => {
    const tables = OWNERSHIP_PARENT_TABLES.map((t) => t.table).sort();
    expect(tables).toEqual([
      'credit_notes',
      'customer_invoices',
      'customer_payments',
      'purchase_orders',
      'sage_supplier_invoices',
      'supplier_payments',
    ]);
  });
});

describe('verifyEntityOwnership', () => {
  it('queries every table in OWNERSHIP_PARENT_TABLES, not a hand-copied subset', async () => {
    await verifyEntityOwnership('entity-id', 'company-id');

    expect(sql.unsafe).toHaveBeenCalledTimes(1);
    const [text, values] = vi.mocked(sql.unsafe).mock.calls[0] as [string, unknown[]];
    for (const { table } of OWNERSHIP_PARENT_TABLES) {
      expect(text).toContain(`FROM ${table} `);
    }
    expect(values).toEqual(['entity-id', 'company-id']);
  });

  it('returns true when a row is found, false otherwise', async () => {
    vi.mocked(sql.unsafe).mockResolvedValueOnce([{ ok: 1 } as never]);
    await expect(verifyEntityOwnership('e', 'c')).resolves.toBe(true);

    vi.mocked(sql.unsafe).mockResolvedValueOnce([]);
    await expect(verifyEntityOwnership('e', 'c')).resolves.toBe(false);
  });
});
