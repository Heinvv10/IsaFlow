/**
 * Every request that pays a supplier bill holds the bill BEFORE it takes a journal number: a supplier credit note holds
 * its bill and then takes the number, so the other order deadlocks. This pins every caller of the functions that pay a
 * bill, post bank lines that may, or undo or cancel what did. A new caller is red until it is listed here with how it
 * holds its bills. A file counts when it IMPORTS the function (tests/helpers/importCensus): under another name, as a
 * namespace or through a re-export too.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { importCensus } from '../../helpers/importCensus';

const ROOT = resolve(__dirname, '../../..');
const AP = 'src/modules/accounting/services/ap';
const AR = 'src/modules/accounting/services/ar';
const BANK = 'src/modules/accounting/services/bank';
const MCP = 'src/lib/mcp/tools';

const BY_ALLOCATE = 'allocateTransaction holds them itself, before its journal';
const NO_JOURNAL = 'posts no journal, so takes no number';
const ONE = 'one document in the request: its bill is locked, then the journal numbered';
const ONE_NOTE = 'one note in the request';
const MANY_UNDONE = 'through reverseLinesJudged, which holds all their bills first (holdBillsOfReversals)';

const DEFINED_IN: Record<string, string> = {
  recordSupplierBankPayment: `${AP}/supplierAutoAllocate.ts`,
  recordPaymentMatch: 'src/modules/accounting/services/capture/fourWayMatchService.ts',
  planSupplierPaymentApplication: `${AP}/supplierPaymentApplicationService.ts`,
  autoPostRuleLine: `${BANK}/bankRuleAutoPostLine.ts`,
  postAllocationLine: `${MCP}/allocationLine.ts`,
  allocateTransaction: `${BANK}/bankAllocationService.ts`,
  reverseReconciledTransaction: `${BANK}/bankReverseReconciled.ts`,
  processSupplierPayment: `${AP}/supplierPaymentWorkflowService.ts`,
  cancelSupplierInvoice: `${AP}/supplierInvoiceCancelFlow.ts`,
  cancelSupplierPayment: `${AP}/supplierPaymentCancel.ts`,
  reverseLinesJudged: `${BANK}/reverseLinesCreditLast.ts`,
  approveCreditNote: `${AR}/creditNoteApproveService.ts`,
  cancelCreditNote: `${AR}/creditNoteCancelService.ts`,
};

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
  },
  processSupplierPayment: {
    'pages/api/accounting/supplier-payments-action.ts': ONE,
    'src/modules/accounting/services/core/contraSettlementPosting.ts': ONE,
  },
  cancelSupplierInvoice: {
    'pages/api/accounting/supplier-invoices-action.ts': ONE,
    'pages/api/accounting/supplier-invoices-bulk-action.ts': 'holds every bill it can get first, in id order (holdBillsOneByOne)',
    [`${MCP}/writeCancelSupplierInvoice.ts`]: ONE,
  },
  cancelSupplierPayment: { 'pages/api/accounting/supplier-payments-action.ts': ONE },
  reverseLinesJudged: {
    [`${MCP}/writeBankReverseBatch.ts`]: 'holds all their bills first (holdBillsOfReversals)',
    [`${MCP}/writeBankReverseRange.ts`]: 'holds all their bills first (holdBillsOfReversals)',
  },
  // A supplier note holds its bill itself, before its journal; several notes in one call hold every bill first.
  approveCreditNote: {
    'pages/api/accounting/credit-notes-action.ts': ONE_NOTE,
    [`${MCP}/bulkApproveCreditNotesAdapter.ts`]: 'many notes: holdBulkSupplierBills holds all their bills first',
    [`${MCP}/writeCreditNotes.ts`]: ONE_NOTE,
    [`${AP}/supplierCreditNotePreview.ts`]: ONE_NOTE,
  },
  cancelCreditNote: {
    'pages/api/accounting/credit-notes-action.ts': ONE_NOTE,
    'pages/api/accounting/supplier-credit-notes.ts': ONE_NOTE,
    [`${MCP}/writeCreditNotes.ts`]: ONE_NOTE,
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
/** The code without comments. */
const code = (file: string): string => readFileSync(join(ROOT, file), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
describe('supplier bill lock census', () => {
  const files = new Map([...sources('src'), ...sources('pages')].map((f) => [f, readFileSync(join(ROOT, f), 'utf8')] as const));
  const users = importCensus(files);

  it.each(Object.keys(CALLERS))('every file that imports %s is listed with how it holds its bills', (name) => {
    expect(users(DEFINED_IN[name]!, name)).toEqual(Object.keys(CALLERS[name]!).sort());
  }, 60_000);

  const defines = (name: string) => `export async function ${name}() {}`;
  it.each([
    ['under another name', { 'src/u.ts': "import { pay as post } from './d';\npost();" }, ['src/u.ts']],
    ['as a namespace', { 'src/u.ts': "import * as svc from '@/d';\nsvc.pay();" }, ['src/u.ts']],
    ['through a re-export', { 'src/barrel.ts': "export { pay as settle } from './d';", 'src/u.ts': "import { settle } from './barrel';" }, ['src/u.ts']],
    ['through export *', { 'src/barrel.ts': "export * from './d';", 'src/u.ts': "import * as b from './barrel';\nb.pay();" }, ['src/u.ts']],
    ['through import then export', { 'src/barrel.ts': "import { pay } from './d';\nexport { pay };", 'src/u.ts': "import { pay } from './barrel';" }, ['src/barrel.ts', 'src/u.ts']],
    ['dynamically', { 'src/u.ts': "const { pay: p } = await import('./d');" }, ['src/u.ts']],
    ['only in words', { 'src/u.ts': "// pay()\nconst x = 'pay';" }, []],
  ])('an import %s is judged', (_form, extra, expected) => {
    const found = importCensus(new Map(Object.entries({ 'src/d.ts': defines('pay'), ...(extra as Record<string, string>) })));
    expect(found('src/d.ts', 'pay')).toEqual(expected);
  });

  it.each([
    [`${BANK}/bankAllocationService.ts`, 'holdBillsForSupplierPayments('],
    [`${BANK}/bankSplitAllocate.ts`, 'holdBillsForSupplierPayments('],
    [`${BANK}/bankRuleTransferPrelock.ts`, 'await preLockRuleSupplierPayments('],
    [`${MCP}/bulkAllocationPost.ts`, 'preLockSupplierPayments('],
    [`${BANK}/reverseLinesCreditLast.ts`, 'holdBillsOfReversals('],
    ['pages/api/accounting/supplier-invoices-bulk-action.ts', 'holdBillsOneByOne(companyId'],
    [`${MCP}/writeBulkApproveCreditNotes.ts`, 'holdBulkSupplierBills('],
  ])('%s still takes its bills first', (file, hold) => {
    const src = code(file);
    const journal = src.search(/createJournalEntry\(companyId|postAllocationLine\(ctx/);
    expect(src.indexOf(hold)).toBeGreaterThan(-1);
    if (journal > -1) expect(src.indexOf(hold)).toBeLessThan(journal);
  });
});
