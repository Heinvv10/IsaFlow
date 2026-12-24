/**
 * Every request that pays a supplier bill holds the bill BEFORE it takes a journal number: a supplier credit note holds
 * its bill and then takes the number, so the other order deadlocks. This pins every caller of the functions that pay a
 * bill, post bank lines that may, or undo or cancel what did. A new caller is red until it is listed here with how it
 * holds its bills. A file counts when it NAMES the function in code, so an import under another name still counts.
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
const ONE = 'one document in the request: its bill is locked, then the journal numbered';
const MANY_UNDONE = 'through reverseLinesJudged, which holds all their bills first (holdBillsOfReversals)';
const RE_EXPORT = 'passes the name on; its users are found by the name too';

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
  // Undoing: one document per request locks its bill and then numbers. Several in one request hold every bill first.
  reverseReconciledTransaction: {
    'pages/api/accounting/bank-transactions-action.ts': ONE,
    [`${MCP}/writeBankAllocate.ts`]: ONE,
    [`${MCP}/writeBankReverseBatch.ts`]: MANY_UNDONE,
    [`${MCP}/writeBankReverseRange.ts`]: MANY_UNDONE,
    [`${AP}/paymentJournalReversal.ts`]: ONE,
    'src/modules/accounting/services/core/paymentVoidService.ts': ONE,
    [`${BANK}/autoPostUndoService.ts`]: 'auto-post posts to accounts only, so no bill is held',
    [`${BANK}/bankAllocationService.ts`]: RE_EXPORT,
    [`${BANK}/bankReconciliationService.ts`]: RE_EXPORT,
  },
  processSupplierPayment: {
    'pages/api/accounting/supplier-payments-action.ts': ONE,
    'src/modules/accounting/services/core/contraSettlementPosting.ts': ONE,
    [`${AP}/supplierPaymentService.ts`]: RE_EXPORT,
  },
  cancelSupplierInvoice: {
    'pages/api/accounting/supplier-invoices-action.ts': ONE,
    'pages/api/accounting/supplier-invoices-bulk-action.ts': 'NOT HELD FIRST (an older limit): bills are cancelled one by one, each in its savepoint',
    [`${MCP}/writeCancelSupplierInvoice.ts`]: ONE,
    [`${AP}/supplierInvoiceService.ts`]: RE_EXPORT,
    [`${AP}/supplierInvoiceWorkflowService.ts`]: RE_EXPORT,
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
    [`${BANK}/bankReconciliationService.ts`]: RE_EXPORT,
    [`${BANK}/bankRuleTransferLine.ts`]: 'transfers only',
    [`${BANK}/confirmPurchaseOrderMatch.ts`]: BY_ALLOCATE,
  },
};

const sources = (dir: string): string[] => readdirSync(join(ROOT, dir), { recursive: true, encoding: 'utf8' })
  .filter((f) => /\.tsx?$/.test(f) && !f.includes('node_modules')).map((f) => `${dir}/${f}`);
/** The code without comments. */
const code = (file: string): string => readFileSync(join(ROOT, file), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
/** Whether the file uses `name` without being where it is defined (an import, aliased or not, carries the name). */
const uses = (src: string, name: string): boolean => new RegExp(`\\b${name}\\b`).test(src)
  && !new RegExp(`(function|const) ${name}\\b`).test(src);

describe('supplier bill lock census', () => {
  const files = [...sources('src'), ...sources('pages')].map((f) => [f, code(f)] as const);

  it.each(Object.keys(CALLERS))('every file that uses %s is listed with how it holds its bills', (name) => {
    expect(files.filter(([, src]) => uses(src, name)).map(([f]) => f).sort()).toEqual(Object.keys(CALLERS[name]!).sort());
  });

  it('an import under another name still counts', () => {
    expect(uses("import { allocateTransaction as post } from './x';\npost('c');", 'allocateTransaction')).toBe(true);
  });

  it.each([
    [`${BANK}/bankAllocationService.ts`, 'holdBillsForSupplierPayments('],
    [`${BANK}/bankSplitAllocate.ts`, 'holdBillsForSupplierPayments('],
    [`${BANK}/bankRuleTransferPrelock.ts`, 'await preLockRuleSupplierPayments('],
    [`${MCP}/bulkAllocationPost.ts`, 'preLockSupplierPayments('],
    [`${BANK}/reverseLinesCreditLast.ts`, 'holdBillsOfReversals('],
  ])('%s still takes its bills first', (file, hold) => {
    const src = code(file);
    const journal = src.search(/createJournalEntry\(companyId|postAllocationLine\(ctx/);
    expect(src.indexOf(hold)).toBeGreaterThan(-1);
    if (journal > -1) expect(src.indexOf(hold)).toBeLessThan(journal);
  });
});
