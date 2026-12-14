/**
 * Sage migration runner and the open Sage POs it imports as DRAFTS (OPEN_SAGE_PO_IMPORTED_AS), against a real database through the real
 * MCP registry: what a re-run says once a person has worked on an imported draft in IsaFlow.
 *   - approved or submitted since (Sage still has it open): no difference, the re-run completes, exit 0. The PO tool itself still answers
 *     the status difference (generic callers keep it); only the migration accepts it;
 *   - approved since, then invoiced in Sage: still a difference (approved -> closed), exit 1 unless --allow-differences;
 *   - deleted since, Sage still open: refused `deleted_in_books` and NOT re-created (exit 1 unless --allow-refusals); --run-tag imports it again on purpose;
 *   - deleted since, then Cancelled or Invoiced in Sage: settled in both systems, neither re-created nor refused, listed as skipped, exit 0.
 * Fixture route: isaflow_schema_fixture (assertDisposable). Never skips.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { cleanupWorld } from './helpers/itemsWorld';
import { cleanupSageWorld, exportFile, parsedExport, sageWorld, type SageWorld } from './helpers/sageMigrationWorld';
import { runSageMigration } from '@/modules/accounting/services/sage-migration/sageMigrationRunner';
import { exitCodeFor, summaryLines } from '@/modules/accounting/services/sage-migration/sageReportSummary';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 6 });
let s: SageWorld;

beforeEach(async () => { s = await sageWorld(pool); }, 120_000);
afterEach(async () => { await cleanupSageWorld(pool, s); await cleanupWorld(pool, s.w); }, 120_000);

/** Strict: neither refusals nor differences allowed, so a difference or a refusal blocks the live phase. */
const run = (over: Record<string, unknown> = {}, file = exportFile()) =>
  runSageMigration(pool, parsedExport(file), { companyId: s.companyId, userId: s.userId, live: true, liveWithoutCounts: true, ...over });
const statusOf = async (poNumber: string) =>
  (await pool.query('SELECT status FROM purchase_orders WHERE company_id = $1 AND po_number = $2', [s.companyId, poNumber])).rows[0]?.status ?? null;
const toolStatusDiffs = (r: Awaited<ReturnType<typeof run>>) => [...r.dryRun.purchaseOrders.batches, ...(r.live?.purchaseOrders.batches ?? [])]
  .flatMap((b) => (b.toolReported?.purchase_orders ?? []) as Array<{ po_number: string; differences?: Array<{ field: string }> }>)
  .filter((p) => p.differences?.some((d) => d.field === 'status')).map((p) => p.po_number);

describe('an imported draft a person moved on in IsaFlow, Sage still open', () => {
  for (const [status, extra] of [['approved', ', approved_by = $2, approved_at = NOW()'], ['submitted', '']] as const) {
    it(`${status} since: the re-run lists no difference, completes and exits 0; the PO stays ${status}`, async () => {
      expect((await run()).status).toBe('completed');
      expect(await statusOf('PO0000197')).toBe('draft');
      await pool.query(`UPDATE purchase_orders SET status = '${status}'${extra} WHERE company_id = $1 AND po_number = 'PO0000197'`,
        status === 'approved' ? [s.companyId, s.userId] : [s.companyId]);
      const again = await run();
      expect(again.liveBlockedBy).toEqual([]);
      expect(again.status).toBe('completed');
      expect(again.differences.purchaseOrders).toEqual([]);
      expect(exitCodeFor(again, false, false)).toBe(0);
      expect(summaryLines(again).join('\n')).not.toMatch(/DIFFERS/);
      expect(toolStatusDiffs(again)).toContain('PO0000197'); // the generic tool still says so; the migration accepts it
      expect(await statusOf('PO0000197')).toBe(status);
    });
  }

  it('approved since, then invoiced in Sage: still a difference (approved -> closed), exit 1 unless --allow-differences', async () => {
    await run();
    await pool.query(`UPDATE purchase_orders SET status = 'approved', approved_by = $2, approved_at = NOW() WHERE company_id = $1 AND po_number = 'PO0000197'`, [s.companyId, s.userId]);
    const file = exportFile();
    (file.PurchaseOrders as Array<Record<string, unknown>>)[0]!.Status = 'Invoiced';
    const r = await run({}, file);
    expect(r.status).toBe('live_blocked');
    expect(r.differences.purchaseOrders).toEqual([{ poNumber: 'PO0000197', differences: [{ field: 'status', existing: 'approved', requested: 'closed' }] }]);
    expect(exitCodeFor(r, false, false)).toBe(1);
    const allowed = await run({ allowDifferences: true }, file);
    expect(allowed.status).toBe('completed');
    expect(allowed.differences.purchaseOrders).toEqual(r.differences.purchaseOrders);
    expect(exitCodeFor(allowed, false, true)).toBe(0);
    expect(await statusOf('PO0000197')).toBe('approved'); // a stored PO is never changed by a re-run
  });
});

