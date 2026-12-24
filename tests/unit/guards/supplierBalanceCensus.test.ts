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
const reads = (source: string) => TABLES.every((t) => new RegExp(`\\b(FROM|JOIN)\\s+(public\\.)?${t}\\b`).test(source));

const DIR = 'src/modules/accounting/services/';
const LISTED: Record<string, string> = Object.fromEntries(Object.entries({
  'ap/supplierLedgerRule': 'THE rule',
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
  it('every file that reads bills, payments and credit notes is the rule or is listed with why', () => {
    const files = execFileSync('git', ['ls-files', '--', 'src', 'pages'], { cwd: ROOT, encoding: 'utf8' })
      .split('\n').filter((f) => /\.tsx?$/.test(f));
    const found = files.filter((f) => reads(readFileSync(resolve(ROOT, f), 'utf8'))).sort();
    expect(found).toEqual(Object.keys(LISTED).sort());
  });
});
