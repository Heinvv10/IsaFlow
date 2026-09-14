/**
 * R-080 — verifyEntityOwnership() and procurement_documents' RLS policy
 * (tenant_isolation_via_parent, migration 497) must name the same set of
 * (entity_type -> parent table) pairs. The R-075 round-3 fixer found the
 * helper missing purchase_orders, which the policy already covered — the
 * helper failed closed (a legitimate PO-parented document was always
 * refused), but the two sides had drifted and nothing would catch the next
 * drift either way.
 *
 * This reads the LIVE policy definition from pg_policies (not the migration
 * text — policies get edited in place) and cross-checks it against
 * OWNERSHIP_PARENT_TABLES, the constant verifyEntityOwnership is built from.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { Pool } from 'pg';
import { OWNERSHIP_PARENT_TABLES } from '@/modules/accounting/services/core/documentStorageService';

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('DATABASE_URL required');

describe('procurement_documents.tenant_isolation_via_parent matches OWNERSHIP_PARENT_TABLES', () => {
  let pool: Pool;
  beforeAll(() => { pool = new Pool({ connectionString: DATABASE_URL, max: 2 }); });
  afterAll(async () => { await pool.end(); });

  it('names the same (entity_type -> table) pairs as the application helper', async () => {
    const { rows } = await pool.query<{ qual: string }>(
      `SELECT qual FROM pg_policies
       WHERE schemaname = 'public' AND tablename = 'procurement_documents'
         AND policyname = 'tenant_isolation_via_parent'`,
    );
    expect(rows).toHaveLength(1);
    const qual = rows[0]!.qual;

    // Each branch reads: (entity_type)::text = 'x'::text) AND (EXISTS ( SELECT 1
    //    FROM some_table p
    const pairRe = /\(entity_type\)::text = '([a-z_]+)'::text\)\s+AND\s+\(EXISTS\s*\(\s*SELECT 1\s+FROM (\w+)/g;
    const fromPolicy = new Map<string, string>();
    for (const m of qual.matchAll(pairRe)) {
      fromPolicy.set(m[1]!, m[2]!);
    }
    expect(fromPolicy.size).toBeGreaterThan(0); // the regex actually matched something

    const fromConstant = new Map(OWNERSHIP_PARENT_TABLES.map((t) => [t.entityType, t.table]));

    expect(Object.fromEntries(fromPolicy)).toEqual(Object.fromEntries(fromConstant));
  });
});
