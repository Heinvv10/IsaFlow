/**
 * What is owed to a supplier is worked out in one place (ap/supplierLedgerRule). A file that reads bills, payments AND
 * credit notes could work it out again, so every such file is listed here with why it is not a second balance.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../../..');
const TABLES = ['supplier_invoices', 'supplier_payments', 'credit_notes'];
/** One name in a FROM list, with its alias: what may stand before a comma join. */
const LISTED_BEFORE = String.raw`(?:(?:public\.)?"?\w+"?(?:\s+(?:as\s+)?\w+)?\s*,\s*)*`;
/** Any letter case, a quoted name and a comma join. Not a table name held in a variable, nor tables split over files. */
const reads = (source: string) => TABLES.every((t) => new RegExp(String.raw`\b(from|join)\s+${LISTED_BEFORE}(?:public\.)?"?${t}\b`, 'i').test(source));

const DIR = 'src/modules/accounting/services/';
const LISTED: Record<string, string> = Object.fromEntries(Object.entries({
  'ap/supplierLedgerRule': 'THE rule',
  'ap/supplierStatementUniverse': 'counts the lines a statement must account for; no amounts',
  'ap/doubleSettlementService': 'finds bills settled twice; no supplier balance',
  'ap/supplierInvoiceDraftUpdateGuards': 'refusals on one draft bill',
  'core/costCentreUsageGuard': 'counts cost-centre references',
  'core/documentQueryService': 'attached files per record',
  'core/documentStorageService': 'attached files per record',
  'core/supplierMergePosted': 'which documents a merge moves',
  'gl/approvalDocuments': 'the document behind an approval request',
  'gl/approvalEnforcementPreview': 'counts what enforcement would hold',
  'gl/journalDocuments': 'links a journal to its document',
  'gl/nonControlPostingAccounts': 'control movement on accounts not typed as control; company-wide, per account',
  'reconciliation/orphanControlPostings': 'control movements no document names',
  'reconciliation/partyLedgerInvoiceQuery': 'checks each bill against its allocations; its balance is the statement service (the rule)',
  'reconciliation/partyLedgerSharedJournals': 'shares of one journal between documents',
  'reconciliation/partyLedgerSize': 'a row count',
  'reports/glLineExportService': 'journal lines with their document',
}).map(([file, why]) => [`${DIR}${file}.ts`, why]));

describe('one calculation of what is owed to a supplier', () => {
  it.each([
    ['joins', 'FROM supplier_invoices si JOIN supplier_payments sp ON TRUE JOIN credit_notes cn ON TRUE'],
    ['lower case', 'from supplier_invoices si join supplier_payments sp on true join credit_notes cn on true'],
    ['a comma join', 'FROM supplier_invoices si, supplier_payments AS sp, public.credit_notes cn'],
    ['quoted names', 'FROM "supplier_invoices", "supplier_payments", public."credit_notes"'],
  ])('sees the three tables read by %s', (_, source) => expect(reads(source)).toBe(true));

  it('does not count a column or a shorter list', () => {
    expect(reads('SELECT supplier_invoices, supplier_payments, credit_notes FROM companies')).toBe(false);
    expect(reads('FROM supplier_invoices si, supplier_payments sp')).toBe(false);
  });

  it('every file that reads bills, payments and credit notes is the rule or is listed with why', () => {
    const files = execFileSync('git', ['ls-files', '--', 'src', 'pages'], { cwd: ROOT, encoding: 'utf8' })
      .split('\n').filter((f) => /\.tsx?$/.test(f));
    const found = files.filter((f) => reads(readFileSync(resolve(ROOT, f), 'utf8'))).sort();
    expect(found).toEqual(Object.keys(LISTED).sort());
  });
});
