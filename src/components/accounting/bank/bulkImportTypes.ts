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

const couldNotBeRead = (unread: number) => `${unread} ${unread === 1 ? 'line' : 'lines'} could not be read.`;

/** What a file with nothing new says. `unread`: its lines the preview could not read, which the file may still hold. */
export const allImportedLine = (readable: number, unread: number) => {
  if (unread === 0) return 'All lines in this file are already imported.';
  const stored = readable === 1 ? 'The line that could be read is' : `The ${readable} lines that could be read are`;
  return `${stored} already imported. ${couldNotBeRead(unread)}`;
};

/** The preview's line for such a file. The totals leave out its lines the account holds and those not read. */
export const uncheckedLine = ({ newLines, totalIn, totalOut }: FileTotals, alreadyImported: number, unread: number) => {
  const lines = newLines === 1 ? 'line' : 'lines';
  const compare = alreadyImported > 0
    ? `These totals cover the new ${lines} only. Before you import, compare them with the ${lines} on your statement not imported yet.`
    : 'Before you import, compare these totals with your statement.';
  return `These amounts could not be checked against balances. ${newLines} new ${lines} in this file, `
    + `${formatCurrency(totalIn)} in, ${formatCurrency(totalOut)} out. ${unread > 0 ? `${couldNotBeRead(unread)} ` : ''}${compare} This import will not post anything automatically.`;
};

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
