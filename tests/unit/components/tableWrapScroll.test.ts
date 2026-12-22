// Wide tables inside an `overflow-hidden` card were clipped below lg: their right-hand columns (and any Actions column)
// could not be reached at 390px. The card now scrolls sideways below lg (`max-lg:overflow-x-auto`; vertical overflow stays
// hidden and desktop is unchanged). Source census: each listed page's <table> must sit directly in a wrapper that has both
// tokens. (happy-dom has no CSS, so the rendered widths are proven in a browser in the PR, not here.)
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const FILES = [
  'pages/accounting/assets/index.tsx', 'pages/accounting/reports/audit-trail.tsx', 'pages/accounting/reports/journal-entries.tsx',
  'pages/accounting/reports/ar-aging.tsx', 'pages/accounting/reports/ap-aging.tsx', 'pages/accounting/depreciation/index.tsx',
  'pages/accounting/products/index.tsx', 'pages/payroll/runs/[id]/cost-centre-summary.tsx', 'pages/payroll/runs/index.tsx',
  'pages/accounting/suppliers/rules/index.tsx', 'pages/accounting/vat-adjustments/index.tsx',
  'pages/accounting/supplier-statements/[supplierId].tsx', 'pages/accounting/customer-statements/[clientId].tsx',
  'src/components/accounting/group/EliminationsTable.tsx', 'pages/admin/billing/payg.tsx', 'pages/admin/billing/flow-bundles.tsx',
  'pages/accounting/write-offs/index.tsx', 'pages/accounting/reports/account-transactions.tsx',
  'pages/accounting/recurring-journals/index.tsx', 'pages/accounting/practice/jobs/[id].tsx', 'pages/accounting/netcash/index.tsx',
  'pages/accounting/adjustments/index.tsx',
];

function wrappers(src: string): string[] {
  const lines = src.split('\n');
  const out: string[] = [];
  lines.forEach((l, i) => {
    if (!l.includes('<table') || l.includes('table-cards')) return;
    let j = i - 1;
    while (j >= 0 && !lines[j]!.trim()) j--;
    if (lines[j]!.includes('overflow-hidden')) out.push(lines[j]!);
  });
  return out;
}

describe('wide tables in overflow-hidden cards scroll sideways below lg', () => {
  it.each(FILES)('%s', (f) => {
    const w = wrappers(readFileSync(f, 'utf8'));
    expect(w.length, 'has an overflow-hidden table wrapper').toBeGreaterThan(0);
    for (const line of w) expect(line).toContain('max-lg:overflow-x-auto');
  });
});
