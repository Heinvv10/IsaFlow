/**
 * Every request that pays a supplier bill holds the bill BEFORE it takes a journal number: a supplier credit note holds
 * its bill and then takes the number, so the other order deadlocks. This pins every caller of the functions that pay a
 * bill, or post bank lines that may. A new caller is red until it holds its bills first and is listed here with how.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../../..');
const AP = 'src/modules/accounting/services/ap';
const AR = 'src/modules/accounting/services/ar';
const BANK = 'src/modules/accounting/services/bank';
const MCP = 'src/lib/mcp/tools';

const BY_ALLOCATE = 'allocateTransaction holds them itself, before its journal';
const NO_JOURNAL = 'posts no journal, so takes no number';

/** function -> caller -> why its bills are held before any number. */
const CALLERS: Record<string, Record<string, string>> = {
  recordSupplierBankPayment: {
    [`${BANK}/bankAllocationDocuments.ts`]: BY_ALLOCATE,
    [`${BANK}/bankRuleSupplierDocument.ts`]: 'the rule sweep holds all its bills first (bankRuleTransferPrelock)',
    [`${BANK}/bankSplitContacts.ts`]: 'bankSplitAllocate holds them before its journal',
  },
  recordPaymentMatch: { [`${BANK}/bankAllocationDocuments.ts`]: BY_ALLOCATE },
  planSupplierPaymentApplication: {
    [`${AP}/supplierAutoAllocate.ts`]: 'under recordSupplierBankPayment, listed above',
    [`${AP}/supplierBankPaymentService.ts`]: 'validateBankSupplierPayment locks the named bills before allocateTransaction',
    [`${AP}/provisionalInvoiceSettlement.ts`]: 'the bill is the one being approved: no note or payment can hold it yet',
    [`${MCP}/writeApplySupplierPayment.ts`]: NO_JOURNAL,
    'pages/api/accounting/supplier-allocations.ts': NO_JOURNAL,
    'src/modules/accounting/services/shared/autoApplyBackfillApply.ts': NO_JOURNAL,
  },
  autoPostRuleLine: { [`${BANK}/bankRulesMatchingService.ts`]: 'many lines: preLockRuleTransfers holds all their bills first' },
  postAllocationLine: {
    [`${MCP}/bulkAllocationPost.ts`]: 'many lines: preLockSupplierPayments holds all their bills first',
    [`${MCP}/writeBankAllocate.ts`]: BY_ALLOCATE,
  },
  allocateTransaction: {
    'pages/api/accounting/bank-transactions-action.ts': BY_ALLOCATE,
    'pages/api/accounting/bank-transactions-manual.ts': BY_ALLOCATE,
    [`${MCP}/allocationLine.ts`]: 'one line per call of postAllocationLine, listed above',
    [`${AP}/supplierBankPaymentService.ts`]: 'named bills, locked by its validation first',
    [`${AR}/receiptMatchConfirmService.ts`]: 'customer receipts only',
    [`${BANK}/autoPostGateService.ts`]: 'account allocations only',
    [`${BANK}/bankBulkAcceptService.ts`]: 'account allocations only',
    [`${BANK}/bankReallocationService.ts`]: BY_ALLOCATE,
    [`${BANK}/bankRuleTransferLine.ts`]: 'transfers only',
    [`${BANK}/confirmPurchaseOrderMatch.ts`]: BY_ALLOCATE,
  },
};

const sources = (dir: string): string[] => readdirSync(join(ROOT, dir), { recursive: true, encoding: 'utf8' })
  .filter((f) => /\.tsx?$/.test(f) && !f.includes('node_modules')).map((f) => `${dir}/${f}`);
/** The code without comment lines. */
const code = (file: string): string => readFileSync(join(ROOT, file), 'utf8').split('\n')
  .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line)).join('\n');

describe('supplier bill lock census', () => {
  const files = [...sources('src'), ...sources('pages')].map((f) => [f, code(f)] as const);

  it.each(Object.keys(CALLERS))('every caller of %s is listed with how it holds its bills', (name) => {
    const call = new RegExp(`(?<!function )\\b${name}\\(`);
    expect(files.filter(([, src]) => call.test(src)).map(([f]) => f).sort()).toEqual(Object.keys(CALLERS[name]!).sort());
  });

  it.each([
    [`${BANK}/bankAllocationService.ts`, 'holdBillsForSupplierPayments('],
    [`${BANK}/bankSplitAllocate.ts`, 'holdBillsForSupplierPayments('],
    [`${BANK}/bankRuleTransferPrelock.ts`, 'await preLockRuleSupplierPayments('],
    [`${MCP}/bulkAllocationPost.ts`, 'preLockSupplierPayments('],
  ])('%s still takes its bills first', (file, hold) => {
    const src = code(file);
    const journal = src.search(/createJournalEntry\(companyId|postAllocationLine\(ctx/);
    expect(src.indexOf(hold)).toBeGreaterThan(-1);
    if (journal > -1) expect(src.indexOf(hold)).toBeLessThan(journal);
  });
});