describe('an imported draft a person deleted in IsaFlow', () => {
  const deleteDraft = async (poNumber: string) => {
    // What the PO delete route does (draft only, po_items by FK cascade); it writes no audit row.
    const r = await pool.query(`DELETE FROM purchase_orders WHERE company_id = $1 AND po_number = $2 AND status = 'draft' RETURNING id`, [s.companyId, poNumber]);
    expect(r.rowCount).toBe(1);
  };

  it('is refused deleted_in_books and not re-created: exit 1, and with --allow-refusals the rest completes without it', async () => {
    await run();
    await deleteDraft('PO0000198');
    const strict = await run();
    expect(strict.status).toBe('live_blocked');
    expect(strict.refused.map((x) => [x.label, x.code])).toEqual([['PO0000198', 'deleted_in_books']]);
    expect(strict.refused[0]!.reasons[0]).toMatch(/deleted in IsaFlow.*cancel a stale imported draft instead of deleting it/);
    expect(exitCodeFor(strict, false, false)).toBe(1);
    const allowed = await run({ allowRefusals: true });
    expect(allowed.status).toBe('completed');
    expect(allowed.reconciliation).toMatchObject({ purchaseOrders: { addedByRun: 0 }, allSentBooked: true, nothingRefused: false });
    expect(exitCodeFor(allowed, true, false)).toBe(0);
    expect(await statusOf('PO0000198')).toBeNull();
    expect(await statusOf('PO0000197')).toBe('draft');
  });

  for (const sageStatus of ['Cancelled', 'Invoiced']) {
    it(`then ${sageStatus} in Sage: not re-created, not refused, listed as skipped; dry run and live agree, exit 0`, async () => {
      await run();
      await deleteDraft('PO0000198');
      const file = exportFile();
      (file.PurchaseOrders as Array<Record<string, unknown>>)[1]!.Status = sageStatus; // PO0000198
      const skipped = [{ sageId: '900198', poNumber: 'PO0000198', sageStatus, reason: `deleted in IsaFlow, ${sageStatus} in Sage: not re-created` }];
      const dry = await run({ live: false }, file);
      expect(dry.status).toBe('dry_run_ok');
      expect([dry.refused, dry.notRecreated]).toEqual([[], skipped]);
      expect(exitCodeFor(dry, false, false)).toBe(0);
      const r = await run({}, file);
      expect(r.status).toBe('completed');
      expect([r.refused, r.notRecreated]).toEqual([[], skipped]);
      expect(r.reconciliation).toMatchObject({ purchaseOrders: { inExport: 10, refused: 0, sent: 9, addedByRun: 0 }, allSentBooked: true, nothingRefused: true });
      expect(exitCodeFor(r, false, false)).toBe(0);
      expect(summaryLines(r)).toContain(`  skipped PO0000198 (Sage id 900198): deleted in IsaFlow, ${sageStatus} in Sage: not re-created`);
      expect(await statusOf('PO0000198')).toBeNull();
    });
  }

  it('a deliberate fresh import (--run-tag) re-creates it, and the next plain re-run is clean', async () => {
    await run();
    await deleteDraft('PO0000198');
    const tagged = await run({ runTag: 'reimport1' });
    expect(tagged.status).toBe('completed');
    expect(tagged.refused).toEqual([]);
    expect(tagged.reconciliation.purchaseOrders).toMatchObject({ addedByRun: 1 });
    expect(await statusOf('PO0000198')).toBe('draft');
    const plain = await run();
    expect(plain.status).toBe('completed');
    expect(exitCodeFor(plain, false, false)).toBe(0);
  });
});
