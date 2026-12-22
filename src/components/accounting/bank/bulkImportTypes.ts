import type { FileTotals } from '@/modules/accounting/services/bank/bankStatementUnchecked';
import { formatCurrency } from '@/utils/formatters';

export type AccountMatchStatus = 'match' | 'mismatch' | 'inconclusive' | 'parse_error';

export interface BulkPreviewResponse {
  filename: string;
  detectedBank: string | null;
  extractedAccountNumber: string | null;
  accountMatch: AccountMatchStatus;
  mismatchReason?: string;
  dateRange: { from: string; to: string } | null;
  totalParsed: number;
  duplicatesVsDb: number;
  rowHashes: string[];
  sampleTransactions: Array<{ date: string; amount: number; description: string }>;
  warnings: string[];
  /** What the user should know about the file that is not a problem with it. */
  notes?: string[];
  /** The totals of a file whose amounts could not be checked against balances; absent for any other file. */
  uncheckedFile?: FileTotals;
}

/** The preview's line for such a file. */
export const uncheckedLine = ({ newLines, totalIn, totalOut }: FileTotals) => (newLines === 0
  ? 'All lines in this file are already imported.'
  : `These amounts could not be checked against balances. ${newLines} new ${newLines === 1 ? 'line' : 'lines'} in this file, `
    + `${formatCurrency(totalIn)} in, ${formatCurrency(totalOut)} out. Compare the totals with your statement.`
    + ' This import will not post anything automatically.');

export interface BulkCommitResponse {
  filename: string;
  status: 'imported' | 'skipped' | 'failed';
  bulkImportId: string;
  bulkSequence: number;
  batchId?: string;
  transactionCount?: number;
  duplicateCount?: number;
  totalParsed?: number;
  appliedRules?: number;
  reason?: string;
}
