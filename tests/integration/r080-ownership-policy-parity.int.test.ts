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
 *
 * Checks BOTH `qual` (USING, gates SELECT/UPDATE/DELETE) and `with_check`
 * (WITH CHECK, gates INSERT — the expression that actually fences
 * uploadDocument's INSERT, the helper's main caller). Round 1 review found
 * that checking `qual` alone leaves `with_check` free to drift unnoticed.
 *
 * Also asserts that every `(entity_type)::text` reference in each expression
 * was captured by the pair-extraction regex, rather than only checking that
 * SOME pairs were found — round 1 review showed a branch shaped differently
 * from the other six (e.g. `(entity_type)::text IN (...)`) silently fails to
 * match the regex and is invisible to the comparison below it. Counting
 * catches that: an uncounted `(entity_type)::text` throws before the
 * equality assertion even runs.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { Pool } from 'pg';
import { OWNERSHIP_PARENT_TABLES } from '@/modules/accounting/services/core/documentStorageService';

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('DATABASE_URL required');

/** Each branch reads: (entity_type)::text = 'x'::text) AND (EXISTS ( SELECT 1 FROM some_table */
const PAIR_RE = /\(entity_type\)::text = '([a-z_]+)'::text\)\s+AND\s+\(EXISTS\s*\(\s*SELECT 1\s+FROM (\w+)/g;

/**
 * Extract every (entity_type -> table) pair from a policy expression, and
 * FAIL (not silently skip) if any `(entity_type)::text` reference in the
 * expression wasn't captured by PAIR_RE — that means a branch shaped
 * differently from the rest exists and this check cannot see it.
 */
function extractPairs(label: string, expr: string): Map<string, string> {
  const pairs = new Map<string, string>();
  for (const m of expr.matchAll(PAIR_RE)) pairs.set(m[1]!, m[2]!);

  const totalRefs = (expr.match(/\(entity_type\)::text/g) ?? []).length;
  if (totalRefs !== pairs.size) {
    throw new Error(
      `${label}: found ${totalRefs} (entity_type)::text reference(s) but only parsed ${pairs.size} ` +
      `(entity_type, table) pair(s) — an unrecognised branch shape means this test cannot see it. ` +
      `Expression:\n${expr}`,
    );
  }
  expect(pairs.size).toBeGreaterThan(0); // the regex actually matched something
  return pairs;
}

describe('procurement_documents.tenant_isolation_via_parent matches OWNERSHIP_PARENT_TABLES', () => {
  let pool: Pool;
  beforeAll(() => { pool = new Pool({ connectionString: DATABASE_URL, max: 2 }); });
  afterAll(async () => { await pool.end(); });

  it('names the same (entity_type -> table) pairs as the application helper, in USING and WITH CHECK', async () => {
    const { rows } = await pool.query<{ qual: string; with_check: string }>(
      `SELECT qual, with_check FROM pg_policies
       WHERE schemaname = 'public' AND tablename = 'procurement_documents'
         AND policyname = 'tenant_isolation_via_parent'`,
    );
    expect(rows).toHaveLength(1);
    const { qual, with_check: withCheck } = rows[0]!;

    const fromConstant = Object.fromEntries(OWNERSHIP_PARENT_TABLES.map((t) => [t.entityType, t.table]));

    expect(Object.fromEntries(extractPairs('USING', qual))).toEqual(fromConstant);
    expect(Object.fromEntries(extractPairs('WITH CHECK', withCheck))).toEqual(fromConstant);
  });
});
