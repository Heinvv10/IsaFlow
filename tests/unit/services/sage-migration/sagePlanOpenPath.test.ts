/**
 * The 'open' (approved) import path of the plan: the block-policy refusal fires only for a PO whose element status is 'open'. The default
 * is now 'draft' (OPEN_SAGE_PO_IMPORTED_AS), so this file maps Pending/Overdue through the 'open' status table (statusTableFor('open')).
 * Pure: no database.
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

vi.mock('@/modules/accounting/services/sage-migration/sagePoStatus', async (orig) => {
  const real = await orig<typeof import('@/modules/accounting/services/sage-migration/sagePoStatus')>();
  const table = real.statusTableFor('open');
  return { ...real, importStatusFor: (s: string) => (Object.hasOwn(table, s.trim().toLowerCase()) ? table[s.trim().toLowerCase()]! : null) };
});

import { parseSageExport } from '@/modules/accounting/services/sage-migration/sageExportParser';
import { planMigration } from '@/modules/accounting/services/sage-migration/sageMigrationPlan';
import type { SupplierResolution } from '@/modules/accounting/services/sage-migration/sageSuppliers';

const SUPPLIER = '0f7d6a3e-2b1c-4d5e-8f90-a1b2c3d4e5f6';
const parsed = () => parseSageExport(JSON.parse(readFileSync('tests/fixtures/sage-export/sage-export.json', 'utf8')));
const allResolved = (): Map<string, SupplierResolution> => new Map([['301', { id: SUPPLIER }], ['302', { id: SUPPLIER }], ['303', { id: SUPPLIER }]]);
const under = (policy: string) => ({ items: [], categories: [], poNumbers: new Map(), budgetPolicy: policy, inactiveSuppliers: new Set<string>() });
const open = () => parsed().purchaseOrders.filter((p) => p.status === 'Pending' || p.status === 'Overdue').map((p) => p.documentNumber);
const refused = (policy: string, opts = {}) => planMigration(parsed(), allResolved(), under(policy), opts).refusals.filter((r) => r.code === 'accountless_under_block_policy');

describe('M1 with open (approved) POs: an account-less PO under the block policy is refused per row', () => {
  it('block: every open PO is refused, naming the three remedies; closed and cancelled POs are not', () => {
    const r = refused('block');
    expect(r.map((x) => x.label).sort()).toEqual(open().sort());
    expect(r[0]).toMatchObject({ entity: 'purchase_order' });
    expect(r[0]!.reasons[0]).toMatch(/--skip-budget-check/);
    expect(r[0]!.reasons[0]).toMatch(/--po-gl-account/);
    expect(r[0]!.reasons[0]).toMatch(/OPEN_SAGE_PO_IMPORTED_AS|draft/);
    const plan = planMigration(parsed(), allResolved(), under('block'));
    expect(plan.purchaseOrders.map((p) => p.element.status).sort()).toEqual(['billed', 'billed', 'billed', 'cancelled', 'cancelled']);
  });
  it('a booked PO is sent under block, and the remedies lift the refusal', () => {
    const booked = new Map([['PO0000197', { system: 'sage', ref: '900197' }]]);
    const rerun = planMigration(parsed(), allResolved(), { ...under('block'), poNumbers: booked });
    expect(rerun.refusals.filter((x) => x.label === 'PO0000197')).toEqual([]);
    expect(refused('block', { poGlAccountId: '0f7d6a3e-2b1c-4d5e-8f90-a1b2c3d4e5f7' })).toEqual([]);
    expect(refused('block', { skipBudgetCheck: true })).toEqual([]);
    expect(refused('warn')).toEqual([]);
  });
});
